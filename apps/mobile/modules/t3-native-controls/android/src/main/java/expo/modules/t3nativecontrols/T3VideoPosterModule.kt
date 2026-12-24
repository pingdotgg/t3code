package expo.modules.t3nativecontrols

import android.net.Uri
import com.t3tools.media.videoPosterJpeg
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class T3VideoPosterModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3VideoPoster")

    // Off the shared module queue: a slow network must not hold up other native calls.
    AsyncFunction("extract").Coroutine { url: String, maxEdge: Int ->
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      withContext(Dispatchers.IO) {
        val jpeg = videoPosterJpeg(url, maxEdge)
        val file = File.createTempFile("video-poster", ".jpg", context.cacheDir)
        file.writeBytes(jpeg)
        Uri.fromFile(file).toString()
      }
    }
  }
}
