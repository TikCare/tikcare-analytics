import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixture, event, fixtureKey, proofSecret, pseudonym, rawUserId, request, signedProof }
  from './support/ingest-mobile-fixture.mjs';

const project = 'dzpmghuwopnoohuxzcdx';
const key = 'synthetic-production-client';
const secret = '7b'.repeat(32);
const salt = '25'.repeat(32);
const settings = {
  HEALTHSEER_MOBILE_PROD_ENABLED: 'true',
  HEALTHSEER_MOBILE_PROD_INGEST_KEY: key,
  HEALTHSEER_MOBILE_PROD_PROOF_SECRET: secret,
  HEALTHSEER_MOBILE_PROD_USER_ID_HASH_SALT: salt,
};

function production(overrides = {}) {
  return createFixture({ environment: 'production', settings: { ...settings, ...overrides } });
}

function prodRequest(events, claims = {}, signingSecret = secret) {
  const body = JSON.stringify({ events });
  const proof = signedProof(body, events[0].user_id, { project, ...claims }, signingSecret);
  return request(body, { key, proof });
}

const page = event({ environment: 'production' });

test('production has no controls endpoint and rejects New Dev control data', async () => {
  const f = production({
    HEALTHSEER_MOBILE_NEWDEV_CONTROL_CONFIG: '{"clicks":true,"views":true,"pages":["/"],"sampleRate":100}',
  });
  const get = new Request('https://example.invalid/ingest-mobile-prod?config=controls', {
    headers: { 'x-ingest-key': key },
  });
  assert.equal((await f.send(get)).status, 405);
  for (const event_name of ['element_clicked', 'element_viewed']) {
    const control = { ...page, event_name, event_type: 'track', page_path: '/', element_id: 'home_scan' };
    assert.equal((await f.send(prodRequest([control]))).status, 400);
  }
  assert.deepEqual(f.calls, []);
  assert.equal((await f.send(prodRequest([page]))).status, 204);
  assert.ok(!Object.hasOwn(f.rows()[0], 'element_id'));
});

test('production is closed without explicit configuration and independent credentials', async () => {
  for (const invalid of [
    ...Object.keys(settings).map(key => ({ [key]: undefined })),
    { HEALTHSEER_MOBILE_PROD_ENABLED: 'false' },
    { HEALTHSEER_MOBILE_PROD_INGEST_KEY: fixtureKey },
    { HEALTHSEER_MOBILE_PROD_INGEST_KEY: secret },
    { HEALTHSEER_MOBILE_PROD_INGEST_KEY: 'synthetic-storage' },
    { HEALTHSEER_MOBILE_PROD_PROOF_SECRET: proofSecret },
    { HEALTHSEER_MOBILE_PROD_USER_ID_HASH_SALT: secret },
    { HEALTHSEER_MOBILE_PROD_USER_ID_HASH_SALT: 'unset' },
    { USER_ID_HASH_SALT: salt }, { SUPABASE_URL: 'https://example.invalid' },
  ]) {
    const f = production(invalid);
    assert.equal((await f.send(prodRequest([page]))).status, 503);
    assert.deepEqual(f.calls, []);
  }
});

test('a request cannot route itself into a different issuer, collector or storage partition', async () => {
  const dev = createFixture({ settings });
  const prod = production();
  assert.equal((await dev.send(prodRequest([page]))).status, 401);
  assert.equal((await prod.send(request({ events: [event()] }))).status, 401);
  assert.equal((await prod.send(prodRequest([page], { project: 'etlrolvhpgzyhxldbmko' }))).status, 401);
  assert.equal((await prod.send(prodRequest([page], {}, proofSecret))).status, 401);
  assert.equal((await prod.send(prodRequest([page, event()]))).status, 400);
  assert.equal((await dev.send(request({ events: [page] }))).status, 400);
  assert.equal((await prod.send(request({ events: [page] }, { key, proof: null }))).status, 401);
  assert.deepEqual(dev.calls, []);
  assert.deepEqual(prod.calls, []);
  assert.equal((await dev.send(request({ events: [event()] }))).status, 204);
  assert.equal(dev.rows()[0].user_id, pseudonym);
  assert.equal((await prod.send(prodRequest([page]))).status, 204);
  assert.equal(prod.rows()[0].environment, 'production');
  assert.notEqual(prod.rows()[0].user_id, pseudonym);
  assert.notEqual(prod.rows()[0].user_id, rawUserId.toLowerCase());
  assert.equal(prod.firstSeen()[0].user_id, prod.rows()[0].user_id);
  const conflict = { ...page, user_id: '22222222-1111-4111-8111-111111111111' };
  assert.equal((await prod.send(prodRequest([conflict]))).status, 503);
  assert.equal(prod.firstSeen().length, 1);
});

const shapes = [
  ['login_succeeded', '/login', {}],
  ['signup_completed', '/onboarding', { onboarding_scan_saved: false }],
  ['scan_started', '/scan', {}],
  ['scan_completed', '/scan', { duration_ms: 51000, metrics_count: 7, is_returning: true }],
  ['scan_failed', '/scan', { stage: 'measuring', reason: 'interrupted' }],
  ['chat_input_submitted', '/talk', { input_origin: 'quick_reply' }],
  ['insight_scroll_reached', '/summary', { percent: 100 }],
  ['mission_interacted', '/missions', { action: 'generate' }],
  ['notification_opened', '/diary', { dropped_since_last: 1 }],
  ['notification_opened', '/scan', {}],
  ['notification_opened', '/meal', {}],
  ['scan_failed', '/scan', { stage: 'camera_init', reason: 'setup_failed' }],
  ['scan_failed', '/scan', { stage: 'camera_init', reason: 'camera_timeout' }],
];
const events = [page, ...shapes.map(([event_name, page_path, props], index) =>
  event({
    event_name, page_path, event_type: 'track', environment: 'production',
    event_id: '019b0000-0000-7000-8000-0000000000' + (10 + index),
    properties: { platform: 'ios', ...props },
  }))];

test('both lanes accept all ten consented event types and deduplicate retries', async () => {
  for (const [f, build] of [
    [production(), () => prodRequest(events)],
    [createFixture(), () => request({ events: events.map(e => ({ ...e, environment: 'development' })) })],
  ]) {
    assert.equal((await f.send(build())).status, 204);
    assert.equal((await f.send(build())).status, 204);
    assert.deepEqual(f.rows().map(row => row.properties), events.map(e => e.properties));
    assert.equal(f.firstSeen().length, 1);
  }
});

test('new telemetry is bounded, optional historical booleans cannot leak onto other events', async () => {
  const f = production();
  const signup = events[2], scan = events[4], push = events[9];
  for (const [e, patch] of [
    [signup, { onboarding_scan_saved: 1 }], [scan, { is_returning: 'false' }],
    [push, { is_returning: true }], [push, { message_id: 'private' }],
    [push, { onboarding_scan_saved: false }], [push, { token: 'private' }],
  ]) {
    const bad = { ...e, properties: { ...e.properties, ...patch } };
    assert.equal((await f.send(prodRequest([page, bad]))).status, 400);
  }
  for (const page_path of ['/talk', '/scan?account=private', 'https://example.invalid/meal']) {
    assert.equal((await f.send(prodRequest([{ ...push, page_path }]))).status, 400);
  }
  const wrongStage = { ...events[5], properties: { platform: 'ios', stage: 'measuring', reason: 'setup_failed' } };
  assert.equal((await f.send(prodRequest([wrongStage]))).status, 400);
  assert.deepEqual(f.calls, []);
  const oldEvents = [signup, scan].map(e => ({
    ...e, properties: Object.fromEntries(Object.entries(e.properties).filter(([, v]) => typeof v !== 'boolean')),
  }));
  assert.equal((await f.send(prodRequest(oldEvents))).status, 204);
});
