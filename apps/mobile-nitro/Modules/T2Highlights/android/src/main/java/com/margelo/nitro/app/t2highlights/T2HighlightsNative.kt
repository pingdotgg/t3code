package com.margelo.nitro.app.t2highlights

/**
 * Direct JNI entry point into the bundled @pierre/highlights C lexer (shared with
 * HybridT2Highlights via its mutex) so native Android views like T2MarkdownView can
 * tokenize fenced code blocks without a JS round-trip.
 */
object T2HighlightsNative {
  fun tokenize(source: String, languageId: Int): IntArray? {
    if (languageId <= 0 || source.isEmpty()) return null
    return try {
      nativeTokenize(source.toByteArray(Charsets.UTF_8), languageId)
    } catch (_: UnsatisfiedLinkError) {
      null
    }
  }

  @JvmStatic
  private external fun nativeTokenize(utf8Source: ByteArray, languageId: Int): IntArray?
}
