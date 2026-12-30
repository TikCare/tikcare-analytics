import 'dart:async';
import 'dart:math';

import 'control_capture.dart';

typedef AnalyticsJson = Map<String, dynamic>;
typedef AnalyticsSender = Future<bool> Function(
    List<AnalyticsJson> events, Future<void> cancelled);

/// An allowlisted event assembled by the host. Never pass raw routes, user
/// input, errors, credentials, or clinical data into this object.
class AnalyticsEvent {
  const AnalyticsEvent(this.name, this.path,
      {this.type = 'track', this.properties = const {}});

  final String name, path, type;
  final Map<String, Object> properties;
}

/// Consent and the delivery queue are scoped to the primary authenticated
/// account. No durable storage, device identifiers, or pre-consent event queue.
class MobileAnalyticsTracker {
  MobileAnalyticsTracker({
    required this.environment,
    required this.appVersion,
    required this.platform,
    required bool Function(String) acceptsAccount,
    required String? Function() currentUser,
    required AnalyticsSender send,
    this.controls,
    DateTime Function()? now,
  })  : _acceptsAccount = acceptsAccount,
        _currentUser = currentUser,
        _send = send,
        _now = now ?? DateTime.now;

  final String environment, appVersion, platform;
  final bool Function(String) _acceptsAccount;
  final String? Function() _currentUser;
  final AnalyticsSender _send;
  final ControlCapture? controls;
  final DateTime Function() _now;
  static const _batchSize = 20, _queueLimit = 100;
  String? _account, _session;
  DateTime? _lastEventAt;
  bool _granted = false, _resolved = false, _closed = false;
  int _revision = 0, _epoch = 0, _dropped = 0;
  int? _pendingWrite;
  AnalyticsEvent? _authSuccess;
  ({String name, String path})? _launch;
  bool _authHandled = false;
  final _queue = <AnalyticsJson>[];
  Completer<void>? _abort;
  Future<void>? _flushing;

  void accountChanged(String? id) {
    if (id != null && !_acceptsAccount(id)) id = null;
    if (_account == id) return;
    _account = id;
    _revision++;
    _pendingWrite = null;
    _authSuccess = null;
    _authHandled = false;
    _resolved = false;
    _deny();
  }

  void _syncAccount() {
    try {
      accountChanged(_currentUser());
    } catch (_) {
      accountChanged(null);
    }
  }

  bool get _canTrack => !_closed && _account != null && _granted;

  void _suspend() {
    _launch = null;
    controls?.disable();
    _granted = false;
    _epoch++;
    final abort = _abort;
    if (abort != null && !abort.isCompleted) abort.complete();
  }

  void _deny() {
    _suspend();
    _queue.clear();
    _session = null;
    _lastEventAt = null;
    _dropped = 0;
  }

  /// The revision rejects stale reads after a write or account switch,
  /// including a switch away and back to the same account.
  int? beginConsentRead() {
    _syncAccount();
    if (_closed || _account == null || _pendingWrite != null) return null;
    return ++_revision;
  }

  void finishConsentRead(int? revision, bool? granted) {
    _syncAccount();
    if (revision == null || revision != _revision) return;
    _resolveConsent(granted);
  }

  int? beginConsentWrite() {
    _syncAccount();
    if (_closed || _account == null) return null;
    _deny();
    _resolved = false;
    _authSuccess = null;
    return _pendingWrite = ++_revision;
  }

  void finishConsentWrite(int? revision, bool? granted) {
    _syncAccount();
    if (revision == null ||
        revision != _revision ||
        revision != _pendingWrite) {
      return;
    }
    _pendingWrite = null;
    _resolveConsent(granted);
  }

  /// Recheck stored consent after returning from the background. Pending
  /// writes own consent until they finish, so do not race the write.
  bool prepareConsentRefresh() {
    _syncAccount();
    if (_closed || _account == null || !_resolved || _pendingWrite != null) {
      return false;
    }
    _resolved = false;
    _revision++;
    // Freeze only previously authorized events. No collection or delivery
    // can resume until this account has a fresh, affirmative decision.
    _suspend();
    return true;
  }

  void _resolveConsent(bool? granted) {
    if (_closed) return;
    _resolved = true;
    if (granted == true) {
      final resumeQueue = !_granted && _queue.isNotEmpty;
      _granted = true;
      controls?.enable();
      if (resumeQueue) unawaited(flush());
    } else {
      _deny();
    }
    final success = _authSuccess;
    _authSuccess = null;
    if (success != null && _canTrack) {
      track(success);
    }
    final launch = _launch;
    _launch = null;
    if (launch != null && _canTrack) {
      track(AnalyticsEvent(launch.name, launch.path));
    }
  }

  /// For a launch action on an already signed-in account. Only the static
  /// action and route can wait for the initial read or foreground refresh.
  /// Never retain a notification payload, timestamp or external identifier.
  void markLaunch(String name, String path) {
    _syncAccount();
    if (_closed || _account == null || _pendingWrite != null) return;
    if (_canTrack) {
      track(AnalyticsEvent(name, path));
    } else if (!_resolved) {
      _launch = (name: name, path: path);
    }
  }

  /// This is an auth transition marker, not a queued event. Only the first
  /// authoritative consent result can authorize it. A later opt-in cannot
  /// resurrect a failed, unknown, or declined login/signup event.
  void markAuthSuccess(AnalyticsEvent event, String? account) {
    _syncAccount();
    if (_closed || account == null || _account != account || _authHandled) {
      return;
    }
    _authHandled = true;
    if (_canTrack) {
      track(event);
    } else if (!_resolved && _pendingWrite == null) {
      _authSuccess = event;
    }
  }

  /// Capture before starting an asynchronous journey. An account change or
  /// consent withdrawal invalidates its epoch.
  int? beginJourney() {
    _syncAccount();
    return _canTrack ? _epoch : null;
  }

  int? controlEpoch(String path, String id, {String? event}) {
    final epoch = beginJourney();
    if (epoch == null || controls?.allows(path, id, event: event) != true) {
      return null;
    }
    return epoch;
  }

  bool controlEvent(String name, String path, String id, int epoch) {
    if (controlEpoch(path, id, event: name) != epoch) return false;
    return _enqueue(AnalyticsEvent(name, path), epoch: epoch, elementId: id);
  }

  void track(AnalyticsEvent event, {int? epoch}) {
    _enqueue(event, epoch: epoch);
  }

  bool _enqueue(AnalyticsEvent event, {int? epoch, String? elementId}) {
    try {
      _syncAccount();
      if (!_canTrack || (epoch != null && epoch != _epoch)) return false;
      if (_queue.length >= _queueLimit) {
        _dropped++;
        return false;
      }
      final now = _now().toUtc();
      if (_session == null ||
          _lastEventAt == null ||
          now.difference(_lastEventAt!) >= const Duration(minutes: 30)) {
        _session = _uuidV7(now);
      }
      _lastEventAt = now;
      _queue.add({
        'event_id': _uuidV7(now),
        'event_name': event.name,
        'event_type': event.type,
        'environment': environment,
        'app_version': appVersion,
        'source': 'mobile',
        'occurred_at': now.toIso8601String(),
        'user_id': _account,
        'session_id': _session,
        'page_path': event.path,
        if (elementId != null) 'element_id': elementId,
        'properties': {
          ...event.properties,
          'platform': platform,
          if (_dropped > 0) 'dropped_since_last': _dropped,
        },
      });
      _dropped = 0;
      if (_queue.length >= _batchSize) unawaited(flush());
      return true;
    } catch (_) {
      // Analytics has no effect on the clinical or authentication flow.
      return false;
    }
  }

  Future<void> flush() {
    _syncAccount();
    if (!_canTrack || _queue.isEmpty) return Future.value();
    return _flushing ??= Future<void>.microtask(_drain).whenComplete(() {
      _flushing = null;
      // A foreground grant can arrive between _drain returning and this
      // completion. In that case its flush joined the old future.
      if (_canTrack && _queue.isNotEmpty) unawaited(flush());
    });
  }

  Future<void> _drain() async {
    while (_canTrack && _queue.isNotEmpty) {
      _syncAccount();
      if (!_canTrack || _queue.isEmpty) return;
      final epoch = _epoch;
      // Keep this batch inside the bounded queue while sending. A consent
      // recheck may interrupt it. Retry with the original IDs on regrant.
      final batch = _queue.take(_batchSize).toList(growable: false);
      final abort = _abort = Completer<void>();
      var delivered = false;
      for (var attempt = 0; attempt < 2; attempt++) {
        _syncAccount();
        if (!_canTrack || epoch != _epoch) break;
        try {
          delivered = await _send(batch, abort.future);
        } catch (_) {
          delivered = false;
        }
        if (delivered) break;
      }
      if (identical(_abort, abort)) _abort = null;
      _syncAccount();
      // A write, logout or failed read clears the old queue. A late
      // completion must never consume a different account's events.
      if (_queue.isEmpty || !identical(_queue.first, batch.first)) continue;
      if (!delivered && epoch != _epoch) continue;
      _queue.removeRange(0, batch.length);
      if (!delivered) {
        _dropped += batch.length;
        for (final event in batch) {
          _dropped += (event['properties']['dropped_since_last'] as int?) ?? 0;
        }
      }
    }
  }

  void dispose() {
    _closed = true;
    _authSuccess = null;
    _deny();
  }
}

String _uuidV7(DateTime time) {
  final random = Random.secure();
  final bytes = List<int>.generate(16, (_) => random.nextInt(256));
  final millis = time.millisecondsSinceEpoch;
  for (var i = 0; i < 6; i++) {
    bytes[i] = (millis >> ((5 - i) * 8)) & 255;
  }
  bytes[6] = (bytes[6] & 15) | 0x70;
  bytes[8] = (bytes[8] & 63) | 0x80;
  final hex = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}
