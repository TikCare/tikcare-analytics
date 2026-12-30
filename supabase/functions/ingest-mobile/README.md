# HealthSeer mobile analytics

Flutter sends a JSON POST to the dedicated event tracker endpoint. The handler checks the client `x-ingest-key` and a server-signed `x-healthseer-proof` bound to the exact batch bytes and a single authenticated, consenting member. The dedicated functions verify this proof themselves so the app can keep its bearer in the Health Intent project. Both assign `app_id=healthseer-mobile`. The Web collector is independent.

## Configuration

Each deployed entry point fixes its own event environment, issuer project, credentials and storage filter. A request cannot switch them.

| Setting | New Dev | Production |
|---|---|---|
| Endpoint | `/functions/v1/ingest-mobile` | `/functions/v1/ingest-mobile-prod` |
| Event environment | `development` | `production` |
| Health Intent issuer project | `etlrolvhpgzyhxldbmko` | `dzpmghuwopnoohuxzcdx` |
| Client ingest key setting | `HEALTHSEER_MOBILE_NEWDEV_INGEST_KEY` | `HEALTHSEER_MOBILE_PROD_INGEST_KEY` |
| Matching Flutter setting | `ANALYTICS_NEWDEV_MOBILE_INGEST_KEY` | `ANALYTICS_PROD_INGEST_KEY` |
| Signing secret | `HEALTHSEER_MOBILE_PROOF_SECRET` | `HEALTHSEER_MOBILE_PROD_PROOF_SECRET` |
| Pseudonym salt | `HEALTHSEER_MOBILE_NEWDEV_USER_ID_HASH_SALT` required | `HEALTHSEER_MOBILE_PROD_USER_ID_HASH_SALT` required |

- Production requires `HEALTHSEER_MOBILE_PROD_ENABLED=true` at the collector and its issuer. Leave it unset until approved. Disable the collector to stop accepting batches including retries. New Dev uses dedicated settings. Leave the legacy v1 `HEALTHSEER_MOBILE_INGEST_KEY` and shared `USER_ID_HASH_SALT` untouched.
- Each signing secret and each pseudonym salt require independently generated 32-byte values encoded as 64 lowercase hex characters. Match the signing secret only with the corresponding issuer. Keep the salt stable across releases. Changing it splits first-seen identities.
- Supply distinct client keys per app and environment. Keep signing secrets, salts and service credentials server-only. Never reuse a client key as a signing secret.
- The shared TC_EVENT_TRACKER project uses `SUPABASE_URL=https://rqsmiovhqurvafmqvkro.supabase.co` with an optional trailing slash. The writer rejects other hosts and redirects. `SUPABASE_SERVICE_ROLE_KEY` authorizes writes only after successful key, proof and event validation.
- Verify the `healthseer-mobile` registration, event and cohort uniqueness constraints, and issuer consent RPC before activation. Release each function through the approved workflow. Verify opted-in iOS and Android data by filtering `events` on the expected `app_id`, `environment`, `source` and `properties.platform`. Refused accounts should produce no rows.

## New Dev control settings

Set `HEALTHSEER_MOBILE_NEWDEV_CONTROL_CONFIG` to a JSON object. This example enables clicks on two routes for a 25% SDK sample.

```json
{"clicks":true,"views":false,"pages":["/","/settings"],"sampleRate":25}
```

`GET /functions/v1/ingest-mobile?config=controls` requires only the New Dev `x-ingest-key` header. Supply no member identifiers, bearer, proof or other parameters. The response has `Cache-Control: no-store` and exactly the four fields above. Missing or invalid configuration returns `{"clicks":false,"views":false,"pages":[],"sampleRate":0}`. Both switches must be booleans. Each page must match an exact path in `capture.ts`. An empty list enables no pages. The SDK samples at integer rates from 1 through 100. Zero disables all control capture. The production endpoint remains POST-only and rejects control events.

## Request contract

The body is `{"events":[...]}` with 1–50 events and at most 100,000 UTF-8 bytes. Each event requires `event_id` and `session_id` (UUIDv7), `user_id` (UUID), `event_name`, `event_type`, `occurred_at` (UTC ISO 8601 timestamp), the endpoint’s exact `environment`, `source: mobile`, `app_version`, `page_path` and `properties`. Every event carries `properties.platform` as `android` or `ios`. The optional `dropped_since_last` count is a nonnegative integer.

| Event | Type | Path | Additional properties |
| --- | --- | --- | --- |
| `page_viewed` | `page` | A known route or static route template in `handler.ts` | None |
| `login_succeeded` | `track` | `/login` | None |
| `signup_completed` | `track` | `/onboarding` | Optional boolean `onboarding_scan_saved` |
| `notification_opened` | `track` | `/diary`, `/scan` or `/meal` | None |
| `scan_started` | `track` | `/scan` | Optional `cpu_cores` |
| `scan_completed` | `track` | `/scan` | `duration_ms`, `metrics_count` and optional boolean `is_returning` |
| `scan_failed` | `track` | `/scan` | Allowlisted `stage` and `reason`, optional `cpu_cores` and `duration_ms`. During `camera_init`, `setup_failed` identifies immediate failures and `camera_timeout` identifies the expired setup timer. |
| `insight_scroll_reached` | `track` | `/summary` | `percent` is 25, 50, 75 or 100 |
| `chat_input_submitted` | `track` | `/talk` | `input_origin` is `text`, `voice` or `quick_reply` |
| `mission_interacted` | `track` | `/missions` | `action` is `generate`, `open_scan` or `view_dose_info` |
| `element_clicked`, `element_viewed` (New Dev only) | `track` | Exact path and top-level `element_id` pair in `capture.ts` | None |

Leave unknown scan history and onboarding status absent. A missing value does not imply false. Notification opens carry no token, message ID or contents.

The handler rejects unknown fields, unrecognized paths, malformed values and entire batches containing invalid events. The issuer checks current stored consent before each proof request. The collector requires the exact issuer project for that endpoint, purpose, member UUID and SHA-256 of the received POST bytes under the independent signature. It rejects expired proofs and lifetimes longer than 60 seconds. Flutter still drops queued events on withdrawal or account change. No proof or member bearer is passed to storage.

Both control events require a static string `element_id` at the event root. Labels and free text are rejected. All other events must omit this field. Signed batches are validated even when control capture is disabled. The collector skips valid controls disabled by their switch, path or zero sample rate and retains other events in the batch. An entirely filtered batch returns `204` without writing events or creating a cohort. Mixed inserts populate `public.events.element_id` with the control ID or SQL null for each other row.

## Storage and retries

The handler hashes each lowercased user UUID with the tracker salt and writes only the resulting UUIDv8 pseudonym. Production uses a dedicated salt and namespace so a shared UUID cannot merge the two environments’ cohort records. Reports must still filter the event environment. The `user_first_seen` table has no environment column. It stores no IP address or raw user UUID. Body and storage errors return generic codes without request content.

The writer inserts into `public.events` with conflicts ignored on `event_id`. It reads the original receipt and pseudonym for each ID within the fixed app, environment and source. A collision outside that scope or against a different member cannot create a mobile cohort. Cohorts use the `public.user_first_seen` key `(app_id, user_id)`. After conflict-safe insertion, a conditional update scoped to that app and pseudonym moves a later cohort back to the confirmed earlier receipt and its UTC Monday. Retrying the same event cannot replace its payload or move first seen forward.

The two writes can succeed independently. `204` confirms both writes. Retry a `503` with unchanged event IDs and a fresh proof. If an earlier partial write is never retried, a later successful event can remain the recorded first seen.

## Offline checks

Run `node --test test/*.test.mjs` from the repository root with Node.js 24. Tests inject the storage transport and use synthetic data. Set `MOBILE_USAGE_FLUTTER_FIXTURE` to the SDK-generated JSON file to include the optional Dart payload test.

To check the actual Flutter request bytes through the signed path in both environments, run the following from this repository with the three checkouts available. Use the local branches containing the signed collector, proof issuer and HealthSeer app. This test injects all network and storage responses.

```sh
fixtures=$(mktemp -d)
(cd "$MOBILE_REPO" && flutter test --no-pub --dart-define=SIGNED_FIXTURE_DIR="$fixtures" test/signed_platform_analytics_test.dart)
node test/integration/mobile-signed-flow.mjs "$HEALTH_INTENT_REPO" "$fixtures"
```
