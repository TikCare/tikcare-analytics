# TikCare Mobile Analytics

Shared Flutter package for opt-in analytics. It handles in-memory batching, stable UUIDv7 retry IDs, session expiry, cancellation, the foreground consent refresh and isolated JSON delivery. It has no HealthSeer, Supabase, route or app-credential dependencies.

## Integrate a host app

Use a Git dependency pinned to a reviewed commit of this repository. The build needs read access to the private repository. Supply Git credentials through the build environment.

```yaml
dependencies:
  tikcare_mobile_analytics:
    git:
      url: git@github.com:TikCare/tikcare-analytics.git
      ref: <full-commit-sha>
      path: packages/tikcare_mobile_analytics
```

1. Select the approved HTTPS endpoint, client-scoped credential and build metadata in the app. Initialize the tracker only when the app's analytics switch and environment policy approve all inputs.
2. Build `MobileAnalyticsTracker` with the primary account callback and the host's analytics account-ID validator. Supply `AnalyticsJsonSender.send` using an isolated HTTP client and the approved ingest headers. Keep member JWTs, cookies, service credentials and company-managed configuration outside the SDK.
3. Forward account changes and resolve consent only from that account's authoritative store. Pair `beginConsentRead` with `finishConsentRead` and `beginConsentWrite` with `finishConsentWrite` using the returned revisions. Pass null when consent cannot be established. Start `AnalyticsLifecycle` with the host read callback after Flutter binding initialization. Dispose the lifecycle and tracker and close the HTTP client when shutting down.
4. Define sanitized event names, normalized paths and bounded properties in the app. Never send raw navigation parameters, member-entered text, health values or raw errors. Use `beginJourney` and the returned epoch for asynchronous event sequences. A logout, switch or withdrawal invalidates the sequence. Delivery retries use the original event IDs, so the collector must deduplicate them.

The package sends `{"events":[...]}` by default. The collector must agree on the envelope, credential, identity format, app partition, schema and supported platforms before enabling the host. Withdrawal cancels work still controlled by the client. An event already accepted by a collector requires the host's data-handling process.

## MindVault

Implement a MindVault-specific event mapper, route policy, explicit-consent adapter and disabled-by-default build config. Use its approved analytics app registration and endpoint when available. Keep those inputs outside this package. The reading-app fixture in `test/synthetic_app_test.dart` shows an isolated second integration with different account IDs, routes, event names and mock credentials. No MindVault registration or app changes are needed for that example.

## Sessions and tests

A session expires after 30 minutes of inactivity. Returning to the foreground requires a fresh consent check and cancels in-flight work. While the check runs, the SDK pauses collection and holds up to 100 previously authorized events in memory, including the interrupted batch. A successful check for the same account keeps a recent session and resumes delivery using the original event IDs. The host must finish failed reads with a null decision. Failure, withdrawal, any consent write, logout or account change clears the queue and session. Use `markLaunch` only for a fixed action and route on an authenticated launch. No notification payload belongs in the SDK.

From this directory, run `flutter pub get`, `flutter analyze` and `flutter test`. The tests use an in-memory transport and synthetic accounts.

## Optional control tracking

A host can pass a `ControlCapture` to the tracker with a constant page and element ID catalog and a remote policy loader. Wrap the real control in `TrackedControl`, forward the builder's callback (including null), and use the tracker's `controlEpoch` and `controlEvent` methods. Keep the host page mapper and collector allowlist aligned. The package does not inspect labels, input values or tap locations.

- `element_clicked` records activation, including accessible actions. `element_viewed` is an estimate based on at least half the enabled control being visible for one continuous second in the foreground. The widget counts once per mount and consent epoch. Arbitrary overlapping widgets can still obscure pixels.
- The client checks the policy after consent and refreshes on demand after five minutes. Network errors disable controls for one minute before retry. Only the ingest key is sent for configuration. The policy uses boolean `clicks` and `views`, a list of allowed `pages` and an integer `sampleRate` from 0 to 100. Both events use one random draw per consent epoch.
- Without a policy or a matching allowlisted ID both events stay off. A disabled control keeps its null callback. Account changes and consent withdrawal cancel pending loads and clear the queue.
