package com.margelo.nitro.app.t3clerk

import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.HybridViewControllerSpec

class HybridT3Clerk : HybridT3ClerkSpec() {
  override fun configure(publishableKey: String): Promise<Unit> = Promise.rejected(unsupported())

  override fun presentSignIn(): Promise<Boolean> = Promise.rejected(unsupported())

  override fun presentAccount(
    connectPage: HybridViewControllerSpec,
    onSignedIn: Callback<() -> Unit>,
    onSignedOut: Callback<() -> Unit>,
    onDismiss: Callback<() -> Unit>,
  ) = Unit

  override fun getToken(jwtTemplate: String): Promise<String?> = Promise.rejected(unsupported())

  override fun getUser(): ClerkUser? = null

  override fun signOut(): Promise<Unit> = Promise.rejected(unsupported())

  private fun unsupported() = UnsupportedOperationException("T3 Connect sign-in is not supported on Android yet")

  companion object : HybridT3ClerkSpec.Companion {
    override fun constructor() = HybridT3Clerk()
  }
}
