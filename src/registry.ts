import cds from '@sap/cds';
import { getServiceBinding, serviceToken } from '@sap-cloud-sdk/connectivity';
import { serviceSchema, type AllowedService } from './config.js';

export class RegistryError extends Error {
  constructor(message: string, readonly status = 500) { super(message); }
}

export type DestinationRecord = Record<string, string>;
export interface DestinationStore {
  readonly kind: string;
  list(): Promise<DestinationRecord[]>;
  create(destination: DestinationRecord): Promise<void>;
  update(destination: DestinationRecord): Promise<void>;
  remove(name: string): Promise<void>;
}

const SUBACCOUNT_DESTINATIONS = '/destination-configuration/v1/subaccountDestinations';
const REQUEST_TIMEOUT_MS = 20000;

/** Persists registry entries as subaccount destinations: free, shared across instances and survives restage. */
export class DestinationServiceStore implements DestinationStore {
  readonly kind = 'destination-service';
  constructor(private readonly request: typeof fetch = fetch, private readonly token: () => Promise<string> = () => serviceToken('destination')) {}

  private async call(method: string, path = '', body?: unknown): Promise<any> {
    const uri = getServiceBinding('destination')?.credentials?.uri;
    if (!uri) throw new RegistryError('Bind a Destination service instance to store the service registry', 503);
    const response = await this.request(`${uri}${SUBACCOUNT_DESTINATIONS}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${await this.token()}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (response.status === 409) throw new RegistryError('Service ID already exists', 409);
    if (response.status === 404) throw new RegistryError('Service not found', 404);
    if (!response.ok) throw new RegistryError(`Destination service request failed (HTTP ${response.status})`, 502);
    return method === 'GET' ? response.json() : undefined;
  }

  list() { return this.call('GET'); }
  create(destination: DestinationRecord) { return this.call('POST', '', destination); }
  update(destination: DestinationRecord) { return this.call('PUT', '', destination); }
  remove(name: string) { return this.call('DELETE', `/${encodeURIComponent(name)}`); }
}

/** Local development and tests: same contract, kept in memory. */
export class MemoryStore implements DestinationStore {
  readonly kind = 'memory';
  constructor(private readonly destinations = new Map<string, DestinationRecord>()) {}
  async list() { return [...this.destinations.values()].map(destination => ({ ...destination })); }
  async create(destination: DestinationRecord) {
    if (this.destinations.has(destination.Name)) throw new RegistryError('Service ID already exists', 409);
    this.destinations.set(destination.Name, { ...destination });
  }
  async update(destination: DestinationRecord) {
    if (!this.destinations.has(destination.Name)) throw new RegistryError('Service not found', 404);
    this.destinations.set(destination.Name, { ...destination });
  }
  async remove(name: string) {
    if (!this.destinations.delete(name)) throw new RegistryError('Service not found', 404);
  }
}

export const SERVICE_PREFIX = 'MCP_SVC_';
const PLACEHOLDER_URL = 'http://mcp-registry.invalid';
const CACHE_MS = 30000;

export type Backend = { name: string; authentication: string; proxyType: string };
export type SkippedEntry = { name: string; reason: string };
type Snapshot = { services: AllowedService[]; skipped: SkippedEntry[]; backends: Backend[] };

export function toDestination(service: AllowedService): DestinationRecord {
  return {
    Name: `${SERVICE_PREFIX}${service.ID}`, Type: 'HTTP', URL: PLACEHOLDER_URL, ProxyType: 'Internet', Authentication: 'NoAuthentication',
    Description: service.name.slice(0, 200),
    'mcp.kind': 'service', 'mcp.name': service.name, 'mcp.backend': service.destination,
    'mcp.servicePath': service.servicePath, 'mcp.odataVersion': service.odataVersion,
    'mcp.description': service.description, 'mcp.tags': service.tags.join(','),
    ...(service.maxPageSize ? { 'mcp.maxPageSize': String(service.maxPageSize) } : {})
  };
}

export function fromDestination(destination: DestinationRecord): unknown {
  return {
    ID: destination.Name.slice(SERVICE_PREFIX.length), name: destination['mcp.name'] ?? destination.Description,
    destination: destination['mcp.backend'], servicePath: destination['mcp.servicePath'], odataVersion: destination['mcp.odataVersion'],
    description: destination['mcp.description'] ?? '',
    tags: (destination['mcp.tags'] ?? '').split(',').map(tag => tag.trim()).filter(Boolean),
    maxPageSize: destination['mcp.maxPageSize'] ? Number(destination['mcp.maxPageSize']) : undefined
  };
}

export class ServiceRegistry {
  private cached?: { expiresAt: number; snapshot: Promise<Snapshot> };
  constructor(public store: DestinationStore, private readonly now = Date.now) {}

  private async load(): Promise<Snapshot> {
    const destinations = await this.store.list();
    const backends = destinations.filter(destination => destination['mcp.backend'] === 'true')
      .map(destination => ({ name: destination.Name, authentication: destination.Authentication ?? '', proxyType: destination.ProxyType ?? '' }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const backendNames = new Set(backends.map(backend => backend.name));
    const services: AllowedService[] = [];
    const skipped: SkippedEntry[] = [];
    for (const destination of destinations.filter(item => item['mcp.kind'] === 'service' && item.Name?.startsWith(SERVICE_PREFIX))) {
      const parsed = serviceSchema.safeParse(fromDestination(destination));
      if (!parsed.success) skipped.push({ name: destination.Name, reason: parsed.error.issues[0].message });
      else if (!backendNames.has(parsed.data.destination)) skipped.push({ name: destination.Name, reason: `Backend ${parsed.data.destination} is missing or lacks mcp.backend=true` });
      else services.push(parsed.data);
    }
    // A bad entry is reported, not fatal, so one edit in the cockpit cannot take every service offline.
    if (skipped.length) cds.log('odata-mcp').warn('Skipped invalid registry entries', skipped);
    return { services: services.sort((a, b) => a.name.localeCompare(b.name)), skipped, backends };
  }

  snapshot(): Promise<Snapshot> {
    if (!this.cached || this.cached.expiresAt <= this.now()) {
      const snapshot = this.load();
      this.cached = { expiresAt: this.now() + CACHE_MS, snapshot };
      snapshot.catch(() => { if (this.cached?.snapshot === snapshot) this.cached = undefined; });
    }
    return this.cached.snapshot.catch(error => {
      throw error instanceof RegistryError ? error : new RegistryError('Cannot read the service registry from the Destination service', 503);
    });
  }

  async services() { return (await this.snapshot()).services; }
  async backends() { return (await this.snapshot()).backends; }

  async get(id: string): Promise<AllowedService | undefined> {
    return (await this.services()).find(service => service.ID === id);
  }

  private async validate(value: unknown): Promise<AllowedService> {
    const parsed = serviceSchema.safeParse(value);
    if (!parsed.success) throw new RegistryError(parsed.error.issues[0].message, 400);
    if (!(await this.backends()).some(backend => backend.name === parsed.data.destination)) throw new RegistryError('Unknown backend destination', 400);
    return parsed.data;
  }

  private async write(action: () => Promise<void>) {
    try { await action(); } finally { this.cached = undefined; }
  }

  async create(value: unknown): Promise<AllowedService> {
    const service = await this.validate(value);
    await this.write(() => this.store.create(toDestination(service)));
    return service;
  }

  async update(id: string, changes: Partial<AllowedService>): Promise<AllowedService> {
    const current = await this.get(id);
    if (!current) throw new RegistryError('Service not found', 404);
    if (changes.ID !== undefined && changes.ID !== id) throw new RegistryError('Service ID cannot be changed', 400);
    const service = await this.validate({ ...current, ...changes, ID: id });
    await this.write(() => this.store.update(toDestination(service)));
    return service;
  }

  async remove(id: string): Promise<void> {
    if (!(await this.get(id))) throw new RegistryError('Service not found', 404);
    await this.write(() => this.store.remove(`${SERVICE_PREFIX}${id}`));
  }

  storeKind() { return this.store.kind; }
  async skipped() { return (await this.snapshot()).skipped; }
}

function defaultStore(): DestinationStore {
  if (getServiceBinding('destination') || cds.env.profiles.includes('production')) return new DestinationServiceStore();
  cds.log('odata-mcp').warn('No Destination service binding; using an in-memory service registry for local development');
  const backends = (process.env.DEV_BACKENDS ?? '').split(',').map(name => name.trim()).filter(Boolean);
  return new MemoryStore(new Map(backends.map(name => [name, { Name: name, Type: 'HTTP', 'mcp.backend': 'true', Authentication: 'PrincipalPropagation', ProxyType: 'OnPremise' }])));
}

export const registry = new ServiceRegistry(defaultStore());
