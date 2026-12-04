import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct BrowserCapture: Sendable {
    enum Mark: Sendable {
        case point(CGPoint)
        case area(CGRect)
    }

    let image: CGImage
    let viewport: CGSize
    var mark: Mark?
    let address: String

    var context: String {
        var parts = URLComponents(string: address)
        parts?.user = nil
        parts?.password = nil
        parts?.query = nil
        parts?.fragment = nil
        var text = parts?.url?.absoluteString ?? String(localized: "Browser")
        switch mark {
        case .point(let point):
            text += "\n" + String(localized: "Marked point (\(Int(point.x)), \(Int(point.y))) in a \(Int(viewport.width)) × \(Int(viewport.height)) viewport.")
        case .area(let rect):
            text += "\n" + String(localized: "Marked area from (\(Int(rect.minX)), \(Int(rect.minY))) to (\(Int(rect.maxX)), \(Int(rect.maxY))) in a \(Int(viewport.width)) × \(Int(viewport.height)) viewport.")
        case nil: break
        }
        return text
    }

    static func attachment(_ marked: CGImage) throws -> ComposerAttachment {
        let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString + ".jpg")
        defer { try? FileManager.default.removeItem(at: url) }
        guard let output = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
        else { throw URLError(.cannotCreateFile) }
        CGImageDestinationAddImage(output, marked, [kCGImageDestinationLossyCompressionQuality: 0.94] as CFDictionary)
        guard CGImageDestinationFinalize(output) else { throw URLError(.cannotWriteToFile) }
        return try ComposerAttachment.copy(from: url, name: String(localized: "Browser") + ".jpg")
    }

    func annotatedImage() throws -> CGImage {
        guard mark != nil else { return image }
        guard let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                                      bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw URLError(.cannotCreateFile) }
        let frame = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.draw(image, in: frame)
        context.translateBy(x: 0, y: frame.height)
        context.scaleBy(x: 1, y: -1)
        drawMark(in: context, frame: frame)
        guard let result = context.makeImage() else { throw URLError(.cannotCreateFile) }
        return result
    }

    func drawMark(in context: CGContext, frame: CGRect) {
        guard let mark, viewport.width > 0, viewport.height > 0 else { return }
        let sx = frame.width / viewport.width, sy = frame.height / viewport.height
        let radius = max(14 * frame.width / CGFloat(image.width), sx * 20)
        let path: CGPath
        switch mark {
        case .point(let point):
            let x = frame.minX + point.x * sx, y = frame.minY + point.y * sy
            path = CGPath(ellipseIn: CGRect(x: x - radius, y: y - radius, width: 2 * radius, height: 2 * radius), transform: nil)
        case .area(let rect):
            let box = CGRect(x: frame.minX + rect.minX * sx, y: frame.minY + rect.minY * sy,
                             width: rect.width * sx, height: rect.height * sy)
            path = CGPath(rect: box, transform: nil)
        }
        context.clip(to: frame)
        context.setStrokeColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.setLineWidth(radius * 0.26)
        context.addPath(path)
        context.strokePath()
        context.setStrokeColor(red: 0.95, green: 0.18, blue: 0.16, alpha: 1)
        context.setLineWidth(radius * 0.16)
        context.addPath(path)
        context.strokePath()
    }
}
