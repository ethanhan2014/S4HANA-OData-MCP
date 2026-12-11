import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DestinationServiceStore, MemoryStore, ServiceRegistry, toDestination, fromDestination } from '../srv/lib/registry.js';

const backend = { Name: 'S4_PP', Type: 'HTTP', 'mcp.backend': 'true', Authentication: 'PrincipalPropagation', ProxyType: 'OnPremise' };
const definition = { ID: 'sales-orders', name: 'Sales orders', destination: 'S4_PP', servicePath: '/sap/opu/odata/sap/API_SALES_ORDER_SRV', odataVersion: 'v2', description: 'Orders', tags: ['sales', 'orders'] };
const fresh = (...extra) => new ServiceRegistry(new MemoryStore(new Map([[backend.Name, backend], ...extra.map(item => [item.Name, item])])));

test('services round-trip through destination properties', () => {
  const destination = toDestination({ ...definition, maxPageSize: 50 });
  assert.equal(destination.Name, 'MCP_SVC_sales-orders');
  assert.equal(destination['mcp.kind'], 'service');
  assert.equal(destination['mcp.tags'], 'sales,orders');
  assert.deepEqual(fromDestination(destination), { ...definition, maxPageSize: 50 });
});

test('CRUD validates input and backends, and writes are visible immediately', async () => {
  const registry = fresh();
  assert.deepEqual(await registry.backends(), [{ name: 'S4_PP', authentication: 'PrincipalPropagation', proxyType: 'OnPremise' }]);
  await registry.create(definition);
  await assert.rejects(registry.create(definition), /already exists/);
  await assert.rejects(registry.create({ ...definition, ID: 'x', destination: 'UNKNOWN' }), /Unknown backend/);
  await assert.rejects(registry.create({ ...definition, ID: 'y', servicePath: '/sap/../admin' }), error => error.status === 400);
  assert.equal((await registry.update('sales-orders', { description: 'Changed' })).description, 'Changed');
  await assert.rejects(registry.update('sales-orders', { ID: 'other' }), /cannot be changed/);
  assert.equal((await registry.get('sales-orders')).description, 'Changed');
  await registry.remove('sales-orders');
  assert.deepEqual(await registry.services(), []);
  await assert.rejects(registry.remove('sales-orders'), /not found/);
});

test('one bad entry is skipped and reported instead of disabling the registry', async () => {
  const registry = fresh(toDestination(definition),
    { ...toDestination({ ...definition, ID: 'broken' }), 'mcp.servicePath': '//attacker' },
    toDestination({ ...definition, ID: 'orphan', destination: 'GONE' }),
    { Name: 'UNRELATED', Type: 'HTTP' });
  assert.deepEqual((await registry.services()).map(service => service.ID), ['sales-orders']);
  assert.deepEqual((await registry.skipped()).map(entry => entry.name), ['MCP_SVC_broken', 'MCP_SVC_orphan']);
});

test('the service list is cached until a write or an explicit cache clear', async () => {
  const store = new MemoryStore(new Map([[backend.Name, backend]]));
  const registry = new ServiceRegistry(store);
  await registry.services();
  await store.create(toDestination(definition));
  assert.equal((await registry.services()).length, 0, 'out-of-band edits are not picked up by themselves');
  registry.clearCache();
  assert.equal((await registry.services()).length, 1);
  await store.remove('MCP_SVC_sales-orders');
  await registry.create({ ...definition, ID: 'other' });
  assert.deepEqual((await registry.services()).map(service => service.ID), ['other'], 'writes reload the list');
});

test('Destination service store calls the subaccount destination REST API', async () => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, url: req.url, body: body && JSON.parse(body) });
    if (req.method === 'GET') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify([backend])); return; }
    res.writeHead(req.method === 'POST' && calls.filter(call => call.method === 'POST').length > 1 ? 409 : 201).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const uri = `http://127.0.0.1:${server.address().port}`;
  const previous = process.env.VCAP_SERVICES;
  process.env.VCAP_SERVICES = JSON.stringify({ destination: [{ name: 'dest', label: 'destination', credentials: { uri, url: uri, clientid: 'c', clientsecret: 's' } }] });
  const store = new DestinationServiceStore(fetch, async () => 'token');
  try {
    assert.deepEqual(await store.list(), [backend]);
    await store.create(toDestination(definition));
    await assert.rejects(store.create(toDestination(definition)), /already exists/);
    await store.remove('MCP_SVC_sales-orders');
    assert.deepEqual(calls.map(call => `${call.method} ${call.url}`), [
      'GET /destination-configuration/v1/subaccountDestinations',
      'POST /destination-configuration/v1/subaccountDestinations',
      'POST /destination-configuration/v1/subaccountDestinations',
      'DELETE /destination-configuration/v1/subaccountDestinations/MCP_SVC_sales-orders'
    ]);
    assert.equal(calls[1].body['mcp.servicePath'], definition.servicePath);
  } finally {
    if (previous === undefined) delete process.env.VCAP_SERVICES; else process.env.VCAP_SERVICES = previous;
    await new Promise(resolve => server.close(resolve));
  }
});
