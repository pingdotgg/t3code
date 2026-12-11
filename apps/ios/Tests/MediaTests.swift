import ImageIO
import UIKit
import UniformTypeIdentifiers
import XCTest

@testable import T3Code

final class MediaTests: XCTestCase {
    func testZIPAuthenticatesTheContentsBeforeOfferingFiles() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        // Stored "notes" from the mobile client's zip.js writer. AE-2 has no CRC to catch changes.
        var zip = try XCTUnwrap(Data(base64Encoded:
            "UEsDBDMAAQBjAAAYxVoAAAAAIQAAAAUAAAAFAAsAYS50eHQBmQcAAgBBRQMAAAjYOZCrIRMFMe3P" +
            "vxg+mM8zP7cUmYH8ELuuXBPBHImUc1BLAQIAAzMAAQBjAAAYxVoAAAAAIQAAAAUAAAAFAAsAAAAA" +
            "AAAAAACkgQAAAABhLnR4dAGZBwACAEFFAwAAUEsFBgAAAAABAAEAPgAAAE8AAAAAAA=="))
        try zip.write(to: url)
        let entries = try await ArchiveEntry.read(from: url, password: "cedar")
        XCTAssertEqual(try entries.first?.contents(), Data("notes".utf8))
        do {
            _ = try await ArchiveEntry.read(from: url, password: "wrong")
            XCTFail("Accepted a wrong password")
        } catch ArchiveEntry.Problem.unlockFailed {}

        zip[64] ^= 1 // Change the ciphertext without changing the password verifier or tag.
        try zip.write(to: url)
        do {
            _ = try await ArchiveEntry.read(from: url, password: "cedar")
            XCTFail("Offered a file with a bad authentication code")
        } catch ArchiveEntry.Problem.damaged {}
    }

    func testZIPRejectsExtraDeflatedBytesEvenWhenThePrefixMatchesItsChecksum() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        var zip = try XCTUnwrap(Data(base64Encoded:
            "UEsDBBQAAAAIAAAAIQCMphsBBwAAAAUAAAAFAAAAYS50eHTLyy9JLQYAUEsBAhQDFAAAAAgAAAAhAIym" +
            "GwEHAAAABQAAAAUAAAAAAAAAAAAAAIABAAAAAGEudHh0UEsFBgAAAAABAAEAMwAAACoAAAAAAA=="))
        try zip.write(to: url)
        let original = try await ArchiveEntry.read(from: url)
        XCTAssertEqual(try original.first?.contents(), Data("notes".utf8))

        // Claim both the length and CRC of "note" in the local and central headers.
        let directory = 42
        for crc in [14, directory + 16] {
            zip.replaceSubrange(crc..<crc + 4, with: [0x14, 0xfa, 0xbd, 0xcf])
            zip[crc + 8] = 4
        }
        try zip.write(to: url)
        let entries = try await ArchiveEntry.read(from: url)
        let file = try XCTUnwrap(entries.first)
        XCTAssertThrowsError(try file.contents())
    }

    func testGalleryPreservesMessageOrderAndSelectsByResource() throws {
        let first: JSON = ["id": "a", "name": "first.PNG", "mimeType": "application/octet-stream"]
        let tapped: JSON = ["attachmentId": "b", "fileName": "second", "mimeType": "IMAGE/JPEG; charset=binary"]
        let tool: JSON = ["_tag": "tool-output-image", "threadId": "t", "itemId": "i", "index": 0]
        let item = try XCTUnwrap(AttachmentPreview.Item(tapped))
        let gallery = try XCTUnwrap(item.gallery(siblings: [
            first, ["id": "doc", "name": "notes.pdf"], ["type": "image"],
            ["id": "b", "name": "second", "type": "image"], tapped, ["name": "third", "resource": tool], tool,
        ]))
        XCTAssertEqual(gallery.items.map(\.name), ["first.PNG", "second", "third"])
        XCTAssertEqual(gallery.index, 1)
        XCTAssertEqual(gallery.items[2].resource, tool)
        XCTAssertEqual(try XCTUnwrap(item.gallery(siblings: [first])).items.first?.resource, item.resource)
    }

    func testDocumentsVideoAndSVGStayOutsideTheImageGallery() throws {
        for mime in ["application/pdf", "video/mp4", "image/svg+xml"] {
            let item = try XCTUnwrap(AttachmentPreview.Item([
                "id": "file", "name": "misleading.png", "mimeType": .string(mime),
            ]))
            XCTAssertNil(item.gallery(siblings: [["id": "other", "type": "image"]]))
        }
    }

    func testGalleryAndThumbnailRespectOrientationAndPixelLimits() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil))
        let image = try bitmap(width: 4096, height: 128, white: 1)
        CGImageDestinationAddImage(destination, image, [kCGImagePropertyOrientation: 6] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(destination))

        let gallery = try await AttachmentImageDecoder.shared.image(at: url)
        let thumbnail = try await AttachmentImageDecoder.shared.image(at: url, thumbnail: true)
        XCTAssertGreaterThan(gallery.size.height, gallery.size.width)
        XCTAssertGreaterThan(gallery.size.height, thumbnail.size.height)
        XCTAssertLessThanOrEqual(gallery.size.height, 3072)
        XCTAssertLessThanOrEqual(thumbnail.size.height, 768)
    }

    func testSmallGIFAnimatesOnlyInTheGallery() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, UTType.gif.identifier as CFString, 2, nil))
        for white: CGFloat in [0, 1] {
            let image = try bitmap(width: 16, height: 16, white: white)
            let properties = [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: 0.2]]
            CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        }
        XCTAssertTrue(CGImageDestinationFinalize(destination))

        let gallery = try await AttachmentImageDecoder.shared.image(at: url)
        let thumbnail = try await AttachmentImageDecoder.shared.image(at: url, thumbnail: true)
        XCTAssertGreaterThan(gallery.images?.count ?? 0, 1)
        XCTAssertEqual(gallery.duration, 0.4, accuracy: 0.01)
        XCTAssertNil(thumbnail.images)
    }

    func testCancelledDecodeSkipsFileAccess() async {
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await AttachmentImageDecoder.shared.image(at: URL(filePath: "/missing"))
        }
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
    }

    private func bitmap(width: Int, height: Int, white: CGFloat) throws -> CGImage {
        let context = try XCTUnwrap(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(gray: white, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        return try XCTUnwrap(context.makeImage())
    }
}
