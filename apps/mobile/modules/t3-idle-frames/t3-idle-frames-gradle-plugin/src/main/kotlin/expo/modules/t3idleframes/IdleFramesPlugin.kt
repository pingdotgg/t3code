package expo.modules.t3idleframes

import com.android.build.api.instrumentation.AsmClassVisitorFactory
import com.android.build.api.instrumentation.ClassContext
import com.android.build.api.instrumentation.ClassData
import com.android.build.api.instrumentation.InstrumentationParameters
import com.android.build.api.instrumentation.InstrumentationScope
import com.android.build.api.variant.AndroidComponentsExtension
import com.facebook.react.ReactExtension
import org.gradle.api.GradleException
import org.gradle.api.Plugin
import org.gradle.api.Project
import org.objectweb.asm.ClassVisitor
import org.objectweb.asm.MethodVisitor
import org.objectweb.asm.Opcodes

private const val REACT_NATIVE_VERSION = "0.88.1"
private const val IDLE_FRAMES = "expo/modules/t3idleframes/IdleFrames"
private const val CHOREOGRAPHER = "com/facebook/react/internal/ChoreographerProvider\$Choreographer"
private const val FRAME_CALLBACK = "android/view/Choreographer\$FrameCallback"
private const val TIMER_MANAGER = "com/facebook/react/modules/core/JavaTimerManager"

/** A call to IdleFrames.[function] before every return, passing local [argument] when it is set. */
private class Hook(
  val function: String,
  val descriptor: String = "()V",
  val argument: Int? = null
)

private val wake = Hook("wake")

/** Everything that queues work for React Native's frame callbacks, by class and method. */
private val hooks =
  mapOf(
    "com.facebook.react.internal.AndroidChoreographerProvider" to
      mapOf("getChoreographer" to Hook("wrap", "(L$CHOREOGRAPHER;)L$CHOREOGRAPHER;")),
    "com.facebook.react.modules.core.ReactChoreographer" to
      mapOf(
        "postFrameCallback" to
          Hook("onFrameCallbackPosted", "(L$FRAME_CALLBACK;)V", argument = 2),
      ),
    "com.facebook.react.modules.core.JavaTimerManager" to
      mapOf(
        "createTimer" to Hook("onTimerCreated", "(L$TIMER_MANAGER;)V", argument = 0),
        "onInstanceDestroy" to Hook("onTimersDestroyed", "(L$TIMER_MANAGER;)V", argument = 0),
      ),
    "com.facebook.react.fabric.mounting.MountItemDispatcher" to
      mapOf(
        "addViewCommandMountItem" to wake,
        "addMountItem" to wake,
        "addPreAllocateMountItem" to wake,
      ),
    "com.facebook.react.fabric.FabricUIManager" to
      mapOf(
        "onAnimationStarted" to Hook("onLayoutAnimationsStarted"),
        "onAllAnimationsComplete" to Hook("onLayoutAnimationsFinished"),
      ),
    "com.facebook.react.uimanager.events.FabricEventDispatcher" to
      mapOf("dispatchEvent" to wake, "dispatchAllEvents" to wake),
    "com.facebook.react.animated.NativeAnimatedModule" to
      mapOf(
        "addOperation" to wake,
        "addUnbatchedOperation" to wake,
        "addPreOperation" to wake,
        "finishOperationBatch" to wake,
      ),
    "com.facebook.react.animated.NativeAnimatedNodesManager" to mapOf("runUpdates" to wake),
  )

abstract class IdleFramesPlugin : Plugin<Project> {
  override fun apply(project: Project) {
    val react = project.extensions.findByType(ReactExtension::class.java)
    val androidComponents = project.extensions.getByType(AndroidComponentsExtension::class.java)
    androidComponents.onVariants(androidComponents.selector().all()) { variant ->
      // Another React Native can queue work without a hook here, and the app would not draw it.
      val manifest =
        react?.reactNativeDir?.file("package.json")?.get()?.asFile?.readText().orEmpty()
      if (!manifest.contains("\"version\": \"$REACT_NATIVE_VERSION\"")) {
        throw GradleException(
          "t3-idle-frames was checked against React Native $REACT_NATIVE_VERSION. Check its " +
            "hooks against the new version, or delete the module if React Native now stops its " +
            "frame callbacks while idle.",
        )
      }
      variant.instrumentation.transformClassesWith(
        HookFactory::class.java,
        InstrumentationScope.ALL,
      ) {}
    }
  }
}

abstract class HookFactory : AsmClassVisitorFactory<InstrumentationParameters.None> {
  override fun isInstrumentable(classData: ClassData) = classData.className in hooks

  override fun createClassVisitor(
    classContext: ClassContext,
    nextClassVisitor: ClassVisitor
  ): ClassVisitor =
    HookClassVisitor(
      instrumentationContext.apiVersion.get(),
      nextClassVisitor,
      classContext.currentClassData.className,
    )
}

private class HookClassVisitor(
  api: Int,
  next: ClassVisitor,
  private val className: String
) : ClassVisitor(api, next) {
  private val missing = hooks.getValue(className).toMutableMap()

  override fun visitMethod(
    access: Int,
    name: String,
    descriptor: String,
    signature: String?,
    exceptions: Array<out String>?
  ): MethodVisitor? {
    val next = super.visitMethod(access, name, descriptor, signature, exceptions)
    val isBridge = access and Opcodes.ACC_BRIDGE != 0
    val hook = (if (isBridge) null else missing.remove(name)) ?: return next
    return HookMethodVisitor(api, next, hook)
  }

  override fun visitEnd() {
    if (missing.isNotEmpty()) {
      throw GradleException("t3-idle-frames: $className has no ${missing.keys}.")
    }
    super.visitEnd()
  }
}

private class HookMethodVisitor(
  api: Int,
  next: MethodVisitor,
  private val hook: Hook
) : MethodVisitor(api, next) {
  override fun visitInsn(opcode: Int) {
    if (opcode == Opcodes.RETURN || opcode == Opcodes.ARETURN) {
      hook.argument?.let { visitVarInsn(Opcodes.ALOAD, it) }
      visitMethodInsn(Opcodes.INVOKESTATIC, IDLE_FRAMES, hook.function, hook.descriptor, false)
    }
    super.visitInsn(opcode)
  }

  override fun visitMaxs(maxStack: Int, maxLocals: Int) =
    super.visitMaxs(maxOf(maxStack, 1), maxLocals)
}
