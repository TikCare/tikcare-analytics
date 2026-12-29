import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:http/http.dart' as http;

/// Consent-scoped, in-memory control policy. Remote settings may narrow the
/// host's fixed catalog, never add IDs or read labels from widgets.
class ControlCapture {
  ControlCapture({
    required this.catalog,
    required this.load,
    DateTime Function()? now,
    int Function()? sample,
  })  : _now = now ?? DateTime.now,
        _sample = sample ?? (() => Random.secure().nextInt(100));

  final Map<String, Set<String>> catalog;
  final Future<Object?> Function(Future<void> cancelled) load;
  final DateTime Function() _now;
  final int Function() _sample;
  Completer<void>? _request;
  DateTime? _expires;
  int? _bucket;
  Set<String> _pages = const {};
  bool _views = false, _clicks = false;

  // A single draw for both event types across refreshes, never a persistent ID.
  void enable() {
    if (_bucket != null) return;
    try {
      _bucket = _sample();
      unawaited(_refresh());
    } catch (_) {
      disable();
    }
  }

  void disable() {
    _bucket = null;
    _expires = null;
    _pages = const {};
    _request?.complete();
    _request = null;
  }

  bool allows(String page, String id, {String? event}) {
    if (_bucket == null || catalog[page]?.contains(id) != true) return false;
    final expires = _expires;
    if (expires == null || !_now().isBefore(expires)) {
      if (_request == null) unawaited(_refresh());
      return false;
    }
    if (!_pages.contains(page)) return false;
    return switch (event) {
      'element_clicked' => _clicks,
      'element_viewed' => _views,
      null => _clicks || _views,
      _ => false,
    };
  }

  Future<void> _refresh() async {
    final current = _request = Completer<void>();
    _pages = const {};
    try {
      final data =
          await load(current.future).timeout(const Duration(seconds: 6));
      if (_request != current || _bucket == null) return;
      if (data is! Map || data.length != 4) return;
      final rate = data['sampleRate'], pages = data['pages'];
      if (data['clicks'] is! bool ||
          data['views'] is! bool ||
          rate is! int ||
          rate < 0 ||
          rate > 100 ||
          pages is! List ||
          !pages.every((p) => p is String && p.startsWith('/'))) return;
      _clicks = data['clicks'] as bool;
      _views = data['views'] as bool;
      if (_bucket! < rate)
        _pages = pages.whereType<String>().where(catalog.containsKey).toSet();
      _expires = _now().add(const Duration(minutes: 5));
    } catch (_) {
      // Network errors must not change existing tracking or interrupt the app.
    } finally {
      if (_request == current) {
        current.complete();
        _request = null;
        final expiry = _expires;
        if (expiry == null || !_now().isBefore(expiry)) {
          _expires = _now().add(const Duration(minutes: 1));
        }
      }
    }
  }

  /// Use only an approved collector URL. Never forward membership credentials.
  static Future<Object?> fetch(http.Client client, Uri endpoint,
      String ingestKey, Future<void> cancelled) async {
    final request = http.AbortableRequest(
        'GET', endpoint.replace(queryParameters: const {'config': 'controls'}),
        abortTrigger: cancelled)
      ..followRedirects = false
      ..headers['x-ingest-key'] = ingestKey;
    final reply = await client.send(request);
    if (reply.statusCode != 200) {
      await reply.stream.drain<void>();
      return null;
    }
    final bytes = <int>[];
    await for (final chunk in reply.stream) {
      if (bytes.length + chunk.length > 4096) return null;
      bytes.addAll(chunk);
    }
    return jsonDecode(utf8.decode(bytes));
  }
}
