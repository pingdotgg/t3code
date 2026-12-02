package com.margelo.nitro.app.t3clerk

import android.os.Handler
import android.os.Looper
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridViewControllerSpec

class HybridT3Clerk : HybridT3ClerkSpec() {
  private val mainHandler = Handler(Looper.getMainLooper())

  // Resolve cleanly as signed-out so Settings settles immediately instead of staying on "Checking".
  override fun configure(publishableKey: String): Promise<Unit> = Promise.resolved(Unit)

  override fun presentSignIn(): Promise<Boolean> {
    showNotAvailableDialog(null)
    return Promise.resolved(false)
  }

  override fun presentAccount(
    connectPage: HybridViewControllerSpec,
    onSignedIn: Callback<() -> Unit>,
    onSignedOut: Callback<() -> Unit>,
    onDismiss: Callback<() -> Unit>,
  ) {
    showNotAvailableDialog(onDismiss)
  }

  override fun getToken(jwtTemplate: String): Promise<String?> = Promise.resolved(null)

  override fun getUser(): ClerkUser? = null

  override fun signOut(): Promise<Unit> = Promise.resolved(Unit)

  private fun showNotAvailableDialog(onDismiss: Callback<() -> Unit>?) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull()
      if (activity == null) {
        onDismiss?.callAndForget()
        return@post
      }
      MaterialAlertDialogBuilder(activity)
        .setTitle("T3 Account")
        .setMessage("T3 Connect account sign-in is not yet available on Android. You can connect directly to any T3 Code server with a pairing link.")
        .setPositiveButton("OK", null)
        .setOnDismissListener { onDismiss?.callAndForget() }
        .show()
    }
  }

  companion object : HybridT3ClerkSpec.Companion {
    override fun constructor() = HybridT3Clerk()
  }
}
