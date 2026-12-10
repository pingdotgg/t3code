import UIKit
import XCTest

@testable import T3Code

final class TerminalTests: XCTestCase {
    @MainActor
    func testFocusedTerminalKeepsKeysInItsPaneAndRestoresTheGridOnDismissal() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let host = AppearanceObserver()
        window.rootViewController = host
        defer {
            window.isHidden = true
            previous?.makeKey()
        }

        let environment = SavedEnvironment(id: UUID().uuidString, name: "Test",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: [])
        let page = TerminalViewController(rpc: RPCClient(environmentID: environment.id), environment: environment,
                                          cwd: "/", threadID: "test")
        host.addChild(page)
        page.view.frame = CGRect(x: 0, y: 0, width: 320, height: 360)
        host.view.addSubview(page.view)
        page.didMove(toParent: host)
        await host.waitForAppearance(in: self) { window.makeKeyAndVisible() }
        let stack = try XCTUnwrap(page.view.subviews.compactMap { $0 as? UIStackView }.first)
        let surface = try XCTUnwrap(stack.arrangedSubviews.compactMap { $0 as? TerminalSurface }.first)
        let input = try XCTUnwrap(surface.subviews.compactMap { $0 as? TerminalKeyboard }.first)
        input.inputView = UIView(frame: .zero)
        surface.alpha = 1
        surface.isWritable = true
        page.view.layoutIfNeeded()
        XCTAssertTrue(surface.reset(history: "ready"))
        let original = try XCTUnwrap(surface.grid)
        var sent: [String] = []
        surface.onInput = { text, _ in sent.append(text) }

        surface.focus()
        page.view.layoutIfNeeded()
        XCTAssertNil(input.inputAccessoryView)
        let row = try XCTUnwrap(stack.arrangedSubviews.last as? UIStackView)
        XCTAssertFalse(row.isHidden)
        XCTAssertEqual(row.frame.minY, surface.frame.maxY, accuracy: 1)
        XCTAssertEqual(surface.grid?.columns, original.columns)
        XCTAssertLessThan(try XCTUnwrap(surface.grid).rows, original.rows)
        let buttons = row.arrangedSubviews.compactMap { $0 as? UIButton }
        try XCTUnwrap(buttons.first { $0.accessibilityLabel == "Esc" }).performPrimaryAction()
        XCTAssertEqual(sent, ["\u{1B}"])
        try XCTUnwrap(buttons.first { $0.accessibilityLabel == String(localized: "Hide keyboard") }).performPrimaryAction()
        page.view.layoutIfNeeded()
        XCTAssertFalse(input.isFirstResponder)
        XCTAssertTrue(row.isHidden)
        XCTAssertEqual(surface.grid, original)

        let other = UITextField(frame: CGRect(x: 0, y: 360, width: 160, height: 44))
        other.inputView = UIView(frame: .zero)
        host.view.addSubview(other)
        surface.focus()
        page.view.layoutIfNeeded()
        XCTAssertFalse(row.isHidden)
        XCTAssertTrue(other.becomeFirstResponder())
        page.view.layoutIfNeeded()
        XCTAssertTrue(row.isHidden)
        other.resignFirstResponder()
    }

    @MainActor
    func testReplayRestoresTheScreenWithoutAnsweringOldCursorQueries() async {
        let surface = TerminalSurface(frame: CGRect(x: 0, y: 0, width: 320, height: 240))
        surface.layoutIfNeeded()
        var replies: [String] = []
        surface.onInput = { text, reply in if reply { replies.append(text) } }
        XCTAssertTrue(surface.reset(history: "old\r\u{1B}[2Knew\u{1B}[6n"))
        XCTAssertTrue(replies.isEmpty)
        XCTAssertEqual(surface.accessibilityValue?.trimmingCharacters(in: .whitespacesAndNewlines), "new")
        surface.feed("\u{1B}[6n")
        XCTAssertEqual(replies, ["\u{1B}[1;4R"])
    }

    func testPastePreservesUnicodeAndTabsWithoutForwardingEscapeSequences() {
        let paste = TerminalInput.paste("🪴\tred\u{1B}[31m\r\nline\nlast\u{7F}")
        XCTAssertEqual(paste, "🪴\tred [31m\rline\rlast ")
    }

    func testReviewedLinesAndSavedScriptsRejectHiddenTerminalKeys() {
        XCTAssertTrue(TerminalInput.canInsert("swift test --filter Café"))
        XCTAssertEqual(TerminalInput.script("swift build\r\nswift test"), " swift build\nswift test\r")
        for key in ["\r", "\n", "\t", "\u{1B}", "\u{7F}", "\u{85}", "\u{2028}", "\u{202E}", "\u{200B}"] {
            let text = "echo one" + key + "echo two"
            XCTAssertFalse(TerminalInput.canInsert(text))
            if key != "\n" { XCTAssertNil(TerminalInput.script(text)) }
        }
    }

    func testLongPasteDoesNotSplitASurrogateAtTheWireLimit() {
        let text = String(repeating: "x", count: 65_535) + "🪴" + String(repeating: "日", count: 65_536)
        let chunks = TerminalInput.chunks(text)
        XCTAssertEqual(chunks.map { $0.utf16.count }, [65_535, 65_536, 2])
        XCTAssertEqual(chunks.joined(), text)
    }

    func testTerminalSelectionUsesOnlyThisThreadsLiveSessions() {
        var sessions = TerminalTabs(threadID: "a")
        XCTAssertTrue(
            sessions.receive([
                "type": "snapshot",
                "terminals": [
                    ["threadId": "b", "terminalId": "term-2", "cwd": "/b", "status": "running"],
                    ["threadId": "a", "terminalId": "term-1", "cwd": "/a", "status": "exited"],
                    ["threadId": "a", "terminalId": "term-3", "cwd": "/tree", "worktreePath": "/tree", "status": "running"],
                ],
            ]))
        XCTAssertEqual(sessions.preferred, "term-3")
        XCTAssertEqual(sessions.tabs.last?.worktreePath, "/tree")
        XCTAssertEqual(sessions.nextID, "term-2")
        XCTAssertFalse(sessions.receive(["type": "remove", "threadId": "b", "terminalId": "term-3"]))
        XCTAssertEqual(sessions.preferred, "term-3")
        XCTAssertTrue(sessions.receive(["type": "remove", "threadId": "a", "terminalId": "term-3"]))
        XCTAssertEqual(sessions.preferred, "term-1")
    }
}
