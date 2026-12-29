import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'tracker.dart';

/// Dedicated JSON sender. The host approves the endpoint and supplies headers.
class AnalyticsJsonSender {
  AnalyticsJsonSender(this.endpoint, this.client,
      {required Map<String, String> headers})
      : _headers = Map.unmodifiable(headers);

  final Uri endpoint;
  final Map<String, String> _headers;
  final http.Client client;

  Future<bool> send(List<AnalyticsJson> events, Future<void> cancelled) async {
    final expired = Completer<void>();
    const timeout = Duration(seconds: 8);
    final timer = Timer(timeout, expired.complete);
    try {
      final request = http.AbortableRequest('POST', endpoint,
          abortTrigger: Future.any([cancelled, expired.future]))
        ..followRedirects = false
        ..headers.addAll({
          'Content-Type': 'application/json',
          ..._headers,
        })
        ..body = jsonEncode({'events': events});
      final response = await client.send(request).timeout(timeout);
      await response.stream.drain<void>().timeout(timeout);
      return response.statusCode >= 200 && response.statusCode < 300;
    } finally {
      timer.cancel();
    }
  }
}
