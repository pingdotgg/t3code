import ImageIO
import UIKit

// Serialize ImageIO work so rapid paging cannot start several large decodes at once.
actor AttachmentImageDecoder {
    static let shared = AttachmentImageDecoder()

    func thumbnail(_ file: LocalAsset) throws -> UIImage {
        try withExtendedLifetime(file) { try image(at: file.url, thumbnail: true) }
    }

    func image(at url: URL, thumbnail: Bool = false) throws -> UIImage {
        try Task.checkCancellation()
        guard let source = CGImageSourceCreateWithURL(
            url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary
        ) else { throw URLError(.cannotDecodeContentData) }
        if !thumbnail, let animation = try animation(source) { return animation }
        guard let image = frame(source, index: 0, pixels: thumbnail ? 768 : 3072) else {
            throw URLError(.cannotDecodeContentData)
        }
        try Task.checkCancellation()
        return UIImage(cgImage: image)
    }

    private func frame(_ source: CGImageSource, index: Int, pixels: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, index, options as CFDictionary)
    }

    private func animation(_ source: CGImageSource) throws -> UIImage? {
        let count = CGImageSourceGetCount(source)
        guard (2...200).contains(count) else { return nil }
        var remaining = 32 * 1024 * 1024
        var frames: [(image: UIImage, delay: Double)] = []
        for index in 0..<count {
            try Task.checkCancellation()
            guard let delay = delay(source, index: index),
                let image = frame(source, index: index, pixels: 1024)
            else { return nil }
            let bytes = image.bytesPerRow * image.height
            if index == 0 && bytes * count > remaining { return nil }
            remaining -= bytes
            guard remaining >= 0 else { return nil }
            frames.append((UIImage(cgImage: image), delay))
        }
        // UIKit uses equal frame intervals. Repeat references to keep variable delays without copying pixels.
        let duration = frames.reduce(0) { $0 + $1.delay }
        let tick = max(0.02, duration / 1000)
        let timeline = frames.flatMap { Array(repeating: $0.image, count: max(1, Int(($0.delay / tick).rounded()))) }
        return UIImage.animatedImage(with: timeline, duration: duration)
    }

    private func delay(_ source: CGImageSource, index: Int) -> Double? {
        let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any]
        let formats = [
            (kCGImagePropertyGIFDictionary, kCGImagePropertyGIFUnclampedDelayTime, kCGImagePropertyGIFDelayTime),
            (kCGImagePropertyPNGDictionary, kCGImagePropertyAPNGUnclampedDelayTime, kCGImagePropertyAPNGDelayTime),
            (kCGImagePropertyWebPDictionary, kCGImagePropertyWebPUnclampedDelayTime, kCGImagePropertyWebPDelayTime),
        ]
        for (format, raw, adjusted) in formats {
            if let values = properties?[format] as? [CFString: Any] {
                let seconds = (values[raw] ?? values[adjusted]) as? Double ?? 0.1
                return seconds.isFinite && seconds >= 0.011 ? seconds : 0.1
            }
        }
        return nil
    }
}
