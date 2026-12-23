package com.margelo.nitro.app.t3markdown

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.RectF
import android.util.Base64
import com.caverock.androidsvg.SVG
import java.io.ByteArrayOutputStream
import kotlin.math.ceil

private const val MAX_SIDE = 2048f
private const val EMBEDDED_SIDE = 64
private const val MAX_BADGE_HEIGHT = 32
private const val EMBEDDED_SVG = "data:image/svg+xml;base64,"
private val EMBEDDED_SVG_RE = Regex(Regex.escape(EMBEDDED_SVG) + "([A-Za-z0-9+/=]++)")

/** An SVG image as a bitmap at screen density; null when the bytes are not an SVG. */
internal fun decodeSvg(bytes: ByteArray, density: Float): Bitmap? {
  val source = String(bytes, Charsets.UTF_8)
  if (!source.contains("<svg")) return null
  return renderSvg(rasterizeEmbeddedSvgs(source, density)) { side -> minOf(density, MAX_SIDE / side) }
}

// AndroidSVG draws an <image> only from raster data, and Shields embeds its logos as SVG.
private fun rasterizeEmbeddedSvgs(source: String, density: Float): String {
  if (!source.contains(EMBEDDED_SVG)) return source
  return EMBEDDED_SVG_RE.replace(source) { match ->
    val svg = String(Base64.decode(match.groupValues[1], Base64.DEFAULT), Charsets.UTF_8)
    val bitmap = renderSvg(svg) { side -> EMBEDDED_SIDE * density / side } ?: return@replace match.value
    val png = ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    "data:image/png;base64," + Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP)
  }
}

private inline fun renderSvg(source: String, scaleFor: (longSide: Float) -> Float): Bitmap? {
  val svg = SVG.getFromString(source)
  val viewBox = svg.documentViewBox
  val width = svg.documentWidth.takeIf { it > 0f } ?: viewBox?.width() ?: return null
  val height = svg.documentHeight.takeIf { it > 0f } ?: viewBox?.height() ?: return null
  if (width <= 0f || height <= 0f) return null
  // Without a viewBox the document draws at its own size instead of scaling to the bitmap.
  if (viewBox == null) svg.setDocumentViewBox(0f, 0f, width, height)
  // A root width and height draw at that many pixels, ignoring the larger viewport.
  svg.setDocumentWidth("100%")
  svg.setDocumentHeight("100%")
  val scale = scaleFor(maxOf(width, height))
  val bitmap = Bitmap.createBitmap(
    ceil(width * scale).toInt().coerceAtLeast(1),
    ceil(height * scale).toInt().coerceAtLeast(1),
    Bitmap.Config.ARGB_8888,
  )
  svg.renderToCanvas(Canvas(bitmap), RectF(0f, 0f, bitmap.width.toFloat(), bitmap.height.toFloat()))
  // Tells an SVG, drawn at the screen density, from a raster image (see isBadge).
  bitmap.density = Bitmap.DENSITY_NONE
  return bitmap
}

/** Whether an image is an SVG no taller than a badge at its own size, so it reads as part of its line. */
internal fun Bitmap.isBadge(screenDensity: Float): Boolean =
  density == Bitmap.DENSITY_NONE && height <= MAX_BADGE_HEIGHT * screenDensity
