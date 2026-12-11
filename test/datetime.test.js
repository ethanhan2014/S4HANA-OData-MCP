import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addReadableDates, readableDate, readableTime } from '../srv/lib/datetime.js';
import { parseMetadata } from '../srv/lib/metadata.js';
import { metadataV2 } from './fixtures/metadata.js';

test('V2 /Date()/ ticks are UTC milliseconds; the offset suffix does not shift them', () => {
  assert.equal(readableDate('/Date(1700000000000)/'), '2023-11-14T22:13:20Z');
  assert.equal(readableDate('/Date(1700000000000+0060)/'), '2023-11-14T22:13:20Z');
  assert.equal(readableDate('/Date(1700000000123)/'), '2023-11-14T22:13:20.123Z');
  assert.equal(readableDate('/Date(-86400000)/'), '1969-12-31T00:00:00Z');
  assert.equal(readableDate('2023-11-14'), undefined);
});

test('V2 Edm.Time durations become HH:mm:ss', () => {
  assert.equal(readableTime('PT10H30M00S'), '10:30:00');
  assert.equal(readableTime('PT9H5M7.25S'), '09:05:07');
  assert.equal(readableTime('PT0S'), '00:00:00');
  assert.equal(readableTime('PT'), undefined);
  assert.equal(readableTime('10:30'), undefined);
});

test('readable_<field> is added next to typed date fields, inside expanded rows too, and raw values are kept', () => {
  const model = parseMetadata(metadataV2, 'v2');
  const [row] = addReadableDates([{
    SalesOrder: '1', Notes: '/Date(0)/', CreationDate: '/Date(1700000000000)/', CreationTime: 'PT10H30M00S', LastChangeDateTime: null,
    to_Item: { results: [{ SalesOrder: '1', SalesOrderItem: '10', RequestedDeliveryDate: '/Date(1700006400000)/' }] }
  }], model.entitySets.get('A_SalesOrder'), model);
  assert.deepEqual(Object.keys(row), ['SalesOrder', 'Notes', 'CreationDate', 'readable_CreationDate', 'CreationTime', 'readable_CreationTime', 'LastChangeDateTime', 'to_Item']);
  assert.equal(row.CreationDate, '/Date(1700000000000)/');
  assert.equal(row.readable_CreationDate, '2023-11-14T22:13:20Z');
  assert.equal(row.readable_CreationTime, '10:30:00');
  assert.equal(row.to_Item.results[0].readable_RequestedDeliveryDate, '2023-11-15T00:00:00Z');
  assert.ok(!('readable_Notes' in row), 'string fields that look like dates are not converted');
});
