package expo.modules.t3deviceapproval

import android.app.Activity
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import androidx.annotation.RequiresApi
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.security.GeneralSecurityException
import java.security.ProviderException
import java.security.Signature
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class SignPrompt : Record {
  @Field val title: String = ""

  @Field val subtitle: String? = null

  @Field val description: String? = null

  /** A request's prompt says "Deny", since backing out of it denies; setup keeps Cancel. */
  @Field val negative: String? = null
}

/**
 * The user backed out of the prompt (its Cancel button or Back). Kept apart from `cancelled`, which
 * also covers the system dismissing the prompt, because a request's caller treats this as Deny.
 */
class PromptDeclinedException : CodedException("declined", "Device approval declined", null)

/** The payload a prompt signs, and the context its kind is signed under. */
private class PendingPayload(val bytes: ByteArray, val context: SigningContext)

class T3DeviceApprovalModule : Module() {
  // Signing runs off the main thread: StrongBox operations can take hundreds of milliseconds.
  private val promptExecutor = Executors.newSingleThreadExecutor()

  override fun definition() = ModuleDefinition {
    Name("T3DeviceApproval")

    OnDestroy { promptExecutor.shutdown() }

    AsyncFunction("getAvailability") {
      val context = appContext.reactContext ?: throw ApprovalException(ApprovalError.UNAVAILABLE)
      DeviceApprovalKeys.availability(context)
    }

    AsyncFunction("generateKey") { alias: String, attestationChallenge: String ->
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        throw ApprovalException(ApprovalError.UNAVAILABLE)
      }
      DeviceApprovalKeys.generate(context, alias, attestationChallenge)
    }

    // `context` names the payload's kind; JS from before capabilities omits it for sudo.
    AsyncFunction("sign") {
        alias: String,
        payload: String,
        prompt: SignPrompt,
        context: String?,
        promise: Promise
      ->
      val activity = appContext.currentActivity
      if (activity == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        throw ApprovalException(ApprovalError.UNAVAILABLE)
      }
      val bytes =
        DeviceApprovalCodec.decodeBase64Url(payload)
          ?: throw ApprovalException(ApprovalError.FAILED)
      val signingContext =
        SigningContext.fromWire(context) ?: throw ApprovalException(ApprovalError.FAILED)
      if (prompt.title.isBlank()) throw ApprovalException(ApprovalError.FAILED)
      val signature = DeviceApprovalKeys.prepareSignature(alias)
      val pending = PendingPayload(bytes, signingContext)
      activity.runOnUiThread { authenticate(activity, signature, pending, prompt, promise) }
    }

    AsyncFunction("deleteKey") { alias: String ->
      val context = appContext.reactContext ?: throw ApprovalException(ApprovalError.UNAVAILABLE)
      DeviceApprovalKeys.delete(context, alias)
    }

    AsyncFunction("hasKey") { alias: String -> DeviceApprovalKeys.has(alias) }

    AsyncFunction("signsWhileLocked") { alias: String ->
      val context = appContext.reactContext ?: throw ApprovalException(ApprovalError.UNAVAILABLE)
      DeviceApprovalKeys.signsWhileLocked(context, alias)
    }
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun authenticate(
    activity: Activity,
    signature: Signature,
    payload: PendingPayload,
    prompt: SignPrompt,
    promise: Promise
  ) {
    val settled = AtomicBoolean(false)

    fun reject(error: ApprovalError, cause: Throwable? = null) {
      if (settled.compareAndSet(false, true)) promise.reject(ApprovalException(error, cause))
    }

    fun declined() {
      if (settled.compareAndSet(false, true)) promise.reject(PromptDeclinedException())
    }

    val builder = BiometricPrompt.Builder(activity)
      .setTitle(prompt.title)
      .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
      // A passive strong face match must not approve a command at a glance.
      .setConfirmationRequired(true)
      .setNegativeButton(
        DeviceApprovalCodec.negativeLabel(
          prompt.negative,
          activity.getString(android.R.string.cancel)
        ),
        promptExecutor
      ) { _, _ ->
        declined()
      }
    prompt.subtitle?.let { builder.setSubtitle(it) }
    prompt.description?.let { builder.setDescription(it) }

    val callback = object : BiometricPrompt.AuthenticationCallback() {
      // The prompt authorized this same Signature through its CryptoObject.
      override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
        try {
          val signed = DeviceApprovalCodec.sign(signature, payload.bytes, payload.context)
          if (settled.compareAndSet(false, true)) {
            promise.resolve(mapOf("signature" to DeviceApprovalCodec.encodeBase64Url(signed)))
          }
        } catch (e: GeneralSecurityException) {
          reject(ApprovalError.FAILED, e)
        } catch (e: ProviderException) {
          reject(ApprovalError.FAILED, e)
        }
      }

      override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
        if (errorCode == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED) {
          declined()
        } else {
          reject(DeviceApprovalCodec.errorForPrompt(errorCode))
        }
      }
    }

    try {
      builder.build().authenticate(
        BiometricPrompt.CryptoObject(signature),
        CancellationSignal(),
        promptExecutor,
        callback
      )
    } catch (e: IllegalArgumentException) {
      reject(ApprovalError.FAILED, e)
    }
  }
}
