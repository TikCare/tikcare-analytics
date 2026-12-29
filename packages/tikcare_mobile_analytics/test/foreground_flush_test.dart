import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tikcare_mobile_analytics/tikcare_mobile_analytics.dart';

void main() {
  const original = AnalyticsEvent('read', '/library');
  const next = AnalyticsEvent('browse', '/browse');
  late MobileAnalyticsTracker tracker;
  late Completer<void> started;
  late Completer<void> interrupted;
  late Completer<bool> result;
  late List<List<AnalyticsJson>> attempts;
  String? user;
  void decision(bool? granted) =>
      tracker.finishConsentRead(tracker.beginConsentRead(), granted);

  setUp(() {
    attempts = [];
    started = Completer<void>();
    interrupted = Completer<void>();
    result = Completer<bool>();
    user = 'alice';
    tracker = MobileAnalyticsTracker(
      currentUser: () => user,
      acceptsAccount: (id) => id.isNotEmpty,
      environment: 'fixture',
      appVersion: '1',
      platform: 'android',
      send: (events, cancelled) async {
        attempts.add(events);
        if (attempts.length == 1) {
          started.complete();
          await cancelled;
          interrupted.complete();
          return result.future;
        }
        return true;
      },
    );
    decision(true);
  });

  tearDown(() => tracker.dispose());

  test('rapid resume retries authorized events with the same IDs in order',
      () async {
    final consent = Completer<bool>();
    final lifecycle = AnalyticsLifecycle(tracker, () async {
      final revision = tracker.beginConsentRead();
      tracker.finishConsentRead(revision, await consent.future);
    });
    tracker.track(original);
    lifecycle.didChangeAppLifecycleState(AppLifecycleState.hidden);
    await started.future;
    tracker.track(next);
    lifecycle.didChangeAppLifecycleState(AppLifecycleState.resumed);
    await interrupted.future;
    tracker.track(const AnalyticsEvent('ignore', '/while-unverified'));
    result.complete(false);
    await Future<void>.delayed(Duration.zero);
    await tracker.flush();
    expect(attempts, hasLength(1));
    consent.complete(true);
    await Future<void>.delayed(Duration.zero);
    expect(attempts, hasLength(2));
    expect(attempts.last.first, equals(attempts.first.single));
    expect(attempts.last.map((e) => e['page_path']), ['/library', '/browse']);
  });

  for (final delivered in [true, false]) {
    test('late delivery result after regrant (delivered=$delivered)', () async {
      tracker.track(original);
      final draining = tracker.flush();
      await started.future;
      expect(tracker.prepareConsentRefresh(), isTrue);
      decision(true);
      tracker.track(next);
      result.complete(delivered);
      await draining;
      expect(attempts, hasLength(2));
      expect(attempts.last.map((e) => e['page_path']),
          [if (!delivered) '/library', '/browse']);
      if (!delivered) expect(attempts.last.first, attempts.first.single);
    });
  }

  for (final change in ['denied', 'unknown', 'logout', 'switched', 'write']) {
    test('refresh discards an interrupted batch on $change', () async {
      tracker.track(original);
      final draining = tracker.flush();
      await started.future;
      tracker.track(original);
      tracker.prepareConsentRefresh();
      final stale = tracker.beginConsentRead();
      switch (change) {
        case 'denied':
          decision(false);
        case 'unknown':
          decision(null);
        case 'logout':
          tracker.accountChanged(null);
        case 'switched':
          user = 'bob';
          tracker.accountChanged(user);
        case 'write':
          tracker.finishConsentWrite(tracker.beginConsentWrite(), false);
      }
      tracker.finishConsentRead(stale, true);
      expect(tracker.beginJourney(), isNull);
      decision(true);
      tracker.track(next);
      result.complete(false);
      await draining;
      expect(attempts, hasLength(2));
      expect(attempts.last.single['page_path'], '/browse');
      expect(attempts.last.single['user_id'], user);
      expect(attempts.last.single['session_id'],
          isNot(attempts.first.single['session_id']));
    });
  }

  test('overflow remains bounded and reported across refresh', () async {
    tracker.track(original);
    final draining = tracker.flush();
    await started.future;
    for (var i = 0; i < 101; ++i) {
      tracker.track(next);
    }
    tracker.prepareConsentRefresh();
    result.complete(false);
    await draining;
    decision(true);
    await tracker.flush();
    expect(attempts.skip(1).expand((batch) => batch), hasLength(100));
    expect(attempts.every((batch) => batch.length <= 20), isTrue);
    tracker.track(next);
    await tracker.flush();
    expect(attempts.last.single['properties']['dropped_since_last'], 2);
  });
}
