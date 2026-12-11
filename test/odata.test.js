import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { serviceSchema, limits, pageLimit } from '../srv/lib/config.js';
import { backendMessage, continuationUrl, dataPage, keyPredicate, ODataBackend, readSchema, singleEntity } from '../srv/lib/odata.js';
import { parseMetadata } from '../srv/lib/metadata.js';
import { metadataV2, metadataV4 } from './fixtures/metadata.js';

const path = '/sap/opu/odata/sap/TEST_SRV';
const base = 'http://sap-virtual:8000';
const service = { ID: 'test', name: 'Test', destination: 'S4', servicePath: path, odataVersion: 'v2', description: '', tags: [] };
afterEach(() => { delete process.env.MAX_PAGE_SIZE; delete process.env.MAX_RESPONSE_BYTES; });

test('page and response limits default to 1000 rows / 20 MiB, are configurable, and services may only lower them', () => {
  assert.deepEqual(limits(), { maxPageSize: 1000, maxResponseBytes: 20 * 1024 * 1024 });
  process.env.MAX_PAGE_SIZE = '250';
  assert.equal(pageLimit(service), 250);
  assert.equal(pageLimit({ ...service, maxPageSize: 50 }), 50);
  assert.equal(pageLimit({ ...service, maxPageSize: 5000 }), 250);
  process.env.MAX_PAGE_SIZE = '0';
  assert.throws(() => limits(), /positive integer/);
});

test('continuations from an internal Gateway host are rebuilt on the destination path and capped', () => {
  const next = continuationUrl(`http://internal-gw:44300${path}/Orders?$skiptoken=A%2BB%2F%3D&$top=9000&$expand=to_Item`, base, path, 'Orders', 1000);
  const url = new URL(next, base);
  assert.equal(next.startsWith(`${path}/Orders?`), true);
  assert.equal(url.searchParams.get('$skiptoken'), 'A+B/=');
  assert.equal(url.searchParams.get('$top'), '1000');
  assert.equal(url.searchParams.get('$expand'), 'to_Item');
  assert.equal(new URL(continuationUrl('Orders?$top=5', base, path, 'Orders', 1000), base).searchParams.get('$top'), '5');
});

test('continuations reject other paths, deep expansions, unknown or duplicate parameters and credentials', () => {
  for (const link of [
    `${path}/Other`, `${path}/Orders/$value`, '/Orders', `${path}/Orders?$expand=to_Item/to_Product`,
    `${path}/Orders?$top=1&$top=1000`, `${path}/Orders?$top=-1`, `${path}/Orders?$top=0`, `${path}/Orders?$batch=1`,
    `${path}/Orders#fragment`, `http://user:pass@sap-virtual:8000${path}/Orders`
  ]) assert.throws(() => continuationUrl(link, base, path, 'Orders', 1000), undefined, link);
});

test('V2/V4 collection and single-entity envelopes', () => {
  assert.deepEqual(dataPage({ d: { results: [{ ID: '1' }], __count: '9007199254740993', __next: 'Orders?$skiptoken=2' } }, 'v2', 100),
    { rows: [{ ID: '1' }], count: '9007199254740993', next: 'Orders?$skiptoken=2' });
  assert.deepEqual(dataPage({ value: [], '@odata.count': 0 }, 'v4', 100), { rows: [], count: '0', next: undefined });
  assert.throws(() => dataPage({ value: Array.from({ length: 101 }, () => ({})) }, 'v4', 100), /exceeded/);
  assert.throws(() => dataPage({ d: { ID: '1' } }, 'v2', 100), /collection/);
  assert.deepEqual(singleEntity({ d: { ID: '1' } }, 'v2'), { ID: '1' });
  assert.throws(() => singleEntity({ value: [] }, 'v4'), /single/);
});

test('key predicates use metadata types and OData version literal rules', () => {
  const v2 = parseMetadata(metadataV2, 'v2');
  assert.equal(keyPredicate("10'1", v2.entitySets.get('A_SalesOrder'), 'v2'), "('10''1')");
  assert.equal(keyPredicate({ SalesOrderItem: '10', SalesOrder: '1' }, v2.entitySets.get('A_SalesOrderItem'), 'v2'), "(SalesOrder='1',SalesOrderItem='10')");
  assert.throws(() => keyPredicate('1', v2.entitySets.get('A_SalesOrderItem'), 'v2'), /composite key/);
  assert.throws(() => keyPredicate({ SalesOrder: '1' }, v2.entitySets.get('A_SalesOrderItem'), 'v2'), /exactly/);
  const v4 = parseMetadata(metadataV4, 'v4');
  assert.equal(keyPredicate('0a1b2c3d-0000-1111-2222-333344445555', v4.entitySets.get('Orders'), 'v4'), '(0a1b2c3d-0000-1111-2222-333344445555)');
  assert.equal(keyPredicate(7, v4.entitySets.get('Items'), 'v4'), '(7)');
  assert.throws(() => keyPredicate('7) or (1', v4.entitySets.get('Items'), 'v4'), /not a valid Edm.Int32/);
});

test('SAP error messages are extracted, sanitized and truncated', () => {
  assert.equal(backendMessage({ error: { code: 'X', message: { lang: 'en', value: "Property 'Foo' not found" }, innererror: { errordetails: [{ message: 'see https://internal-gw:44300/sap/x' }] } } }),
    "Property 'Foo' not found | see [url]");
  assert.equal(backendMessage(JSON.stringify({ error: { message: 'V4 failure', details: [{ message: 'detail' }] } })), 'V4 failure | detail');
  assert.equal(backendMessage('<error><code>1</code><message xml:lang="en">XML failure</message></error>'), 'XML failure');
  assert.equal(backendMessage('sensitive plain text'), undefined);
  assert.equal(backendMessage({ error: { message: 'x'.repeat(5000) } }).length, 1000);
});

test('query and registry boundaries reject invalid values', () => {
  for (const page_size of [0, -1, 1.5]) assert.equal(readSchema.safeParse({ service_id: 'test', entity_set: 'Orders', page_size }).success, false);
  assert.equal(readSchema.safeParse({ service_id: 'test', entity_set: 'DangerousGet()' }).success, false);
  assert.equal(readSchema.safeParse({ service_id: 'test', entity_set: 'Orders', next_link: 'x', filter: 'ID eq 1' }).success, false);
  assert.equal(readSchema.safeParse({ service_id: 'test', entity_set: 'Orders', key: '1', filter: 'ID eq 1' }).success, false);
  assert.equal(readSchema.safeParse({ service_id: 'test', entity_set: 'Orders', key: '1', select: ['ID'], expand: ['to_Item'] }).success, true);
  assert.equal(readSchema.safeParse({ service_id: 'test', entity_set: 'Orders', expand: ['to_Item/to_Product'] }).success, false);
  for (const servicePath of ['https://attacker.test', '//attacker.test', '/sap/../admin', '/sap/%2e%2e/admin', '/sap/service?x=1', '/sap\\admin']) {
    assert.equal(serviceSchema.safeParse({ ...service, servicePath }).success, false);
  }
  assert.equal(serviceSchema.parse({ ...service, servicePath: `${path}/` }).servicePath, path);
  assert.equal(serviceSchema.safeParse({ ...service, tags: ['a,b'] }).success, false);
});

test('backend refuses principal propagation without an end-user JWT', async () => {
  await assert.rejects(new ODataBackend().resolve(service), /end-user XSUAA token/);
});

test('HTTP adapter issues GET only, refuses redirects, passes OData errors and redacts other bodies', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, accept: req.headers.accept });
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/must-not-follow' }).end(); return; }
    if (req.url === '/forbidden') { res.writeHead(403).end('sensitive backend error details'); return; }
    if (req.url === '/bad') { res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: { value: "Property 'Foo' not found" } } })); return; }
    if (req.url === '/big') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ value: 'x'.repeat(2000) })); return; }
    if (req.url === '/metadata') { res.setHeader('Content-Type', 'application/xml'); res.end(metadataV2); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ value: [{ ID: '1' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const destination = { url: `http://127.0.0.1:${server.address().port}`, authentication: 'NoAuthentication' };
  try {
    const backend = new ODataBackend();
    assert.deepEqual(await backend.get(destination, '/Orders?%24top=100'), { value: [{ ID: '1' }] });
    assert.equal(await backend.get(destination, '/metadata', true), metadataV2);
    await assert.rejects(backend.get(destination, '/redirect'), /^Error: Backend GET failed \(HTTP 302\)$/);
    await assert.rejects(backend.get(destination, '/forbidden'), /^Error: Backend GET failed \(HTTP 403\)$/);
    await assert.rejects(backend.get(destination, '/bad'), /HTTP 400\): Property 'Foo' not found$/);
    process.env.MAX_RESPONSE_BYTES = '1000';
    await assert.rejects(backend.get(destination, '/big'), /exceeded 1000 bytes; use select/);
    assert.ok(calls.every(call => call.method === 'GET'));
    assert.equal(calls[1].accept, 'application/xml');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
