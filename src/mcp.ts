import cds from '@sap/cds';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { identifier, limits, pageLimit, serviceId, type AllowedService } from './config.js';
import { metadataCache, type EntitySetModel } from './metadata.js';
import { ODataBackend, ODataError, readSchema } from './odata.js';
import { registry, RegistryError } from './registry.js';

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const MAX_AUDIT_VALUE = 512;
const audit = cds.log('audit');

const DATE_LITERALS = {
  v2: "V2 date filters: Edm.DateTime → datetime'2024-01-31T00:00:00', Edm.DateTimeOffset → datetimeoffset'2024-01-31T00:00:00Z', Edm.Time → time'PT10H30M00S'. Responses keep the raw /Date(ms)/ value and add readable_<field> in ISO 8601 UTC.",
  v4: 'V4 date filters use bare literals: Edm.Date → 2024-01-31, Edm.DateTimeOffset → 2024-01-31T00:00:00Z, Edm.TimeOfDay → 10:30:00.'
};

function auditFields(input: Record<string, unknown>) {
  const fields: Record<string, unknown> = {};
  for (const name of ['service_id', 'entity_set', 'key', 'select', 'expand', 'filter', 'search', 'order_by', 'page_size', 'skip', 'next_link']) {
    if (input[name] !== undefined) fields[name] = JSON.stringify(input[name]).slice(0, MAX_AUDIT_VALUE);
  }
  return fields;
}

function describe(entitySet: EntitySetModel, service: AllowedService) {
  return {
    service_id: service.ID, entity_set: entitySet.name, label: entitySet.label, entity_type: entitySet.entityType,
    keys: entitySet.keys, properties: entitySet.properties, navigations: entitySet.navigations,
    max_page_size: pageLimit(service), date_literals: DATE_LITERALS[service.odataVersion]
  };
}

export function createMcpServer(jwt?: string, user = 'anonymous') {
  const server = new McpServer({ name: 'odata-mcp-template', version: '2.0.0' });
  const backend = new ODataBackend(jwt);
  const result = async (tool: string, input: Record<string, unknown>, action: () => Promise<Record<string, unknown>>) => {
    const started = Date.now();
    try {
      const data = await action();
      audit.info(JSON.stringify({ tool, user, status: 'ok', duration_ms: Date.now() - started, ...auditFields(input) }));
      return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      const known = error instanceof ODataError || error instanceof RegistryError;
      audit.info(JSON.stringify({ tool, user, status: 'error', duration_ms: Date.now() - started, error: known ? (error as Error).message.slice(0, MAX_AUDIT_VALUE) : 'internal', ...auditFields(input) }));
      if (!known) cds.log('odata-mcp').error(`${tool} failed`, error);
      return { isError: true, content: [{ type: 'text' as const, text: known ? (error as Error).message : 'Tool failed; check the server configuration and logs' }] };
    }
  };
  const service = async (id: string) => {
    const row = await registry.get(id);
    if (!row) throw new ODataError('Service is not registered; call list_services');
    return row;
  };

  server.registerTool('health_check', {
    description: 'Check the MCP server configuration: registry storage, registered services, skipped registry entries, SAP systems and limits. Does not call SAP.',
    inputSchema: z.object({}).strict(), annotations
  }, input => result('health_check', input, async () => {
    const snapshot = await registry.snapshot();
    const { maxPageSize, maxResponseBytes } = limits();
    return {
      status: 'UP', registry_storage: registry.storeKind(), available_services: snapshot.services.length,
      skipped_entries: snapshot.skipped, systems: snapshot.backends.map(item => item.name),
      max_page_size: maxPageSize, max_response_bytes: maxResponseBytes, cached_metadata: metadataCache.size(), backend_connectivity: 'not_checked'
    };
  }));

  server.registerTool('list_services', {
    description: 'Step 1 of discovery. Lists the SAP OData services an administrator has enabled, with a description and tags explaining what each is for. Pick a service_id, then call list_entity_sets.',
    inputSchema: z.object({}).strict(), annotations
  }, input => result('list_services', input, async () => ({
    services: (await registry.services()).map(item => ({
      service_id: item.ID, name: item.name, description: item.description, tags: item.tags, odata_version: item.odataVersion, system: item.destination
    }))
  })));

  server.registerTool('list_entity_sets', {
    description: 'Step 2 of discovery. Lists the entity sets (tables) of a service with their labels and key fields. Then call describe_entity_set for the fields of the one you need.',
    inputSchema: z.object({ service_id: serviceId }).strict(), annotations
  }, input => result('list_entity_sets', input, async () => {
    const selected = await service(input.service_id);
    const model = await backend.model(selected);
    return {
      service_id: selected.ID, odata_version: selected.odataVersion,
      entity_sets: [...model.entitySets.values()].map(set => ({ name: set.name, label: set.label, keys: set.keys }))
    };
  }));

  server.registerTool('describe_entity_set', {
    description: 'Step 3 of discovery. Describes one entity set: keys, properties (type, label, filterable, sortable), navigation properties usable in expand, the page-size limit and the date literal syntax for filters.',
    inputSchema: z.object({ service_id: serviceId, entity_set: identifier }).strict(), annotations
  }, input => result('describe_entity_set', input, async () => {
    const selected = await service(input.service_id);
    return describe((await backend.entitySet(selected, input.entity_set)).entitySet, selected);
  }));

  server.registerTool('read_data', {
    description: 'Read data with the signed-in user\'s SAP authorizations. Either read one record with key (a value, or an object for composite keys), or read a collection with filter, search, order_by, skip, page_size and include_count. select limits fields — always use it for wide entities; expand includes one level of navigation properties. Continue paging with next_link plus service_id and entity_set only. V2 date/time fields also come back as readable_<field> (ISO 8601 UTC).',
    inputSchema: readSchema, annotations
  }, input => result('read_data', input, async () => backend.read(await service(input.service_id), input)));
  return server;
}
