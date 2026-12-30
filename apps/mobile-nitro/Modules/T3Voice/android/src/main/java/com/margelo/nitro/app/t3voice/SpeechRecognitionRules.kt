package com.margelo.nitro.app.t3voice

import android.icu.util.ULocale

// Scripts written without spaces between words.
private val unspacedScripts = setOf(
  Character.UnicodeScript.HAN,
  Character.UnicodeScript.HIRAGANA,
  Character.UnicodeScript.KATAKANA,
  Character.UnicodeScript.BOPOMOFO,
  Character.UnicodeScript.THAI,
  Character.UnicodeScript.LAO,
  Character.UnicodeScript.KHMER,
  Character.UnicodeScript.MYANMAR,
)

// Their punctuation, and the long vowel mark in サーバー, belong to no single script.
private val unspacedBlocks = setOf(
  Character.UnicodeBlock.CJK_SYMBOLS_AND_PUNCTUATION,
  Character.UnicodeBlock.HALFWIDTH_AND_FULLWIDTH_FORMS,
  Character.UnicodeBlock.KATAKANA,
)

private fun Char.isUnspaced() =
  Character.UnicodeScript.of(code) in unspacedScripts || Character.UnicodeBlock.of(this) in unspacedBlocks

/**
 * Joins utterances like apps/mobile's `appendUtterance`, keeping the recognizer's own whitespace.
 * ML Kit separates words in every script there; this recognizer may not, so any spaced script gets one.
 */
internal fun StringBuilder.appendUtterance(utterance: String) {
  val last = lastOrNull()
  val first = utterance.firstOrNull()
  if (last != null && first != null) {
    val separated = last.isWhitespace() || first.isWhitespace()
    val unspaced = last.isUnspaced() || first.isUnspaced()
    // "Version 3." then "14" is one number, and "." closes the word before it.
    val continues = first in ".,!?" || (last == '.' && first.isDigit())
    if (!separated && !unspaced && !continues) append(' ')
  }
  append(utterance)
}

/** A language, script and region, so `zh-CN` and `cmn-Hans-CN` are the same model. */
private fun speechLocaleKey(tag: String): Triple<String, String, String>? {
  val parsed = ULocale.forLanguageTag(tag.replace('_', '-').replace(Regex("^cmn(?=-|$)"), "zh"))
  if (parsed.language.isEmpty()) return null
  val full = ULocale.addLikelySubtags(parsed)
  return Triple(full.language, full.script, full.country)
}

/** The language's main region in the same script (es-MX to es-ES), as apps/mobile falls back. */
private fun fallbackSpeechLocaleKey(key: Triple<String, String, String>): Triple<String, String, String>? {
  val (language, script, region) = key
  // Hong Kong and Macau mostly speak Cantonese; the zh-Hant-TW model writes Mandarin.
  if (language == "zh" && (region == "HK" || region == "MO")) return null
  return speechLocaleKey("$language-$script").takeUnless { it == key }
}

internal class SpeechModel(val language: String, val installed: Boolean)

/** The model for exactly `requested`, else for its language's main region, else none. */
internal fun findSpeechModel(
  requested: String,
  installed: List<String>,
  downloadable: List<String>,
): SpeechModel? {
  val exact = speechLocaleKey(requested) ?: return null
  for (key in listOfNotNull(exact, fallbackSpeechLocaleKey(exact))) {
    installed.firstOrNull { speechLocaleKey(it) == key }?.let { return SpeechModel(it, true) }
    downloadable.firstOrNull { speechLocaleKey(it) == key }?.let { return SpeechModel(it, false) }
  }
  return null
}
