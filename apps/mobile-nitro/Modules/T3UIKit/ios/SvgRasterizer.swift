internal import Darwin
internal import Foundation
internal import NitroModules
internal import UIKit

/// CoreSVG is private, so its C functions are looked up at runtime, as SDWebImageSVGCoder does.
enum SvgRasterizer {
  private typealias CreateDocument = @convention(c) (CFData, CFDictionary?) -> OpaquePointer?
  private typealias ReleaseDocument = @convention(c) (OpaquePointer) -> Void
  private typealias CanvasSize = @convention(c) (OpaquePointer) -> CGSize
  private typealias DrawDocument = @convention(c) (CGContext, OpaquePointer) -> Void

  private struct CoreSVG {
    let create: CreateDocument
    let release: ReleaseDocument
    let canvasSize: CanvasSize
    let draw: DrawDocument
  }

  private static let coreSVG: CoreSVG? = {
    let handle = UnsafeMutableRawPointer(bitPattern: -2)  // RTLD_DEFAULT
    guard let create = dlsym(handle, "CGSVGDocumentCreateFromData"),
      let release = dlsym(handle, "CGSVGDocumentRelease"),
      let canvasSize = dlsym(handle, "CGSVGDocumentGetCanvasSize"),
      let draw = dlsym(handle, "CGContextDrawSVGDocument")
    else { return nil }
    return CoreSVG(
      create: unsafeBitCast(create, to: CreateDocument.self),
      release: unsafeBitCast(release, to: ReleaseDocument.self),
      canvasSize: unsafeBitCast(canvasSize, to: CanvasSize.self),
      draw: unsafeBitCast(draw, to: DrawDocument.self))
  }()

  static func png(_ svg: Data, pixelSize: Double) throws -> Data {
    guard let coreSVG else { throw RuntimeError("CoreSVG is unavailable.") }
    guard let document = coreSVG.create(svg as CFData, nil) else {
      throw RuntimeError("Could not read the SVG.")
    }
    defer { coreSVG.release(document) }
    let canvas = coreSVG.canvasSize(document)
    guard canvas.width > 0, canvas.height > 0, pixelSize > 0 else {
      throw RuntimeError("The SVG has no size.")
    }
    let scale = pixelSize / max(canvas.width, canvas.height)
    let size = CGSize(width: ceil(canvas.width * scale), height: ceil(canvas.height * scale))
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    return UIGraphicsImageRenderer(size: size, format: format).pngData { context in
      let cg = context.cgContext
      // CoreSVG draws with Core Graphics' bottom-left origin; the renderer's context is top-left.
      cg.translateBy(x: 0, y: size.height)
      cg.scaleBy(x: scale, y: -scale)
      coreSVG.draw(cg, document)
    }
  }
}
