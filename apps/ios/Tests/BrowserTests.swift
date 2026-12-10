import CoreGraphics
import XCTest
@testable import T3Code

final class BrowserTests: XCTestCase {
    func testHostAddressesStayOnTheHost() throws {
        XCTAssertEqual(BrowserAddress.normalize("localhost:3000/a b")?.absoluteString, "http://localhost:3000/a%20b")
        XCTAssertEqual(BrowserAddress.normalize("app.localhost:443")?.scheme, "http")
        XCTAssertEqual(BrowserAddress.normalize("https://localhost:3443")?.scheme, "https")
        XCTAssertTrue(BrowserAddress.isLoopback(try XCTUnwrap(URL(string: "http://[::1]:8000"))))
        XCTAssertEqual(BrowserAddress.normalize("127.1.2.3:5173")?.scheme, "http")
        XCTAssertEqual(BrowserAddress.normalize("localhost.example.org")?.scheme, "https")
        XCTAssertNil(BrowserAddress.normalize("file:///tmp/app"))
        XCTAssertNil(BrowserAddress.normalize("javascript:alert(1)"))
    }

    func testPreviewRedirectsStayOnTheSelectedPortAndLeaveTheBodyIntact() throws {
        let target = try XCTUnwrap(LocalPreviewTarget("localhost:5173"))
        let start = "HTTP/1.1 302 Found\r\nLocation: http://"
        let end = ":5173/login\r\n\r\n"
        let body = Data([0, 255]) + Data("http://localhost:5173/login".utf8)
        var response = LocalPreviewResponse(port: target.port)
        XCTAssertTrue(try response.receive(Data((start + "local").utf8)).isEmpty)
        let reply = try response.receive(Data(("host" + end).utf8) + body)
        XCTAssertEqual(reply, Data((start + LocalPreviewTarget.host + end).utf8) + body)

        let otherPort = "http://localhost:9000/login"
        let blocked = Data(("HTTP/1.1 302 Found\r\nLocation: " + otherPort + "\r\n\r\n").utf8)
        var next = LocalPreviewResponse(port: target.port)
        XCTAssertEqual(try next.receive(blocked), blocked)
        XCTAssertTrue(target.allows(target.url))
        XCTAssertFalse(target.allows(URL(string: "http://\(LocalPreviewTarget.host):9000/login")))
        XCTAssertNil(target.navigationURL(otherPort))
    }

    func testLetterboxedPageMapsTapsToCSSPixels() throws {
        let bounds = CGRect(x: 0, y: 0, width: 400, height: 700)
        let page = try XCTUnwrap(BrowserPage(viewport: CGSize(width: 800, height: 600), bounds: bounds))
        XCTAssertNil(page.point(CGPoint(x: 50, y: 100)))
        XCTAssertEqual(page.point(CGPoint(x: 50, y: 300)), CGPoint(x: 100, y: 200))
        let wide = try XCTUnwrap(BrowserPage(viewport: CGSize(width: 400, height: 800),
                                           bounds: CGRect(x: 0, y: 0, width: 700, height: 400)))
        XCTAssertEqual(wide.point(CGPoint(x: 350, y: 100)), CGPoint(x: 200, y: 200))
    }

    func testScreenshotDragClipsToTheImageAndKeepsViewportCoordinates() throws {
        let page = try XCTUnwrap(BrowserPage(viewport: CGSize(width: 800, height: 600),
                                            bounds: CGRect(x: 0, y: 0, width: 400, height: 700),
                                            imageSize: CGSize(width: 1000, height: 500)))
        XCTAssertEqual(page.area(from: CGPoint(x: 250, y: 300), to: CGPoint(x: -30, y: 100)),
                       CGRect(x: 0, y: 0, width: 500, height: 150))
        XCTAssertNil(page.area(from: CGPoint(x: 10, y: 100), to: CGPoint(x: 200, y: 300)))
    }

    func testFailedNavigationRestoresReload() {
        var state = BrowserTabs()
        let tab: JSON = ["tabId": "a", "runtime": "server", "navStatus": ["_tag": "Loading"]]
        state.replace(["serverEpoch": "one", "revision": 1, "sessions": [tab]])
        XCTAssertEqual(state.current?.loading, true)
        XCTAssertTrue(state.apply(["serverEpoch": "one", "revision": 2, "type": "failed", "tabId": "a"]))
        XCTAssertEqual(state.current?.loading, false)
    }

    func testDelayedListsAndOldEpochCannotRestoreClosedTabs() {
        var state = BrowserTabs()
        let first: JSON = ["tabId": "a", "runtime": "server", "updatedAt": "1"]
        let second: JSON = ["tabId": "b", "runtime": "server", "updatedAt": "2"]
        let local: JSON = ["tabId": "c", "runtime": "desktop", "updatedAt": "3"]
        let list: JSON = ["serverEpoch": "one", "revision": 4, "sessions": [first, second, local]]
        state.replace(list)
        XCTAssertEqual(state.current?.id, "b")
        state.selectedID = "a"
        XCTAssertTrue(state.apply(["serverEpoch": "one", "revision": 5, "type": "closed", "tabId": "a"]))
        state.replace(list)
        XCTAssertEqual(state.current?.id, "b")
        XCTAssertFalse(state.apply(["serverEpoch": "two", "revision": 1, "type": "closed", "tabId": "b"]))
        state.replace(["serverEpoch": "two", "revision": 1, "sessions": []])
        XCTAssertNil(state.current)
    }
}

extension BrowserTests {
    func testUploadPreservesBinaryDataAndEscapesFilenames() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appending(path: "a\"b.bin")
        let bytes = Data([0, 13, 10, 255, 0])
        try bytes.write(to: file)
        let upload = try BrowserUpload(urls: [file])
        defer { try? FileManager.default.removeItem(at: upload.file) }
        let body = try Data(contentsOf: upload.file)
        let boundary = try XCTUnwrap(upload.contentType.components(separatedBy: "boundary=").last)
        let header = try XCTUnwrap(body.range(of: Data("\r\n\r\n".utf8)))
        XCTAssertTrue(String(decoding: body[..<header.lowerBound], as: UTF8.self)
            .contains("name=\"file\"; filename=\"a%22b.bin\""))
        XCTAssertEqual(body[header.upperBound...], bytes + Data("\r\n--\(boundary)--\r\n".utf8))

        let cancel = try BrowserUpload(urls: [])
        defer { try? FileManager.default.removeItem(at: cancel.file) }
        let closing = try XCTUnwrap(cancel.contentType.components(separatedBy: "boundary=").last)
        XCTAssertEqual(try Data(contentsOf: cancel.file), Data("--\(closing)--\r\n".utf8))
    }

    func testScreenshotMarksUseTopLeftCoordinatesAndOmitQueryAndFragment() throws {
        let bitmap = try XCTUnwrap(CGContext(data: nil, width: 200, height: 400, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        bitmap.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
        bitmap.fill(CGRect(x: 0, y: 0, width: 200, height: 400))
        var capture = BrowserCapture(image: try XCTUnwrap(bitmap.makeImage()), viewport: CGSize(width: 100, height: 200),
                                     mark: .point(CGPoint(x: 50, y: 40)), address: "http://localhost:3000/view?selection=test#section")
        XCTAssertTrue(capture.context.hasPrefix("http://localhost:3000/view\n"))
        try assertRed(try capture.annotatedImage(), x: 139, y: 80)
        capture.mark = .area(CGRect(x: 10, y: 20, width: 60, height: 30))
        try assertRed(try capture.annotatedImage(), x: 40, y: 100)
        capture.mark = nil
        XCTAssertEqual(capture.context, "http://localhost:3000/view")
        XCTAssertTrue(try capture.annotatedImage() === capture.image)
    }

    private func assertRed(_ image: CGImage, x: Int, y: Int) throws {
        let edge = try XCTUnwrap(image.cropping(to: CGRect(x: x, y: y, width: 1, height: 1)))
        let pixel = try XCTUnwrap(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        pixel.draw(edge, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let values = try XCTUnwrap(pixel.data).assumingMemoryBound(to: UInt8.self)
        XCTAssertGreaterThan(values[0], 200)
        XCTAssertLessThan(values[1], 100)
    }
}
