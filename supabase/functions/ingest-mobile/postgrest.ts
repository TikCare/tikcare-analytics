import { appId, type EventWriter } from './handler.ts';
import type { MobileEnvironment } from './proof.ts';

const trackerOrigin = 'https://rqsmiovhqurvafmqvkro.supabase.co';
const uuidV8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface StoredEvent {
  event_id: string;
  user_id: string;
  received_at: string;
}

interface FirstSeen {
  app_id: typeof appId;
  user_id: string;
  first_seen_at: string;
  cohort_week: string;
}

function firstSeenRows(stored: StoredEvent[], owners: Map<string, string>): FirstSeen[] {
  const firstSeen = new Map<string, FirstSeen>();
  const remaining = new Set(owners.keys());
  for (const row of stored) {
    if (!row || !remaining.delete(row.event_id) ||
        owners.get(row.event_id) !== row.user_id ||
        typeof row.user_id !== 'string' || !uuidV8.test(row.user_id) ||
        typeof row.received_at !== 'string') throw new Error('Invalid stored event');
    const monday = new Date(row.received_at);
    if (!Number.isFinite(monday.getTime())) throw new Error('Invalid received time');
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    if (!firstSeen.has(row.user_id)) {
      firstSeen.set(row.user_id, {
        app_id: appId, user_id: row.user_id,
        first_seen_at: row.received_at, cohort_week: monday.toISOString().slice(0, 10),
      });
    }
  }
  if (remaining.size !== 0) throw new Error('Missing stored event');
  return [...firstSeen.values()];
}

export function createPostgrestWriter(
  url: string | undefined,
  serviceRole: string | undefined,
  fetcher: typeof fetch = fetch,
  environment: MobileEnvironment = 'development',
): EventWriter | undefined {
  if ((url !== trackerOrigin && url !== `${trackerOrigin}/`) ||
      !serviceRole || /\s/.test(serviceRole)) return undefined;
  const headers = { apikey: serviceRole, Authorization: `Bearer ${serviceRole}` };
  return async (events) => {
    if (events.some(event => event.environment !== environment)) throw new Error('Wrong event environment');
    const signal = AbortSignal.timeout(6500);
    async function send(method: 'GET' | 'POST' | 'PATCH', path: string,
                        query: Record<string, string>, body?: unknown) {
      const endpoint = new URL(`/rest/v1/${path}`, trackerOrigin);
      endpoint.search = new URLSearchParams(query).toString();
      const response = await fetcher(endpoint, {
        method,
        redirect: 'error',
        signal,
        headers: body === undefined ? headers : {
          ...headers, 'Content-Type': 'application/json',
          Prefer: method === 'POST' ? 'resolution=ignore-duplicates,return=minimal' : 'return=minimal',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Analytics storage unavailable');
      }
      return response;
    }

    await send('POST', 'events', { on_conflict: 'event_id' }, events);
    // Use the timestamps already stored with the events. If the first-seen
    // write fails, a retry recovers the original UTC receipt and identity.
    const owners = new Map(events.map(event => [event.event_id, event.user_id]));
    const stored = await send('GET', 'events', {
      select: 'event_id,user_id,received_at',
      app_id: `eq.${appId}`,
      environment: `eq.${environment}`,
      source: 'eq.mobile',
      event_id: `in.(${[...owners.keys()].join(',')})`,
      order: 'received_at.asc',
    });
    const result: unknown = await stored.json();
    if (!Array.isArray(result)) throw new Error('Invalid stored events');
    const firstSeen = firstSeenRows(result, owners);
    await send('POST', 'user_first_seen', { on_conflict: 'app_id,user_id' }, firstSeen);
    // Another batch may have created the cohort after an earlier event was
    // saved. Correct it only when the stored cohort is strictly later.
    await Promise.all(firstSeen.map(({ user_id, first_seen_at, cohort_week }) =>
      send('PATCH', 'user_first_seen', {
        app_id: `eq.${appId}`,
        user_id: `eq.${user_id}`,
        first_seen_at: `gt.${first_seen_at}`,
      }, { first_seen_at, cohort_week })));
  };
}
