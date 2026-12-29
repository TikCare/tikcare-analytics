import { Buffer } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
import { controlConfig, enabledControl, validControl } from './capture.ts';
import { mobileProofVerifier, type MobileEnvironment } from './proof.ts';

export const appId = 'healthseer-mobile';
export const maxBytes = 100_000;
export const maxEvents = 50;
const defaultSalt = 'tikcare-analytics-uid-v1';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const utc = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z$/;
const version = /^[A-Za-z0-9._+-]{1,64}$/;
const pagePaths = new Set([
  '/', '/settings', '/settings/profile', '/settings/caregiver',
  '/meds', '/meds/scan', '/meds/confirm', '/meal', '/meal/snap',
  '/meal/analysis', '/meal/history', '/documents', '/diary', '/summary',
  '/scan', '/missions', '/talk', '/book', '/book/all',
  '/caregiver-invite/:token', '/class/:id', '/documents/:id',
  '/book/:ailmentId', '/book/class/:id', '/book/pay/:id', '/book/pay/:id/return',
]);
const failureReasons = new Map([
  ['permission', new Set(['permission_denied'])],
  ['camera_init', new Set(['no_camera', 'camera_timeout', 'setup_failed', 'sdk_unavailable', 'interrupted'])],
  ['profile_load', new Set(['profile_unavailable'])],
  ['measuring', new Set(['face_not_detected', 'camera_timeout', 'measurement_failed', 'interrupted'])],
]);
const eventFields = new Set([
  'event_id', 'event_name', 'event_type', 'environment', 'app_version',
  'source', 'occurred_at', 'user_id', 'session_id', 'page_path', 'properties', 'element_id',
]);

export interface EventRow {
  event_id: string;
  event_name: string;
  event_type: 'page' | 'track';
  app_id: typeof appId;
  environment: MobileEnvironment;
  app_version: string;
  source: 'mobile';
  occurred_at: string;
  user_id: string;
  session_id: string;
  page_path: string;
  element_id?: string | null;
  properties: Record<string, string | number | boolean>;
}

export type EventWriter = (rows: EventRow[]) => Promise<void>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function occurredAt(value: unknown): value is string {
  if (typeof value !== 'string' || !utc.test(value)) return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) &&
    time.toISOString().slice(0, 19) === value.slice(0, 19);
}

export function pseudonymizeUserId(userId: string, salt = defaultSalt): string {
  const bytes = createHash('sha256')
    .update(`uid:${userId.toLowerCase()}:${salt}`)
    .digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validatedProperties(name: string, value: unknown): EventRow['properties'] | null {
  if (!record(value) || (value.platform !== 'android' && value.platform !== 'ios')) {
    return null;
  }
  const props: EventRow['properties'] = { platform: value.platform };
  if ('dropped_since_last' in value) {
    if (!integer(value.dropped_since_last, 0)) return null;
    props.dropped_since_last = value.dropped_since_last;
  }
  if ((name === 'scan_started' || name === 'scan_failed') && 'cpu_cores' in value) {
    if (!integer(value.cpu_cores, 1, 256)) return null;
    props.cpu_cores = value.cpu_cores;
  }
  if (name === 'scan_completed' || (name === 'scan_failed' && 'duration_ms' in value)) {
    if (!integer(value.duration_ms, 0)) return null;
    props.duration_ms = value.duration_ms;
  }
  if (name === 'scan_completed') {
    if (!integer(value.metrics_count, 0, 7)) return null;
    props.metrics_count = value.metrics_count;
    if ('is_returning' in value) {
      if (typeof value.is_returning !== 'boolean') return null;
      props.is_returning = value.is_returning;
    }
  }
  if (name === 'signup_completed' && 'onboarding_scan_saved' in value) {
    if (typeof value.onboarding_scan_saved !== 'boolean') return null;
    props.onboarding_scan_saved = value.onboarding_scan_saved;
  }
  if (name === 'scan_failed') {
    if (typeof value.stage !== 'string' || typeof value.reason !== 'string' ||
        !failureReasons.get(value.stage)?.has(value.reason)) return null;
    props.stage = value.stage;
    props.reason = value.reason;
  }
  if (name === 'insight_scroll_reached') {
    const percent = value.percent;
    if (percent !== 25 && percent !== 50 && percent !== 75 && percent !== 100) return null;
    props.percent = percent;
  }
  if (name === 'chat_input_submitted') {
    const origin = value.input_origin;
    if (origin !== 'text' && origin !== 'voice' && origin !== 'quick_reply') return null;
    props.input_origin = origin;
  }
  if (name === 'mission_interacted') {
    const action = value.action;
    if (action !== 'generate' && action !== 'open_scan' && action !== 'view_dose_info') return null;
    props.action = action;
  }
  return Object.keys(value).every((key) => Object.hasOwn(props, key)) ? props : null;
}

function eventType(name: string, path: string): EventRow['event_type'] | null {
  switch (name) {
    case 'page_viewed': return pagePaths.has(path) ? 'page' : null;
    case 'login_succeeded': return path === '/login' ? 'track' : null;
    case 'signup_completed': return path === '/onboarding' ? 'track' : null;
    case 'notification_opened': return ['/diary', '/scan', '/meal'].includes(path) ? 'track' : null;
    case 'insight_scroll_reached': return path === '/summary' ? 'track' : null;
    case 'chat_input_submitted': return path === '/talk' ? 'track' : null;
    case 'mission_interacted': return path === '/missions' ? 'track' : null;
    case 'scan_started':
    case 'scan_completed':
    case 'scan_failed': return path === '/scan' ? 'track' : null;
    default: return null;
  }
}

function validateEvent(value: unknown, salt: string, expectedEnvironment: MobileEnvironment): EventRow | null {
  if (!record(value) || Object.keys(value).some((key) => !eventFields.has(key))) return null;
  const { event_id, event_name, event_type, environment, app_version, source,
    occurred_at, user_id, session_id, page_path, properties } = value;
  if (typeof event_id !== 'string' || !uuidV7.test(event_id) ||
      typeof session_id !== 'string' || !uuidV7.test(session_id) ||
      typeof user_id !== 'string' || !uuid.test(user_id) ||
      typeof app_version !== 'string' || !version.test(app_version) ||
      !occurredAt(occurred_at) || environment !== expectedEnvironment || source !== 'mobile' ||
      typeof event_name !== 'string' || typeof page_path !== 'string') return null;
  const control = event_name === 'element_clicked' || event_name === 'element_viewed';
  let element_id: string | undefined;
  if (control) {
    if (expectedEnvironment !== 'development' || !validControl(page_path, value.element_id)) return null;
    element_id = value.element_id;
  } else if ('element_id' in value) return null;
  const type = control ? 'track' : eventType(event_name, page_path);
  if (type === null || event_type !== type) return null;
  const props = validatedProperties(event_name, properties);
  if (props === null) return null;
  return {
    event_id: event_id.toLowerCase(), event_name, event_type: type, app_id: appId,
    environment: expectedEnvironment, app_version, source, occurred_at,
    user_id: pseudonymizeUserId(user_id, salt), session_id: session_id.toLowerCase(),
    page_path, properties: props,
    ...(control ? { element_id } : {}),
  };
}

class PayloadTooLarge extends Error {}

async function readBytes(request: Request): Promise<Buffer> {
  if (Number(request.headers.get('content-length')) > maxBytes) throw new PayloadTooLarge();
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new PayloadTooLarge();
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function createMobileIngestHandler({
  environment = 'development',
  dedicatedKey,
  proofSecret,
  getControlConfig,
  salt = defaultSalt,
  write,
  now = Date.now,
}: {
  environment?: MobileEnvironment;
  dedicatedKey?: string;
  proofSecret?: string;
  getControlConfig?: () => string | undefined;
  salt?: string;
  write?: EventWriter;
  now?: () => number;
}): (request: Request) => Promise<Response> {
  const keyDigest = dedicatedKey && !/\s/.test(dedicatedKey)
    ? createHash('sha256').update(dedicatedKey).digest() : null;
  const verifyProof = dedicatedKey?.toLowerCase() === proofSecret
    ? null : mobileProofVerifier(proofSecret, environment);
  // user_first_seen has no environment column. Keep production identities
  // in a distinct namespace even if the input user UUID exists on both tiers.
  const scopedSalt = environment === 'production' ? `healthseer-mobile:production:${salt}` : salt;
  return async (request) => {
    const configRequest = environment === 'development' && request.method === 'GET' &&
      new URL(request.url).search === '?config=controls';
    if (!configRequest && request.method !== 'POST') {
      return Response.json({ code: 'method_not_allowed' }, { status: 405, headers: { Allow: 'POST' } });
    }
    const headers = configRequest ? { 'Cache-Control': 'no-store' } : undefined;
    if (!keyDigest || !verifyProof || !write || (environment === 'production' && !/^[0-9a-f]{64}$/.test(salt))) {
      return Response.json({ code: 'unavailable' }, { status: 503, headers });
    }
    const supplied = request.headers.get('x-ingest-key');
    if (!supplied || !timingSafeEqual(keyDigest, createHash('sha256').update(supplied).digest())) {
      return Response.json({ code: 'unauthorized' }, { status: 401, headers });
    }
    if (configRequest) return Response.json(controlConfig(getControlConfig?.()), { headers });
    const proof = verifyProof(request.headers.get('x-healthseer-proof'), now());
    if (!proof) return Response.json({ code: 'unauthorized' }, { status: 401 });
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return Response.json({ code: 'unsupported_media_type' }, { status: 415 });
    }
    let batch: unknown;
    try {
      const bytes = await readBytes(request);
      if (proof.exp <= Math.floor(now() / 1000) ||
          createHash('sha256').update(bytes).digest('hex') !== proof.body_sha256) {
        return Response.json({ code: 'unauthorized' }, { status: 401 });
      }
      batch = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch (error) {
      return error instanceof PayloadTooLarge
        ? Response.json({ code: 'payload_too_large' }, { status: 413 })
        : Response.json({ code: 'invalid_batch' }, { status: 400 });
    }
    if (!record(batch) || Object.keys(batch).length !== 1 || !Array.isArray(batch.events) ||
        batch.events.length === 0 || batch.events.length > maxEvents) {
      return Response.json({ code: 'invalid_batch' }, { status: 400 });
    }
    const rows: EventRow[] = [];
    const config = environment === 'development' ? controlConfig(getControlConfig?.()) : undefined;
    for (const value of batch.events as unknown[]) {
      if (record(value) && typeof value.user_id === 'string' &&
          uuid.test(value.user_id) && value.user_id.toLowerCase() !== proof.sub) {
        return Response.json({ code: 'unauthorized' }, { status: 401 });
      }
      const row = validateEvent(value, scopedSalt, environment);
      if (!row) return Response.json({ code: 'invalid_event' }, { status: 400 });
      // A config change after enqueue can disable otherwise valid controls.
      if (row.element_id && (!config || !enabledControl(config, row.event_name, row.page_path))) continue;
      rows.push(row);
    }
    if (!rows.length) return new Response(null, { status: 204 });
    // PostgREST requires identical columns for all rows in a bulk insert.
    if (rows.some(row => row.element_id)) {
      for (const row of rows) row.element_id ??= null;
    }
    try {
      await write(rows);
      return new Response(null, { status: 204 });
    } catch {
      return Response.json({ code: 'unavailable' }, { status: 503 });
    }
  };
}
