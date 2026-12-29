import 'package:flutter_test/flutter_test.dart';
import 'package:tikcare_mobile_analytics/tikcare_mobile_analytics.dart';

void main() {
  late MobileAnalyticsTracker tracker;
  late List<AnalyticsJson> sent;
  late DateTime now;
  String? user;
  void resolve(bool? grant) =>
      tracker.finishConsentRead(tracker.beginConsentRead(), grant);

  setUp(() {
    sent = [];
    now = DateTime.utc(2026);
    user = 'a';
    tracker = MobileAnalyticsTracker(
      environment: 'fixture',
      appVersion: 'test',
      platform: 'ios',
      now: () => now,
      acceptsAccount: (id) => id.isNotEmpty,
      currentUser: () => user,
      send: (batch, _) async {
        sent.addAll(batch);
        return true;
      },
    );
  });
  tearDown(() => tracker.dispose());

  test('foreground checks preserve only a still-authorized recent session',
      () async {
    resolve(true);
    final original = tracker.beginJourney()!;
    const view = AnalyticsEvent('opened', '/library');
    tracker.track(view);
    await tracker.flush();
    for (final gap in [2, 30]) {
      now = now.add(Duration(minutes: gap));
      expect(tracker.prepareConsentRefresh(), isTrue);
      expect(tracker.beginJourney(), isNull);
      tracker.track(view);
      resolve(true);
      tracker.track(view, epoch: original);
      tracker.track(view);
      await tracker.flush();
    }
    expect(sent, hasLength(3));
    expect(sent[1]['session_id'], sent[0]['session_id']);
    expect(sent[2]['session_id'], isNot(sent[1]['session_id']));
    tracker.prepareConsentRefresh();
    resolve(null);
    resolve(true);
    tracker.track(view);
    await tracker.flush();
    expect(sent[3]['session_id'], isNot(sent[2]['session_id']));
  });

  test('launch waits for a grant on the same authenticated account', () async {
    tracker.markLaunch('alert_opened', '/alerts');
    await tracker.flush();
    expect(sent, isEmpty);
    resolve(true);
    resolve(true);
    await tracker.flush();
    expect(sent.single['event_name'], 'alert_opened');
    expect(sent.single['properties'], {'platform': 'ios'});
    tracker.prepareConsentRefresh();
    tracker.markLaunch('alert_opened', '/alerts');
    user = 'b';
    resolve(true);
    tracker.prepareConsentRefresh();
    tracker.markLaunch('alert_opened', '/alerts');
    resolve(false);
    resolve(true);
    tracker.prepareConsentRefresh();
    tracker.markLaunch('alert_opened', '/alerts');
    tracker.finishConsentWrite(tracker.beginConsentWrite(), true);
    user = null;
    tracker.markLaunch('alert_opened', '/alerts');
    user = 'a';
    resolve(true);
    await tracker.flush();
    expect(sent, hasLength(1));
  });
}
