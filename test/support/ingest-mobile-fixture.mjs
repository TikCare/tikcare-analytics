import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createCollector } from '../../supabase/functions/ingest-mobile/collector.ts';

export const collector = 'https://rqsmiovhqurvafmqvkro.supabase.co';
export const fixtureKey = 'synthetic-mobile-key';
export const proofSecret = '42'.repeat(32);
export const fixtureTime = Date.parse('2026-12-21T00:00:00Z');
export const rawUserId = 'ABCDEF12-1111-4111-8111-111111111111';
export const pseudonym = '2776da1b-d73b-8e50-84f7-a16fab98123a';

export function event(change = {}) {
  return {
    event_id: '019b0000-0000-7000-8000-000000000001',
    event_name: 'page_viewed', event_type: 'page', environment: 'development',
    app_version: 'fixture-build', source: 'mobile',
    occurred_at: '2026-12-20T23:59:59.999123Z',
    user_id: rawUserId, session_id: '019b0000-0000-7000-8000-000000000002',
    page_path: '/documents/:id', properties: { platform: 'android' }, ...change,
  };
}

export function signedProof(body, subject = rawUserId, overrides = {}, secret = proofSecret) {
  const iat = fixtureTime / 1000;
  const claims = {
    purpose: 'healthseer-mobile-ingest', project: 'etlrolvhpgzyhxldbmko',
    sub: subject.toLowerCase(), body_sha256: createHash('sha256').update(body).digest('hex'),
    iat, exp: iat + 45, ...overrides,
  };
  const payload = `v1.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return `${payload}.${createHmac('sha256', Buffer.from(secret, 'hex')).update(payload).digest('base64url')}`;
}

export function request(batch, { key = fixtureKey, headers = {}, proof, body, ...options } = {}) {
  body ??= typeof batch === 'string' ? batch : JSON.stringify(batch);
  const subject = batch?.events?.[0]?.user_id ?? rawUserId;
  if (proof === undefined) proof = signedProof(body, subject);
  return new Request(`${collector}/functions/v1/ingest-mobile`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', ...(key ? { 'x-ingest-key': key } : {}),
      ...(proof ? { 'x-healthseer-proof': proof } : {}), ...headers,
    },
    body,
    ...options,
  });
}

export function createFixture({ dedicatedKey = fixtureKey, salt, environment = 'development', settings = {} } = {}) {
  const events = new Map(), users = new Map(), calls = [];
  let receivedAt = '2026-12-21T00:00:01.123456+00:00';
  let failTable = '';
  const fetcher = async (url, options) => {
    assert.equal(url.origin, collector);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.apikey, 'synthetic-storage');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-storage');
    assert.ok(options.signal);
    calls.push([options.method, url.pathname]);
    if (url.pathname === failTable) return Response.json({ detail: 'private' }, { status: 500 });
    if (options.method === 'GET') {
      assert.equal(url.pathname, '/rest/v1/events');
      assert.equal(url.searchParams.get('app_id'), 'eq.healthseer-mobile');
      assert.equal(url.searchParams.get('environment'), `eq.${environment}`);
      assert.equal(url.searchParams.get('source'), 'eq.mobile');
      assert.equal(url.searchParams.get('order'), 'received_at.asc');
      const ids = url.searchParams.get('event_id').slice(4, -1).split(',');
      return Response.json(ids.map(id => events.get(id)).filter(row => row?.environment === environment)
        .sort((a, b) => a.received_at.localeCompare(b.received_at))
        .map(({ event_id, user_id, received_at }) => ({ event_id, user_id, received_at })));
    }
    if (options.method === 'PATCH') {
      assert.equal(url.pathname, '/rest/v1/user_first_seen');
      assert.equal(options.headers.Prefer, 'return=minimal');
      assert.equal(url.searchParams.get('app_id'), 'eq.healthseer-mobile');
      const userId = url.searchParams.get('user_id').slice(3);
      const row = JSON.parse(options.body);
      assert.equal(url.searchParams.get('first_seen_at'), `gt.${row.first_seen_at}`);
      const current = users.get(`healthseer-mobile/${userId}`);
      if (current && Date.parse(current.first_seen_at) > Date.parse(row.first_seen_at)) {
        Object.assign(current, row);
      }
      return new Response(null, { status: 204 });
    }
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Prefer, 'resolution=ignore-duplicates,return=minimal');
    const rows = JSON.parse(options.body);
    assert.doesNotMatch(options.body, new RegExp(rawUserId, 'i'));
    if (url.pathname === '/rest/v1/events') {
      assert.equal(url.searchParams.get('on_conflict'), 'event_id');
      for (const row of rows) {
        assert.equal(row.environment, environment);
        if (!events.has(row.event_id)) events.set(row.event_id, { ...row, received_at: receivedAt });
      }
    } else {
      assert.equal(url.pathname, '/rest/v1/user_first_seen');
      assert.equal(url.searchParams.get('on_conflict'), 'app_id,user_id');
      for (const row of rows) {
        const key = `${row.app_id}/${row.user_id}`;
        if (!users.has(key)) users.set(key, row);
      }
    }
    return new Response(null, { status: 201 });
  };
  const config = {
    SUPABASE_URL: collector,
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-storage',
    HEALTHSEER_MOBILE_NEWDEV_INGEST_KEY: dedicatedKey,
    HEALTHSEER_MOBILE_PROOF_SECRET: proofSecret,
    HEALTHSEER_MOBILE_NEWDEV_USER_ID_HASH_SALT: salt ?? '74'.repeat(32),
    ...settings,
  };
  return {
    send: createCollector(environment, name => config[name], { fetcher, now: () => fixtureTime }),
    rows: () => [...events.values()],
    firstSeen: () => [...users.values()],
    calls,
    setReceivedAt: (value) => { receivedAt = value; },
    fail: (path) => { failTable = path; },
  };
}
