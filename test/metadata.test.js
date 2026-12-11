import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MetadataCache, parseMetadata } from '../srv/lib/metadata.js';
import { metadataV2, metadataV4 } from './fixtures/metadata.js';

test('V2 metadata yields keys, typed labelled properties, capabilities and navigation targets', () => {
  const model = parseMetadata(metadataV2, 'v2');
  assert.deepEqual([...model.entitySets.keys()], ['A_SalesOrder', 'A_SalesOrderItem']);
  const order = model.entitySets.get('A_SalesOrder');
  assert.equal(order.label, 'Sales Order');
  assert.deepEqual(order.keys, ['SalesOrder']);
  assert.deepEqual(order.properties[0], { name: 'SalesOrder', type: 'Edm.String', label: 'Sales Order', nullable: false, maxLength: 10, filterable: true, sortable: true });
  assert.equal(order.properties.find(p => p.name === 'TotalNetAmount').filterable, false);
  assert.equal(order.properties.find(p => p.name === 'Notes').sortable, false);
  assert.deepEqual(order.navigations, [{ name: 'to_Item', many: true, target: 'A_SalesOrderItem' }]);
  assert.deepEqual(model.entitySets.get('A_SalesOrderItem').keys, ['SalesOrder', 'SalesOrderItem']);
});

test('V4 metadata resolves aliases, base types, bindings and external annotations', () => {
  const orders = parseMetadata(metadataV4, 'v4').entitySets.get('Orders');
  assert.deepEqual(orders.keys, ['ID']);
  assert.deepEqual(orders.properties.map(p => p.name), ['ID', 'CreatedAt', 'Secret']);
  assert.equal(orders.properties.find(p => p.name === 'CreatedAt').label, 'Created At');
  assert.equal(orders.properties.find(p => p.name === 'Secret').filterable, false);
  assert.deepEqual(orders.navigations, [{ name: '_Items', many: true, target: 'Items' }]);
});

test('function imports are not entity sets, and unsafe or non-OData documents are rejected', () => {
  assert.ok(!parseMetadata(metadataV2, 'v2').entitySets.has('DangerousGet'));
  assert.throws(() => parseMetadata('<html>Login</html>', 'v2'), /invalid OData metadata/);
  assert.throws(() => parseMetadata('<!DOCTYPE x [<!ENTITY y SYSTEM "file:///etc/passwd">]><x>&y;</x>', 'v2'), /invalid OData metadata/);
});

test('metadata cache keeps entries until invalidated or cleared, and forgets failures', async () => {
  let loads = 0;
  const cache = new MetadataCache();
  const load = async () => { loads++; return parseMetadata(metadataV2, 'v2'); };
  await Promise.all([cache.get('a', load), cache.get('a', load)]);
  await cache.get('a', load);
  assert.equal(loads, 1, 'no time-based expiry');
  await assert.rejects(cache.get('b', async () => { throw new Error('down'); }));
  await cache.get('b', load);
  assert.equal(loads, 2);
  cache.invalidate('a');
  await cache.get('a', load);
  assert.equal(loads, 3);
  cache.clear();
  assert.equal(cache.size(), 0);
});
