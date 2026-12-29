import 'dart:async';

import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';

/// Wraps the actual activation callback, including keyboard and accessibility
/// actions. Use stable, allowlisted IDs. Do not derive IDs from displayed text.
class TrackedControl extends StatefulWidget {
  const TrackedControl({
    super.key,
    required this.elementId,
    required this.onPressed,
    required this.builder,
    required this.activeEpoch,
    required this.emit,
    this.viewsEnabled,
  });

  final String elementId;
  final VoidCallback? onPressed;
  final Widget Function(BuildContext, VoidCallback?) builder;

  /// Null while the session is ineligible. Change the epoch on every account
  /// or consent transition, even if the same account signs in again.
  final int? Function() activeEpoch;
  final bool Function()? viewsEnabled;

  /// Returns true only when the event was accepted for delivery.
  final bool Function(String eventName, String elementId, int epoch) emit;

  @override
  State<TrackedControl> createState() => _TrackedControlState();
}

// One low-frequency policy/epoch check for all enabled controls. Frame checks
// never request a frame and stop when there is no dwell in progress.
class _ExposureClock with WidgetsBindingObserver {
  static final instance = _ExposureClock();
  final _controls = <_TrackedControlState>{};
  Timer? _poll;
  bool _scheduled = false;

  void add(_TrackedControlState state) {
    if (_controls.isEmpty) {
      WidgetsBinding.instance.addObserver(this);
      _resume();
    }
    _controls.add(state);
    afterLayout();
  }

  void remove(_TrackedControlState state) {
    state.cancelDwell();
    if (_controls.remove(state) && _controls.isEmpty) {
      WidgetsBinding.instance.removeObserver(this);
      _poll?.cancel();
      _poll = null;
      _scheduled = false;
    }
  }

  void _resume() {
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    if (lifecycle != null && lifecycle != AppLifecycleState.resumed) return;
    _poll ??=
        Timer.periodic(const Duration(milliseconds: 250), (_) => _sample());
    afterLayout();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _resume();
      // A stationary page may have no pending frame after resuming. Start its
      // fresh dwell now and recheck geometry after the next layout.
      _sample();
      return;
    }
    _poll?.cancel();
    _poll = null;
    _scheduled = false;
    for (final control in _controls) {
      control.cancelDwell();
    }
  }

  void afterLayout() {
    if (_scheduled || _poll == null) return;
    final poll = _poll;
    _scheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (poll != _poll) return;
      _scheduled = false;
      _sample();
    });
  }

  void _sample() {
    if (_poll == null) return;
    var waiting = false;
    for (final control in _controls) {
      control.sample();
      waiting |= control._dwell != null;
    }
    if (waiting) afterLayout();
  }
}

class _TrackedControlState extends State<TrackedControl> {
  Timer? _dwell;
  int? _pendingEpoch, _viewedEpoch;
  ModalRoute<dynamic>? _route;
  ScrollPosition? _scroll;
  bool _tickerEnabled = false;
  final _clock = _ExposureClock.instance;

  @override
  void activate() {
    super.activate();
    _sync();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final route = ModalRoute.of(context);
    if (_route != route) cancelDwell();
    _route = route;
    _tickerEnabled = TickerMode.of(context);
    _scroll?.removeListener(_clock.afterLayout);
    _scroll = Scrollable.maybeOf(context)?.position;
    _scroll?.addListener(_clock.afterLayout);
    _sync();
  }

  @override
  void didUpdateWidget(TrackedControl oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.elementId != widget.elementId) {
      cancelDwell();
      _viewedEpoch = null;
    }
    _sync();
  }

  void _sync() {
    if (widget.onPressed == null || !_tickerEnabled) {
      _clock.remove(this);
    } else {
      _clock.add(this);
    }
  }

  @override
  void deactivate() {
    _scroll?.removeListener(_clock.afterLayout);
    _scroll = null;
    _clock.remove(this);
    super.deactivate();
  }

  void cancelDwell() {
    _dwell?.cancel();
    _dwell = null;
    _pendingEpoch = null;
  }

  void sample({bool elapsed = false}) {
    try {
      final epoch = widget.activeEpoch();
      if (epoch == null ||
          epoch == _viewedEpoch ||
          widget.viewsEnabled?.call() == false ||
          !_visible()) {
        cancelDwell();
        return;
      }
      if (_pendingEpoch == epoch) {
        if (!elapsed) return;
        cancelDwell();
        if (widget.emit('element_viewed', widget.elementId, epoch)) {
          _viewedEpoch = epoch;
        }
        return;
      }
      cancelDwell();
      _pendingEpoch = epoch;
      _dwell = Timer(const Duration(seconds: 1), () => sample(elapsed: true));
    } catch (_) {
      cancelDwell();
    }
  }

  // Geometry is transient and local. Only the allowlisted ID reaches emit.
  bool _visible() {
    final route = _route;
    if (route != null &&
        (!route.isCurrent ||
            route.offstage ||
            route.animation?.isCompleted == false ||
            route.secondaryAnimation?.isDismissed == false)) return false;
    final box = context.findRenderObject();
    if (box is! RenderBox ||
        !box.attached ||
        !box.hasSize ||
        box.size.isEmpty) {
      return false;
    }
    final bounds = MatrixUtils.transformRect(
        box.getTransformTo(null), Offset.zero & box.size);
    if (!bounds.isFinite || bounds.isEmpty) return false;
    var visible = bounds;
    RenderObject child = box;
    while (child.parent != null) {
      final parent = child.parent!;
      if (!parent.paintsChild(child)) return false;
      if (parent is RenderIndexedStack) {
        RenderBox? selected = parent.firstChild;
        final index = parent.index;
        if (index == null) return false;
        for (var i = 0; i < index && selected != null; i++) {
          selected = parent.childAfter(selected);
        }
        if (selected != child) return false;
      }
      if (parent is RenderView) {
        visible = visible.intersect(Offset.zero & parent.size);
      } else {
        final clip = parent.describeApproximatePaintClip(child);
        if (clip != null) {
          visible = visible.intersect(
              MatrixUtils.transformRect(parent.getTransformTo(null), clip));
        }
      }
      if (visible.isEmpty) return false;
      child = parent;
    }
    return visible.width * visible.height >= bounds.width * bounds.height / 2;
  }

  void _press() {
    final callback = widget.onPressed;
    if (callback == null) return;
    try {
      final epoch = widget.activeEpoch();
      if (epoch != null)
        widget.emit('element_clicked', widget.elementId, epoch);
    } catch (_) {
      // Analytics cannot suppress the control's action.
    }
    callback();
  }

  @override
  Widget build(BuildContext context) =>
      widget.builder(context, widget.onPressed == null ? null : _press);
}
