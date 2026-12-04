import Foundation
import UniformTypeIdentifiers
import XCTest
@testable import T3Code

final class SharedInboxTests: XCTestCase {
    private let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    private var directory: URL { root.appending(path: "inbox", directoryHint: .isDirectory) }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: root)
    }

    func testPublishesWholeSharesInSaveOrderAndRemovesOnlyTheSelectedCopy() throws {
        let inbox = try SharedInbox(directory: directory)
        let reader = try SharedInbox(directory: directory)
        let later = try inbox.begin()
        try later.add(text: "second")
        let draft = try inbox.begin()
        let source = root.appending(path: "notes.txt")
        try Data("first".utf8).write(to: source)
        try draft.add(file: source, name: "../notes.txt")
        try Data("changed".utf8).write(to: source)
        try draft.add(file: source)
        XCTAssertEqual(try reader.ids(), [])

        let first = try draft.commit()
        let second = try later.commit()
        XCTAssertEqual(try reader.ids(), [first, second])
        let files = try reader.entry(first).files
        XCTAssertEqual(files.map(\.name), ["notes.txt", "notes.txt"])
        XCTAssertEqual(files.map(\.sizeBytes), [5, 7])
        XCTAssertEqual(try files.map { try String(contentsOf: $0.url, encoding: .utf8) }, ["first", "changed"])
        try reader.remove(first)
        XCTAssertTrue(files.allSatisfy { !FileManager.default.fileExists(atPath: $0.url.path) })
        XCTAssertEqual(try String(contentsOf: source, encoding: .utf8), "changed")
        XCTAssertEqual(try reader.ids(), [second])
        XCTAssertEqual(try reader.entry(second).text, "second")
    }

    @MainActor
    func testProvidersKeepTextLinksAndTemporaryFilesAfterTheirCallbacksReturn() async throws {
        let inbox = try SharedInbox(directory: directory)
        let draft = try inbox.begin()
        try draft.add(text: "Review this")
        let text = NSItemProvider(item: "Review this" as NSString, typeIdentifier: UTType.plainText.identifier)
        let link = NSItemProvider(object: NSURL(string: "https://example.org/a?b=c")!)
        let source = root.appending(path: "code.swift")
        try Data("let answer = 42".utf8).write(to: source)
        let document = NSItemProvider(item: source as NSURL, typeIdentifier: UTType.fileURL.identifier)
        let image = NSItemProvider()
        image.suggestedName = "diagram"
        let png = try XCTUnwrap(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="))
        image.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
            completion(png, nil)
            return nil
        }
        for provider in [text, link, image, document] {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                _ = draft.add(provider) { continuation.resume(with: $0) }
            }
        }
        let entry = try inbox.entry(draft.commit())
        XCTAssertEqual(entry.text, "Review this\n\nhttps://example.org/a?b=c")
        XCTAssertEqual(entry.files.map(\.name), ["diagram.png", "code.swift"])
        let file = try XCTUnwrap(entry.files.first)
        XCTAssertEqual(file.url.pathExtension, "png")
        XCTAssertEqual(try Data(contentsOf: file.url), png)
    }

    func testReclaimsAbandonedCopiesButKeepsSavedAndActiveShares() throws {
        let inbox = try SharedInbox(directory: directory)
        let saved = try inbox.begin()
        try saved.add(text: "keep")
        let id = try saved.commit()
        let abandoned = directory.appending(path: ".pending-" + UUID().uuidString, directoryHint: .isDirectory)
        let fm = FileManager.default
        try fm.createDirectory(at: abandoned, withIntermediateDirectories: false)
        try fm.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1_000_000)], ofItemAtPath: abandoned.path)
        let active = try inbox.begin()
        try active.add(text: "in progress")
        XCTAssertEqual(try inbox.ids(), [id])
        XCTAssertFalse(fm.fileExists(atPath: abandoned.path))
        XCTAssertEqual(try inbox.entry(active.commit()).text, "in progress")
    }

    func testCancelRejectsLateResultsAndCleansUpUnpublishedFiles() throws {
        let inbox = try SharedInbox(directory: directory)
        let draft = try inbox.begin()
        let source = root.appending(path: "notes.txt")
        try Data("private".utf8).write(to: source)
        try draft.add(file: source)
        draft.cancel()
        XCTAssertThrowsError(try draft.add(text: "late"))
        XCTAssertThrowsError(try draft.commit())
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])
        XCTAssertEqual(try String(contentsOf: source, encoding: .utf8), "private")
    }

    func testDamagedEntryCanBeDiscardedWithoutBlockingOtherShares() throws {
        let inbox = try SharedInbox(directory: directory)
        let draft = try inbox.begin()
        let source = root.appending(path: "notes.txt")
        try Data("private".utf8).write(to: source)
        try draft.add(file: source)
        let id = try draft.commit()
        let file = try XCTUnwrap(inbox.entry(id).files.first)
        try FileManager.default.removeItem(at: file.url)
        try FileManager.default.createSymbolicLink(at: file.url, withDestinationURL: source)
        let valid = try inbox.begin()
        try valid.add(text: "still here")
        let other = try valid.commit()
        XCTAssertTrue(try inbox.ids().contains(id))
        XCTAssertThrowsError(try inbox.entry(id))
        try inbox.remove(id)
        XCTAssertEqual(try inbox.entry(other).text, "still here")
        XCTAssertTrue(FileManager.default.fileExists(atPath: source.path))
    }

    func testRejectsEmptyAndOversizedInputWithoutPublishingOrTruncating() throws {
        let inbox = try SharedInbox(directory: directory)
        let draft = try inbox.begin()
        try draft.add(text: "  ")
        XCTAssertThrowsError(try draft.commit())
        XCTAssertThrowsError(try draft.add(text: String(repeating: "📝", count: 60_001)))
        for (name, limit) in [("image.png", 10), ("archive.zip", 50)] {
            let url = root.appending(path: name)
            try Data().write(to: url)
            XCTAssertThrowsError(try draft.add(file: url))
            let handle = try FileHandle(forWritingTo: url)
            try handle.truncate(atOffset: UInt64(limit * 1024 * 1024 + 1))
            try handle.close()
            XCTAssertThrowsError(try draft.add(file: url))
        }
        XCTAssertThrowsError(try draft.commit())
        XCTAssertEqual(try inbox.ids(), [])
    }
}
