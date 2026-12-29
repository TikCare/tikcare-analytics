import assert from 'node:assert/strict';
import test from 'node:test';
import { collector, createFixture, event, fixtureKey, request } from './support/ingest-mobile-fixture.mjs';

const setting = 'HEALTHSEER_MOBILE_NEWDEV_CONTROL_CONFIG';
const off = { clicks: false, views: false, pages: [], sampleRate: 0 };
const enabled = { clicks: true, views: true, pages: ['/', '/settings'], sampleRate: 100 };
const click = event({
  event_name: 'element_clicked', event_type: 'track', page_path: '/', element_id: 'home_talk_cta',
  event_id: '019b0000-0000-7000-8000-000000000003',
});
const view = event({
  event_name: 'element_viewed', event_type: 'track', page_path: '/settings', element_id: 'settings_profile',
  event_id: '019b0000-0000-7000-8000-000000000004',
  properties: { platform: 'ios', dropped_since_last: 2 },
});

function configured(patch = {}) {
  return createFixture({ settings: { [setting]: JSON.stringify({ ...enabled, ...patch }) } });
}

function readConfig(key = fixtureKey, query = '?config=controls') {
  return new Request(collector + '/functions/v1/ingest-mobile' + query, {
    headers: key ? { 'x-ingest-key': key } : {},
  });
}

test('New Dev GET returns only control settings, requires the client key and never queries storage', async () => {
  const f = configured();
  for (const key of [null, 'other-key']) {
    const response = await f.send(readConfig(key));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  for (const query of ['', '?config=other', '?config=controls&user_id=example', '?config=controls&config=controls']) {
    assert.equal((await f.send(readConfig(fixtureKey, query))).status, 405);
  }
  const response = await f.send(readConfig());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), enabled);
  assert.deepEqual(f.calls, []);
});

test('missing or malformed control settings fail closed for GET and valid signed control-only batches', async () => {
  for (const raw of [
    undefined, '', '{', '[]', 'null', '{"clicks":true}',
    ...[
      { user_id: 'example' }, { clicks: 1 }, { views: 'true' }, { sampleRate: 0.1 },
      { sampleRate: -1 }, { sampleRate: 101 }, { sampleRate: '100' },
      { pages: '/' }, { pages: ['/', '*'] }, { pages: ['/', '/documents/private'] },
    ].map(patch => JSON.stringify({ ...enabled, ...patch })),
  ]) {
    const f = createFixture({ settings: { [setting]: raw } });
    assert.deepEqual(await (await f.send(readConfig())).json(), off);
    assert.equal((await f.send(request({ events: [click, view] }))).status, 204);
    assert.deepEqual(f.calls, []);
  }
});

test('a changed config filters only disabled controls and never resamples or duplicates on retry', async () => {
  for (const [patch, allowed] of [
    [{ clicks: false }, [view]],
    [{ views: false }, [click]],
    [{ pages: ['/settings'] }, [view]],
    [{ pages: [] }, []],
    [{ sampleRate: 0 }, []],
    [{ sampleRate: 1 }, [click, view]],
    [{}, [click, view]],
  ]) {
    const f = configured(patch);
    const events = [click, view, event()];
    for (let attempt = 0; attempt < 2; ++attempt) {
      assert.equal((await f.send(request({ events }))).status, 204);
    }
    const rows = f.rows();
    assert.deepEqual(rows.map(r => r.event_name), [...allowed.map(e => e.event_name), 'page_viewed']);
    assert.deepEqual(rows.map(r => r.element_id), [...allowed.map(e => e.element_id), allowed.length ? null : undefined]);
    assert.deepEqual(rows.map(r => r.properties), [...allowed, event()].map(e => e.properties));
    for (const row of rows) assert.deepEqual(Object.keys(row).sort(), Object.keys(rows[0]).sort());
    assert.equal(f.firstSeen().length, 1);
  }
});

test('invalid IDs, paths, extra properties and wrong proof are rejected even for disabled controls', async () => {
  for (const f of [configured(), createFixture()]) {
    for (const invalid of [
      ...[undefined, null, 123, '', 'home_other', 'settings_profile', 'home_scan?private'].map(element_id => ({ ...click, element_id })),
      { ...click, page_path: '/settings' }, { ...view, page_path: '/settings?name=private' },
      { ...click, event_type: 'page' }, { ...view, event_name: 'element_hovered' },
      { ...view, properties: { platform: 'ios', label: 'private' } },
      { ...click, properties: { platform: 'android', element_id: 'home_scan' } },
      event({ element_id: 'home_scan' }), event({ element_id: null }),
    ]) {
      assert.equal((await f.send(request({ events: [event(), invalid] }))).status, 400);
    }
    assert.equal((await f.send(request({ events: [click] }, { proof: null }))).status, 401);
    const otherUser = { ...view, user_id: '22222222-1111-4111-8111-111111111111' };
    assert.equal((await f.send(request({ events: [event(), otherUser] }))).status, 401);
    assert.deepEqual(f.calls, []);
  }
});
