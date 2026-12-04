import XCTest

@testable import T3Code

final class TerminalTests: XCTestCase {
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
