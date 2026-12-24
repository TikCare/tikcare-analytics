# HealthSeer New Dev mobile analytics

Flutter Android and iOS send a JSON `POST` to `/functions/v1/ingest-mobile` on the New Dev event tracker. The handler requires the dedicated `x-ingest-key` and a New Dev issuer proof in `x-healthseer-proof`. The function-specific JWT gateway setting permits the app to keep its member bearer inside New Dev. The handler validates the server-signed proof, exact body bytes and authenticated member on every event before writing. It assigns `app_id: healthseer-mobile` itself.

## Configuration

- `HEALTHSEER_MOBILE_INGEST_KEY` is supplied to the function through private configuration. Flutter's New Dev build takes the matching dedicated value in `ANALYTICS_NEWDEV_MOBILE_INGEST_KEY`.
- `HEALTHSEER_MOBILE_PROOF_SECRET` is 32 random bytes encoded as 64 lowercase hex characters. It must match the secret at the New Dev issuer and remain separate from the distributed ingest key.
- `SUPABASE_URL` must resolve to the configured tracker project at `https://rqsmiovhqurvafmqvkro.supabase.co`. The writer permits only that exact base URL with an optional trailing slash and rejects redirects. `SUPABASE_SERVICE_ROLE_KEY` is server-only and authorizes reads and writes on the two tracker tables.
- `USER_ID_HASH_SALT` must match the existing tracker setting for consistent pseudonyms. An omitted or empty setting uses the existing public default `tikcare-analytics-uid-v1`.

## Request contract

The body is `{"events":[...]}` with 1–50 events and at most 100,000 UTF-8 bytes. Each event requires `event_id` and `session_id` (UUIDv7), `user_id` (UUID), `event_name`, `event_type`, `occurred_at` (UTC ISO 8601 timestamp), `environment: development`, `source: mobile`, `app_version`, `page_path` and `properties`. Every event carries `properties.platform` as `android` or `ios`. The optional `dropped_since_last` count is a nonnegative integer.

| Event | Type | Path | Additional properties |
| --- | --- | --- | --- |
| `page_viewed` | `page` | A known route or static route template in `handler.ts` | None |
| `login_succeeded` | `track` | `/login` | None |
| `signup_completed` | `track` | `/onboarding` | None |
| `scan_started` | `track` | `/scan` | Optional `cpu_cores` |
| `scan_completed` | `track` | `/scan` | `duration_ms` and `metrics_count` |
| `scan_failed` | `track` | `/scan` | Allowlisted `stage` and `reason`; optional `cpu_cores` and `duration_ms` |
| `insight_scroll_reached` | `track` | `/summary` | `percent` is 25, 50, 75 or 100 |
| `chat_input_submitted` | `track` | `/talk` | `input_origin` is `text`, `voice` or `quick_reply` |
| `mission_interacted` | `track` | `/missions` | `action` is `generate`, `open_scan` or `view_dose_info` |

The handler rejects unknown fields, unrecognized paths, malformed values and entire batches containing invalid events. The issuer checks current stored consent before each proof request. The collector requires the exact New Dev project, purpose, member UUID and SHA-256 of the received POST bytes under the independent signature. It rejects expired proofs and lifetimes longer than 60 seconds. Flutter still drops queued events on withdrawal or account change. No proof or member bearer is passed to storage.

## Storage and retries

The handler hashes each lowercased user UUID with the tracker salt and writes only the resulting UUIDv8 pseudonym. It stores no IP address or raw user UUID. Body and storage errors return generic codes without request content.

The writer inserts into `public.events` with conflicts ignored on `event_id`. It reads the original receipt and pseudonym for each ID within the fixed app, environment and source. A collision outside that scope cannot create a mobile cohort. Cohorts use the `public.user_first_seen` key `(app_id, user_id)`. After conflict-safe insertion, a conditional update scoped to that app and pseudonym moves a later cohort back to the confirmed earlier receipt and its UTC Monday. Retrying the same event cannot replace its payload or move first seen forward.

The two writes can succeed independently. `204` means the request completed both; `503` permits a retry with unchanged event IDs. If an earlier partial write is never retried, a later successful event can remain the recorded first seen.

## Offline checks

Run `node --test 'test/*.test.mjs'` from the repository root with Node.js 24. The repository tests inject the storage transport and use synthetic data. The local `Handoffs/ingest-mobile-local` adapter also exercises the handler and writer against disposable PostgreSQL tables with the tracker key constraints.
