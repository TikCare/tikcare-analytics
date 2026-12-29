import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tikcare_mobile_analytics/src/tracked_control.dart';

void main() {
  const second = Duration(seconds: 1);
  const half = Duration(milliseconds: 500);
  late List<String> events;
  late int? epoch;
  late bool views, accept, broken;
  late int pressed;

  setUp(() {
    events = [];
    epoch = 1;
    views = accept = true;
    broken = false;
    pressed = 0;
  });

  Widget control({bool enabled = true, String id = 'generate', Key? key}) =>
      TrackedControl(
        key: key,
        elementId: id,
        onPressed: enabled ? () => pressed++ : null,
        activeEpoch: () => epoch,
        viewsEnabled: () => views,
        emit: (event, element, account) {
          if (broken) throw StateError('analytics unavailable');
          if (accept) events.add('$event:$element:$account');
          return accept;
        },
        builder: (_, callback) => SizedBox.square(
          dimension: 100,
          child: TextButton(
            onPressed: callback,
            child: const Text('private label'),
          ),
        ),
      );

  Widget app(Widget child) => MaterialApp(
        home: Scaffold(body: Center(child: child)),
      );

  testWidgets('counts completed activations, not cancelled gestures or labels',
      (tester) async {
    views = false;
    await tester.pumpWidget(app(control()));
    final button = find.byType(TextButton);
    final gesture = await tester.startGesture(tester.getCenter(button));
    await gesture.cancel();
    await tester.pump(second);
    expect(events, isEmpty);
    expect(pressed, 0);
    await tester.tap(button);
    expect(events, ['element_clicked:generate:1']);
    broken = true;
    await tester.tap(button);
    expect(pressed, 2);
    await tester.pumpWidget(app(control(enabled: false)));
    expect(tester.widget<TextButton>(button).onPressed, isNull);
    await tester.tap(button);
    expect(pressed, 2);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('requires a continuous second at least half inside the viewport',
      (tester) async {
    final scroll = ScrollController();
    await tester.pumpWidget(app(SizedBox.square(
      dimension: 100,
      child: SingleChildScrollView(
        controller: scroll,
        child: Column(children: [
          const SizedBox(height: 100),
          control(),
          const SizedBox(height: 100),
        ]),
      ),
    )));
    scroll.jumpTo(49);
    await tester.pump();
    await tester.pump(second);
    expect(events, isEmpty);
    scroll.jumpTo(50);
    await tester.pump();
    await tester.pump(half);
    scroll.jumpTo(0);
    await tester.pump();
    scroll.jumpTo(100);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 999));
    expect(events, isEmpty);
    await tester.pump(const Duration(milliseconds: 1));
    expect(events, ['element_viewed:generate:1']);
    scroll.jumpTo(0);
    await tester.pump();
    scroll.jumpTo(100);
    await tester.pump();
    await tester.pump(second);
    expect(events, hasLength(1));
    await tester.pumpWidget(const SizedBox.shrink());
    scroll.dispose();
  });

  testWidgets('consent and account changes reset dwell without a rebuild',
      (tester) async {
    epoch = null;
    await tester.pumpWidget(app(control()));
    await tester.tap(find.byType(TextButton));
    await tester.pump(second);
    expect(pressed, 1);
    expect(events, isEmpty);
    epoch = 2;
    await tester.pump(half);
    epoch = 3;
    await tester.pump(half);
    await tester.pump(const Duration(milliseconds: 300));
    expect(events, isEmpty);
    await tester.pump(half);
    expect(events, ['element_viewed:generate:3']);
    await tester.pumpWidget(app(control()));
    await tester.pump(second);
    expect(events, hasLength(1));
    epoch = 4;
    await tester.pump(half);
    await tester.pump(second);
    expect(events.last, 'element_viewed:generate:4');
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('disabled, offstage and background intervals cancel dwell',
      (tester) async {
    Widget tree({bool hidden = false, bool enabled = true}) =>
        app(Offstage(offstage: hidden, child: control(enabled: enabled)));
    await tester.pumpWidget(tree());
    await tester.pump(half);
    await tester.pumpWidget(tree(enabled: false));
    await tester.pump(second);
    await tester.pumpWidget(tree(hidden: true));
    await tester.pump(second);
    expect(events, isEmpty);
    await tester.pumpWidget(tree());
    await tester.pump(half);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump(second);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    await tester.pump(half);
    expect(events, isEmpty);
    await tester.pump(half);
    expect(events, ['element_viewed:generate:1']);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('covered route cannot count time behind a dialog',
      (tester) async {
    await tester.pumpWidget(app(control()));
    await tester.pump(half);
    final context = tester.element(find.byType(TextButton));
    showDialog<void>(
      context: context,
      builder: (_) => const AlertDialog(title: Text('Cover')),
    );
    await tester.pumpAndSettle();
    await tester.pump(second);
    expect(events, isEmpty);
    Navigator.of(context).pop();
    await tester.pumpAndSettle();
    await tester.pump(half);
    expect(events, isEmpty);
    await tester.pump(second);
    expect(events, ['element_viewed:generate:1']);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('rejected exposure can retry, disposal cancels pending work',
      (tester) async {
    accept = false;
    await tester.pumpWidget(app(control()));
    await tester.pump(second);
    expect(events, isEmpty);
    accept = true;
    await tester.pump(second);
    await tester.pump(second);
    expect(events, ['element_viewed:generate:1']);
    await tester.pumpWidget(app(control(id: 'other')));
    await tester.pump(half);
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump(second);
    expect(events, hasLength(1));
  });

  testWidgets('reparented controls resubscribe and start a fresh dwell',
      (tester) async {
    final key = GlobalKey();
    await tester.pumpWidget(app(control(key: key)));
    final state = key.currentState;
    await tester.pump(half);
    await tester.pumpWidget(app(Align(child: control(key: key))));
    expect(key.currentState, same(state));
    await tester.pump(half);
    expect(events, isEmpty);
    await tester.pump(half);
    expect(events, ['element_viewed:generate:1']);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
