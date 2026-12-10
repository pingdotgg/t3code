package com.margelo.nitro.app.t3clerk

import android.content.Context
import android.content.res.Configuration
import android.graphics.Typeface
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.text.InputType
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.browser.customtabs.CustomTabsIntent
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.bottomsheet.BottomSheetDragHandleView
import com.google.android.material.button.MaterialButton
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridViewController
import com.margelo.nitro.renderer.HybridViewControllerSpec
import java.io.IOException
import java.security.KeyStore
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

class HybridT3Clerk : HybridT3ClerkSpec() {
  override fun configure(publishableKey: String): Promise<Unit> =
    Promise.async {
      val host = decodeFrontendApiHost(publishableKey)
        ?: throw IllegalArgumentException("Invalid Clerk publishable key")
      ClerkClientState.configure(host)
    }

  override fun presentSignIn(): Promise<Boolean> =
    Promise.async {
      if (ClerkClientState.currentSessionId != null && ClerkClientState.currentUser != null) {
        return@async true
      }
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(false)
            return@post
          }
          presentAuthSheet(
            connectPage = null,
            onSignedIn = null,
            onSignedOut = null,
            onDismiss = {
              val signedIn = ClerkClientState.currentSessionId != null &&
                ClerkClientState.currentUser != null
              if (cont.isActive) cont.resume(signedIn)
            },
          )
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
      val activity = runCatching { AndroidHost.activity }.getOrNull()
      if (activity == null || !ClerkClientState.isConfigured) {
        onDismiss.callAndForget()
        return@post
      }
      presentAuthSheet(
        connectPage = controller,
        onSignedIn = { onSignedIn.callAndForget() },
        onSignedOut = { onSignedOut.callAndForget() },
        onDismiss = { onDismiss.callAndForget() },
      )
    }
  }

  override fun getToken(jwtTemplate: String): Promise<String?> =
    Promise.async {
      ClerkClientState.getToken(jwtTemplate)
    }

  override fun getUser(): ClerkUser? = ClerkClientState.currentUser

  override fun signOut(): Promise<Unit> =
    Promise.async {
      ClerkClientState.signOut()
    }

  private fun presentAuthSheet(
    connectPage: HybridViewController?,
    onSignedIn: (() -> Unit)?,
    onSignedOut: (() -> Unit)?,
    onDismiss: () -> Unit,
  ) {
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: run {
      onDismiss()
      return
    }
    activeDialog?.dismiss()
    val dialog = BottomSheetDialog(activity)
    val density = activity.resources.displayMetrics.density
    val dp = { v: Int -> (v * density).toInt() }
    val dark =
      (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val fgColor = if (dark) 0xFFF5F5F5.toInt() else 0xFF18181B.toInt()
    val mutedColor = if (dark) 0xFF9CA3AF.toInt() else 0xFF71717A.toInt()
    val dangerColor = if (dark) 0xFFFF6467.toInt() else 0xFFC10007.toInt()

    val root = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }
    root.addView(
      BottomSheetDragHandleView(activity),
      LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
      ).apply { gravity = Gravity.CENTER_HORIZONTAL },
    )
    val bodyHost = FrameLayout(activity)
    root.addView(bodyHost, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

    lateinit var renderAccountView: () -> Unit

    fun renderConnectPage() {
      val page = connectPage ?: return
      bodyHost.removeAllViews()
      val container = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        layoutParams = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        )
      }
      val header = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(12), dp(4), dp(16), dp(8))
      }
      val back = MaterialButton(
        activity,
        null,
        com.google.android.material.R.attr.materialButtonOutlinedStyle,
      ).apply {
        text = "Account"
        setOnClickListener { renderAccountView() }
      }
      val title = TextView(activity).apply {
        text = "T3 Connect"
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
        setTypeface(typeface, Typeface.BOLD)
        setTextColor(fgColor)
        setPadding(dp(12), 0, 0, 0)
      }
      header.addView(back)
      header.addView(title, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
      container.addView(header)

      val contentView = page.rootState.view
      (contentView.parent as? ViewGroup)?.removeView(contentView)
      container.addView(
        contentView,
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f),
      )
      bodyHost.addView(container)
    }

    renderAccountView = {
      val user = ClerkClientState.currentUser
      if (user != null) {
        bodyHost.removeAllViews()
        val scroll = ScrollView(activity)
        val col = LinearLayout(activity).apply {
          orientation = LinearLayout.VERTICAL
          setPadding(dp(20), dp(8), dp(20), dp(24))
        }
        col.addView(
          TextView(activity).apply {
            text = "T3 Account"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(fgColor)
          },
        )
        col.addView(
          TextView(activity).apply {
            text = user.primaryEmail ?: user.id
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setTextColor(mutedColor)
            setPadding(0, dp(4), 0, dp(20))
          },
        )
        if (connectPage != null) {
          val connectBtn = MaterialButton(activity).apply {
            text = "T3 Connect"
            setOnClickListener { renderConnectPage() }
          }
          col.addView(
            connectBtn,
            LinearLayout.LayoutParams(
              ViewGroup.LayoutParams.MATCH_PARENT,
              ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = dp(12) },
          )
        }
        val signOutBtn = MaterialButton(
          activity,
          null,
          com.google.android.material.R.attr.materialButtonOutlinedStyle,
        ).apply {
          text = "Sign out"
          setTextColor(dangerColor)
          setOnClickListener {
            isEnabled = false
            onSignedOut?.invoke()
            dialog.dismiss()
          }
        }
        col.addView(
          signOutBtn,
          LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
          ),
        )
        scroll.addView(col)
        bodyHost.addView(
          scroll,
          FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
          ),
        )
      }
    }

    fun renderSignInView() {
      bodyHost.removeAllViews()
      val scroll = ScrollView(activity)
      val col = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(20), dp(8), dp(20), dp(24))
      }
      col.addView(
        TextView(activity).apply {
          text = "Sign in to T3 Connect"
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
          setTypeface(typeface, Typeface.BOLD)
          setTextColor(fgColor)
        },
      )
      col.addView(
        TextView(activity).apply {
          text = "Sign in with Google, GitHub, or your email address."
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
          setTextColor(mutedColor)
          setPadding(0, dp(4), 0, dp(16))
        },
      )

      val statusView = TextView(activity).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        setTextColor(dangerColor)
        visibility = View.GONE
        setPadding(0, 0, 0, dp(12))
      }
      col.addView(statusView)

      fun showError(message: String) {
        mainHandler.post {
          statusView.text = message
          statusView.visibility = View.VISIBLE
        }
      }

      fun completeSignIn() {
        mainHandler.post {
          onSignedIn?.invoke()
          if (connectPage != null) {
            renderAccountView()
          } else {
            dialog.dismiss()
          }
        }
      }

      fun startOAuth(strategy: String) {
        statusView.visibility = View.GONE
        val redirectUrl = oauthRedirectUrl(activity)
        executor.execute {
          val result = ClerkClientState.beginOAuth(strategy, redirectUrl)
          result.fold(
            onSuccess = { authUrl ->
              pendingOAuthCompletion = { callbackUrl ->
                executor.execute {
                  val finish = ClerkClientState.completeOAuthCallback(callbackUrl)
                  finish.fold(
                    onSuccess = { completeSignIn() },
                    onFailure = { err -> showError(err.message ?: "Sign-in did not complete") },
                  )
                }
              }
              mainHandler.post {
                try {
                  CustomTabsIntent.Builder()
                    .setShowTitle(true)
                    .build()
                    .launchUrl(activity, Uri.parse(authUrl))
                } catch (err: Throwable) {
                  pendingOAuthCompletion = null
                  showError(err.message ?: "Could not open browser for sign-in")
                }
              }
            },
            onFailure = { err -> showError(err.message ?: "Could not start sign-in") },
          )
        }
      }

      val oauthRow = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
      }
      val googleBtn = MaterialButton(
        activity,
        null,
        com.google.android.material.R.attr.materialButtonOutlinedStyle,
      ).apply {
        text = "Google"
        setOnClickListener { startOAuth("oauth_google") }
      }
      val githubBtn = MaterialButton(
        activity,
        null,
        com.google.android.material.R.attr.materialButtonOutlinedStyle,
      ).apply {
        text = "GitHub"
        setOnClickListener { startOAuth("oauth_github") }
      }
      oauthRow.addView(
        googleBtn,
        LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
          marginEnd = dp(6)
        },
      )
      oauthRow.addView(
        githubBtn,
        LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
          marginStart = dp(6)
        },
      )
      col.addView(
        oauthRow,
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = dp(16) },
      )

      val emailInput = EditText(activity).apply {
        hint = "Email address"
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
        isSingleLine = true
      }
      val secondInput = EditText(activity).apply {
        hint = "Verification code or password"
        isSingleLine = true
        visibility = View.GONE
      }
      var activeSignInId: String? = null
      var activeStrategy: String? = null

      val continueBtn = MaterialButton(activity).apply {
        text = "Continue with email"
        setOnClickListener {
          statusView.visibility = View.GONE
          val email = emailInput.text?.toString()?.trim().orEmpty()
          if (email.isEmpty()) {
            showError("Enter your email address.")
            return@setOnClickListener
          }
          isEnabled = false
          val signInId = activeSignInId
          val strategy = activeStrategy
          if (signInId == null || strategy == null) {
            executor.execute {
              val res = ClerkClientState.startEmailSignIn(email)
              mainHandler.post {
                isEnabled = true
                res.fold(
                  onSuccess = { challenge ->
                    if (challenge.completed) {
                      completeSignIn()
                    } else {
                      activeSignInId = challenge.signInId
                      activeStrategy = challenge.strategy
                      secondInput.visibility = View.VISIBLE
                      secondInput.hint = if (challenge.strategy == "password") {
                        "Password"
                      } else {
                        "6-digit code sent to $email"
                      }
                      secondInput.inputType = if (challenge.strategy == "password") {
                        InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                      } else {
                        InputType.TYPE_CLASS_NUMBER
                      }
                      text = "Verify and sign in"
                      secondInput.requestFocus()
                    }
                  },
                  onFailure = { err -> showError(err.message ?: "Could not start email sign-in") },
                )
              }
            }
          } else {
            val secret = secondInput.text?.toString()?.trim().orEmpty()
            if (secret.isEmpty()) {
              isEnabled = true
              showError("Enter your verification code or password.")
              return@setOnClickListener
            }
            executor.execute {
              val res = ClerkClientState.attemptFirstFactor(signInId, strategy, secret)
              mainHandler.post {
                isEnabled = true
                res.fold(
                  onSuccess = { completeSignIn() },
                  onFailure = { err -> showError(err.message ?: "Verification failed") },
                )
              }
            }
          }
        }
      }

      col.addView(
        emailInput,
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = dp(10) },
      )
      col.addView(
        secondInput,
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = dp(12) },
      )
      col.addView(
        continueBtn,
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ),
      )

      scroll.addView(col)
      bodyHost.addView(
        scroll,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        ),
      )
    }

    if (ClerkClientState.currentUser != null && connectPage != null) {
      renderAccountView()
    } else {
      renderSignInView()
    }

    dialog.setContentView(root)
    dialog.setOnShowListener {
      val sheet = dialog.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)
      if (sheet != null) {
        val maxHeight = (activity.window.decorView.height * 0.85).toInt()
        sheet.layoutParams.height = maxHeight
        sheet.requestLayout()
        dialog.behavior.peekHeight = maxHeight
        dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
        dialog.behavior.skipCollapsed = true
      }
    }
    dialog.setOnDismissListener {
      connectPage?.rootState?.view?.let { (it.parent as? ViewGroup)?.removeView(it) }
      if (activeDialog === dialog) activeDialog = null
      pendingOAuthCompletion = null
      onDismiss()
    }
    activeDialog = dialog
    dialog.show()
  }

  private fun oauthRedirectUrl(context: Context): String {
    val isDebug = (context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
    val scheme = if (isDebug) "t3nitro-dev" else "t3nitro"
    return "$scheme://oauth-callback"
  }

  companion object : HybridT3ClerkSpec.Companion {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor { r ->
      Thread(r, "t3-clerk-io").apply { isDaemon = true }
    }
    private var activeDialog: BottomSheetDialog? = null
    @Volatile private var pendingOAuthCompletion: ((String) -> Unit)? = null

    fun handleOAuthCallback(url: String): Boolean {
      val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return false
      if (uri.host != "oauth-callback") return false
      val handler = pendingOAuthCompletion ?: return false
      pendingOAuthCompletion = null
      handler(url)
      return true
    }

    internal fun decodeFrontendApiHost(publishableKey: String): String? {
      val prefix = when {
        publishableKey.startsWith("pk_live_") -> "pk_live_"
        publishableKey.startsWith("pk_test_") -> "pk_test_"
        else -> return null
      }
      val encoded = publishableKey.removePrefix(prefix)
      return try {
        val decoded = String(Base64.decode(encoded, Base64.DEFAULT), Charsets.UTF_8)
          .trim()
          .removeSuffix("$")
        if (decoded.isEmpty()) null else "https://$decoded"
      } catch (_: Throwable) {
        null
      }
    }

    override fun constructor() = HybridT3Clerk()
  }
}

private data class EmailSignInChallenge(
  val signInId: String,
  val strategy: String,
  val completed: Boolean,
)

private object ClerkClientState {
  private data class CachedJwt(val jwt: String, val expiresAtMs: Long)

  private val lock = Any()
  private val http = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(15, TimeUnit.SECONDS)
    .build()

  @Volatile private var fapiBaseUrl: String? = null
  @Volatile private var clientToken: String? = null
  @Volatile var currentSessionId: String? = null
    private set
  @Volatile var currentUser: ClerkUser? = null
    private set

  private val tokenCache = ConcurrentHashMap<String, CachedJwt>()

  val isConfigured: Boolean get() = fapiBaseUrl != null

  fun configure(baseUrl: String) {
    synchronized(lock) {
      fapiBaseUrl = baseUrl
      if (clientToken == null) {
        clientToken = ClerkTokenStore.read()
      }
    }
    val token = clientToken
    if (token.isNullOrBlank()) {
      clearSessionInMemory()
      return
    }
    try {
      refreshClient()
    } catch (_: Throwable) {
      // Keep stored token on transient offline launch; next online getToken/refresh will recover.
    }
  }

  fun getToken(template: String): String? {
    val sessionId = currentSessionId ?: return null
    val base = fapiBaseUrl ?: return null
    val now = System.currentTimeMillis()
    tokenCache[template]?.takeIf { it.expiresAtMs - 30_000L > now }?.let { return it.jwt }

    val path = if (template.isBlank()) {
      "$base/v1/client/sessions/$sessionId/tokens?_is_native=true"
    } else {
      "$base/v1/client/sessions/$sessionId/tokens/${Uri.encode(template)}?_is_native=true"
    }
    val req = requestBuilder(path).post(FormBody.Builder().build()).build()
    http.newCall(req).execute().use { resp ->
      captureClientToken(resp.header("Authorization"))
      val bodyText = resp.body?.string().orEmpty()
      if (resp.code == 401 || resp.code == 404) {
        clearSessionCompletely()
        return null
      }
      if (!resp.isSuccessful) {
        throw IOException(extractClerkError(bodyText) ?: "Failed to fetch session token (${resp.code})")
      }
      val jwt = JSONObject(bodyText).optString("jwt").takeIf { it.isNotEmpty() } ?: return null
      val expMs = parseJwtExpMs(jwt) ?: (now + 55_000L)
      tokenCache[template] = CachedJwt(jwt, expMs)
      return jwt
    }
  }

  fun signOut() {
    val base = fapiBaseUrl
    val sessionId = currentSessionId
    if (base != null && sessionId != null && !clientToken.isNullOrBlank()) {
      runCatching {
        val req = requestBuilder("$base/v1/client/sessions/$sessionId?_is_native=true")
          .delete()
          .build()
        http.newCall(req).execute().close()
      }
    }
    clearSessionCompletely()
  }

  fun beginOAuth(strategy: String, redirectUrl: String): Result<String> = runCatching {
    val base = fapiBaseUrl ?: throw IllegalStateException("Clerk is not configured")
    val form = FormBody.Builder()
      .add("strategy", strategy)
      .add("redirect_url", redirectUrl)
      .add("action_complete_redirect_url", redirectUrl)
      .build()
    val req = requestBuilder("$base/v1/client/sign_ins?_is_native=true").post(form).build()
    http.newCall(req).execute().use { resp ->
      captureClientToken(resp.header("Authorization"))
      val text = resp.body?.string().orEmpty()
      if (!resp.isSuccessful) {
        throw IOException(extractClerkError(text) ?: "Could not start OAuth (${resp.code})")
      }
      val root = JSONObject(text)
      val response = root.optJSONObject("response") ?: root
      val verification = response.optJSONObject("first_factor_verification")
      val url = verification?.optString("external_verification_redirect_url")
      if (url.isNullOrBlank()) throw IOException("Clerk did not return an OAuth redirect URL")
      url
    }
  }

  fun completeOAuthCallback(callbackUrl: String): Result<Unit> = runCatching {
    val uri = Uri.parse(callbackUrl)
    val rotatingToken = uri.getQueryParameter("rotating_token_nonce")
    val createdSessionId = uri.getQueryParameter("created_session_id")
    val base = fapiBaseUrl ?: throw IllegalStateException("Clerk is not configured")

    if (!rotatingToken.isNullOrBlank()) {
      val form = FormBody.Builder().add("rotating_token_nonce", rotatingToken).build()
      val req = requestBuilder("$base/v1/client/sign_ins?_is_native=true").post(form).build()
      runCatching {
        http.newCall(req).execute().use { captureClientToken(it.header("Authorization")) }
      }
    }

    refreshClient()
    if (currentSessionId == null && !createdSessionId.isNullOrBlank()) {
      val touch = requestBuilder("$base/v1/client/sessions/$createdSessionId/touch?_is_native=true")
        .post(FormBody.Builder().build())
        .build()
      runCatching {
        http.newCall(touch).execute().use { captureClientToken(it.header("Authorization")) }
      }
      refreshClient()
    }
    if (currentSessionId == null) {
      // Handle OAuth transfer to sign-up if this is a brand new account.
      val transferReq = requestBuilder("$base/v1/client/sign_ups?_is_native=true")
        .post(FormBody.Builder().add("transfer", "true").build())
        .build()
      runCatching {
        http.newCall(transferReq).execute().use { resp ->
          captureClientToken(resp.header("Authorization"))
          val text = resp.body?.string().orEmpty()
          if (resp.isSuccessful) applyClientJson(JSONObject(text).optJSONObject("client"))
        }
      }
      if (currentSessionId == null) refreshClient()
    }
    if (currentSessionId == null) {
      throw IOException("Sign-in did not establish a session")
    }
  }

  fun startEmailSignIn(email: String): Result<EmailSignInChallenge> = runCatching {
    val base = fapiBaseUrl ?: throw IllegalStateException("Clerk is not configured")
    val createForm = FormBody.Builder().add("identifier", email).build()
    val createReq = requestBuilder("$base/v1/client/sign_ins?_is_native=true").post(createForm).build()
    http.newCall(createReq).execute().use { resp ->
      captureClientToken(resp.header("Authorization"))
      val text = resp.body?.string().orEmpty()
      if (!resp.isSuccessful) {
        throw IOException(extractClerkError(text) ?: "Sign-in failed (${resp.code})")
      }
      val root = JSONObject(text)
      applyClientJson(root.optJSONObject("client"))
      val response = root.optJSONObject("response") ?: root
      val signInId = response.optString("id")
      if (response.optString("status") == "complete") {
        return@runCatching EmailSignInChallenge(signInId, "complete", completed = true)
      }
      val factors = response.optJSONArray("supported_first_factors")
      var emailCodeId: String? = null
      var hasPassword = false
      if (factors != null) {
        for (i in 0 until factors.length()) {
          val factor = factors.optJSONObject(i) ?: continue
          when (factor.optString("strategy")) {
            "email_code" -> emailCodeId = factor.optString("email_address_id")
            "password" -> hasPassword = true
          }
        }
      }
      if (!emailCodeId.isNullOrBlank()) {
        val prepForm = FormBody.Builder()
          .add("strategy", "email_code")
          .add("email_address_id", emailCodeId)
          .build()
        val prepReq = requestBuilder("$base/v1/client/sign_ins/$signInId/prepare_first_factor?_is_native=true")
          .post(prepForm)
          .build()
        http.newCall(prepReq).execute().use { prepResp ->
          captureClientToken(prepResp.header("Authorization"))
          val prepText = prepResp.body?.string().orEmpty()
          if (!prepResp.isSuccessful) {
            throw IOException(extractClerkError(prepText) ?: "Could not send verification code")
          }
        }
        EmailSignInChallenge(signInId, "email_code", completed = false)
      } else if (hasPassword) {
        EmailSignInChallenge(signInId, "password", completed = false)
      } else {
        throw IOException("Please sign in with Google or GitHub for this account.")
      }
    }
  }

  fun attemptFirstFactor(signInId: String, strategy: String, secret: String): Result<Unit> = runCatching {
    val base = fapiBaseUrl ?: throw IllegalStateException("Clerk is not configured")
    val formBuilder = FormBody.Builder().add("strategy", strategy)
    if (strategy == "password") formBuilder.add("password", secret) else formBuilder.add("code", secret)
    val req = requestBuilder("$base/v1/client/sign_ins/$signInId/attempt_first_factor?_is_native=true")
      .post(formBuilder.build())
      .build()
    http.newCall(req).execute().use { resp ->
      captureClientToken(resp.header("Authorization"))
      val text = resp.body?.string().orEmpty()
      if (!resp.isSuccessful) {
        throw IOException(extractClerkError(text) ?: "Verification failed (${resp.code})")
      }
      val root = JSONObject(text)
      applyClientJson(root.optJSONObject("client"))
      if (currentSessionId == null) refreshClient()
      if (currentSessionId == null) {
        throw IOException("Verification succeeded, but additional sign-in steps are required.")
      }
    }
  }

  private fun refreshClient() {
    val base = fapiBaseUrl ?: return
    val req = requestBuilder("$base/v1/client?_is_native=true").get().build()
    http.newCall(req).execute().use { resp ->
      captureClientToken(resp.header("Authorization"))
      val text = resp.body?.string().orEmpty()
      if (!resp.isSuccessful) {
        if (resp.code == 401) clearSessionCompletely()
        return
      }
      val root = JSONObject(text)
      applyClientJson(root.optJSONObject("response") ?: root)
    }
  }

  private fun applyClientJson(client: JSONObject?) {
    if (client == null) return
    val lastActiveId = client.optString("last_active_session_id").takeIf { it.isNotEmpty() }
    val sessions = client.optJSONArray("sessions")
    var chosen: JSONObject? = null
    if (sessions != null) {
      for (i in 0 until sessions.length()) {
        val s = sessions.optJSONObject(i) ?: continue
        if (s.optString("status") != "active") continue
        if (s.optString("id") == lastActiveId) {
          chosen = s
          break
        }
        if (chosen == null) chosen = s
      }
    }
    if (chosen == null) {
      clearSessionInMemory()
      return
    }
    val sessionId = chosen.optString("id").takeIf { it.isNotEmpty() }
    val userObj = chosen.optJSONObject("user")
    val userId = userObj?.optString("id")?.takeIf { it.isNotEmpty() }
    if (sessionId == null || userId == null) {
      clearSessionInMemory()
      return
    }
    val primaryEmailId = userObj.optString("primary_email_address_id")
    var email: String? = null
    val emails = userObj.optJSONArray("email_addresses")
    if (emails != null) {
      for (i in 0 until emails.length()) {
        val item = emails.optJSONObject(i) ?: continue
        val addr = item.optString("email_address").takeIf { it.isNotEmpty() } ?: continue
        if (item.optString("id") == primaryEmailId) {
          email = addr
          break
        }
        if (email == null) email = addr
      }
    }
    currentSessionId = sessionId
    currentUser = ClerkUser(id = userId, primaryEmail = email)
  }

  private fun captureClientToken(header: String?) {
    val token = header?.trim()?.takeIf { it.isNotEmpty() } ?: return
    synchronized(lock) {
      if (clientToken != token) {
        clientToken = token
        ClerkTokenStore.write(token)
      }
    }
  }

  private fun clearSessionInMemory() {
    currentSessionId = null
    currentUser = null
    tokenCache.clear()
  }

  private fun clearSessionCompletely() {
    synchronized(lock) {
      clientToken = null
      ClerkTokenStore.clear()
    }
    clearSessionInMemory()
  }

  private fun requestBuilder(url: String): Request.Builder {
    val builder = Request.Builder()
      .url(url)
      .header("Accept", "application/json")
      .header("x-mobile", "1")
    clientToken?.takeIf { it.isNotBlank() }?.let { builder.header("Authorization", it) }
    return builder
  }

  private fun extractClerkError(body: String): String? = try {
    val errors = JSONObject(body).optJSONArray("errors")
    val first = errors?.optJSONObject(0)
    first?.optString("long_message")?.takeIf { it.isNotEmpty() }
      ?: first?.optString("message")?.takeIf { it.isNotEmpty() }
  } catch (_: Throwable) {
    null
  }

  private fun parseJwtExpMs(jwt: String): Long? = try {
    val parts = jwt.split('.')
    if (parts.size < 2) null
    else {
      val payload = String(Base64.decode(parts[1], Base64.URL_SAFE or Base64.NO_WRAP), Charsets.UTF_8)
      val expSec = JSONObject(payload).optLong("exp", 0L)
      if (expSec > 0L) expSec * 1000L else null
    }
  } catch (_: Throwable) {
    null
  }
}

private object ClerkTokenStore {
  private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
  private const val KEY_ALIAS = "com.t3tools.nitrotrial.clerk.v1"
  private const val PREFS_NAME = "com.t3tools.nitrotrial.clerk"
  private const val KEY_CLIENT_TOKEN = "client_token"
  private const val AES_GCM = "AES/GCM/NoPadding"
  private const val IV_BYTES = 12
  private const val TAG_BITS = 128

  private fun prefs() =
    AndroidHost.context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  private fun secretKey(): SecretKey {
    val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
    (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
    generator.init(
      KeyGenParameterSpec.Builder(
        KEY_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build(),
    )
    return generator.generateKey()
  }

  fun read(): String? {
    val encoded = prefs().getString(KEY_CLIENT_TOKEN, null) ?: return null
    return try {
      val payload = Base64.decode(encoded, Base64.NO_WRAP)
      if (payload.size <= IV_BYTES) return null
      val cipher = Cipher.getInstance(AES_GCM)
      cipher.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(TAG_BITS, payload.copyOfRange(0, IV_BYTES)))
      String(cipher.doFinal(payload.copyOfRange(IV_BYTES, payload.size)), Charsets.UTF_8)
    } catch (_: Throwable) {
      null
    }
  }

  fun write(value: String) {
    runCatching {
      val cipher = Cipher.getInstance(AES_GCM)
      cipher.init(Cipher.ENCRYPT_MODE, secretKey())
      val iv = cipher.iv
      val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
      val payload = ByteArray(iv.size + encrypted.size)
      System.arraycopy(iv, 0, payload, 0, iv.size)
      System.arraycopy(encrypted, 0, payload, iv.size, encrypted.size)
      prefs().edit().putString(KEY_CLIENT_TOKEN, Base64.encodeToString(payload, Base64.NO_WRAP)).apply()
    }
  }

  fun clear() {
    prefs().edit().remove(KEY_CLIENT_TOKEN).apply()
  }
}
