import { serviceSchema } from './config.js';
import type { ODataBackend } from './odata.js';

export type CatalogEntry = { title: string; technicalName: string; servicePath: string; odataVersion: 'v2' | 'v4' };
type RawEntry = Omit<CatalogEntry, 'servicePath'> & { servicePath?: string };

const MAX_CATALOG_ENTRIES = 5000;
const V2_CATALOG = `/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/ServiceCollection?$format=json&$top=${MAX_CATALOG_ENTRIES}&$select=Title,TechnicalServiceName,ServiceUrl,Description`;
const V4_CATALOG = '/sap/opu/odata4/iwfnd/config/default/iwfnd/catalog/0002/ServiceGroups?$expand=DefaultSystem($expand=Services)';

const pathOf = (url: unknown): string | undefined => {
  if (typeof url !== 'string' || !url) return undefined;
  const parsed = serviceSchema.shape.servicePath.safeParse(new URL(url, 'http://catalog.invalid').pathname);
  return parsed.success ? parsed.data : undefined;
};

function v2Entries(body: any): RawEntry[] {
  return (body?.d?.results ?? []).map((service: any) => ({
    title: String(service.Title || service.Description || service.TechnicalServiceName || ''),
    technicalName: String(service.TechnicalServiceName ?? ''),
    servicePath: pathOf(service.ServiceUrl), odataVersion: 'v2' as const
  }));
}

function v4Entries(body: any): RawEntry[] {
  return (body?.value ?? []).flatMap((group: any) => (group?.DefaultSystem?.Services ?? []).map((service: any) => ({
    title: String(service.Description || service.ServiceId || ''),
    technicalName: `${service.ServiceId ?? ''}${service.ServiceVersion ? ` (${service.ServiceVersion})` : ''}`,
    servicePath: pathOf(service.ServiceUrl), odataVersion: 'v4' as const
  })));
}

/** Lists services activated in the backend Gateway, using the admin's own principal-propagated identity. */
export async function gatewayCatalog(backend: ODataBackend, destinationName: string, version: 'v2' | 'v4'): Promise<CatalogEntry[]> {
  const destination = await backend.resolveDestination(destinationName);
  const body = await backend.get(destination, version === 'v2' ? V2_CATALOG : V4_CATALOG);
  const entries = (version === 'v2' ? v2Entries(body) : v4Entries(body))
    .filter((entry): entry is CatalogEntry => entry.servicePath !== undefined);
  const unique = new Map(entries.map(entry => [entry.servicePath, entry]));
  return [...unique.values()].sort((a, b) => a.title.localeCompare(b.title)).slice(0, MAX_CATALOG_ENTRIES);
}
