import UIKit
import XCTest

@testable import T3Code

extension InlineSourceTextView {
    func show(in test: XCTestCase) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let host = AppearanceObserver()
        window.rootViewController = host
        inputView = UIView(frame: .zero)
        host.view.addSubview(self)
        await host.waitForAppearance(in: test) { window.makeKeyAndVisible() }
        test.addTeardownBlock { @MainActor in
            self.resignFirstResponder()
            window.isHidden = true
            previous?.makeKey()
        }
    }
}

final class InlineEditorTests: XCTestCase {
    @MainActor
    func testOfflineResumeOpensTheLocalCopyInTheFilePaneAndBackKeepsIt() async throws {
        try await checkOfflineResume(writable: false)
        try await checkOfflineResume(writable: true)
    }

    @MainActor
    private func checkOfflineResume(writable: Bool) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Laptop",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false,
            permissions: writable ? ["filesystem:read", "filesystem:write"] : ["filesystem:read"])
        let rpc = RPCClient(environmentID: environment.id)
        await rpc.close()
        let files = WorkspaceFiles(rpc: rpc, environment: environment, cwd: "/project")
        let key = FileEdits.Key(environment: environment.id, cwd: files.cwd, path: "main.swift")
        var draft = FileEdits.Draft(original: "old", text: "unsent")
        draft.position = SourcePosition(selection: NSRange(location: 0, length: 6), anchor: 0, distance: 0)
        try await FileEdits.shared.save(draft, for: key)
        let file = SourceFileViewController(files: files, path: "main.swift", line: 1, resumeEdit: true)
        let window = UIWindow(windowScene: scene)
        let root = AppearanceObserver()
        let navigation = WorkspaceColumn(rootViewController: root)
        window.rootViewController = navigation
        defer { window.isHidden = true }
        await root.waitForAppearance(in: self) { window.isHidden = false }
        let opened = expectation(forNotification: FileRecoveryButton.editorChanged, object: file)
        navigation.pushViewController(file, animated: false)
        await fulfillment(of: [opened], timeout: 3)
        XCTAssertNil(navigation.presentedViewController)
        XCTAssertEqual(file.editingFilePath, "main.swift")
        let text = file.text
        XCTAssertEqual(text.text, "unsent")
        XCTAssertEqual(text.isEditable, writable)
        XCTAssertEqual(text.selectedRange, draft.position?.selection)
        if writable {
            // The server may have changed since the original was read.
            text.insertText("old")
            XCTAssertEqual(text.text, "old")
        }
        await root.waitForAppearance(in: self) { navigation.popViewController(animated: false) }
        await file.writing?.value
        let retained = try await FileEdits.shared.read(key)
        try await FileEdits.shared.remove(environment: environment.id)
        XCTAssertEqual(retained?.text, writable ? "old" : "unsent")
        XCTAssertTrue(retained?.matches("old") == true)
    }

    func testConditionalWriteUsesExactOriginalBytesAndRefusesStalePreflight() throws {
        let original = try WorkspaceDocument([
            "contents": "café", "byteLength": 8, "truncated": false, "supportsFileExchange": true,
            "supportsGuardedFileExchange": true, "checkout": "plain",
        ])
        XCTAssertEqual(original.bytes, Data("\u{feff}café".utf8))
        let draft = FileEdits.Draft(original: original.text, text: "new contents", checkout: .plain)
        guard case .write(let payload) = original.save(draft, cwd: "/project", path: "main.swift") else {
            return XCTFail("Unchanged original should allow the write")
        }
        XCTAssertEqual(payload["exchange"]["whenIdle"]["contents"], "new contents")
        XCTAssertEqual(payload["exchange"]["whenIdle"]["expectedContentSha256"],
                       "850f7dc43910ff890f8879c0ed26fe697c93a067ad93a7d50f466a7028a9bf4e")

        guard case .protected = original.save(draft, cwd: "/project", path: "main.swift", agentWorking: true) else {
            return XCTFail("An earlier approval must not permit a write while an agent is working")
        }
        let older = try WorkspaceDocument([
            "contents": "café", "byteLength": 5, "truncated": false, "supportsFileExchange": true, "checkout": "plain",
        ])
        guard case .protected = older.save(draft, cwd: "/project", path: "main.swift") else {
            return XCTFail("An exchange alone cannot protect work that started after the phone checked")
        }
        let changed = try WorkspaceDocument(["contents": "cafe\u{301}", "byteLength": 6, "truncated": false, "checkout": "plain"])
        guard case .review = changed.save(draft, cwd: "/project", path: "main.swift") else {
            return XCTFail("A normalized spelling is still a different file")
        }
        XCTAssertTrue(FileEditConflict.matches(RPCError("changed", detail: [
            "_tag": "ProjectWriteFileError", "failure": "content_changed"
        ])))
        XCTAssertFalse(FileEditConflict.matches(RPCError("offline")))
    }

    func testRecoveredEditNeedsTheOriginalBranchEvenWhenTheFileBytesMatch() throws {
        let repo = String(repeating: "a", count: 64)
        let draft = FileEdits.Draft(original: "old", text: "new", checkout: .git(repository: repo, branch: "work"))
        let recovered = try JSONDecoder().decode(FileEdits.Draft.self, from: JSONEncoder().encode(draft))
        func file(_ branch: String, _ text: String) throws -> WorkspaceDocument {
            try WorkspaceDocument([
                "contents": .string(text), "byteLength": 3, "truncated": false, "supportsFileExchange": true,
                "supportsGuardedFileExchange": true,
                "checkout": ["repository": .string(repo), "branch": .string(branch)], "supportsCreateOnly": true,
            ])
        }
        let other = try file("other", "old")
        guard case .review = other.save(recovered, cwd: "/repo", path: "file") else {
            return XCTFail("The original bytes on another branch cannot authorize a save")
        }
        XCTAssertTrue(try recovered.needsRecovery(against: file("other", "new")))
        guard case .write(let payload) = try file("work", "old").save(recovered, cwd: "/repo", path: "file") else {
            return XCTFail("Restoring the original branch should allow a retry")
        }
        XCTAssertEqual(payload["exchange"]["checkout"]["branch"], "work")
        XCTAssertEqual(payload["exchange"]["whenIdle"]["contents"], "new")
        let copy = try XCTUnwrap(other.writes.copy(recovered, cwd: "/repo", path: "copy.txt"))
        XCTAssertEqual(copy["create"]["checkout"]["branch"], "other")
        XCTAssertEqual(copy["create"]["update"]["contents"], "new")
        XCTAssertNoThrow(try FileEdits.checkWrite(copy, environment: "studio"))
    }

    func testSaveChecksTheEncodedFileIncludingOneRetainedByteOrderMark() throws {
        let limit = 1024 * 1024
        var draft = FileEdits.Draft(original: "", text: String(repeating: "π", count: limit / 2 - 1))
        XCTAssertNil(draft.saveIssue(retainingBOM: false))
        let original = try WorkspaceDocument([
            "contents": "", "byteLength": 3, "truncated": false, "supportsFileExchange": true,
            "supportsCreateOnly": true,
        ])
        guard case .invalid = original.save(draft, cwd: "/", path: "a") else {
            return XCTFail("The retained BOM puts this draft over the limit")
        }
        draft.text = "\u{feff}" + String(draft.text.dropLast()) + "a"
        XCTAssertEqual(draft.text.utf8.count, limit)
        XCTAssertNil(draft.saveIssue(retainingBOM: true))
        let saved = WorkspaceDocument(saved: draft.text, using: original.writes)
        XCTAssertTrue(saved.contains(draft))
        XCTAssertEqual(saved.bytes, Data(draft.text.utf8))
        draft.text = "new\r\n"
        let request = try XCTUnwrap(saved.writes.copy(draft, cwd: "/repo", path: "copy.txt"))
        XCTAssertEqual(request, ["cwd": "/repo", "relativePath": "copy.txt", "create": ["contents": "\u{feff}new\r\n"]])
        draft.text = "a\0b"
        XCTAssertNotNil(draft.saveIssue(retainingBOM: false))
    }

    func testTypingDuringSaveSurvivesConfirmationAndUsesTheNewBaseline() throws {
        let saved = try WorkspaceDocument([
            "contents": "sent", "byteLength": 7, "truncated": false, "supportsFileExchange": true,
            "supportsGuardedFileExchange": true, "checkout": "plain",
        ])
        var draft = FileEdits.Draft(original: "before", text: "sent", checkout: .plain)
        _ = try draft.keepBackup(Data("before".utf8), repairing: false)
        draft.text = "sent and still typing"
        draft.confirm(saved, keepingCopies: false)
        XCTAssertNil(draft.backup)
        let offline = try JSONDecoder().decode(FileEdits.Draft.self, from: JSONEncoder().encode(draft))
        XCTAssertEqual(offline.draftExport(using: nil).bytes, Data("\u{feff}sent and still typing".utf8))
        XCTAssertTrue(draft.needsRecovery(against: saved))
        guard case .write(let next) = saved.save(draft, cwd: "/project", path: "main.swift") else {
            return XCTFail("The next save should compare against the version the host accepted")
        }
        XCTAssertEqual(next["exchange"]["whenIdle"]["contents"], "sent and still typing")
        draft.text = "sent"
        XCTAssertFalse(draft.needsRecovery(against: saved))
    }

    func testLostReplyAndRelaunchRecognizeOnlyAnExactCompleteCopy() throws {
        var draft = FileEdits.Draft(original: "before", text: "café\r\n")
        XCTAssertTrue(try draft.keepBackup(Data("before".utf8), repairing: false))
        let saved = try WorkspaceDocument(["contents": .string(draft.text), "byteLength": 7, "truncated": false])
        let recovered = try JSONDecoder().decode(FileEdits.Draft.self, from: JSONEncoder().encode(draft))
        XCTAssertTrue(saved.contains(recovered))
        guard case .copies = saved.save(recovered, cwd: "/", path: "a"),
              case .current = saved.save(recovered, cwd: "/", path: "a", deletingCopiesMatching: saved.bytes) else {
            return XCTFail("Only explicit cleanup may remove the copies after a lost reply")
        }
        let original = try WorkspaceDocument([
            "contents": "before", "byteLength": 6, "truncated": false, "supportsFileExchange": true,
        ])
        guard case .review = original.save(recovered, cwd: "/", path: "a", deletingCopiesMatching: saved.bytes) else {
            return XCTFail("A cleanup check must never write the draft back")
        }
        for value: JSON in [
            ["contents": .string(draft.text), "truncated": true],
            ["contents": "café\n", "byteLength": 6, "truncated": false],
            ["contents": "cafe\u{301}\r\n", "byteLength": 8, "truncated": false],
            ["contents": "before", "byteLength": 6, "truncated": false, "readOnly": true],
        ] {
            let latest = try WorkspaceDocument(value)
            XCTAssertFalse(latest.contains(recovered))
            guard case .review = latest.save(recovered, cwd: "/", path: "a") else {
                return XCTFail("Preserve the local draft and the server file")
            }
        }
    }

    @MainActor
    func testLinkedLineInsertsWithoutReplacingAndRenumbersBeforeFormatting() async throws {
        let file = try WorkspaceDocument(["contents": "🧩\r\nkeep\nlast", "byteLength": 15, "truncated": false])
        let text = InlineSourceTextView()
        text.frame = CGRect(x: 0, y: 0, width: 320, height: 240)
        try await text.show(in: self)
        text.isEditable = false
        text.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        text.text = file.text
        text.showLines(InlineSourceTextView.lines(in: file.text), font: .systemFont(ofSize: 14))
        text.revealLine(number: 2)
        let selection = text.editingSelection
        XCTAssertEqual(selection, NSRange(location: 4, length: 0))
        text.isEditable = true
        XCTAssertTrue(text.becomeFirstResponder())
        text.selectedRange = selection
        text.insertBlock("first\nsecond\r\n")
        XCTAssertEqual(text.text, "🧩\r\nfirst\nsecond\r\nkeep\nlast")
        text.layoutIfNeeded()
        let last = try XCTUnwrap(text.subviews.compactMap { $0 as? UILabel }.first { !$0.isHidden && $0.text == "5" })
        XCTAssertEqual(last.frame.midY, text.caretRect(for: text.endOfDocument).midY, accuracy: 1)

        let deliberate = (text.text as NSString).range(of: "second\r\nkeep")
        text.selectedRange = deliberate
        XCTAssertEqual(text.editingSelection, deliberate)
        text.insertBlock("joined")
        XCTAssertEqual(text.text, "🧩\r\nfirst\njoined\nlast")
        text.layoutIfNeeded()
        XCTAssertTrue(last.isHidden)
    }

    @MainActor
    func testRecoveryNumbersVisibleLinesBeforeTyping() async throws {
        let text = InlineSourceTextView()
        text.contentInsetAdjustmentBehavior = .never
        text.frame = CGRect(x: 0, y: 0, width: 430, height: 560)
        try await text.show(in: self)

        let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        let source = String(repeating: "    4, // Request\n", count: 182)
            + "]\n// " + String(repeating: "wrapped ", count: 12)
        let starts = InlineSourceTextView.lines(in: source)
        let saved = SourcePosition(selection: NSRange(location: source.utf16.count, length: 0),
                                   anchor: starts[171], distance: 0, showsCaret: true)
        text.font = font
        text.text = source
        XCTAssertTrue(text.becomeFirstResponder())
        text.restore(saved)
        text.preservingReadingPosition {
            text.applyCodeStyle(InlineSourceTextView.styleSource(source, language: "swift", font: font, indexed: true).0)
            text.showLines(starts, font: font)
        }
        text.restore(saved)
        // The keyboard shortens the editor after recovery has placed the caret.
        text.frame.size.height = 280
        text.layoutIfNeeded()

        let numbers = text.subviews.compactMap { $0 as? UILabel }
            .filter { !$0.isHidden && text.bounds.intersects($0.frame) }
            .sorted { $0.frame.minY < $1.frame.minY }
            .suffix(13)
        XCTAssertEqual(numbers.compactMap(\.text), (172...184).map(String.init))
        XCTAssertEqual(text.selectedRange, saved.selection)
        XCTAssertTrue(text.bounds.contains(text.caretRect(for: text.endOfDocument)))
        for (line, number) in zip(172...184, numbers) {
            let start = try XCTUnwrap(text.position(from: text.beginningOfDocument, offset: starts[line - 1]))
            XCTAssertEqual(number.frame.midY, text.caretRect(for: start).midY, accuracy: 1)
        }

        // Fold with the recovered editor focused. Check the visible line before another key can reveal it.
        for size in [CGSize(width: 598, height: 104), CGSize(width: 455, height: 270)] {
            text.frame.size = size
            text.window?.layoutIfNeeded()
            CATransaction.flush()
            let last = try XCTUnwrap(text.subviews.compactMap { $0 as? UILabel }.first {
                !$0.isHidden && $0.text == "184"
            })
            let start = try XCTUnwrap(text.position(from: text.beginningOfDocument, offset: starts[183]))
            XCTAssertEqual(last.frame.midY, text.caretRect(for: start).midY, accuracy: 1)
            XCTAssertTrue(text.bounds.intersects(last.frame))
            XCTAssertTrue(text.bounds.contains(text.caretRect(for: text.endOfDocument)))
            XCTAssertEqual(text.selectedRange, saved.selection)
            XCTAssertEqual(text.text, source)
        }
    }

    @MainActor
    func testWrappedSourceFollowsIndentAndLeavesBlankLinesAtTheMargin() async throws {
        let text = InlineSourceTextView()
        text.frame = CGRect(x: 0, y: 0, width: 240, height: 320)
        try await text.show(in: self)
        let words = String(repeating: "abc ", count: 10)
        let source = " \t\(words)\r\n\n\(words)\n" + String(repeating: " ", count: 64) + "b"
        for category in [UIContentSizeCategory.large, .extraExtraExtraLarge] {
            let font = ReadingSizes().codeFont(for: category)
            let (styled, starts) = await WorkspaceDocument.format(
                source, markdown: false, indexed: false, language: "swift", font: font,
                sizes: ReadingSizes(), category: category, width: text.bounds.width)
            let lines = try XCTUnwrap(starts)
            guard lines.count == 4 else { return XCTFail("Expected four source lines, including the blank line") }
            text.attributedText = styled
            text.showLines(lines, font: font)
            text.layoutIfNeeded()
            func caret(_ offset: Int) throws -> CGRect {
                text.caretRect(for: try XCTUnwrap(text.position(from: text.beginningOfDocument, offset: offset)))
            }
            for start in [2, lines[2]] {
                let code = try caret(start)
                let offsets = start..<(start + words.utf16.count)
                let wrapped = try XCTUnwrap(offsets.first { try caret($0).minY > code.midY })
                let column = try caret(start + 1).minX - code.minX
                // At a soft break UIKit can place the boundary caret on the preceding row.
                XCTAssertEqual(try caret(wrapped).minX - code.minX, 2 * column, accuracy: column + 1)
            }
            XCTAssertEqual(try caret(lines[1]).minX, try caret(0).minX, accuracy: 1)
            let deep = try XCTUnwrap(styled.attribute(.paragraphStyle, at: lines[3], effectiveRange: nil) as? NSParagraphStyle)
            XCTAssertLessThan(deep.headIndent, text.bounds.width / 2)
            let all = try XCTUnwrap(text.textRange(from: text.beginningOfDocument, to: text.endOfDocument))
            XCTAssertTrue(try XCTUnwrap(text.text(in: all)).utf8.elementsEqual(source.utf8))
        }
    }

    @MainActor
    func testColoringKeepsSelectionAndUndoAcrossWrappedUnicodeLines() async throws {
        let text = InlineSourceTextView()
        text.frame = CGRect(x: 0, y: 0, width: 240, height: 320)
        try await text.show(in: self)
        let original = "// 🧩 " + String(repeating: "wrapped ", count: 15) + "\r\nlet value = 1\n"
        text.text = original
        XCTAssertTrue(text.becomeFirstResponder())
        let range = (original as NSString).range(of: "1")
        text.selectedRange = range
        text.insertText("42")
        let selection = text.selectedRange
        let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        let (styled, starts) = InlineSourceTextView.styleSource(text.text, language: "swift", font: font, indexed: false)
        XCTAssertEqual(starts, [0, (original as NSString).range(of: "let").location, text.textStorage.length])
        text.applyCodeStyle(styled)
        text.showLines(starts, font: font)
        text.layoutIfNeeded()
        XCTAssertEqual(text.selectedRange, selection)
        XCTAssertEqual(text.text, original.replacingOccurrences(of: "1", with: "42"))
        let undo = try XCTUnwrap(text.undoManager)
        XCTAssertTrue(undo.canUndo)
        undo.undo()
        XCTAssertEqual(text.text, original)
        text.applyCodeStyle(InlineSourceTextView.styleSource(text.text, language: "swift", font: font, indexed: true).0)
        undo.redo()
        XCTAssertEqual(text.text, original.replacingOccurrences(of: "1", with: "42"))
    }
}
