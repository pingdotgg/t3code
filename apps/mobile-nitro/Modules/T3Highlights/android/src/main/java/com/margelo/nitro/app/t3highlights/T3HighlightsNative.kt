package com.margelo.nitro.app.t3highlights

/**
 * Direct JNI entry point into the bundled @pierre/highlights C lexer (shared with
 * HybridT3Highlights through libt3highlights.so's lock) so native Android views like
 * T3MarkdownView can tokenize fenced code blocks without a JS round-trip.
 */
object T3HighlightsNative {
  private val loaded = runCatching { System.loadLibrary("t3highlights") }.isSuccess

  fun tokenize(source: String, languageId: Int): IntArray? {
    if (!loaded || languageId <= 0 || source.isEmpty()) return null
    return try {
      nativeTokenize(source.toByteArray(Charsets.UTF_8), languageId)
    } catch (_: UnsatisfiedLinkError) {
      null
    }
  }

  @JvmStatic
  private external fun nativeTokenize(utf8Source: ByteArray, languageId: Int): IntArray?
}
