package expo.modules.t3composereditor

import android.app.Activity
import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.ProviderInfo
import android.graphics.Typeface
import android.net.Uri
import android.text.Spanned
import android.view.DragEvent
import android.view.View
import android.view.KeyEvent
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.shadows.DragEventBuilder
import org.robolectric.shadows.ShadowContentResolver
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class ComposerPasteTest {
  private val context = RuntimeEnvironment.getApplication()
  private val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
  private val editor = SelectionAwareEditText(context).apply {
    textPasteThresholdBytes = 32 * 1024
    maxInputChars = 120_000
  }

  private fun pasteAsText(): Boolean = editor.onKeyShortcut(
    KeyEvent.KEYCODE_V,
    KeyEvent(
      0,
      0,
      KeyEvent.ACTION_DOWN,
      KeyEvent.KEYCODE_V,
      0,
      KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON
    )
  )

  @Test
  @Config(sdk = [33, 36])
  fun sentImageCopySurvivesAClipboardBridgeDroppingHtml() {
    val id = "file_sent-image"
    val copiedText = "Review this image\n ![android-smoke.png](t3-context://v1/image/$id)"
    val fragment = """
      {
        "version": 1,
        "source": {"environmentId": "source", "messageId": "sent-message"},
        "records": [{
          "version": 1, "contextId": "$id", "label": "android-smoke.png", "kind": "image",
          "attachmentId": "stored-image", "name": "android-smoke.png",
          "mimeType": "image/png", "sizeBytes": 53249
        }]
      }
    """.trimIndent()
    T3ComposerClipboard.write(context, copiedText, fragment)
    clipboard.setPrimaryClip(ClipData.newPlainText("clipboard bridge", copiedText))
    editor.setText("")
    editor.setSelection(0)
    var pasted: Map<String, String>? = null
    editor.pasteContextListener = { pasted = it }

    assertTrue(editor.onTextContextMenuItem(android.R.id.paste))
    assertEquals(copiedText, pasted?.get("text"))
    val recovered = JSONObject(requireNotNull(pasted?.get("fragment")))
    assertEquals("source", recovered.getJSONObject("source").getString("environmentId"))
    assertEquals(id, recovered.getJSONArray("records").getJSONObject(0).getString("contextId"))
    assertEquals("", editor.text.toString())

    editor.pasteContextListener = { error("Paste as Text must stay plain") }
    assertTrue(pasteAsText())
    assertEquals(copiedText, editor.text.toString())

    clipboard.setPrimaryClip(ClipData.newPlainText("other app", "Different text"))
    assertEquals("", T3ComposerClipboard.read(context)["fragment"])
    clipboard.setPrimaryClip(ClipData.newPlainText("other app", copiedText))
    assertEquals("", T3ComposerClipboard.read(context)["fragment"])
  }

  @Test
  fun keyboardSwipeDeletesTheWholeCitationAndOnlyTheRequestedText() {
    val citation = "[Assistant quote](t3-citation://v1/turn?text=hello)"
    val draft = "keep $citation words after"
    editor.setText(draft)
    val chip = T3ContextChip(T3ContextChip.Content("hello"), 16f, Typeface.DEFAULT, 0, 320f, 1f)
    editor.text.setSpan(
      ComposerChipSpan(chip),
      draft.indexOf(citation),
      draft.indexOf(" words"),
      Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
    )
    val caret = draft.indexOf(" after")
    editor.setSelection(caret)
    val connection = editor.onCreateInputConnection(EditorInfo())!!

    editor.readOnly = true
    assertTrue(connection.deleteSurroundingText("hello) words".length, 0))
    assertEquals(draft, editor.text.toString())
    assertEquals(caret, editor.selectionStart)
    assertEquals(caret, editor.selectionEnd)

    editor.readOnly = false
    assertTrue(connection.deleteSurroundingText("hello) words".length, 0))

    assertEquals("keep  after", editor.text.toString())
    assertEquals("keep ".length, editor.selectionStart)
  }

  @Test
  fun shortcutKeepsLargeTextInlineAndUndoable() {
    val pasted = "x".repeat(32 * 1024)
    clipboard.setPrimaryClip(ClipData.newPlainText("test", pasted))
    editor.setText("before old after")
    editor.setSelection(10, 7)
    editor.pasteTextListener = { _, _, _ -> error("Inline paste must stay native") }

    assertTrue(pasteAsText())
    assertEquals("before $pasted after", editor.text.toString())
    assertTrue(editor.onTextContextMenuItem(android.R.id.undo))
    assertEquals("before old after", editor.text.toString())
  }

  @Test
  fun shortcutInterceptsInputLimitOverflowWithoutChangingTheSelection() {
    clipboard.setPrimaryClip(ClipData.newPlainText("test", "hello"))
    editor.setText("x".repeat(119_999))
    editor.setSelection(10, 7)
    var intercepted: Triple<String, Int, Int>? = null
    editor.pasteTextListener = { text, start, end -> intercepted = Triple(text, start, end) }

    assertTrue(pasteAsText())
    assertEquals(Triple("hello", 7, 10), intercepted)
    assertEquals(119_999, editor.length())
    assertEquals(10, editor.selectionStart)
    assertEquals(7, editor.selectionEnd)
  }

  @Test
  fun shortcutAllowsReplacementAtTheInputLimit() {
    clipboard.setPrimaryClip(ClipData.newPlainText("test", "hello"))
    editor.setText("x".repeat(120_000))
    editor.setSelection(12, 7)
    editor.pasteTextListener = { _, _, _ -> error("Replacement fits the input limit") }

    assertTrue(pasteAsText())
    assertEquals("hello", editor.text.substring(7, 12))
    assertEquals(120_000, editor.length())
  }

  @Test
  fun regularPasteStillFoldsAtTheUtf8Threshold() {
    val pasted = "é".repeat(16 * 1024)
    clipboard.setPrimaryClip(ClipData.newPlainText("test", pasted))
    editor.setText("old")
    editor.setSelection(0, 3)
    var intercepted: String? = null
    editor.pasteTextListener = { text, _, _ -> intercepted = text }

    assertTrue(editor.onTextContextMenuItem(android.R.id.paste))
    assertEquals(pasted, intercepted)
    assertEquals("old", editor.text.toString())
  }

  @Test
  fun keyboardClipboardInsertFoldsAtTheUtf8Threshold() {
    val pasted = "é".repeat(16 * 1024)
    editor.setText("before old after")
    editor.setSelection(10, 7)
    var intercepted: Triple<String, Int, Int>? = null
    editor.pasteTextListener = { text, start, end -> intercepted = Triple(text, start, end) }
    val connection = editor.onCreateInputConnection(EditorInfo())!!

    assertTrue(connection.commitText(pasted, 1))
    assertEquals(Triple(pasted, 7, 10), intercepted)
    assertEquals("before old after", editor.text.toString())

    intercepted = null
    assertTrue(connection.commitText(pasted, 1, null))
    assertEquals(Triple(pasted, 7, 10), intercepted)
    assertEquals("before old after", editor.text.toString())
  }

  @Test
  fun keyboardClipboardInsertWhileComposingReplacesTheComposingWord() {
    val pasted = "wor" + "é".repeat(16 * 1024)
    editor.setText("before ")
    editor.setSelection(editor.length())
    var intercepted: Triple<String, Int, Int>? = null
    editor.pasteTextListener = { text, start, end -> intercepted = Triple(text, start, end) }
    val connection = editor.onCreateInputConnection(EditorInfo())!!

    for (withTextAttribute in listOf(false, true)) {
      editor.setText("before ")
      editor.setSelection(editor.length())
      intercepted = null
      assertTrue(connection.setComposingText("wor", 1))
      val committed = if (withTextAttribute) {
        connection.commitText(pasted, 1, null)
      } else {
        connection.commitText(pasted, 1)
      }
      assertTrue(committed)
      assertEquals(Triple(pasted, 7, 10), intercepted)
      assertEquals("before wor", editor.text.toString())
      assertEquals(-1, BaseInputConnection.getComposingSpanStart(editor.text))
    }
  }

  @Test
  fun keyboardClipboardPrefixInterceptsInputLimitOverflow() {
    val pasted = "word from clipboard"
    clipboard.setPrimaryClip(ClipData.newPlainText("test", pasted))
    editor.setText("x".repeat(119_997))
    editor.setSelection(editor.length())
    var intercepted: Triple<String, Int, Int>? = null
    editor.pasteTextListener = { text, start, end -> intercepted = Triple(text, start, end) }
    val connection = editor.onCreateInputConnection(EditorInfo())!!

    assertTrue(connection.setComposingText("wor", 1))
    assertTrue(connection.commitText(pasted, 1))
    assertEquals(Triple(pasted, 119_997, 120_000), intercepted)
    assertEquals(120_000, editor.length())
    assertEquals(-1, BaseInputConnection.getComposingSpanStart(editor.text))
  }

  @Test
  fun keyboardCommitsAtTheInputLimitInterceptOnlyClipboardInserts() {
    clipboard.setPrimaryClip(ClipData.newPlainText("test", "unrelated clipboard"))
    val intercepted = mutableListOf<String>()
    editor.pasteTextListener = { text, _, _ -> intercepted.add(text) }
    editor.setText("x".repeat(120_000))
    editor.setSelection(editor.length())
    val connection = editor.onCreateInputConnection(EditorInfo())!!

    assertTrue(connection.commitText("hello", 1))
    assertEquals(listOf("hello"), intercepted)
    assertEquals(120_000, editor.length())

    assertTrue(connection.commitText("a", 1))
    assertTrue(connection.setComposingText("wor", 1))
    assertTrue(connection.commitText("word", 1))
    assertEquals(listOf("hello"), intercepted)
    assertEquals("x".repeat(120_000) + "aword", editor.text.toString())
  }

  @Test
  fun regularPasteMeasuresAndInterceptsEveryTextItemJoinedWithNewlines() {
    // Only the complete UTF-8 payload, including both newlines, reaches 32 KiB.
    val first = "é".repeat(8191)
    val last = "x".repeat(16 * 1024)
    val clip = ClipData.newPlainText("test", first).apply {
      addItem(ClipData.Item(""))
      addItem(ClipData.Item(last))
    }
    clipboard.setPrimaryClip(clip)
    editor.setText("before old after")
    editor.setSelection(10, 7)
    val intercepted = mutableListOf<Triple<String, Int, Int>>()
    editor.pasteTextListener = { text, start, end -> intercepted.add(Triple(text, start, end)) }

    assertTrue(editor.onTextContextMenuItem(android.R.id.paste))
    assertEquals(listOf(Triple("$first\n\n$last", 7, 10)), intercepted)
    assertEquals("before old after", editor.text.toString())
    assertEquals(10, editor.selectionStart)
    assertEquals(7, editor.selectionEnd)
  }

  @Test
  fun regularPasteKeepsClipsWithAnyUriItemNative() {
    editor.textPasteThresholdBytes = 1
    editor.pasteTextListener = { _, _, _ -> error("URI-backed clips must stay native") }
    for (uriIndex in 0..2) {
      val items = (0..2).map { index ->
        if (index == uriIndex) {
          ClipData.Item("ITEM_$index", null, Uri.parse("content://test/item/$index"))
        } else {
          ClipData.Item("ITEM_$index")
        }
      }
      val clip = ClipData("test", arrayOf(ClipDescription.MIMETYPE_TEXT_PLAIN), items[0]).apply {
        addItem(items[1])
        addItem(items[2])
      }
      clipboard.setPrimaryClip(clip)
      editor.setText("before old after")
      editor.setSelection(10, 7)

      assertTrue(editor.onTextContextMenuItem(android.R.id.paste))
      assertEquals("before ITEM_0\nITEM_1\nITEM_2 after", editor.text.toString())
    }
  }

  @Test
  fun shortcutPastesStructuredClipboardAsText() {
    clipboard.setPrimaryClip(
      ClipData.newHtmlText(
        "test",
        "plain text",
        "<pre data-t3-context-fragment=\"x\">plain text</pre>"
      )
    )
    editor.setSelection(0)
    editor.pasteContextListener = { error("Paste as Text must not import structured context") }

    assertTrue(pasteAsText())
    assertEquals("plain text", editor.text.toString())
  }

  @Test
  fun readOnlyShortcutDoesNotPasteOrEmitAnEvent() {
    clipboard.setPrimaryClip(ClipData.newPlainText("test", "x".repeat(120_001)))
    editor.setText("unchanged")
    editor.setSelection(editor.length())
    editor.readOnly = true
    var intercepted: String? = null
    editor.pasteTextListener = { text, _, _ -> intercepted = text }

    assertFalse(pasteAsText())
    assertEquals("unchanged", editor.text.toString())
    assertNull(intercepted)
  }

  @Test
  fun attachContextClipboardPreservesExistingRichHtml() {
    val copied = "Bold [short](t3-context://v1/file/file_1)"
    val canonical = "Bold [index.ts](t3-context://v1/file/file_1)"
    val fragment =
      """{"version":1,"source":{"environmentId":"env-1"},""" +
        """"records":[{"contextId":"file_1","kind":"file","label":"index.ts"}]}"""
    clipboard.setPrimaryClip(
      ClipData.newHtmlText(
        "EnrichedMarkdown",
        copied,
        "<html><body><b>Bold</b> <a href=\"t3-context://v1/file/file_1\">short</a></body></html>"
      )
    )

    T3ComposerClipboard.attach(context, canonical, fragment, copied)

    val item = clipboard.primaryClip?.getItemAt(0)
    assertEquals(canonical, item?.text?.toString())
    val html = item?.htmlText.orEmpty()
    assertTrue(html.startsWith("<html data-t3-context-fragment=\""))
    assertTrue(html.contains("<b>Bold</b>"))
  }

  @Test
  fun attachContextClipboardAddsMetadataWhenBodyMentionsFragmentAttribute() {
    val copied = "Check data-t3-context-fragment=foo and [index.ts](t3-context://v1/file/file_1)"
    val fragment =
      """{"version":1,"source":{"environmentId":"env-1"},""" +
        """"records":[{"contextId":"file_1","kind":"file","label":"index.ts"}]}"""
    clipboard.setPrimaryClip(
      ClipData.newHtmlText(
        "EnrichedMarkdown",
        copied,
        "<html><body><p>Check data-t3-context-fragment=foo and index.ts</p></body></html>"
      )
    )

    T3ComposerClipboard.attach(context, copied, fragment, copied)

    val item = clipboard.primaryClip?.getItemAt(0)
    val html = item?.htmlText.orEmpty()
    assertTrue(html.startsWith("<html data-t3-context-fragment=\""))
    assertTrue(html.contains("Check data-t3-context-fragment=foo"))

    clipboard.setPrimaryClip(
      ClipData.newHtmlText(
        "Bridge",
        copied,
        "<p>Check data-t3-context-fragment=foo and index.ts</p>"
      )
    )
    assertTrue(T3ComposerClipboard.read(context)["fragment"].orEmpty().contains("file_1"))
  }

  @Test
  fun attachContextClipboardSkipsWhenClipboardAlreadyChanged() {
    val fragment =
      """{"version":1,"source":{"environmentId":"env-1"},""" +
        """"records":[{"contextId":"file_1","kind":"file","label":"index.ts"}]}"""
    clipboard.setPrimaryClip(ClipData.newPlainText("Other", "newer copy"))

    T3ComposerClipboard.attach(
      context,
      "Bold [index.ts](t3-context://v1/file/file_1)",
      fragment
    )

    val item = clipboard.primaryClip?.getItemAt(0)
    assertEquals("newer copy", item?.text?.toString())
    assertNull(item?.htmlText)
  }

  @Test
  fun autofillCannotWriteIntoTheDraft() {
    assertEquals(
      "Autofill services such as SMS verification codes must not target the composer",
      View.AUTOFILL_TYPE_NONE,
      editor.autofillType,
    )
  }

  private fun dropEditor(): SelectionAwareEditText {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    return SelectionAwareEditText(activity).apply {
      activity.setContentView(this)
      isFocusableInTouchMode = true
      setText("before")
      setSelection(length())
      measure(
        View.MeasureSpec.makeMeasureSpec(500, View.MeasureSpec.EXACTLY),
        View.MeasureSpec.makeMeasureSpec(200, View.MeasureSpec.EXACTLY),
      )
      layout(0, 0, 500, 200)
      requestFocus()
    }
  }

  private fun imageClip(vararg names: String): ClipData {
    val provider = DropImageProvider().apply {
      attachInfo(this@ComposerPasteTest.context, ProviderInfo().apply { authority = "images" })
    }
    ShadowContentResolver.registerProviderInternal("images", provider)
    return ClipData(
      "images",
      arrayOf("image/png", "image/jpeg"),
      ClipData.Item(Uri.parse("content://images/${names.first()}")),
    ).apply {
      names.drop(1).forEach { addItem(ClipData.Item(Uri.parse("content://images/$it"))) }
    }
  }

  private fun dragEvent(clip: ClipData, action: Int = DragEvent.ACTION_DROP): DragEvent =
    DragEventBuilder.newBuilder()
      .setAction(action)
      .setX(400f)
      .setY(10f)
      .setClipDescription(clip.description)
      .setClipData(if (action == DragEvent.ACTION_DROP) clip else null)
      .build()

  @Test
  @Config(sdk = [24, 36])
  fun imageDropAttachesEveryImageOnceWithoutInsertingUriText() {
    val target = dropEditor()
    val received = mutableListOf<List<String>>()
    target.pasteImagesListener = { received.add(it) }
    val clip = imageClip("screenshot.png", "photo.jpg")

    assertTrue(target.onDragEvent(dragEvent(clip, DragEvent.ACTION_DRAG_STARTED)))
    assertTrue(target.onDragEvent(dragEvent(clip)))
    assertEquals(
      listOf(listOf("content://images/screenshot.png", "content://images/photo.jpg")),
      received
    )
    assertEquals("before", target.text.toString())
  }

  @Test
  @Config(sdk = [24, 36])
  fun imageDropIsRejectedWhenTheComposerLocksDuringTheDrag() {
    val target = dropEditor()
    target.pasteImagesListener = { error("A locked composer must not receive images") }
    val clip = imageClip("screenshot.png")
    assertTrue(target.onDragEvent(dragEvent(clip, DragEvent.ACTION_DRAG_STARTED)))
    target.readOnly = true

    assertFalse(target.onDragEvent(dragEvent(clip)))
    assertEquals("before", target.text.toString())
  }

  @Test
  @Config(sdk = [24, 36])
  fun disabledComposerRejectsImageDrags() {
    val target = dropEditor()
    target.isEnabled = false
    target.pasteImagesListener = { error("A disabled composer must not receive images") }
    val clip = imageClip("screenshot.png")

    assertFalse(target.onDragEvent(dragEvent(clip, DragEvent.ACTION_DRAG_STARTED)))
    assertFalse(target.onDragEvent(dragEvent(clip)))
    assertEquals("before", target.text.toString())
  }

  @Test
  @Config(sdk = [24, 36])
  fun mixedImageAndTextDropDoesNotSilentlyDiscardItems() {
    val target = dropEditor()
    target.pasteImagesListener = { error("Mixed drops must not partially attach") }
    val clip = imageClip("screenshot.png").apply { addItem(ClipData.Item("hello")) }

    assertFalse(target.onDragEvent(dragEvent(clip)))
    assertEquals("before", target.text.toString())
  }

  @Test
  @Config(sdk = [24, 36])
  fun unreadableImageDropDoesNotCrashOrInsertUriText() {
    val target = dropEditor()
    target.pasteImagesListener = { error("Unreadable images must not attach") }

    assertFalse(target.onDragEvent(dragEvent(imageClip("denied.png"))))
    assertEquals("before", target.text.toString())
  }

  @Test
  @Config(sdk = [24, 36])
  fun ordinaryTextDropsKeepNativeInsertion() {
    val target = dropEditor()
    target.pasteImagesListener = { error("Text drops must stay native") }

    assertTrue(target.onDragEvent(dragEvent(ClipData.newPlainText("text", "hello"))))
    assertEquals("beforehello", target.text.toString())
  }

  @Test
  fun keyboardClipboardInsertPadsOpeningCodeFence() {
    editor.textPasteThresholdBytes = 0
    editor.setText("``````")
    editor.setSelection(3)
    val connection = editor.onCreateInputConnection(EditorInfo())!!

    assertTrue(connection.commitText("first line\nsecond line", 1))
    assertEquals("```\nfirst line\nsecond line\n```", editor.text.toString())
    assertEquals("```\nfirst line\nsecond line".length, editor.selectionStart)
    assertEquals(editor.selectionStart, editor.selectionEnd)
  }

  @Test
  fun openingFencePasteSkipsInnerFenceInsideUnclosedOuterBlock() {
    clipboard.setPrimaryClip(ClipData.newPlainText("test", "first line\nsecond line"))
    editor.setText("````\n```\n````")
    editor.setSelection(8)

    assertTrue(editor.onTextContextMenuItem(android.R.id.paste))
    assertEquals("````\n```first line\nsecond line\n````", editor.text.toString())
  }

  @Test
  fun openingFencePasteDoesNotDropWhenInterceptionDisabledAtLimit() {
    editor.textPasteThresholdBytes = 0
    editor.pasteTextListener = null
    val prefix = "x".repeat(119_993)
    editor.setText("$prefix\n```")
    editor.setSelection(editor.length())
    clipboard.setPrimaryClip(ClipData.newPlainText("test", "a\nb"))

    assertTrue(editor.onTextContextMenuItem(android.R.id.paste))
    assertEquals("$prefix\n```\na\nb", editor.text.toString())
  }

  private class DropImageProvider : ContentProvider() {
    override fun onCreate() = true

    override fun getType(uri: Uri): String {
      if (uri.lastPathSegment == "denied.png") throw SecurityException("No image read grant")
      return if (uri.lastPathSegment?.endsWith(".jpg") == true) "image/jpeg" else "image/png"
    }

    override fun query(
      uri: Uri,
      projection: Array<out String>?,
      selection: String?,
      selectionArgs: Array<out String>?,
      sortOrder: String?
    ): Cursor? = null

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0

    override fun update(
      uri: Uri,
      values: ContentValues?,
      selection: String?,
      selectionArgs: Array<out String>?
    ) = 0
  }
}
