import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ODataBackend } from '../srv/lib/odata.js';
import { metadataV2 } from './fixtures/metadata.js';

process.env.CDS_ENV = 'test';
process.env.DEV_BACKENDS = 'S4';
const { default: cds } = await import('@sap/cds');
await import('../server.js');
const { registry } = await import('../srv/lib/registry.js');

const path = '/sap/opu/odata/sap/API_SALES_ORDER_SRV';
const definition = { ID: 'orders', name: 'Sales orders', destination: 'S4', servicePath: path, odataVersion: 'v2', description: 'Sales order headers and items', tags: ['sales'] };
const basic = user => `Basic ${Buffer.from(`${user}:${user}`).toString('base64')}`;
let server, client, base;
const calls = [];
const order = { SalesOrder: '1', CreationDate: '/Date(1700000000000)/', to_Item: { results: [{ SalesOrder: '1', SalesOrderItem: '10', RequestedDeliveryDate: '/Date(1700006400000)/' }] } };

async function http(path, user = 'admin', options = {}) {
  return fetch(`${base}${path}`, { ...options, headers: { Authorization: basic(user), 'Content-Type': 'application/json', ...options.headers } });
}
const call = (name, args = {}) => client.callTool({ name, arguments: args });

before(async () => {
  mock.method(ODataBackend.prototype, 'resolveDestination', async () => ({ url: 'http://sap-virtual:8000', authentication: 'PrincipalPropagation', proxyType: 'OnPremise' }));
  mock.method(ODataBackend.prototype, 'get', async (_destination, url, isMetadata) => {
    calls.push(url);
    if (isMetadata) return metadataV2;
    if (url.startsWith('/sap/opu/odata/IWFND/CATALOGSERVICE')) {
      return { d: { results: [{ Title: 'Sales Order (A2X)', TechnicalServiceName: 'API_SALES_ORDER_SRV', ServiceUrl: `http://internal-gw:44300${path}` }] } };
    }
    const target = new URL(url, 'http://sap-virtual:8000');
    if (target.pathname.endsWith("A_SalesOrder('1')")) return { d: order };
    const page = target.searchParams.has('$skiptoken') ? { results: [{ ...order, SalesOrder: '2' }] }
      : { results: [order], __count: '2', __next: `http://internal-gw:44300${path}/A_SalesOrder?$skiptoken=opaque&$top=5000` };
    return { d: page };
  });
  server = await cds.server({ service: 'all', port: 0 });
  if (!server.listening) await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  client = new Client({ name: 'template-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: basic('reader') } } }));
});

after(async () => {
  if (client) await client.close();
  if (server) await new Promise(resolve => server.close(resolve));
  mock.restoreAll();
});

test('exposes five read-only discovery and query tools', async () => {
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ['describe_entity_set', 'health_check', 'list_entity_sets', 'list_services', 'read_data']);
  assert.ok(listed.tools.every(tool => tool.annotations.readOnlyHint));
  const health = await call('health_check');
  assert.equal(health.structuredContent.registry_storage, 'memory');
  assert.equal(health.structuredContent.max_page_size, 1000);
  assert.deepEqual(health.structuredContent.systems, ['S4']);
});

test('MCP requires a user role and rejects anonymous, unprivileged and technical users', async () => {
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST' })).status, 401);
  for (const user of ['outsider', 'robot']) assert.equal((await http('/mcp', user, { method: 'POST' })).status, 403);
  assert.equal((await http('/mcp', 'reader', { method: 'POST', headers: { Origin: 'https://attacker.test' } })).status, 403);
  assert.equal((await http('/mcp', 'reader')).status, 405);
});

test('admin page and registry API are protected; the catalog lists activated services', async () => {
  assert.equal((await http('/whitelist/', 'reader')).status, 403);
  const page = await http('/whitelist/');
  assert.match(page.headers.get('Content-Security-Policy'), /script-src 'self'/);
  assert.match(await page.text(), /Service registry/);
  assert.equal((await http('/odata/v4/whitelist-config/Services', 'reader', { method: 'POST', body: JSON.stringify(definition) })).status, 403);
  assert.deepEqual((await (await http('/odata/v4/whitelist-config/backends()')).json()).value.map(item => item.name), ['S4']);
  const catalog = await (await http("/odata/v4/whitelist-config/catalog(destination='S4',odataVersion='v2')")).json();
  assert.deepEqual(catalog.value, [{ title: 'Sales Order (A2X)', technicalName: 'API_SALES_ORDER_SRV', servicePath: path, odataVersion: 'v2' }]);
  for (const change of [{ destination: 'unknown' }, { servicePath: '//attacker.test' }, { odataVersion: 'v5' }]) {
    assert.equal((await http('/odata/v4/whitelist-config/Services', 'admin', { method: 'POST', body: JSON.stringify({ ...definition, ...change }) })).status, 400);
  }
  const created = await http('/odata/v4/whitelist-config/Services', 'admin', { method: 'POST', body: JSON.stringify(definition) });
  assert.equal(created.status, 201, await created.text());
  assert.equal((await http('/odata/v4/whitelist-config/Services', 'admin', { method: 'POST', body: JSON.stringify(definition) })).status, 409);
  assert.equal(await (await http('/odata/v4/whitelist-config/Services/$count')).text(), '1');
});

test('layered discovery: services → entity sets → entity description', async () => {
  const services = (await call('list_services')).structuredContent.services;
  assert.deepEqual(services, [{ service_id: 'orders', name: 'Sales orders', description: 'Sales order headers and items', tags: ['sales'], odata_version: 'v2', system: 'S4' }]);
  const sets = (await call('list_entity_sets', { service_id: 'orders' })).structuredContent.entity_sets;
  assert.deepEqual(sets.map(set => set.name), ['A_SalesOrder', 'A_SalesOrderItem']);
  const described = (await call('describe_entity_set', { service_id: 'orders', entity_set: 'A_SalesOrder' })).structuredContent;
  assert.deepEqual(described.keys, ['SalesOrder']);
  assert.equal(described.navigations[0].name, 'to_Item');
  assert.match(described.date_literals, /datetime'/);
  assert.equal(calls.filter(url => url.endsWith('$metadata')).length, 1, 'metadata is fetched once and cached');
});

test('collection reads add readable dates, page with internal-host links and pass the user query', async () => {
  const first = (await call('read_data', { service_id: 'orders', entity_set: 'A_SalesOrder', filter: "SalesOrder eq '1&2'", select: ['SalesOrder', 'CreationDate', 'to_Item'], expand: ['to_Item'], include_count: true })).structuredContent;
  const sent = new URL(calls.at(-1), 'http://sap-virtual:8000').searchParams;
  assert.equal(sent.get('$filter'), "SalesOrder eq '1&2'");
  assert.equal(sent.get('$expand'), 'to_Item');
  assert.equal(sent.get('$top'), '1000');
  assert.equal(first.total_count, '2');
  assert.equal(first.rows[0].readable_CreationDate, '2023-11-14T22:13:20Z');
  assert.equal(first.rows[0].to_Item.results[0].readable_RequestedDeliveryDate, '2023-11-15T00:00:00Z');
  assert.match(first.next_link, /^\/sap\/opu\/odata\/sap\/API_SALES_ORDER_SRV\/A_SalesOrder\?/);
  const second = (await call('read_data', { service_id: 'orders', entity_set: 'A_SalesOrder', next_link: first.next_link })).structuredContent;
  assert.equal(new URL(calls.at(-1), 'http://sap-virtual:8000').searchParams.get('$top'), '1000');
  assert.equal(second.rows[0].SalesOrder, '2');
  assert.equal(second.next_link, null);
});

test('key reads, field validation, page limits and forged links', async () => {
  const single = (await call('read_data', { service_id: 'orders', entity_set: 'A_SalesOrder', key: '1', expand: ['to_Item'] })).structuredContent;
  assert.equal(single.row.readable_CreationDate, '2023-11-14T22:13:20Z');
  assert.match(calls.at(-1), /A_SalesOrder\('1'\)\?/);
  const initial = calls.length;
  for (const [args, pattern] of [
    [{ select: ['Nope'] }, /Unknown select fields: Nope/],
    [{ expand: ['to_Nothing'] }, /Unknown navigation/],
    [{ page_size: 1001 }, /cannot exceed 1000/],
    [{ next_link: 'https://attacker.test/Orders' }, /stay within/],
    [{ entity_set: 'DangerousGet' }, /not declared/]
  ]) {
    const result = await call('read_data', { service_id: 'orders', entity_set: 'A_SalesOrder', ...args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, pattern);
  }
  assert.equal(calls.length, initial, 'invalid requests never reach SAP');
});

test('config edits, clear cache and removal take effect without a restart', async () => {
  const loadsBeforeEdit = calls.filter(url => url.endsWith('$metadata')).length;
  const updated = await http("/odata/v4/whitelist-config/Services('orders')", 'admin', { method: 'PATCH', body: JSON.stringify({ maxPageSize: 50 }) });
  assert.equal(updated.status, 200, await updated.text());
  await call('list_entity_sets', { service_id: 'orders' });
  assert.equal(calls.filter(url => url.endsWith('$metadata')).length, loadsBeforeEdit + 1, 'a config change drops the service metadata');
  await call('read_data', { service_id: 'orders', entity_set: 'A_SalesOrder' });
  assert.equal(new URL(calls.at(-1), 'http://sap-virtual:8000').searchParams.get('$top'), '50');
  const refreshed = await http('/odata/v4/whitelist-config/refreshMetadata', 'admin', { method: 'POST', body: JSON.stringify({ ID: 'orders' }) });
  assert.equal((await refreshed.json()).value, 2);
  const metadataLoads = () => calls.filter(url => url.endsWith('$metadata')).length;
  const loadsBefore = metadataLoads();
  await call('list_entity_sets', { service_id: 'orders' });
  assert.equal(metadataLoads(), loadsBefore, 'metadata stays cached');
  assert.equal((await http('/odata/v4/whitelist-config/clearCache', 'reader', { method: 'POST', body: '{}' })).status, 403);
  const cleared = await http('/odata/v4/whitelist-config/clearCache', 'admin', { method: 'POST', body: '{}' });
  assert.equal((await cleared.json()).value, 1);
  await call('list_entity_sets', { service_id: 'orders' });
  assert.equal(metadataLoads(), loadsBefore + 1, 'clear cache forces a reload');
  assert.equal((await http("/odata/v4/whitelist-config/Services('orders')", 'admin', { method: 'DELETE' })).status, 204);
  const blocked = await call('read_data', { service_id: 'orders', entity_set: 'A_SalesOrder' });
  assert.match(blocked.content[0].text, /not registered/);
  assert.equal((await registry.services()).length, 0);
});
