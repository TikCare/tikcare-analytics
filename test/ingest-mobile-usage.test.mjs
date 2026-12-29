import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createFixture, event, request } from './support/ingest-mobile-fixture.mjs';

const shapes = [
  ['insight_scroll_reached', '/summary', { percent: 25 }],
  ['chat_input_submitted', '/talk', { input_origin: 'voice' }],
  ['mission_interacted', '/missions', { action: 'open_scan' }],
];

function track([event_name, page_path, props], patch = {}) {
  return event({
    event_name, page_path, event_type: 'track',
    properties: { platform: 'android', ...props },
    ...patch,
  });
}

test('usage signal names, paths and closed properties are independently enforced', async () => {
  for (const shape of shapes) {
    const fixture = createFixture();
    const valid = track(shape);
    for (const invalid of [
      track(shape, { page_path: '/documents/:id' }),
      track(shape, { event_type: 'page' }),
      track(shape, { properties: { platform: 'ios' } }),
      track(shape, { properties: { ...valid.properties, note: 'synthetic private text' } }),
      track(shape, { properties: { ...valid.properties, message_id: 'private-synthetic-id' } }),
      track(shape, { properties: { ...valid.properties, has_attachment: true } }),
      track(shape, { properties: { ...valid.properties, [Object.keys(shape[2])[0]]: 'arbitrary' } }),
    ]) {
      assert.equal((await fixture.send(request({ events: [valid, invalid] }))).status, 400);
    }
    assert.deepEqual(fixture.rows(), []);
    assert.deepEqual(fixture.calls, []);
    assert.equal((await fixture.send(request({ events: [valid] }))).status, 204);
    assert.equal(fixture.rows()[0].event_name, shape[0]);
  }
});

const fixturePath = process.env.MOBILE_USAGE_FLUTTER_FIXTURE;
test('accepts actual Dart SDK payloads for both platforms and deduplicates retries',
    { skip: !fixturePath && 'Dart producer fixture path not supplied' }, async () => {
  const raw = JSON.parse(await readFile(fixturePath, 'utf8'));
  const fixture = createFixture();
  for (const platform of ['android', 'ios']) {
    const batch = raw[platform];
    assert.equal(batch.events.length, 10);
    assert.ok(batch.events.every(event => event.properties.platform === platform));
    const responses = await Promise.all([
      fixture.send(request(batch)),
      fixture.send(request(batch)),
    ]);
    assert.ok(responses.every(response => response.status === 204));
  }
  const rows = fixture.rows();
  assert.equal(rows.length, 20);
  assert.equal(new Set(rows.map(row => row.event_id)).size, 20);
  for (const platform of ['android', 'ios']) {
    const stored = rows.filter(row => row.properties.platform === platform);
    assert.equal(stored.filter(row => row.event_name === 'insight_scroll_reached').length, 4);
    assert.equal(stored.filter(row => row.event_name === 'chat_input_submitted').length, 3);
    assert.equal(stored.filter(row => row.event_name === 'mission_interacted').length, 3);
    assert.ok(stored.every(row => row.user_id !== raw[platform].events[0].user_id));
  }
});
