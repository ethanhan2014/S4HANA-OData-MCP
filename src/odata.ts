import { getDestination, alwaysProvider, isHttpDestination, type Destination, type HttpDestination } from '@sap-cloud-sdk/connectivity';
import { executeHttpRequest } from '@sap-cloud-sdk/http-client';
import { z } from 'zod';
import { identifier, limits, pageLimit, serviceId, type AllowedService } from './config.js';
import { addReadableDates } from './datetime.js';
import { metadataCache, MetadataError, parseMetadata, type EntitySetModel, type ServiceModel } from './metadata.js';

export class ODataError extends Error {}

const MAX_ERROR_LENGTH = 1000;
const REQUEST_TIMEOUT_MS = 30000;
const keyValue = z.union([z.string().max(1024), z.number(), z.boolean()]);
export const readSchema = z.object({
  service_id: serviceId,
  entity_set: identifier,
  key: z.union([keyValue, z.record(identifier, keyValue)]).optional(),
  select: z.array(identifier).min(1).max(200).optional(),
  expand: z.array(identifier).min(1).max(10).optional(),
  filter: z.string().min(1).max(4096).optional(),
  search: z.string().min(1).max(512).optional(),
  order_by: z.string().min(1).max(1024).optional(),
  page_size: z.number().int().min(1).optional(),
  skip: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  include_count: z.boolean().optional(),
  next_link: z.string().min(1).max(8192).optional()
}).strict()
  .refine(input => !input.next_link || ['key', 'select', 'expand', 'filter', 'search', 'order_by', 'page_size', 'skip', 'include_count'].every(name => !(name in input)),
    'Use next_link with only service_id and entity_set')
  .refine(input => input.key === undefined || ['filter', 'search', 'order_by', 'page_size', 'skip', 'include_count'].every(name => !(name in input)),
    'A key read accepts only select and expand');
export type ReadInput = z.infer<typeof readSchema>;

const CONTINUATION_PARAMETERS = new Set(['$top', '$skip', '$skiptoken', '$filter', '$select', '$expand', '$orderby', '$format', '$count', '$inlinecount', '$search', 'search', 'sap-client', 'sap-language']);
const ONE_LEVEL_EXPAND = /^[A-Za-z_][A-Za-z0-9_]*(,[A-Za-z_][A-Za-z0-9_]*)*$/;

/** Gateways often build next links from an internal host, so only the path and query are trusted and reused. */
export function continuationUrl(link: string, backendUrl: string, servicePath: string, entitySet: string, limit: number): string {
  const root = new URL(`${servicePath}/`, backendUrl);
  const url = new URL(link, root);
  if (url.username || url.password || url.hash || url.pathname !== `${servicePath}/${entitySet}`) {
    throw new ODataError('Continuation link must stay within the selected service and entity set');
  }
  for (const key of url.searchParams.keys()) {
    if (!CONTINUATION_PARAMETERS.has(key) || url.searchParams.getAll(key).length !== 1) throw new ODataError('Unsupported continuation query parameter');
  }
  const expand = url.searchParams.get('$expand');
  if (expand !== null && !ONE_LEVEL_EXPAND.test(expand)) throw new ODataError('Continuation links may expand only one level');
  const top = url.searchParams.get('$top');
  if (top !== null && (!/^\d+$/.test(top) || Number(top) < 1)) throw new ODataError('Invalid continuation page size');
  url.searchParams.set('$top', String(Math.min(Number(top ?? limit), limit)));
  url.searchParams.set('$format', 'json');
  return `${url.pathname}${url.search}`;
}

export function dataPage(body: any, version: 'v2' | 'v4', limit: number) {
  const envelope = version === 'v2' ? body?.d : body;
  const rows = version === 'v2' ? envelope?.results : envelope?.value;
  if (!Array.isArray(rows)) throw new ODataError('Backend did not return an OData collection');
  if (rows.length > limit) throw new ODataError('Backend exceeded the requested page size');
  const next = version === 'v2' ? envelope.__next : envelope['@odata.nextLink'];
  const count = version === 'v2' ? envelope.__count : envelope['@odata.count'];
  if (next !== undefined && (typeof next !== 'string' || next.length > 8192)) throw new ODataError('Backend returned an invalid continuation link');
  if (count !== undefined && !/^\d+$/.test(String(count))) throw new ODataError('Backend returned an invalid row count');
  return { rows, next, count: count === undefined ? undefined : String(count) };
}

export function singleEntity(body: any, version: 'v2' | 'v4') {
  const entity = version === 'v2' ? body?.d : body;
  if (!entity || typeof entity !== 'object' || Array.isArray(entity) || Array.isArray(entity.results) || Array.isArray(entity.value)) {
    throw new ODataError('Backend did not return a single OData entity');
  }
  return entity;
}

function literal(value: string | number | boolean, type: string, version: 'v2' | 'v4'): string {
  const raw = String(value);
  const quoted = `'${raw.replace(/'/g, "''")}'`;
  const numeric = (pattern: RegExp, suffix = '') => {
    if (!pattern.test(raw)) throw new ODataError(`Key value ${raw} is not a valid ${type}`);
    return version === 'v2' ? `${raw}${suffix}` : raw;
  };
  switch (type) {
    case 'Edm.String': return quoted;
    case 'Edm.Guid': return version === 'v2' ? `guid${quoted}` : numeric(/^[0-9a-fA-F-]{36}$/);
    case 'Edm.DateTime': return `datetime${quoted}`;
    case 'Edm.DateTimeOffset': return version === 'v2' ? `datetimeoffset${quoted}` : numeric(/^[0-9T:.+Z-]+$/);
    case 'Edm.Date': return numeric(/^\d{4}-\d{2}-\d{2}$/);
    case 'Edm.Boolean': return numeric(/^(true|false)$/);
    case 'Edm.Int64': return numeric(/^-?\d+$/, 'L');
    case 'Edm.Decimal': return numeric(/^-?\d+(\.\d+)?$/, 'M');
    case 'Edm.Byte': case 'Edm.SByte': case 'Edm.Int16': case 'Edm.Int32': return numeric(/^-?\d+$/);
    case 'Edm.Double': case 'Edm.Single': return numeric(/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/);
    default: return quoted;
  }
}

/** Builds Set('1') or Set(A='1',B=2) with literals typed from metadata, so agents never hand-write key syntax. */
export function keyPredicate(key: NonNullable<ReadInput['key']>, entitySet: EntitySetModel, version: 'v2' | 'v4'): string {
  const typeOf = (name: string) => entitySet.properties.find(property => property.name === name)?.type ?? 'Edm.String';
  if (typeof key !== 'object') {
    if (entitySet.keys.length !== 1) throw new ODataError(`${entitySet.name} has a composite key; pass key as an object with ${entitySet.keys.join(', ')}`);
    return `(${encodeURIComponent(literal(key, typeOf(entitySet.keys[0]), version))})`;
  }
  const names = Object.keys(key);
  if (names.length !== entitySet.keys.length || !entitySet.keys.every(name => names.includes(name))) {
    throw new ODataError(`Key must contain exactly: ${entitySet.keys.join(', ')}`);
  }
  return `(${entitySet.keys.map(name => `${name}=${encodeURIComponent(literal(key[name], typeOf(name), version))}`).join(',')})`;
}

const sanitize = (message: string) => message.replace(/https?:\/\/\S+/g, '[url]').replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_LENGTH);

/** Extracts the human-readable OData error text so agents can correct a query. */
export function backendMessage(data: unknown): string | undefined {
  let body: any = data;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch {
      const xml = /<(?:\w+:)?message[^>]*>([^<]{1,2000})<\/(?:\w+:)?message>/.exec(body)?.[1];
      return xml ? sanitize(xml) : undefined;
    }
  }
  const error = body?.error;
  const main = typeof error?.message === 'string' ? error.message : error?.message?.value;
  if (typeof main !== 'string' || !main) return undefined;
  const details = [...(error.details ?? []), ...(error.innererror?.errordetails ?? [])]
    .map((detail: any) => detail?.message).filter((detail: unknown) => typeof detail === 'string' && detail !== main);
  return sanitize([main, ...new Set(details)].join(' | '));
}

type BackendProperties = Record<string, string | undefined>;
const USER_PROPAGATING = new Set(['OAuth2SAMLBearerAssertion', 'OAuth2JWTBearer']);

function allowedAuthentication(destination: HttpDestination): boolean {
  const properties = (destination.originalProperties ?? {}) as BackendProperties;
  if (destination.authentication === 'PrincipalPropagation') return destination.proxyType === 'OnPremise';
  if (USER_PROPAGATING.has(destination.authentication ?? '')) return true;
  return destination.authentication === 'BasicAuthentication' && properties['mcp.allowSharedCredentials'] === 'true';
}

export class ODataBackend {
  constructor(private readonly jwt?: string) {}

  async resolveDestination(destinationName: string): Promise<HttpDestination> {
    if (!this.jwt) throw new ODataError('An end-user XSUAA token is required for principal propagation');
    let destination: Destination | null;
    try {
      destination = await getDestination({ destinationName, jwt: this.jwt, selectionStrategy: alwaysProvider, useCache: false });
    } catch {
      throw new ODataError('Destination resolution failed; check the Destination and Connectivity bindings');
    }
    if (!isHttpDestination(destination) || (destination.originalProperties as BackendProperties | undefined)?.['mcp.backend'] !== 'true') {
      throw new ODataError('The destination is not marked as an MCP backend (mcp.backend=true)');
    }
    if (!allowedAuthentication(destination)) {
      throw new ODataError('The destination must propagate the user (OnPremise PrincipalPropagation, OAuth2SAMLBearerAssertion or OAuth2JWTBearer); BasicAuthentication needs mcp.allowSharedCredentials=true');
    }
    const url = new URL(destination.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
      throw new ODataError('The destination URL must be the SAP system root without a path, query or credentials');
    }
    return destination;
  }

  resolve(service: AllowedService): Promise<HttpDestination> {
    return this.resolveDestination(service.destination);
  }

  async get(destination: HttpDestination, url: string, metadata = false): Promise<any> {
    const { maxResponseBytes } = limits();
    try {
      const response = await executeHttpRequest(destination, {
        method: 'GET', url, timeout: REQUEST_TIMEOUT_MS, maxRedirects: 0, maxContentLength: maxResponseBytes,
        responseType: metadata ? 'text' : 'json',
        headers: { Accept: metadata ? 'application/xml' : 'application/json' }
      }, { fetchCsrfToken: false });
      return response.data;
    } catch (error: any) {
      const status = error.response?.status;
      if (!status && /maxContentLength/i.test(String(error.message ?? error.cause?.message ?? ''))) {
        throw new ODataError(`Backend response exceeded ${maxResponseBytes} bytes; use select or a smaller page_size`);
      }
      if (!status) throw new ODataError('Backend GET failed; check connectivity and principal propagation');
      const detail = status >= 400 && status < 500 && status !== 401 && status !== 403 ? backendMessage(error.response?.data) : undefined;
      throw new ODataError(`Backend GET failed (HTTP ${status})${detail ? `: ${detail}` : ''}`);
    }
  }

  async model(service: AllowedService): Promise<ServiceModel> {
    return metadataCache.get(cacheKey(service), async () => {
      const destination = await this.resolve(service);
      const xml = await this.get(destination, `${service.servicePath}/$metadata`, true);
      if (typeof xml !== 'string') throw new ODataError('Backend returned invalid OData metadata');
      try { return parseMetadata(xml, service.odataVersion); } catch (error) {
        throw error instanceof MetadataError ? new ODataError(error.message) : error;
      }
    });
  }

  async entitySet(service: AllowedService, name: string): Promise<{ model: ServiceModel; entitySet: EntitySetModel }> {
    const model = await this.model(service);
    const entitySet = model.entitySets.get(name);
    if (!entitySet) throw new ODataError('Entity set is not declared in the service metadata; call list_entity_sets');
    return { model, entitySet };
  }

  async read(service: AllowedService, input: ReadInput) {
    const { model, entitySet } = await this.entitySet(service, input.entity_set);
    validateFields(entitySet, input);
    const limit = pageLimit(service);
    if (input.page_size !== undefined && input.page_size > limit) throw new ODataError(`page_size cannot exceed ${limit} for this service`);
    const destination = await this.resolve(service);
    const readable = (rows: any[]) => service.odataVersion === 'v2' ? addReadableDates(rows, entitySet, model) : rows;
    if (input.key !== undefined) {
      const url = `${service.servicePath}/${input.entity_set}${keyPredicate(input.key, entitySet, service.odataVersion)}?${baseQuery(input)}`;
      const [row] = readable([singleEntity(await this.get(destination, url), service.odataVersion)]);
      return { service_id: service.ID, entity_set: input.entity_set, row };
    }
    const url = input.next_link
      ? continuationUrl(input.next_link, destination.url, service.servicePath, input.entity_set, limit)
      : `${service.servicePath}/${input.entity_set}?${collectionQuery(input, service, limit)}`;
    const top = Number(new URL(url, destination.url).searchParams.get('$top'));
    const { rows, next, count } = dataPage(await this.get(destination, url), service.odataVersion, top);
    return {
      service_id: service.ID, entity_set: input.entity_set, rows: readable(rows), returned_rows: rows.length,
      page_size: top, ...(count !== undefined ? { total_count: count } : {}),
      next_link: next ? continuationUrl(next, destination.url, service.servicePath, input.entity_set, limit) : null
    };
  }
}

export const cacheKey = (service: AllowedService) => `${service.ID}|${service.destination}|${service.servicePath}|${service.odataVersion}`;

function validateFields(entitySet: EntitySetModel, input: ReadInput) {
  const properties = new Set(entitySet.properties.map(property => property.name));
  const navigations = new Set(entitySet.navigations.map(navigation => navigation.name));
  const unknownSelect = input.select?.filter(name => !properties.has(name) && !navigations.has(name)) ?? [];
  if (unknownSelect.length) throw new ODataError(`Unknown select fields: ${unknownSelect.join(', ')}; call describe_entity_set`);
  const unknownExpand = input.expand?.filter(name => !navigations.has(name)) ?? [];
  if (unknownExpand.length) throw new ODataError(`Unknown navigation properties: ${unknownExpand.join(', ')}; call describe_entity_set`);
}

function baseQuery(input: ReadInput): URLSearchParams {
  const query = new URLSearchParams({ '$format': 'json' });
  if (input.select) query.set('$select', input.select.join(','));
  if (input.expand) query.set('$expand', input.expand.join(','));
  return query;
}

function collectionQuery(input: ReadInput, service: AllowedService, limit: number): URLSearchParams {
  const query = baseQuery(input);
  query.set('$top', String(input.page_size ?? limit));
  const v2 = service.odataVersion === 'v2';
  if (input.skip !== undefined) query.set('$skip', String(input.skip));
  if (input.filter) query.set('$filter', input.filter);
  if (input.search) query.set(v2 ? 'search' : '$search', input.search);
  if (input.order_by) query.set('$orderby', input.order_by);
  if (input.include_count) query.set(v2 ? '$inlinecount' : '$count', v2 ? 'allpages' : 'true');
  return query;
}
