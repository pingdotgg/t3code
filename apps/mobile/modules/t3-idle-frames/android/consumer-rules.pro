# IdleFrames reads these by name.
-keep class com.facebook.react.modules.core.JavaTimerManager {
  java.lang.Object timerGuard;
  java.util.PriorityQueue timers;
}
-keep class com.facebook.react.modules.core.JavaTimerManager$Timer { long targetTime; }
-keep class com.facebook.react.modules.core.JavaTimerManager$TimerFrameCallback
-keep class com.facebook.react.fabric.FabricUIManager$DispatchUIFrameCallback
-keep class com.facebook.react.uimanager.events.FabricEventDispatcher$ScheduleDispatchFrameCallback
-keep class com.facebook.react.animated.NativeAnimatedModule$animatedFrameCallback$1
