import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:tikcare_mobile_analytics/tikcare_mobile_analytics.dart';

const catalog = {
  '/': {'open'},
  '/library': {'save'},
};
const policy = {
  'clicks': true,
  'views': true,
  'pages': ['/'],
  'sampleRate': 100,
};
Future<void> settle() => Future<void>.delayed(Duration.zero);

void main() {
  test('config fetch carries only ingest key and does not follow redirects',
      () async {
    final client = MockClient((request) async {
      expect(request.method, 'GET');
      expect(request.url.toString(),
          'https://example.invalid/events?config=controls');
      expect(request.followRedirects, isFalse);
      expect(request.headers, {'x-ingest-key': 'synthetic'});
      expect(request.body, isEmpty);
      return http.Response(jsonEncode(policy), 200);
    });
    final url = Uri.parse('https://example.invalid/events');
    final cancelled = Completer<void>();
    expect(
        await ControlCapture.fetch(client, url, 'synthetic', cancelled.future),
        policy);
    for (final response in [
      http.Response('{}', 401),
      http.Response(' ' * 4096 + '{}', 200)
    ]) {
      expect(
          await ControlCapture.fetch(MockClient((_) async => response), url,
              'synthetic', cancelled.future),
          isNull);
    }
  });

  test('remote flags only narrow local controls and invalid policies stay off',
      () async {
    for (final data in [
      null,
      {},
      {...policy, 'sampleRate': -1},
      {...policy, 'sampleRate': 101},
      {...policy, 'sampleRate': '100'},
      {...policy, 'pages': []},
      {...policy, 'clicks': 1},
      {...policy, 'views': false, 'clicks': false},
      {...policy, 'unexpected': true},
      {
        ...policy,
        'pages': ['/unknown']
      },
    ]) {
      final capture = ControlCapture(catalog: catalog, load: (_) async => data)
        ..enable();
      await settle();
      expect(capture.allows('/', 'open'), isFalse);
    }
  });

  test('one sample across refreshes, expires closed and retries after failure',
      () async {
    var now = DateTime.utc(2026);
    var draws = 0, requests = 0;
    final capture = ControlCapture(
        catalog: catalog,
        now: () => now,
        sample: () {
          draws++;
          return 19;
        },
        load: (_) async {
          requests++;
          if (requests == 1) return {...policy, 'sampleRate': 19};
          if (requests == 2) throw Exception('offline');
          return {...policy, 'sampleRate': 20, 'views': false};
        })
      ..enable()
      ..enable();
    await settle();
    expect(capture.allows('/', 'open'), isFalse);
    now = now.add(const Duration(minutes: 5));
    expect(capture.allows('/', 'open'), isFalse);
    await settle();
    expect(capture.allows('/', 'open'), isFalse);
    expect(requests, 2);
    now = now.add(const Duration(minutes: 1));
    expect(capture.allows('/', 'open'), isFalse);
    await settle();
    expect(capture.allows('/', 'open', event: 'element_clicked'), isTrue);
    expect(capture.allows('/', 'open', event: 'element_viewed'), isFalse);
    expect(capture.allows('/', 'open', event: 'other'), isFalse);
    expect(capture.allows('/', 'save'), isFalse);
    expect(capture.allows('/library', 'save'), isFalse);
    expect(requests, 3);
    expect(draws, 1);
  });

  test('consent, cancelled load, switched account and mixed batch', () async {
    var user = 'a';
    var cancelled = false;
    final first = Completer<Object?>();
    var requests = 0;
    final capture = ControlCapture(
        catalog: catalog,
        load: (cancel) async {
          requests++;
          if (requests > 1) return {...policy, 'clicks': false};
          unawaited(cancel.then((_) => cancelled = true));
          return first.future;
        });
    final sent = <AnalyticsJson>[];
    final tracker = MobileAnalyticsTracker(
      environment: 'development',
      appVersion: 'fixture',
      platform: 'ios',
      acceptsAccount: (_) => true,
      currentUser: () => user,
      controls: capture,
      send: (batch, _) async {
        sent.addAll(batch);
        return true;
      },
    );
    void consent(bool granted) =>
        tracker.finishConsentRead(tracker.beginConsentRead(), granted);
    consent(false);
    expect(tracker.controlEpoch('/', 'open'), isNull);
    expect(requests, 0);
    consent(true);
    final oldEpoch = tracker.beginJourney()!;
    user = 'b';
    consent(true);
    first.complete(policy);
    await settle();
    expect(cancelled, isTrue);
    final epoch = tracker.controlEpoch('/', 'open')!;
    expect(
        tracker.controlEvent('element_viewed', '/', 'open', oldEpoch), isFalse);
    expect(
        tracker.controlEvent('element_clicked', '/', 'open', epoch), isFalse);
    expect(tracker.controlEvent('element_viewed', '/', 'open', epoch), isTrue);
    tracker.track(const AnalyticsEvent('page_viewed', '/', type: 'page'));
    await tracker.flush();
    expect(sent.length, 2);
    expect(sent.first['element_id'], 'open');
    expect(sent.first['user_id'], 'b');
    expect(sent.first['properties'], {'platform': 'ios'});
    expect(sent.last.containsKey('element_id'), isFalse);
    expect(tracker.controlEvent('element_viewed', '/', 'open', epoch), isTrue);
    consent(false);
    expect(tracker.controlEvent('element_viewed', '/', 'open', epoch), isFalse);
    await tracker.flush();
    expect(sent.length, 2);
    final pending = tracker.beginConsentRead();
    tracker.dispose();
    tracker.finishConsentRead(pending, true);
    expect(requests, 2);
  });
}
