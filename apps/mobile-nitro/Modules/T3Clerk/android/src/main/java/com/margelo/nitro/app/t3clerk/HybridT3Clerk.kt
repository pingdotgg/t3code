@file:OptIn(FrameworkIntegrationApi::class)

package com.margelo.nitro.app.t3clerk

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyProperties
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnNextLayout
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.setViewTreeLifecycleOwner
import androidx.lifecycle.setViewTreeViewModelStoreOwner
import androidx.savedstate.setViewTreeSavedStateRegistryOwner
import com.clerk.api.Clerk
import com.clerk.api.FrameworkIntegrationApi
import com.clerk.api.network.serialization.ClerkResult
import com.clerk.api.session.GetTokenOptions
import com.clerk.api.ui.ClerkColors
import com.clerk.api.ui.ClerkDesign
import com.clerk.api.ui.ClerkTheme
import com.clerk.ui.auth.AuthView
import com.clerk.ui.userprofile.UserProfileView
import com.clerk.ui.userprofile.custom.UserProfileCustomRow
import com.clerk.ui.userprofile.custom.UserProfileRowIcon
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.margelo.nitro.app.t3uikit.T3MenuStyle
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridViewController
import com.margelo.nitro.renderer.HybridViewControllerSpec
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Clerk through clerk-android, as apps/mobile's @clerk/expo-native-components: its Compose AuthView and
 * UserProfileView in a sheet, themed from the app's palette like the rest of the native chrome.
 */
class HybridT3Clerk : HybridT3ClerkSpec() {
  override fun configure(publishableKey: String): Promise<Unit> =
    Promise.async {
      val adopted = withContext(Dispatchers.Main) {
        if (configuredKey == publishableKey) {
          if (!Clerk.isInitialized.value) {
            runCatching { Clerk.attachActivity(AndroidHost.activity) }
            runCatching { Clerk.reinitialize() }
          }
          return@withContext false
        }
        Clerk.initialize(AndroidHost.context.applicationContext, publishableKey)
        applyT3ClerkRedirectApplicationId(publishableKey)
        configuredKey = publishableKey
        runCatching { Clerk.attachActivity(AndroidHost.activity) }
        adoptLegacySession()
      }
      // Resolve once the stored client is loaded, so a restored session is visible to getUser(). Like
      // iOS, give up after a while or on an init error so first run can still offer direct pairing;
      // Clerk keeps retrying in the background and sign-in waits for it.
      withTimeoutOrNull(CONFIGURE_TIMEOUT_MS) {
        combine(Clerk.isInitialized, Clerk.initializationError) { ready, error -> ready || error != null }.first { it }
      }
      // A stored session that hasn't loaded yet must stay retryable (the app retries on foreground),
      // not read as signed out.
      if (!Clerk.isInitialized.value && Clerk.getDeviceToken() != null) {
        throw IllegalStateException("Clerk has not restored the stored session yet")
      }
      if (adopted) Clerk.refreshClient()
    }

  override fun presentSignIn(): Promise<Boolean> =
    Promise.async {
      if (Clerk.user != null) return@async true
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val shown = presentSheet(onDismiss = { if (cont.isActive) cont.resume(Clerk.user != null) }) { close ->
            AuthView(
              modifier = Modifier.fillMaxSize(),
              clerkTheme = t3Theme(),
              isDismissible = true,
              onDismiss = close,
              onAuthComplete = close,
            )
          }
          if (!shown && cont.isActive) cont.resume(false)
        }
      }
    }

  override fun presentAccount(
    connectPage: HybridViewControllerSpec,
    onSignedIn: Callback<() -> Unit>,
    onSignedOut: Callback<() -> Unit>,
    onDismiss: Callback<() -> Unit>,
  ) {
    val controller = connectPage as? HybridViewController
    mainHandler.post {
      val shown = presentSheet(onDismiss = { onDismiss.callAndForget() }) { close ->
        AccountSheet(controller, close, { onSignedIn.callAndForget() }, { onSignedOut.callAndForget() })
      }
      if (!shown) onDismiss.callAndForget()
    }
  }

  override fun getToken(jwtTemplate: String): Promise<String?> =
    Promise.async {
      if (Clerk.user == null) return@async null
      val options = if (jwtTemplate.isEmpty()) GetTokenOptions() else GetTokenOptions(template = jwtTemplate)
      when (val result = Clerk.auth.getToken(options)) {
        is ClerkResult.Success -> result.value
        // Only a missing session is "signed out"; anything else is transient for the connection layer.
        is ClerkResult.Failure ->
          if (result.code == 401 || result.code == 404) null
          else throw IllegalStateException("Clerk token request failed (${result.errorType} ${result.code ?: ""})")
      }
    }

  override fun getUser(): ClerkUser? =
    Clerk.user?.let { ClerkUser(it.id, it.primaryEmailAddress?.emailAddress) }

  override fun signOut(): Promise<Unit> =
    Promise.async {
      LegacyClientToken.clear()
      Clerk.auth.signOut()
    }

  /**
   * Shows [content] in a full-height sheet. Each sheet gets its own ViewModelStore, so Clerk's
   * navigation starts fresh every time instead of reopening wherever the last one ended.
   */
  private fun presentSheet(
    onDismiss: () -> Unit,
    content: @Composable (close: () -> Unit) -> Unit,
  ): Boolean {
    val activity = runCatching { AndroidHost.activity }.getOrNull() as? ComponentActivity ?: return false
    if (configuredKey == null) return false
    activeDialog?.dismiss()
    Clerk.attachActivity(activity)
    if (!Clerk.isInitialized.value) {
      runCatching { Clerk.reinitialize() }
    }
    // UserProfileView and the screens it pushes read the global theme, not only their parameter. Set
    // on each open so it follows the app's current palette.
    Clerk.customTheme = t3Theme(profile = true)
    val dialog = BottomSheetDialog(activity)
    val store = ViewModelStore()
    val view = ComposeView(activity).apply {
      setViewTreeLifecycleOwner(activity)
      setViewTreeSavedStateRegistryOwner(activity)
      setViewTreeViewModelStoreOwner(
        object : ViewModelStoreOwner {
          override val viewModelStore = store
        },
      )
      setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindow)
      setContent {
        // An AuthView composed before Clerk loads its environment never shows its form.
        val ready by Clerk.isInitialized.collectAsStateWithLifecycle()
        key(ready) { content { dialog.dismiss() } }
      }
    }
    dialog.setContentView(view, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    dialog.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    dialog.setOnShowListener {
      val sheet = dialog.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet) ?: return@setOnShowListener
      // Material keeps an expanded sheet below the status bar, so it fills the space under it.
      val decor = activity.window.decorView
      val statusBar = ViewCompat.getRootWindowInsets(decor)?.getInsets(WindowInsetsCompat.Type.statusBars())?.top ?: 0
      sheet.layoutParams.height = decor.height - statusBar
      sheet.requestLayout()
      sheet.doOnNextLayout(AndroidNavigationChrome::styleSheetSurface)
      dialog.behavior.skipCollapsed = true
      dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
    }
    dialog.setOnDismissListener {
      store.clear()
      if (activeDialog === dialog) activeDialog = null
      onDismiss()
    }
    activeDialog = dialog
    dialog.show()
    return true
  }

  companion object : HybridT3ClerkSpec.Companion {
    override fun constructor() = HybridT3Clerk()

    private val mainHandler = Handler(Looper.getMainLooper())
    private var activeDialog: BottomSheetDialog? = null
    @Volatile private var configuredKey: String? = null
    private const val CONFIGURE_TIMEOUT_MS = 10_000L
    private const val T3_CLERK_LIVE_KEY = "pk_live_Y2xlcmsudDMuY29kZXMk"
    private const val T3_NITRO_REDIRECT_APP_ID = "com.t3tools.nitrotrial"

    /**
     * When using T3 Connect's hosted Clerk instance from the side-by-side com.akcode.nitro build,
     * align Clerk's OAuth redirect applicationId with the allowlisted Nitro callback host while
     * keeping com.akcode.nitro as the Android package ID.
     */
    private fun applyT3ClerkRedirectApplicationId(publishableKey: String) {
      if (publishableKey != T3_CLERK_LIVE_KEY) return
      runCatching {
        val setter = Clerk::class.java.getMethod("setApplicationId\$api", String::class.java)
        setter.invoke(Clerk, T3_NITRO_REDIRECT_APP_ID)
      }
    }

    /**
     * The app palette as Clerk's colors, so sign-in and the profile follow the theme. The profile
     * draws its rows on `background` and its sections on `muted`, so for it those are the grouped
     * card and the page, like Settings; sign-in sits on the page itself.
     */
    internal fun t3Theme(profile: Boolean = false): ClerkTheme {
      val palette = AndroidNavigationChrome.paletteFor(AndroidHost.context)
      fun color(argb: Int) = Color(argb)
      fun lift(amount: Float): Color {
        fun channel(shift: Int) =
          ((palette.screenBg shr shift and 0xFF) * (1 - amount) + (palette.headerFg shr shift and 0xFF) * amount).toInt()
        return Color((0xFF shl 24) or (channel(16) shl 16) or (channel(8) shl 8) or channel(0))
      }
      // Clerk paints `muted` behind whole profile sections and `neutral` behind rows, so they stay a
      // hair off the page like apps/mobile's clerk-theme.json; inputs keep the stronger fill.
      val surface = lift(if (palette.dark) 0.04f else 0.03f)
      val card = Color(T3MenuStyle.resolve(AndroidHost.context).background)
      val colors = ClerkColors(
        primary = color(palette.actionBg),
        primaryForeground = color(palette.actionFg),
        background = if (profile) card else color(palette.screenBg),
        foreground = color(palette.headerFg),
        mutedForeground = color(palette.headerMuted),
        input = color(palette.subtleBg),
        inputForeground = color(palette.headerFg),
        neutral = surface,
        muted = if (profile) color(palette.screenBg) else surface,
        border = color(palette.borderColor),
        ring = color(palette.actionBg),
        secondaryButtonBackground = color(palette.subtleBg),
        secondaryButtonForeground = color(palette.headerFg),
      )
      return ClerkTheme(colors = colors, design = ClerkDesign(borderRadius = 18.dp))
    }

    /**
     * Hands the client token the hand-rolled client stored before this SDK to clerk-android, once, so
     * people stay signed in across the switch. Returns whether one was adopted.
     */
    private fun adoptLegacySession(): Boolean {
      val legacy = LegacyClientToken.read() ?: return false
      // Kept until Clerk holds it, so a failed write retries on the next launch.
      val adopted = Clerk.getDeviceToken() == null && Clerk.setDeviceToken(legacy, null)
      if (adopted || Clerk.getDeviceToken() != null) LegacyClientToken.clear()
      return adopted
    }
  }
}

/**
 * Sign-in until a session exists, then the profile with a T3 Connect row. Signing out from the
 * profile closes the sheet instead of flashing the sign-in form, like iOS's AccountSheet.
 */
@Composable
private fun AccountSheet(
  connectPage: HybridViewController?,
  close: () -> Unit,
  onSignedIn: () -> Unit,
  onSignedOut: () -> Unit,
) {
  val user by Clerk.userFlow.collectAsStateWithLifecycle()
  var hasBeenSignedIn by remember { mutableStateOf(Clerk.user != null) }
  LaunchedEffect(user?.id) {
    if (user == null && hasBeenSignedIn) {
      onSignedOut()
      close()
    }
  }
  val theme = HybridT3Clerk.t3Theme(profile = hasBeenSignedIn)
  if (hasBeenSignedIn) {
    val context = AndroidHost.context
    val globe = context.resources.getIdentifier("ic_pierre_globe", "drawable", context.packageName)
    UserProfileView(
      clerkTheme = theme,
      customRows = if (connectPage == null || globe == 0) emptyList() else listOf(
        UserProfileCustomRow(routeKey = CONNECT_ROUTE, title = "T3 Connect", icon = UserProfileRowIcon.Resource(globe)),
      ),
      customDestination = { routeKey -> if (routeKey == CONNECT_ROUTE) HostedPage(connectPage) },
      isDismissible = true,
      onDismiss = close,
    )
  } else {
    AuthView(
      modifier = Modifier.fillMaxSize(),
      clerkTheme = theme,
      isDismissible = true,
      onDismiss = close,
      onAuthComplete = {
        hasBeenSignedIn = true
        onSignedIn()
      },
    )
  }
}

private const val CONNECT_ROUTE = "t3-connect"

/** A React root rendered into a view controller, shown as a pushed page; it has one parent at a time. */
@Composable
private fun HostedPage(controller: HybridViewController?) {
  val page = controller?.rootState?.view ?: return
  AndroidView(
    modifier = Modifier.fillMaxSize(),
    factory = {
      (page.parent as? ViewGroup)?.removeView(page)
      page
    },
  )
  DisposableEffect(page) { onDispose { (page.parent as? ViewGroup)?.removeView(page) } }
}

/** Reads, then forgets, the client token the pre-SDK implementation kept in an encrypted preference. */
private object LegacyClientToken {
  private const val KEY_ALIAS = "com.t3tools.nitrotrial.clerk.v1"
  private const val PREFS_NAME = "com.t3tools.nitrotrial.clerk"
  private const val KEY_CLIENT_TOKEN = "client_token"
  private const val IV_BYTES = 12

  private fun prefs() =
    AndroidHost.context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  fun read(): String? {
    val encoded = prefs().getString(KEY_CLIENT_TOKEN, null) ?: return null
    return runCatching {
      val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      val key = store.getKey(KEY_ALIAS, null) as? SecretKey ?: return null
      val payload = Base64.decode(encoded, Base64.NO_WRAP)
      if (payload.size <= IV_BYTES) return null
      val cipher = Cipher.getInstance("${KeyProperties.KEY_ALGORITHM_AES}/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, payload.copyOfRange(0, IV_BYTES)))
      String(cipher.doFinal(payload.copyOfRange(IV_BYTES, payload.size)), Charsets.UTF_8)
    }.getOrNull()
  }

  fun clear() {
    prefs().edit().remove(KEY_CLIENT_TOKEN).apply()
  }
}
