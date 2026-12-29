import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:tikcare_mobile_analytics/tikcare_mobile_analytics.dart';

void main() {
  testWidgets('reading app owns its events, policy and stored consent',
      (tester) async {
    String? account = 'reader-1';
    var rereads = 0;
    final requests = <http.Request>[];
    final client = MockClient((request) async {
      requests.add(request);
      return http.Response('{}', requests.length == 1 ? 503 : 200);
    });
    addTearDown(client.close);
    final sender = AnalyticsJsonSender(
        Uri.https('reader.invalid', '/analytics'), client,
        headers: {'x-fixture-key': 'synthetic'});
    final tracker = MobileAnalyticsTracker(
      currentUser: () => account,
      acceptsAccount: (id) => RegExp(r'^reader-[0-9]+$').hasMatch(id),
      environment: 'fixture',
      platform: 'ios',
      appVersion: 'test-app',
      send: sender.send,
    );
    final lifecycle = AnalyticsLifecycle(tracker, () async {
      rereads++;
      tracker.finishConsentRead(tracker.beginConsentRead(), false);
    });
    lifecycle.start();
    addTearDown(() {
      lifecycle.dispose();
      tracker.dispose();
    });

    const opened = AnalyticsEvent('library_opened', '/library',
        type: 'page', properties: {'shelf_count': 2});
    tracker.track(opened);
    await tracker.flush();
    expect(requests, isEmpty);

    tracker.finishConsentRead(tracker.beginConsentRead(), true);
    final journey = tracker.beginJourney()!;
    tracker.track(opened, epoch: journey);
    await tester.pump(const Duration(seconds: 10));
    await tracker.flush();
    expect(requests, hasLength(2));
    for (final request in requests) {
      expect(request.url, Uri.https('reader.invalid', '/analytics'));
      expect(request.followRedirects, isFalse);
      expect(request.headers['x-fixture-key'], 'synthetic');
      expect(request.headers.containsKey('authorization'), isFalse);
    }
    expect(requests[0].body, requests[1].body);
    final events = (jsonDecode(requests.first.body) as Map)['events'] as List;
    expect(events, hasLength(1));
    expect(events.single, containsPair('event_name', 'library_opened'));
    expect(events.single, containsPair('user_id', 'reader-1'));
    expect(events.single, containsPair('page_path', '/library'));

    lifecycle.didChangeAppLifecycleState(AppLifecycleState.paused);
    lifecycle.didChangeAppLifecycleState(AppLifecycleState.resumed);
    await tester.pump();
    expect(rereads, 1);
    tracker.track(opened);
    await tracker.flush();
    expect(requests, hasLength(2));

    account = 'reader-2';
    tracker.finishConsentRead(tracker.beginConsentRead(), true);
    tracker.track(opened, epoch: journey);
    await tracker.flush();
    expect(requests, hasLength(2));
    tracker.track(opened);
    await tracker.flush();
    expect(requests.last.body, isNot(contains('reader-1')));
    expect(requests.last.body, contains('reader-2'));
    lifecycle.dispose();
  });

  test('withdrawal aborts an in-flight batch and suppresses retry', () async {
    final started = Completer<void>();
    final tracker = MobileAnalyticsTracker(
      currentUser: () => 'fixture-account',
      acceptsAccount: (id) => id == 'fixture-account',
      environment: 'fixture',
      platform: 'android',
      appVersion: 'test-app',
      send: (_, cancelled) async {
        started.complete();
        await cancelled;
        return false;
      },
    );
    addTearDown(tracker.dispose);
    tracker.finishConsentRead(tracker.beginConsentRead(), true);
    tracker.track(const AnalyticsEvent('item_opened', '/item'));
    final flushing = tracker.flush();
    await started.future;
    tracker.finishConsentWrite(tracker.beginConsentWrite(), false);
    await flushing;
    expect(tracker.beginJourney(), isNull);
  });
}
