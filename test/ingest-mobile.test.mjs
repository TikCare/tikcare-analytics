import assert from 'node:assert/strict';
import test from 'node:test';
import { createMobileIngestHandler, maxBytes, pseudonymizeUserId } from '../supabase/functions/ingest-mobile/handler.ts';
import { createPostgrestWriter } from '../supabase/functions/ingest-mobile/postgrest.ts';
import { collector, createFixture, event, fixtureKey, pseudonym, rawUserId, request } from './support/ingest-mobile-fixture.mjs';

test('UUIDv8 reproduces the tracker hashing vectors and normalizes input case', () => {
  assert.equal(pseudonymizeUserId(rawUserId), '68ba16a3-7df0-8172-a2db-fdaa1dfd3df2');
  assert.equal(pseudonymizeUserId(rawUserId.toLowerCase(), '74'.repeat(32)), pseudonym);
  assert.equal(pseudonymizeUserId(rawUserId, 'synthetic-salt'), '1fffe0ef-9e82-8ca7-83f0-86dfe90f4d68');
});

test('startup and credentials fail closed away from the dedicated tracker', async () => {
  for (const url of [
    undefined, `${collector}/other`, collector.replace('https:', 'http:'),
    `${collector}.example.invalid`,
  ]) assert.equal(createPostgrestWriter(url, 'synthetic-storage'), undefined);
  assert.equal(createPostgrestWriter(collector, ''), undefined);
  const unconfigured = createMobileIngestHandler({ write: async () => assert.fail('unexpected write') });
  assert.equal((await unconfigured(request({ events: [event()] }))).status, 503);
  const f = createFixture();
  for (const key of [null, 'synthetic-web-key', 'wrong']) {
    assert.equal((await f.send(request({ events: [event()] }, { key }))).status, 401);
  }
  assert.equal((await f.send(request({ ingest_key: fixtureKey, events: [event()] }, { key: null }))).status, 401);
  assert.deepEqual(f.calls, []);
});

test('wire and UTF-8 byte limits are enforced before storage', async () => {
  const { send, calls } = createFixture();
  const valid = { events: [event()] };
  assert.equal((await send(new Request(collector))).status, 405);
  assert.equal((await send(request(valid, { headers: { 'x-ingest-key': fixtureKey, 'Content-Type': 'text/plain' } }))).status, 415);
  assert.equal((await send(request('{invalid JSON'))).status, 400);
  assert.equal((await send(request({ events: Array(51).fill(event()) }))).status, 400);
  const padded = JSON.stringify(valid).padEnd(maxBytes);
  assert.equal((await send(request(padded + ' '))).status, 413);
  assert.equal((await send(request(valid, { headers: {
    'Content-Type': 'application/json', 'x-ingest-key': fixtureKey, 'Content-Length': String(maxBytes + 1),
  } }))).status, 413);
  const multiByte = JSON.stringify({ events: [event({ page_path: '測'.repeat(maxBytes / 2) })] });
  assert.ok(multiByte.length < maxBytes);
  assert.equal((await send(request(multiByte))).status, 413);
  assert.equal((await send(request(valid, { body: new Uint8Array([0xff]) }))).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await send(request(padded))).status, 204);
});

test('every member of a batch must pass route, event and properties validation', async () => {
  const f = createFixture();
  for (const change of [
    { app_id: 'healthseer-pwa' }, { source: 'web' }, { environment: 'newdev' },
    { page_path: '/documents/private?name=fixture' },
    { app_version: 'raw@example.invalid' }, { app_version: 'a'.repeat(65) },
    { event_name: 'element_clicked' }, { event_type: 'track' },
    { occurred_at: '2026-02-30T00:00:00Z' }, { occurred_at: '2026-12-21T00:00:00+08:00' },
    { user_id: null }, { session_id: rawUserId },
    { properties: { platform: 'android', text: 'private' } },
    { properties: { platform: 'android', cpu_cores: 1 } },
    { properties: { platform: 'android', dropped_since_last: 0.5 } },
    { properties: { platform: 'Android' } },
    { properties: { platform: 'ios', analytics_consent: false } },
    { event_name: 'scan_failed', event_type: 'track', page_path: '/scan',
      properties: { platform: 'ios', stage: 'permission', reason: 'interrupted' } },
    { event_name: 'scan_completed', event_type: 'track', page_path: '/scan',
      properties: { platform: 'ios', duration_ms: 1000, metrics_count: 8 } },
  ]) {
    const response = await f.send(request({ events: [event(), event(change)] }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: 'invalid_event' });
  }
  assert.deepEqual(f.calls, []);
});

test('simultaneous retries preserve the first event and first-seen record', async () => {
  const f = createFixture();
  const first = event({ properties: { platform: 'android', dropped_since_last: 2 } });
  const replies = await Promise.all(Array.from({ length: 6 }, () => f.send(request({ events: [first] }))));
  assert.ok(replies.every(response => response.status === 204));
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].app_id, 'healthseer-mobile');
  assert.equal(f.rows()[0].user_id, pseudonym);
  assert.equal(f.rows()[0].properties.dropped_since_last, 2);
  f.setReceivedAt('2026-12-28T02:00:00+00:00');
  assert.equal((await f.send(request({ events: [event()] }))).status, 204);
  assert.equal(f.rows()[0].properties.dropped_since_last, 2);
  assert.deepEqual(f.firstSeen(), [{
    app_id: 'healthseer-mobile', user_id: pseudonym,
    first_seen_at: '2026-12-21T00:00:01.123456+00:00', cohort_week: '2026-12-21',
  }]);
});

test('a partial write returns a generic failure and retry uses the original receipt', async () => {
  const f = createFixture();
  f.setReceivedAt('2026-12-21T06:00:00+08:00');
  const payload = { events: [event()] };
  f.fail('/rest/v1/events');
  assert.equal((await f.send(request(payload))).status, 503);
  assert.deepEqual(f.firstSeen(), []);
  f.fail('/rest/v1/user_first_seen');
  const failed = await f.send(request(payload));
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { code: 'unavailable' });
  assert.equal(f.rows().length, 1);
  assert.deepEqual(f.firstSeen(), []);
  f.fail('');
  f.setReceivedAt('2026-12-28T02:00:00+00:00');
  assert.equal((await f.send(request(payload))).status, 204);
  assert.equal(f.rows().length, 1);
  assert.deepEqual(f.firstSeen(), [{
    app_id: 'healthseer-mobile', user_id: pseudonym,
    first_seen_at: '2026-12-21T06:00:00+08:00', cohort_week: '2026-12-14',
  }]);
});

test('overlapping retries correct first seen and cohort across UTC Monday', async () => {
  const fixture = createFixture();
  const earlier = { events: [event()] };
  const later = { events: [event({ event_id: '019b0000-0000-7000-8000-000000000003' })] };
  fixture.setReceivedAt('2026-12-21T07:59:59.999999+08:00');
  fixture.fail('/rest/v1/user_first_seen');
  assert.equal((await fixture.send(request(earlier))).status, 503);
  fixture.fail('');
  fixture.setReceivedAt('2026-12-21T00:00:00.000001+00:00');
  assert.equal((await fixture.send(request(later))).status, 204);
  assert.equal(fixture.firstSeen()[0].cohort_week, '2026-12-21');

  const results = await Promise.all([earlier, later, earlier, later]
    .map(batch => fixture.send(request(batch))));
  assert.ok(results.every(result => result.status === 204));
  assert.equal(fixture.rows().length, 2);
  assert.deepEqual(fixture.firstSeen(), [{
    app_id: 'healthseer-mobile', user_id: pseudonym,
    first_seen_at: '2026-12-21T07:59:59.999999+08:00', cohort_week: '2026-12-14',
  }]);
});

test('New Dev requires independent signing, client and pseudonym settings', async () => {
  for (const settings of [
    { HEALTHSEER_MOBILE_NEWDEV_INGEST_KEY: undefined, HEALTHSEER_MOBILE_INGEST_KEY: fixtureKey },
    { HEALTHSEER_MOBILE_INGEST_KEY: fixtureKey },
    { HEALTHSEER_MOBILE_NEWDEV_USER_ID_HASH_SALT: undefined },
    { HEALTHSEER_MOBILE_NEWDEV_USER_ID_HASH_SALT: 'not-a-salt' },
    { USER_ID_HASH_SALT: '74'.repeat(32) },
  ]) {
    const f = createFixture({ settings });
    assert.equal((await f.send(request({ events: [event()] }))).status, 503);
    assert.deepEqual(f.calls, []);
  }
});
