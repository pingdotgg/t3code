package com.margelo.nitro.app.t3platform

import android.os.Handler
import android.os.Looper
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContract
import androidx.fragment.app.FragmentActivity
import com.margelo.nitro.renderer.ActivityAttachment
import com.margelo.nitro.renderer.AndroidHost
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine

private val oneShotMainHandler = Handler(Looper.getMainLooper())
private val oneShotRequestSeq = AtomicInteger(0)

// Retains active one-shot handles on the main thread so their AndroidHost ActivityAttachment
// WeakReferences survive Activity recreation and mid-flight cancellations can still clean up
// keyToRc/rcToKey once AndroidX finishes doDispatch.
private val activeOneShotRequests = LinkedHashSet<OneShotActivityResultLauncher<*>>()

private fun runOnMain(block: () -> Unit) {
  if (Looper.myLooper() == Looper.getMainLooper()) {
    block()
  } else {
    oneShotMainHandler.post(block)
  }
}

/**
 * One-shot [ActivityResultLauncher] wrapper that re-registers under the same key across Activity
 * recreation and frees every AndroidX registry entry after a single delivery.
 *
 * AndroidX removes the key from `launchedKeys` after invoking the result callback, and
 * `unregister()` keeps `keyToRc`/`rcToKey` while the key is still in `launchedKeys`. Unregistering
 * immediately drops `keyToCallback` and any captured state at once; posting a second `unregister()`
 * runs after `doDispatch` finishes so the key and request code are removed as well.
 *
 * If [cancel] is called while a request is already in flight, caller state is dropped immediately
 * while keeping a lightweight cleanup callback registered until `doDispatch` delivers and removes
 * the key from `launchedKeys`; unregistering earlier would leave `keyToRc`/`rcToKey` and push the
 * late result into `pendingResults`.
 */
internal class OneShotActivityResultLauncher<I> private constructor(
  private val key: String,
  private val contract: ActivityResultContract<I, Any?>,
  initialOnResult: (Any?) -> Unit,
) {
  private var onResult: ((Any?) -> Unit)? = initialOnResult
  private var currentActivity: FragmentActivity? = null
  private var currentLauncher: ActivityResultLauncher<I>? = null
  private var launched = false
  private var cancelled = false
  private var settled = false

  private val attachment = object : ActivityAttachment {
    override fun onActivityAttached(activity: FragmentActivity) {
      runOnMain {
        if (!settled) {
          attachTo(activity)
        }
      }
    }

    override fun onActivityDetached() {
      runOnMain {
        currentActivity = null
        currentLauncher = null
        // AndroidHost.detach(..., preserve = false) clears attachments and viewContext right after
        // notifying onActivityDetached; release our static root if no re-attach can reach us.
        oneShotMainHandler.post {
          if (!settled && currentActivity == null) {
            val hostContextMissing = runCatching { AndroidHost.context }.isFailure
            val attachedElsewhere = runCatching { AndroidHost.activity }.isSuccess
            if (hostContextMissing || attachedElsewhere) {
              settled = true
              onResult = null
              activeOneShotRequests.remove(this@OneShotActivityResultLauncher)
            }
          }
        }
      }
    }
  }

  private fun attachTo(activity: FragmentActivity) {
    if (settled) return
    if (currentActivity === activity && currentLauncher != null) return
    currentActivity = activity
    var localLauncher: ActivityResultLauncher<I>? = null
    localLauncher = activity.activityResultRegistry.register(key, contract) { result ->
      if (settled) return@register
      settled = true
      activeOneShotRequests.remove(this)
      val callback = onResult
      onResult = null
      currentActivity = null
      val toRelease = localLauncher ?: currentLauncher
      currentLauncher = null
      if (toRelease != null) {
        releaseNowAndDeferred(toRelease)
      }
      callback?.invoke(result)
    }
    if (settled) {
      // Pending result was delivered synchronously inside register() before localLauncher was set.
      currentActivity = null
      currentLauncher = null
      releaseNowAndDeferred(localLauncher)
    } else {
      currentLauncher = localLauncher
    }
  }

  fun launch(input: I) {
    if (settled || cancelled || launched) return
    val launcher = currentLauncher ?: return
    launched = true
    try {
      launcher.launch(input)
    } catch (error: Throwable) {
      launched = false
      if (!settled) {
        settled = true
        activeOneShotRequests.remove(this)
        onResult = null
        currentActivity = null
        currentLauncher = null
        releaseNowAndDeferred(launcher)
      }
      throw error
    }
  }

  fun cancel() {
    runOnMain {
      if (settled) return@runOnMain
      cancelled = true
      onResult = null
      if (!launched) {
        settled = true
        activeOneShotRequests.remove(this)
        val toRelease = currentLauncher
        currentActivity = null
        currentLauncher = null
        if (toRelease != null) {
          releaseNowAndDeferred(toRelease)
        }
      }
    }
  }

  companion object {
    private fun releaseNowAndDeferred(launcher: ActivityResultLauncher<*>) {
      launcher.unregister()
      oneShotMainHandler.post { launcher.unregister() }
    }

    @Suppress("UNCHECKED_CAST")
    fun <I, O> create(
      activity: FragmentActivity,
      keyPrefix: String,
      contract: ActivityResultContract<I, O>,
      onResult: (O) -> Unit,
    ): OneShotActivityResultLauncher<I> {
      val key = "$keyPrefix${oneShotRequestSeq.incrementAndGet()}"
      val handle = OneShotActivityResultLauncher(
        key = key,
        contract = contract as ActivityResultContract<I, Any?>,
        initialOnResult = { value -> onResult(value as O) },
      )
      activeOneShotRequests.add(handle)
      AndroidHost.register(handle.attachment)
      handle.attachTo(activity)
      return handle
    }
  }
}

/**
 * Registers a one-shot [OneShotActivityResultLauncher] with a unique key that survives Activity
 * recreation and cleans up every registry entry after a single delivery.
 */
internal fun <I, O> registerOneShotActivityResult(
  activity: FragmentActivity,
  keyPrefix: String,
  contract: ActivityResultContract<I, O>,
  onResult: (O) -> Unit,
): OneShotActivityResultLauncher<I> =
  OneShotActivityResultLauncher.create(activity, keyPrefix, contract, onResult)

/**
 * Suspends for one Android Activity result on the attached [AndroidHost.activity], re-registering
 * across Activity recreation and unregistering on completion, cancellation, or launch failure.
 */
internal suspend fun <I, O, R> launchOneShotActivityResult(
  keyPrefix: String,
  contract: ActivityResultContract<I, O>,
  input: I,
  onNoActivity: () -> R,
  onBeforeLaunch: (FragmentActivity) -> Unit = {},
  onLaunchError: ((Throwable) -> R)? = null,
  transform: (O) -> R,
): R =
  suspendCancellableCoroutine { cont ->
    oneShotMainHandler.post {
      if (!cont.isActive) return@post
      val activity = runCatching { AndroidHost.activity }.getOrNull()
      if (activity == null) {
        if (cont.isActive) cont.resume(onNoActivity())
        return@post
      }
      onBeforeLaunch(activity)
      var delivered = false
      val launcher = registerOneShotActivityResult(activity, keyPrefix, contract) { result ->
        delivered = true
        if (cont.isActive) cont.resumeWith(runCatching { transform(result) })
      }
      if (delivered) return@post
      cont.invokeOnCancellation { launcher.cancel() }
      if (!cont.isActive) {
        launcher.cancel()
        return@post
      }
      try {
        launcher.launch(input)
      } catch (error: Throwable) {
        if (cont.isActive) {
          if (onLaunchError != null) cont.resume(onLaunchError(error))
          else cont.resumeWithException(error)
        }
      }
    }
  }
