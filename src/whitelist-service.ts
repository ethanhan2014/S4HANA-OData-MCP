import cds from '@sap/cds';
import { gatewayCatalog } from './catalog.js';
import { metadataCache } from './metadata.js';
import { cacheKey, ODataBackend, ODataError } from './odata.js';
import { registry, RegistryError } from './registry.js';

const SORTABLE = new Set(['name', 'ID']);

export default class WhitelistService extends cds.ApplicationService {
  async init() {
    this.before('*', req => {
      if (req.user.is('system-user')) req.reject(403, 'An end-user session is required');
    });
    this.on(['READ', 'CREATE', 'UPDATE', 'DELETE'], 'Services', req => this.translateErrors(req, async () => {
      const id = Array.from(req.params ?? [])[0]?.ID ?? req.data.ID;
      if (req.event === 'CREATE') return registry.create(req.data);
      if (req.event === 'UPDATE') return this.changing(id, () => registry.update(id, req.data));
      if (req.event === 'DELETE') return this.changing(id, () => registry.remove(id));
      return this.readServices(req, id);
    }));
    this.on('backends', req => this.translateErrors(req, () => registry.backends()));
    this.on('catalog', req => this.translateErrors(req, () => {
      const { destination, odataVersion } = req.data;
      if (odataVersion !== 'v2' && odataVersion !== 'v4') return req.reject(400, 'odataVersion must be v2 or v4');
      return gatewayCatalog(this.backend(req), destination, odataVersion);
    }));
    this.on('refreshMetadata', req => this.translateErrors(req, async () => {
      const service = await registry.get(req.data.ID);
      if (!service) return req.reject(404, 'Service not found');
      metadataCache.invalidate(cacheKey(service));
      return (await this.backend(req).model(service)).entitySets.size;
    }));
    this.on('clearCache', req => this.translateErrors(req, async () => {
      const cleared = metadataCache.size();
      metadataCache.clear();
      registry.clearCache();
      return cleared;
    }));
    return super.init();
  }

  /** A config change drops that service's cached metadata, so the next discovery call reloads it. */
  private async changing<T>(id: string, change: () => Promise<T>): Promise<T> {
    const before = await registry.get(id);
    const result = await change();
    if (before) metadataCache.invalidate(cacheKey(before));
    return result;
  }

  private backend(req: cds.Request) {
    return new ODataBackend((req.user as any).authInfo?.token?.jwt);
  }

  private async translateErrors(req: cds.Request, action: () => Promise<unknown>) {
    try { return await action(); } catch (error) {
      if (error instanceof RegistryError) return req.reject(error.status, error.message);
      if (error instanceof ODataError) return req.reject(502, error.message);
      throw error;
    }
  }

  private async readServices(req: cds.Request, id: string | undefined) {
    const select = req.query.SELECT;
    if (!select) return req.reject(400, 'Expected a registry read query');
    if ((!id && select.where) || select.search || select.groupBy || select.having ||
      select.orderBy?.some(order => order.ref?.length !== 1 || !SORTABLE.has(String(order.ref[0])))) {
      return req.reject(400, 'The registry API supports key lookup, pagination and ordering by name or ID');
    }
    const rows = [...await registry.services()];
    rows.sort((a, b) => {
      for (const order of select.orderBy ?? []) {
        const key = order.ref?.[0] === 'ID' ? 'ID' : 'name';
        const difference = a[key].localeCompare(b[key]);
        if (difference) return order.sort === 'desc' ? -difference : difference;
      }
      return 0;
    });
    if (id) return rows.find(row => row.ID === id) ?? req.reject(404, 'Service not found');
    if (select.columns?.some(column => column.func === 'count')) return [{ $count: rows.length }];
    const offset = select.limit?.offset?.val ?? 0;
    return Object.assign(rows.slice(offset, offset + (select.limit?.rows?.val ?? rows.length)), { $count: rows.length });
  }
}
