import { z } from 'zod';

export const identifier = z.string().max(128).regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
export const serviceId = z.string().max(80).regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
export const destinationName = z.string().max(200).regex(/^[A-Za-z0-9_-]+$/);
export const serviceSchema = z.object({
  ID: serviceId,
  name: z.string().trim().min(1).max(160),
  destination: destinationName,
  servicePath: z.string().max(1024).regex(/^\/[A-Za-z0-9_/;=.-]+$/)
    .refine(path => !path.includes('//') && path.split('/').every(part => part !== '.' && part !== '..'), 'Use a service path without empty or traversal segments')
    .transform(path => path.replace(/\/$/, '')),
  odataVersion: z.enum(['v2', 'v4']),
  description: z.string().trim().max(1000).default(''),
  tags: z.array(z.string().trim().min(1).max(40).regex(/^[^,]+$/, 'Tags cannot contain commas')).max(20).default([]),
  maxPageSize: z.number().int().min(1).nullish().transform(value => value ?? undefined)
});
export type AllowedService = z.infer<typeof serviceSchema>;

const MEBIBYTE = 1024 * 1024;
const DEFAULT_MAX_PAGE_SIZE = 1000;
const DEFAULT_MAX_RESPONSE_BYTES = 20 * MEBIBYTE;

function positiveIntegerEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(`${name} must be a positive integer`);
  return Number(value);
}

export function limits() {
  return {
    maxPageSize: positiveIntegerEnv('MAX_PAGE_SIZE', DEFAULT_MAX_PAGE_SIZE),
    maxResponseBytes: positiveIntegerEnv('MAX_RESPONSE_BYTES', DEFAULT_MAX_RESPONSE_BYTES)
  };
}

/** A service may lower, but never raise, the server-wide page size. */
export function pageLimit(service: AllowedService): number {
  return Math.min(limits().maxPageSize, service.maxPageSize ?? Infinity);
}
