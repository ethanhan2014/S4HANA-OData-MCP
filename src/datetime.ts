import type { EntitySetModel, ServiceModel } from './metadata.js';

const V2_DATE = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/;
const V2_TIME = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.\d+)?S)?$/;
const DATE_TYPES = new Set(['Edm.DateTime', 'Edm.DateTimeOffset']);
const MAX_DEPTH = 3;

/** V2 JSON ticks are UTC milliseconds; the optional offset only records the original zone. */
export function readableDate(value: string): string | undefined {
  const match = V2_DATE.exec(value);
  if (!match) return undefined;
  const date = new Date(Number(match[1]));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().replace('.000Z', 'Z');
}

export function readableTime(value: string): string | undefined {
  const match = V2_TIME.exec(value);
  if (!match || value === 'PT') return undefined;
  return match.slice(1, 4).map(part => String(Number(part ?? 0)).padStart(2, '0')).join(':');
}

function readable(type: string, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (DATE_TYPES.has(type)) return readableDate(value);
  if (type === 'Edm.Time') return readableTime(value);
  return undefined;
}

function convertExpanded(value: unknown, target: EntitySetModel | undefined, model: ServiceModel, depth: number): unknown {
  if (!target || depth >= MAX_DEPTH || !value || typeof value !== 'object') return value;
  if (Array.isArray((value as any).results)) {
    return { ...value, results: (value as any).results.map((row: any) => convertRow(row, target, model, depth + 1)) };
  }
  return convertRow(value, target, model, depth + 1);
}

function convertRow(row: any, entitySet: EntitySetModel, model: ServiceModel, depth: number): any {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const types = new Map(entitySet.properties.map(property => [property.name, property.type]));
  const navigations = new Map(entitySet.navigations.map(navigation => [navigation.name, navigation.target]));
  const converted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (navigations.has(key)) {
      converted[key] = convertExpanded(value, model.entitySets.get(navigations.get(key) ?? ''), model, depth);
      continue;
    }
    converted[key] = value;
    const text = readable(types.get(key) ?? '', value);
    if (text !== undefined) converted[`readable_${key}`] = text;
  }
  return converted;
}

/** Adds readable_<field> next to each V2 date/time value, using metadata types rather than string sniffing. */
export function addReadableDates(rows: any[], entitySet: EntitySetModel, model: ServiceModel): any[] {
  return rows.map(row => convertRow(row, entitySet, model, 0));
}
