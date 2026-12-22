package expo.modules.t3nativecontrols

import android.content.Context
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.install.model.UpdateAvailability
import expo.modules.kotlin.Promise

/** Resolves the newer build Google Play offers, or null. Rejects when Play did not install the app. */
internal fun readStoreUpdate(context: Context, promise: Promise) {
  AppUpdateManagerFactory.create(context).appUpdateInfo
    .addOnSuccessListener { info ->
      val update = if (info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE) {
        mapOf(
          "versionCode" to info.availableVersionCode(),
          "stalenessDays" to (info.clientVersionStalenessDays() ?: 0),
        )
      } else {
        null
      }
      promise.resolve(update)
    }
    .addOnFailureListener { error ->
      promise.reject("ERR_STORE_UPDATE", error.message, error)
    }
}
