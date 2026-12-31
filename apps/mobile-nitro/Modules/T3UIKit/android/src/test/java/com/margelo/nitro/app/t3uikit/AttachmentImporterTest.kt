package com.margelo.nitro.app.t3uikit

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.io.FileOutputStream

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AttachmentImporterTest {
  @get:Rule
  val tempFolder = TemporaryFolder()

  private lateinit var context: Context
  private lateinit var attachmentsDir: File

  @Before
  fun setUp() {
    context = RuntimeEnvironment.getApplication()
    attachmentsDir = File(File(context.cacheDir, "t3code"), "composer-attachments")
    attachmentsDir.deleteRecursively()
  }

  private fun options(
    maxVideoBytes: Long,
    maxImageBytes: Long = 10L * 1024 * 1024,
  ): AttachmentPickerOptions = AttachmentPickerOptions(
    selectionLimit = 10.0,
    includeVideos = maxVideoBytes > 0,
    maxImageBytes = maxImageBytes.toDouble(),
    maxImageEdge = 2048.0,
    imageMimeTypes = arrayOf("image/jpeg", "image/png", "image/webp", "image/gif"),
    maxVideoBytes = maxVideoBytes.toDouble(),
    shutterLabel = "",
    recordingLabel = "",
    startVideoLabel = "",
    stopVideoLabel = "",
  )

  private fun writeFilledFile(name: String, sizeBytes: Int, fillByte: Int = 0x41): File {
    val file = File(tempFolder.root, name)
    val chunk = ByteArray(8192) { fillByte.toByte() }
    FileOutputStream(file).use { out ->
      var remaining = sizeBytes
      while (remaining > 0) {
        val count = minOf(chunk.size, remaining)
        out.write(chunk, 0, count)
        remaining -= count
      }
    }
    return file
  }

  @Test
  fun oversizedFileUriDoesNotCopyFullFileIntoCache() {
    val limit = 1024L
    val sourceSize = 2 * 1024 * 1024 // 2 MiB
    val src = writeFilledFile("recording.m4a", sourceSize)

    val result = AttachmentImporter.importUris(
      context,
      listOf(Uri.fromFile(src)),
      options(maxVideoBytes = limit),
      treatImagesOnlyAsImage = true,
    )

    assertEquals(0, result.failedNames.size)
    assertEquals(1, result.attachments.size)
    val picked = result.attachments[0]
    assertEquals("file", picked.kind)
    assertEquals("recording.m4a", picked.name)
    assertEquals(sourceSize.toDouble(), picked.sizeBytes, 0.0)

    val cached = File(File(context.cacheDir, "t3code"), picked.path)
    assertFalse(
      "Oversized file:// import should not leave a ${cached.length()}-byte copy in cache",
      cached.exists(),
    )
    assertEquals(0, attachmentsDir.listFiles()?.size ?: 0)
  }

  @Test
  fun fileUriAtExactLimitCopiesAndOneByteOverSkipsCopy() {
    val limit = 2048L
    val exactPayload = ByteArray(limit.toInt()) { (it % 251).toByte() }
    val exactSrc = File(tempFolder.root, "exact.m4a").apply { writeBytes(exactPayload) }
    val overSrc = writeFilledFile("over.m4a", limit.toInt() + 1)

    val result = AttachmentImporter.importUris(
      context,
      listOf(Uri.fromFile(exactSrc), Uri.fromFile(overSrc)),
      options(maxVideoBytes = limit),
      treatImagesOnlyAsImage = true,
    )

    assertEquals(0, result.failedNames.size)
    assertEquals(2, result.attachments.size)

    val exact = result.attachments[0]
    assertEquals(limit.toDouble(), exact.sizeBytes, 0.0)
    val exactCached = File(File(context.cacheDir, "t3code"), exact.path)
    assertTrue(exactCached.isFile)
    assertArrayEquals(exactPayload, exactCached.readBytes())

    val over = result.attachments[1]
    assertEquals((limit + 1).toDouble(), over.sizeBytes, 0.0)
    val overCached = File(File(context.cacheDir, "t3code"), over.path)
    assertFalse(overCached.exists())
    assertEquals(1, attachmentsDir.listFiles()?.size ?: 0)
  }

  @Test
  fun oversizedNullSchemeUriDoesNotCopyFullFileIntoCache() {
    val limit = 1024L
    val sourceSize = 1024 * 1024 // 1 MiB
    val src = writeFilledFile("clip.mp4", sourceSize)

    val result = AttachmentImporter.importUris(
      context,
      listOf(Uri.parse(src.absolutePath)),
      options(maxVideoBytes = limit),
      treatImagesOnlyAsImage = true,
    )

    assertEquals(0, result.failedNames.size)
    assertEquals(1, result.attachments.size)
    val picked = result.attachments[0]
    assertEquals("video", picked.kind)
    assertEquals(sourceSize.toDouble(), picked.sizeBytes, 0.0)
    assertEquals("", picked.thumbnailPath)

    val cached = File(File(context.cacheDir, "t3code"), picked.path)
    assertFalse(
      "Oversized null-scheme import should not leave a ${cached.length()}-byte copy in cache",
      cached.exists(),
    )
    assertEquals(0, attachmentsDir.listFiles()?.size ?: 0)
  }

  @Test
  fun specialFileWithUnknownSizeStopsAtCapPlusOneAndCleansCache() {
    val devZero = File("/dev/zero")
    if (!devZero.exists()) return
    val limit = 1024L

    val result = AttachmentImporter.importUris(
      context,
      listOf(Uri.fromFile(devZero)),
      options(maxVideoBytes = limit),
      treatImagesOnlyAsImage = true,
    )

    assertEquals(0, result.failedNames.size)
    assertEquals(1, result.attachments.size)
    val picked = result.attachments[0]
    assertEquals((limit + 1).toDouble(), picked.sizeBytes, 0.0)
    val cached = File(File(context.cacheDir, "t3code"), picked.path)
    assertFalse(cached.exists())
    assertEquals(0, attachmentsDir.listFiles()?.size ?: 0)
  }

  @Test
  fun oversizedDocumentImageFileUriRespectsCopyLimit() {
    val maxImageBytes = 1024L
    val maxVideoBytes = 2048L
    val copyLimit = maxImageBytes * 8 // 8192 bytes
    val src = writeFilledFile("huge.png", 64 * 1024)

    val result = AttachmentImporter.importUris(
      context,
      listOf(Uri.fromFile(src)),
      options(maxVideoBytes = maxVideoBytes, maxImageBytes = maxImageBytes),
      treatImagesOnlyAsImage = false,
    )

    assertEquals(0, result.failedNames.size)
    assertEquals(1, result.attachments.size)
    val picked = result.attachments[0]
    assertEquals("file", picked.kind)
    assertTrue("Expected sizeBytes > $copyLimit, got ${picked.sizeBytes}", picked.sizeBytes > copyLimit)

    val cached = File(File(context.cacheDir, "t3code"), picked.path)
    assertFalse(
      "Oversized document image should not remain in cache (${cached.length()} bytes)",
      cached.exists(),
    )
    assertEquals(0, attachmentsDir.listFiles()?.size ?: 0)
  }

  @Test
  fun oversizedContentUriStopsAtCapAndDeletesPartialCopy() {
    val limit = 1024L
    val totalBytes = 512 * 1024
    val authority = "com.margelo.nitro.app.t3uikit.testprovider"
    val src = writeFilledFile("provider.bin", totalBytes)
    TestFileProvider.servedFile = src
    TestFileProvider.displayName = "provider.bin"
    TestFileProvider.mimeType = "application/octet-stream"
    Robolectric.buildContentProvider(TestFileProvider::class.java).create(authority)

    val uri = Uri.parse("content://$authority/provider.bin")
    val result = AttachmentImporter.importUris(
      context,
      listOf(uri),
      options(maxVideoBytes = limit),
      treatImagesOnlyAsImage = true,
    )

    assertEquals(0, result.failedNames.size)
    assertEquals(1, result.attachments.size)
    val picked = result.attachments[0]
    assertEquals("file", picked.kind)
    assertEquals((limit + 1).toDouble(), picked.sizeBytes, 0.0)

    val cached = File(File(context.cacheDir, "t3code"), picked.path)
    assertFalse("Oversized content:// copy should be removed from cache", cached.exists())
    assertEquals(0, attachmentsDir.listFiles()?.size ?: 0)
  }

  @Test
  fun missingAndEmptyFileUrisFailWithoutLeavingCacheFiles() {
    val empty = File(tempFolder.root, "empty.bin").apply { createNewFile() }
    val missing = File(tempFolder.root, "missing.bin")

    val result = AttachmentImporter.importUris(
      context,
      listOf(Uri.fromFile(empty), Uri.fromFile(missing)),
      options(maxVideoBytes = 1024L),
      treatImagesOnlyAsImage = true,
    )

    assertEquals(0, result.attachments.size)
    assertEquals(listOf("empty.bin", "missing.bin"), result.failedNames.toList())
    assertEquals(0, attachmentsDir.listFiles()?.size ?: 0)
  }

  class TestFileProvider : ContentProvider() {
    companion object {
      @Volatile var servedFile: File? = null
      @Volatile var displayName: String = "file.bin"
      @Volatile var mimeType: String = "application/octet-stream"
    }

    override fun onCreate(): Boolean = true

    override fun query(
      uri: Uri,
      projection: Array<out String>?,
      selection: String?,
      selectionArgs: Array<out String>?,
      sortOrder: String?,
    ): Cursor = MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME)).apply {
      addRow(arrayOf(displayName))
    }

    override fun getType(uri: Uri): String = mimeType

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor =
      ParcelFileDescriptor.open(
        servedFile ?: throw IllegalStateException("No served file"),
        ParcelFileDescriptor.MODE_READ_ONLY,
      )

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(
      uri: Uri,
      values: ContentValues?,
      selection: String?,
      selectionArgs: Array<out String>?,
    ): Int = 0
  }
}
