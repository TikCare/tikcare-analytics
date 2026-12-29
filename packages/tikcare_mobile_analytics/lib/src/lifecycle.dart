import 'dart:async';

import 'package:flutter/widgets.dart';

import 'tracker.dart';

/// Starts periodic delivery and revalidates host consent on foreground return.
class AnalyticsLifecycle with WidgetsBindingObserver {
  AnalyticsLifecycle(this.tracker, this.readConsent);

  final MobileAnalyticsTracker tracker;
  final Future<void> Function() readConsent;
  Timer? _timer;
  bool _background = false;

  void start() {
    if (_timer != null) return;
    WidgetsBinding.instance.addObserver(this);
    _timer = Timer.periodic(
        const Duration(seconds: 10), (_) => unawaited(tracker.flush()));
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden ||
        state == AppLifecycleState.detached) {
      _background = true;
      unawaited(tracker.flush());
    } else if (state == AppLifecycleState.resumed && _background) {
      _background = false;
      if (tracker.prepareConsentRefresh()) {
        unawaited(Future<void>.sync(readConsent).catchError((_) {}));
      }
    }
  }

  void dispose() {
    if (_timer == null) return;
    _timer?.cancel();
    _timer = null;
    _background = false;
    WidgetsBinding.instance.removeObserver(this);
  }
}
