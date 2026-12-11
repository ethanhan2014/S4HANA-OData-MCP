import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { identifier } from './config.js';

export class MetadataError extends Error {}

export type PropertyModel = {
  name: string; type: string; label?: string; nullable: boolean; maxLength?: number;
  filterable: boolean; sortable: boolean;
};
export type NavigationModel = { name: string; target?: string; many: boolean };
export type EntitySetModel = {
  name: string; entityType: string; label?: string; keys: string[];
  properties: PropertyModel[]; navigations: NavigationModel[];
};
export type ServiceModel = { version: 'v2' | 'v4'; entitySets: Map<string, EntitySetModel> };

const LABEL = /common(\.v1)?\.label$/i;
const FILTER_RESTRICTIONS = /capabilities(\.v1)?\.filterrestrictions$/i;
const SORT_RESTRICTIONS = /capabilities(\.v1)?\.sortrestrictions$/i;
const list = (value: any): any[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const text = (value: any): string => typeof value === 'object' ? String(value?.['#text'] ?? '') : String(value ?? '');

function parse(xml: string): any[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) throw new MetadataError('Backend returned invalid OData metadata');
  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', removeNSPrefix: true, processEntities: false, parseAttributeValue: false }).parse(xml);
  const schemas = parsed?.Edmx?.DataServices?.Schema;
  if (!schemas) throw new MetadataError('Backend returned invalid OData metadata');
  return list(schemas);
}

/** Indexes schema members under both Namespace.Name and Alias.Name. */
function index(schemas: any[], member: string): Map<string, any> {
  const result = new Map<string, any>();
  for (const schema of schemas) {
    for (const item of list(schema[member])) {
      for (const prefix of [schema.Namespace, schema.Alias].filter(Boolean)) result.set(`${prefix}.${item.Name}`, { ...item, schema });
    }
  }
  return result;
}

function externalAnnotations(schemas: any[]): Map<string, any[]> {
  const result = new Map<string, any[]>();
  for (const group of schemas.flatMap(schema => list(schema.Annotations))) {
    const target = String(group.Target ?? '');
    result.set(target, [...(result.get(target) ?? []), ...list(group.Annotation)]);
  }
  return result;
}

/** Looks up annotations for a target written with either the namespace or an alias, e.g. NS.Type/Prop. */
function annotationsFor(external: Map<string, any[]>, local: string, schema: any, inline: any): any[] {
  const names = [schema?.Namespace, schema?.Alias].filter(Boolean).map(prefix => `${prefix}.${local}`);
  return [...list(inline), ...names.flatMap(name => external.get(name) ?? [])];
}

function labelOf(annotations: any[]): string | undefined {
  const label = annotations.find(annotation => LABEL.test(String(annotation.Term ?? '')));
  return label ? text(label.String ?? label['#text'] ?? '') || undefined : undefined;
}

function restrictedProperties(annotations: any[], term: RegExp, property: string): Set<string> {
  const record = annotations.find(annotation => term.test(String(annotation.Term ?? '')))?.Record;
  const value = list(record?.PropertyValue).find(item => item.Property === property);
  return new Set(list(value?.Collection?.PropertyPath).map(text));
}

function entityTypeChain(types: Map<string, any>, name: string): any[] {
  const chain: any[] = [];
  for (let type = types.get(name); type && chain.length < 10; type = type.BaseType ? types.get(type.BaseType) : undefined) chain.unshift(type);
  return chain;
}

type Context = { types: Map<string, any>; associations: Map<string, any>; external: Map<string, any[]>; setsByType: Map<string, string> };

function navigationTarget(context: Context, navigation: any, set: any): NavigationModel {
  const binding = list(set.NavigationPropertyBinding).find(item => item.Path === navigation.Name);
  if (navigation.Type) {
    const many = String(navigation.Type).startsWith('Collection(');
    const type = String(navigation.Type).replace(/^Collection\((.*)\)$/, '$1');
    return { name: navigation.Name, many, target: binding?.Target?.split('/').pop() ?? context.setsByType.get(type) };
  }
  const end = list(context.associations.get(navigation.Relationship)?.End).find(item => item.Role === navigation.ToRole);
  return { name: navigation.Name, many: end?.Multiplicity === '*', target: end ? context.setsByType.get(end.Type) : undefined };
}

function entitySetModel(context: Context, set: any, version: 'v2' | 'v4'): EntitySetModel | undefined {
  const chain = entityTypeChain(context.types, set.EntityType);
  if (chain.length === 0 || !identifier.safeParse(set.Name).success) return undefined;
  const containerName = `${set.container.schema.Namespace}.${set.container.Name}/${set.Name}`;
  const setAnnotations = [...list(set.Annotation), ...(context.external.get(containerName) ?? [])];
  const nonFilterable = restrictedProperties(setAnnotations, FILTER_RESTRICTIONS, 'NonFilterableProperties');
  const nonSortable = restrictedProperties(setAnnotations, SORT_RESTRICTIONS, 'NonSortableProperties');
  const properties = chain.flatMap(type => list(type.Property).map((property: any): PropertyModel => {
    const annotations = annotationsFor(context.external, `${type.Name}/${property.Name}`, type.schema, property.Annotation);
    return {
      name: property.Name, type: property.Type,
      label: property.label ?? labelOf(annotations),
      nullable: property.Nullable !== 'false',
      ...(/^\d+$/.test(property.MaxLength ?? '') ? { maxLength: Number(property.MaxLength) } : {}),
      filterable: version === 'v2' ? property.filterable !== 'false' : !nonFilterable.has(property.Name),
      sortable: version === 'v2' ? property.sortable !== 'false' : !nonSortable.has(property.Name)
    };
  }));
  const type = chain.at(-1);
  return {
    name: set.Name, entityType: set.EntityType,
    label: set.label ?? type.label ?? labelOf(annotationsFor(context.external, type.Name, type.schema, type.Annotation)),
    keys: list(chain.find(item => item.Key)?.Key?.PropertyRef).map(ref => ref.Name),
    properties,
    navigations: chain.flatMap(item => list(item.NavigationProperty)).map(navigation => navigationTarget(context, navigation, set))
  };
}

/** Parses EDMX into the compact model agents need: sets, keys, typed properties and navigations. */
export function parseMetadata(xml: string, version: 'v2' | 'v4'): ServiceModel {
  const schemas = parse(xml);
  const sets = schemas.flatMap(schema => list(schema.EntityContainer).flatMap(container =>
    list(container.EntitySet).map(set => ({ ...set, container: { ...container, schema } }))));
  const context: Context = {
    types: index(schemas, 'EntityType'), associations: index(schemas, 'Association'), external: externalAnnotations(schemas),
    setsByType: new Map()
  };
  for (const set of sets) {
    const type = context.types.get(set.EntityType);
    for (const prefix of [type?.schema.Namespace, type?.schema.Alias].filter(Boolean)) {
      const key = `${prefix}.${type.Name}`;
      if (!context.setsByType.has(key)) context.setsByType.set(key, set.Name);
    }
  }
  const entitySets = new Map<string, EntitySetModel>();
  for (const set of sets) {
    const model = entitySetModel(context, set, version);
    if (model) entitySets.set(model.name, model);
  }
  return { version, entitySets: new Map([...entitySets].sort(([a], [b]) => a.localeCompare(b))) };
}

type CacheEntry = { expiresAt: number; model: Promise<ServiceModel> };
const ONE_HOUR = 60 * 60 * 1000;

/** Metadata is user-independent, so one cached model per service serves every caller. */
export class MetadataCache {
  private readonly entries = new Map<string, CacheEntry>();
  constructor(private readonly ttlMs = ONE_HOUR, private readonly now = Date.now) {}

  get(key: string, load: () => Promise<ServiceModel>): Promise<ServiceModel> {
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.model;
    const model = load();
    this.entries.set(key, { expiresAt: this.now() + this.ttlMs, model });
    model.catch(() => { if (this.entries.get(key)?.model === model) this.entries.delete(key); });
    return model;
  }

  invalidate(key: string): void { this.entries.delete(key); }
  size(): number { return this.entries.size; }
}

export const metadataCache = new MetadataCache();
