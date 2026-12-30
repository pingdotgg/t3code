package com.margelo.nitro.app.t3platform

import android.os.Handler
import android.os.Looper
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContract
import androidx.fragment.app.FragmentActivity
import com.margelo.nitro.renderer.AndroidHost
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine

private val oneShotMainHandler = Handler(Looper.getMainLooper())
private val oneShotRequestSeq = AtomicInteger(0)

/**
 * Registers a one-shot [ActivityResultLauncher] with a unique key and frees every registry entry
 * after a single delivery.
 *
 * AndroidX removes the key from `launchedKeys` after invoking the result callback, and
 * `unregister()` keeps `keyToRc`/`rcToKey` while the key is still in `launchedKeys`. Unregistering
 * immediately drops `keyToCallback` and any captured state at once; posting a second `unregister()`
 * runs after `doDispatch` finishes so the key and request code are removed as well.
 */
internal fun <I, O> registerOneShotActivityResult(
  activity: FragmentActivity,
  keyPrefix: String,
  contract: ActivityResultContract<I, O>,
  onResult: (O) -> Unit,
): ActivityResultLauncher<I> {
  val key = "$keyPrefix${oneShotRequestSeq.incrementAndGet()}"
  var launcher: ActivityResultLauncher<I>? = null
  var delivered = false
  fun release() {
    launcher?.unregister()
  }
  launcher = activity.activityResultRegistry.register(key, contract) { result ->
    if (delivered) return@register
    delivered = true
    release()
    oneShotMainHandler.post { release() }
    onResult(result)
  }
  if (delivered) {
    release()
    oneShotMainHandler.post { release() }
  }
  return launcher
}

/**
 * Suspends for one Android Activity result on the attached [AndroidHost.activity], unregistering
 * the launcher on completion, cancellation, or launch failure.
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
      if (!cont.isActive) {
        launcher.unregister()
        return@post
      }
      cont.invokeOnCancellation { oneShotMainHandler.post { launcher.unregister() } }
      try {
        launcher.launch(input)
      } catch (error: Throwable) {
        launcher.unregister()
        oneShotMainHandler.post { launcher.unregister() }
        if (cont.isActive) {
          if (onLaunchError != null) cont.resume(onLaunchError(error))
          else cont.resumeWithException(error)
        }
      }
    }
  }
