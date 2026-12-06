import XCTest
@testable import T3Code

class TimelineTestCase: XCTestCase {
    private var arguments: [String: Any] = [:]

    override func setUp() {
        super.setUp()
        arguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)
        useVisibility(.showAll)
    }

    override func tearDown() {
        UserDefaults.standard.setVolatileDomain(arguments, forName: UserDefaults.argumentDomain)
        super.tearDown()
    }

    func useVisibility(_ mode: ToolVisibility) {
        var values = arguments
        values["chat.toolVisibility"] = mode.rawValue
        UserDefaults.standard.setVolatileDomain(values, forName: UserDefaults.argumentDomain)
    }
}

final class TimelineTests: TimelineTestCase {
    @MainActor
    private func makeTimeline(height: CGFloat = 700) -> TimelineViewController {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: height)
        timeline.view.layoutIfNeeded()
        return timeline
    }

    @MainActor
    func testStandaloneJumpLeavesEveryVisibleLineUncovered() async throws {
        let timeline = makeTimeline()
        timeline.display((0..<60).map { TimelineItem(id: String($0), kind: .assistant, text: "Reply") })
        while let task = timeline.rendering { await task.value }
        timeline.jumpToMessage("10")
        timeline.view.layoutIfNeeded()
        let button = try XCTUnwrap(timeline.view.subviews.compactMap { $0 as? UIButton }.first { $0.menu != nil })
        XCTAssertFalse(button.isHidden)
        XCTAssertGreaterThanOrEqual(button.frame.minY, timeline.scrollView.frame.maxY)
        let viewport = timeline.scrollView.frame
        timeline.scrollToBottom(animated: false)
        timeline.view.layoutIfNeeded()
        let list = timeline.scrollView
        XCTAssertTrue(button.isHidden)
        XCTAssertEqual(list.frame, viewport)
        let messages = try XCTUnwrap(timeline.view.subviews.compactMap { $0 as? UIButton }.first {
            $0.currentTitle == String(localized: "Your messages")
        })
        XCTAssertFalse(messages.isHidden)
        XCTAssertGreaterThanOrEqual(messages.frame.minY, list.frame.maxY)
        XCTAssertEqual(list.contentOffset.y + list.bounds.height, list.contentSize.height + list.contentInset.bottom, accuracy: 1)
    }

    @MainActor
    func testJumpMovesBetweenComposerAndReadOnlyWithoutLosingPositionOrMenu() async throws {
        let timeline = makeTimeline()
        let tools = UIStackView(arrangedSubviews: [UIButton()])
        timeline.hostJump(in: tools)
        let jump = try XCTUnwrap(tools.arrangedSubviews.first as? UIButton)
        XCTAssertTrue(jump.isHidden)
        timeline.display((0..<60).map { TimelineItem(id: String($0), kind: .assistant, text: "Reply") })
        while let task = timeline.rendering { await task.value }
        timeline.jumpToMessage("10")
        let list = timeline.scrollView
        let offset = list.contentOffset.y
        XCTAssertFalse(jump.isHidden)
        timeline.hostJump(in: nil)
        timeline.view.layoutIfNeeded()
        XCTAssertTrue(jump.superview === timeline.view)
        XCTAssertEqual(tools.arrangedSubviews.count, 1)
        XCTAssertEqual(list.contentOffset.y, offset, accuracy: 1)
        timeline.hostJump(in: tools)
        timeline.view.layoutIfNeeded()
        XCTAssertTrue(tools.arrangedSubviews.first === jump)
        XCTAssertEqual(list.frame.maxY, timeline.view.bounds.maxY, accuracy: 1)
        XCTAssertEqual(list.contentOffset.y, offset, accuracy: 1)
        XCTAssertEqual(jump.menu?.children.first?.title, String(localized: "Your messages"))
        jump.sendActions(for: .touchUpInside)
        timeline.scrollViewDidEndScrollingAnimation(list)
        XCTAssertTrue(jump.isHidden)
        XCTAssertNil(timeline.bookmark)
    }

    @MainActor
    func testCollapsedToolKeepsBothEndsOfPathAndFullSpokenLabel() throws {
        let title = "Read /workspace/ios/Sources/Timeline/TimelineViewController.swift"
        let cell = TimelineCell(frame: CGRect(x: 0, y: 0, width: 320, height: 44))
        cell.configure(header: .init(title: title, icon: "terminal", disclosure: false), item: nil, text: nil,
                       metrics: TimelineMetrics(width: 320, category: .large), waitForFormatting: false, userExpansion: nil)
        let button = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UIButton }.first)
        XCTAssertEqual(button.configuration?.titleLineBreakMode, .byTruncatingMiddle)
        XCTAssertEqual(button.accessibilityLabel, title)
    }

    @MainActor
    func testPanContinuesWhileNewWidthIsBeingMeasured() async {
        let timeline = makeTimeline()
        let list = timeline.scrollView
        let text = String(repeating: "This paragraph wraps differently as the window gets wider. ", count: 200)
        timeline.display([TimelineItem(id: "reply", kind: .assistant, text: text)])
        while let work = timeline.rendering { await work.value }
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = 1200
        timeline.view.frame.size.width = 740
        timeline.view.layoutIfNeeded()
        XCTAssertNotNil(timeline.rendering)
        list.contentOffset.y += 180
        let afterPan = list.contentOffset.y
        timeline.scrollViewDidEndDragging(list, willDecelerate: false)
        while let work = timeline.rendering { await work.value }
        XCTAssertEqual(list.contentOffset.y, afterPan, accuracy: 1)
    }

    @MainActor
    func testTruncatedPreviewKeepsBookmarkUntilLiveTextIsMeasured() async throws {
        let text = String(repeating: "A sentence in a long reply. ", count: 1700)
        let reply = TimelineItem(id: "answer", kind: .assistant, text: text)
        let preview = TimelineItem(id: reply.id, kind: .assistant, text: String(text.prefix(32 * 1024)) + "…")
        let first = makeTimeline()
        first.display([reply])
        while let work = first.rendering { await work.value }
        first.scrollViewWillBeginDragging(first.scrollView)
        first.scrollView.contentOffset.y -= 900
        let expected = first.scrollView.contentOffset.y
        let saved = try XCTUnwrap(first.bookmark)

        let reopened = makeTimeline()
        reopened.restore(saved)
        reopened.display([preview], isCached: true)
        while let work = reopened.rendering { await work.value }
        XCTAssertLessThan(reopened.scrollView.contentSize.height, expected)
        XCTAssertEqual(reopened.bookmark, saved)
        reopened.display([reply])
        // Backgrounding here saves the bookmark before live text finishes measuring.
        XCTAssertEqual(reopened.bookmark, saved)
        while let work = reopened.rendering { await work.value }
        XCTAssertEqual(reopened.scrollView.contentOffset.y, expected, accuracy: 1)
        XCTAssertNil(reopened.historyTarget)

        let moved = makeTimeline()
        moved.restore(saved)
        moved.display([preview], isCached: true)
        moved.scrollToBottom(animated: false)
        moved.display([reply])
        while let work = moved.rendering { await work.value }
        XCTAssertNil(moved.bookmark)
        let list = moved.scrollView
        XCTAssertEqual(list.contentOffset.y + list.bounds.height, list.contentSize.height + list.contentInset.bottom, accuracy: 1)
    }

    @MainActor
    func testKeyboardDismissalOnlyTemporarilyClampsReadingPosition() async throws {
        let timeline = makeTimeline(height: 360)
        let list = timeline.scrollView
        timeline.display([TimelineItem(id: "reply", kind: .assistant, text: String(repeating: "A long reply. ", count: 300))])
        while let work = timeline.rendering { await work.value }
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y -= 100
        timeline.scrollViewDidEndDragging(list, willDecelerate: false)
        let before = list.contentOffset.y
        let saved = try XCTUnwrap(timeline.bookmark)
        timeline.view.frame.size.height = 700
        timeline.view.layoutIfNeeded()
        XCTAssertLessThan(list.contentOffset.y, before)
        XCTAssertEqual(timeline.bookmark, saved)
        timeline.view.frame.size.height = 360
        timeline.view.layoutIfNeeded()
        XCTAssertEqual(list.contentOffset.y, before, accuracy: 1)
    }

    @MainActor
    func testDistantCollapsedToolsUseNewDynamicTypeHeightWhenScrolledIntoView() throws {
        let timeline = makeTimeline()
        timeline.traitOverrides.preferredContentSizeCategory = .large
        timeline.view.layoutIfNeeded()
        timeline.display((0..<150).map {
            TimelineItem(id: String($0), kind: .tool, text: "Done", raw: ["type": "subagent"], runId: String($0))
        })
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let path = IndexPath(item: 0, section: 0)
        let oldHeight = try XCTUnwrap(list.layoutAttributesForItem(at: path)).size.height
        timeline.traitOverrides.preferredContentSizeCategory = .accessibilityExtraLarge
        timeline.view.layoutIfNeeded()
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = -list.contentInset.top
        list.layoutIfNeeded()
        XCTAssertNil(timeline.rendering)
        let height = TimelineMetrics(width: 390, category: .accessibilityExtraLarge).actionHeight
        XCTAssertGreaterThan(height, oldHeight)
        XCTAssertEqual(try XCTUnwrap(list.cellForItem(at: path)).frame.height, height, accuracy: 1)
    }

    @MainActor
    func testFoldingBackKeepsTheSameWordWhenTwoLinesJoin() async throws {
        let timeline = makeTimeline()
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let text = String(repeating: "Read this sentence carefully as the paragraph wraps across the display. ", count: 80)
        timeline.display([TimelineItem(id: "reply", kind: .assistant, text: text)])
        while let work = timeline.rendering { await work.value }
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = -list.contentInset.top
        list.layoutIfNeeded()
        let cell = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 0, section: 0)))
        let body = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
        var first = NSRange()
        _ = body.layoutManager.lineFragmentRect(forGlyphAt: 0, effectiveRange: &first)
        let second = body.layoutManager.lineFragmentRect(forGlyphAt: NSMaxRange(first), effectiveRange: nil)
        list.contentOffset.y = body.convert(second, to: list).minY + 4 - list.contentInset.top
        timeline.scrollViewDidEndDragging(list, willDecelerate: false)
        let before = list.contentOffset.y

        // Both line starts land on the same line when unfolded.
        timeline.view.frame.size.width = 740
        timeline.view.layoutIfNeeded()
        while let work = timeline.rendering { await work.value }
        XCTAssertLessThan(list.contentOffset.y, before)
        timeline.view.frame.size.width = 390
        timeline.view.layoutIfNeeded()
        XCTAssertNil(timeline.rendering)
        while let work = timeline.rendering { await work.value }
        XCTAssertEqual(list.contentOffset.y, before, accuracy: 1)
    }

    @MainActor
    func testFoldAndReopenKeepTheLineInsideAMixedWidthReply() async throws {
        let prose = String(repeating: "A paragraph that wraps very differently on a narrow screen. ", count: 60)
        let lines = (0..<75).map { "let value\($0) = \($0)" }.joined(separator: "\n")
        let reply = TimelineItem(id: "answer", kind: .assistant, text: prose + "\n\n```swift\n" + lines + "\n```")
        func show(_ timeline: TimelineViewController, width: CGFloat) async {
            timeline.view.frame = CGRect(x: 0, y: 0, width: width, height: 570)
            timeline.view.layoutIfNeeded()
            timeline.display([reply])
            while let work = timeline.rendering { await work.value }
        }
        func line(_ timeline: TimelineViewController) throws -> CGFloat {
            let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
            let cell = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 0, section: 0)))
            cell.layoutIfNeeded()
            let body = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
            body.layoutIfNeeded()
            let range = try XCTUnwrap(body.text.range(of: "let value21"))
            let character = NSRange(range, in: body.text).location
            let glyph = body.layoutManager.glyphIndexForCharacter(at: character)
            let rect = body.layoutManager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
            return body.convert(rect, to: list).minY - list.bounds.minY - list.contentInset.top
        }
        let timeline = TimelineViewController()
        await show(timeline, width: 390)
        timeline.scrollViewWillBeginDragging(timeline.scrollView)
        timeline.scrollView.contentOffset.y += try line(timeline) + 6
        XCTAssertEqual(try line(timeline), -6, accuracy: 1)
        let data = try JSONEncoder().encode(XCTUnwrap(timeline.bookmark))
        timeline.view.frame.size.width = 740
        timeline.view.layoutIfNeeded()
        XCTAssertEqual(try line(timeline), -6, accuracy: 1)
        await show(timeline, width: 740)
        XCTAssertEqual(try line(timeline), -6, accuracy: 1)
        timeline.view.frame.size.width = 390
        timeline.view.layoutIfNeeded()
        XCTAssertEqual(try line(timeline), -6, accuracy: 1)
        await show(timeline, width: 390)
        XCTAssertEqual(try line(timeline), -6, accuracy: 1)

        timeline.traitOverrides.preferredContentSizeCategory = .extraExtraLarge
        await show(timeline, width: 390)
        XCTAssertEqual(try line(timeline), -6, accuracy: 1)

        let reopened = TimelineViewController()
        reopened.restore(try JSONDecoder().decode(TimelineViewController.Bookmark.self, from: data))
        await show(reopened, width: 740)
        XCTAssertEqual(try line(reopened), -6, accuracy: 1)
    }

    func testVisibilityPreservesRequestsAndLetsFindRevealASingleHiddenStep() {
        let items = [
            TimelineItem(id: "user", kind: .user, text: "Fix it"),
            TimelineItem(id: "progress", kind: .assistant, text: "Checking", runId: "r"),
            TimelineItem(id: "success", kind: .tool, text: "Build"),
            TimelineItem(id: "failure", kind: .tool, text: "Test", raw: ["exitCode": 1]),
            TimelineItem(id: "question", kind: .system, text: "Continue?"),
            TimelineItem(id: "error", kind: .system, text: "Failed", status: "failed"),
            TimelineItem(id: "reply", kind: .assistant, text: "Done", runId: "r"),
            TimelineItem(id: "live", kind: .assistant, text: "Next", runId: "s"),
            TimelineItem(id: "final", kind: .assistant, text: "Ready", raw: ["phase": "final_answer"], runId: "s")
        ]
        func visible(_ mode: ToolVisibility, reveal: String? = nil) -> [String] {
            let filter = TimelineFilter(mode, items: items, activeRun: "s", revealed: reveal)
            var open = Set<TimelineRow.ID>()
            return TimelineRow.build(items, earlier: false, open: &open, filter: filter).map { items[$0.range.lowerBound].id }
        }
        XCTAssertEqual(visible(.hideSuccessful), ["user", "progress", "failure", "question", "error", "reply", "live", "final"])
        XCTAssertEqual(visible(.hideAll), ["user", "progress", "question", "error", "reply", "live", "final"])
        XCTAssertEqual(visible(.zen), ["user", "question", "error", "reply", "final"])
        XCTAssertEqual(visible(.zen, reveal: "success"), ["user", "success", "question", "error", "reply", "final"])
    }

    @MainActor
    func testHidingEarlierToolsKeepsTheVisibleReplyInPlace() async throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 600)
        timeline.view.layoutIfNeeded()
        let items = (0..<80).flatMap { index in
            [TimelineItem(id: "tool-\(index)", kind: .tool, text: "Build"),
             TimelineItem(id: "reply-\(index)", kind: .assistant, text: "Ready")]
        }
        timeline.display(items)
        timeline.jumpToMessage("reply-20")
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        func distance(_ index: Int) async throws -> CGFloat {
            while let work = timeline.rendering { await work.value }
            let frame = try XCTUnwrap(list.layoutAttributesForItem(at: IndexPath(item: index, section: 0))).frame
            return frame.minY - list.bounds.minY
        }
        let before = try await distance(41)
        useVisibility(.hideSuccessful)
        NotificationCenter.default.post(name: ToolVisibility.didChange, object: nil)
        let hidden = try await distance(20)
        XCTAssertEqual(list.numberOfItems(inSection: 0), 80)
        XCTAssertEqual(hidden, before, accuracy: 1)
        useVisibility(.showAll)
        NotificationCenter.default.post(name: ToolVisibility.didChange, object: nil)
        let restored = try await distance(41)
        XCTAssertEqual(restored, before, accuracy: 1)
    }

    func testAppendingAfterHiddenToolsKeepsOriginalIndices() {
        let items = ["one", "two", "three", "four"].map {
            TimelineItem(id: $0, kind: .tool, text: $0, status: $0 == "two" ? "completed" : "running")
        }
        let filter = TimelineFilter(.hideSuccessful)
        var open: Set<TimelineRow.ID> = [.item("three")]
        var rows: [TimelineRow] = []
        for i in items.indices {
            _ = TimelineRow.append(Array(items[...i]), from: i, open: &open, to: &rows, filter: filter)
        }
        XCTAssertEqual(rows.map(\.id), [.item("one"), .group("three"), .item("three"), .item("four")])
        XCTAssertEqual(rows.map(\.range), [0..<1, 2..<4, 2..<3, 3..<4])
    }

    @MainActor
    func testJumpToEarlierPromptSurvivesLateSendConfirmationAndGrowingReply() async throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 700)
        timeline.view.layoutIfNeeded()
        let items = (0..<120).map { TimelineItem(id: "\($0)", kind: $0.isMultiple(of: 10) ? .user : .assistant, text: "Message \($0)") }
        timeline.display(Array(items.suffix(25)), hasEarlier: true)
        timeline.display(items)
        timeline.jumpToMessage("30")
        timeline.followAfterSend()
        timeline.display(items + [TimelineItem(id: "live", kind: .assistant, text: "More", isStreaming: true)])
        while let task = timeline.rendering { await task.value }
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let frame = try XCTUnwrap(list.layoutAttributesForItem(at: IndexPath(item: 30, section: 0))).frame
        XCTAssertEqual(frame.minY, list.contentOffset.y + list.contentInset.top, accuracy: 1)
        XCTAssertNotNil(timeline.bookmark)
        timeline.scrollToBottom(animated: false)
        XCTAssertNil(timeline.bookmark)
    }

    @MainActor
    func testIncomingRepliesDoNotFlashRawMarkdown() async throws {
        for streaming in [true, false] {
            let timeline = makeTimeline()
            let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
            let reply = TimelineItem(id: "reply", kind: .assistant, text: "All **four checks** passed.", isStreaming: streaming)
            timeline.display([reply])
            list.layoutIfNeeded()
            let cell = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 0, section: 0)))
            let body = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
            XCTAssertFalse(body.text.contains("**"))
            while let work = timeline.rendering { await work.value }
            XCTAssertEqual(body.text, "All four checks passed.")
        }
    }

    @MainActor
    func testCodeMenuFindsTheTouchedBlockInAScrolledReply() async throws {
        let timeline = makeTimeline()
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let previous = (0..<60).map { TimelineItem(id: String($0), kind: .assistant, text: "Reply \($0)") }
        let code = "let value = 42"
        let intro = String(repeating: "The example wraps on a narrow screen. ", count: 4)
        let reply = TimelineItem(id: "answer", kind: .assistant, text: intro + "\n\n~~~swift\n\(code)\n~~~")
        timeline.display(previous + [reply])
        while let work = timeline.rendering { await work.value }
        let path = IndexPath(item: previous.count, section: 0)
        let cell = try XCTUnwrap(list.cellForItem(at: path) as? TimelineCell)
        cell.layoutIfNeeded()
        let body = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
        let range = NSRange(try XCTUnwrap(body.text.range(of: "value")), in: body.text)
        let glyphs = body.layoutManager.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        let rect = body.layoutManager.boundingRect(forGlyphRange: glyphs, in: body.textContainer)
        let point = body.convert(CGPoint(x: rect.midX, y: rect.midY), to: list)
        XCTAssertEqual(cell.code(at: point, in: list), code)

        for width: CGFloat in [538, 433, 374, 669, 390] {
            timeline.view.frame.size.width = width
            timeline.view.layoutIfNeeded()
            while let work = timeline.rendering { await work.value }
            list.layoutIfNeeded()
            let current = try XCTUnwrap(list.cellForItem(at: path))
            current.layoutIfNeeded()
            let view = try XCTUnwrap(current.contentView.subviews.compactMap { $0 as? UITextView }.first)
            view.layoutIfNeeded()
            let index = NSRange(try XCTUnwrap(view.text.range(of: "swift")), in: view.text).location
            let header = view.layoutManager.glyphIndexForCharacter(at: index)
            let line = view.layoutManager.lineFragmentRect(forGlyphAt: header, effectiveRange: nil)
            let target = view.convert(CGPoint(x: view.bounds.maxX - 22, y: line.midY), to: current)
            let copy = try XCTUnwrap(current.hitTest(target, with: nil) as? UIButton)
            XCTAssertEqual(copy.accessibilityLabel, String(localized: "Copy code"))
            let center = copy.convert(CGPoint(x: copy.bounds.midX, y: copy.bounds.midY), to: current)
            XCTAssertEqual(center.x, target.x, accuracy: 1)
            XCTAssertEqual(center.y, target.y, accuracy: 1)
            XCTAssertEqual(copy.frame.width, 44, accuracy: 1)
            XCTAssertGreaterThanOrEqual(copy.frame.height, 44)
        }
    }

    @MainActor
    func testJumpToRecentPromptStaysOnPromptAsReplyGrows() async throws {
        let timeline = makeTimeline()
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let order = UUID()
        var items = (0..<60).map { TimelineItem(id: String($0), kind: .user, text: "Question \($0)") }
        items.append(TimelineItem(id: "reply", kind: .assistant, text: "Starting", isStreaming: true))
        timeline.display(items, order: order)
        while let work = timeline.rendering { await work.value }
        timeline.jumpToMessage("10")
        timeline.jumpToMessage("59")
        // There is not enough text below the selected prompt to put it at the top yet.
        let path = IndexPath(item: 59, section: 0)
        let prompt = try XCTUnwrap(list.layoutAttributesForItem(at: path))
        XCTAssertGreaterThan(prompt.frame.minY, list.contentOffset.y + list.contentInset.top)
        XCTAssertNotNil(timeline.bookmark)

        timeline.view.frame.size.width = 740
        timeline.view.layoutIfNeeded()
        items[60] = TimelineItem(id: "reply", kind: .assistant,
                                 text: String(repeating: "Here is the next part. ", count: 300), isStreaming: true)
        timeline.display(items, order: order)
        while let work = timeline.rendering { await work.value }
        let top = try XCTUnwrap(list.layoutAttributesForItem(at: path)).frame.minY
        XCTAssertEqual(top, list.contentOffset.y + list.contentInset.top, accuracy: 1)
        XCTAssertNotNil(timeline.bookmark)
    }

    @MainActor
    func testArrivalDuringAnimatedJumpKeepsFollowingTheEnd() async {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 650)
        timeline.view.layoutIfNeeded()
        let order = UUID()
        var items = (0..<90).map { TimelineItem(id: String($0), kind: .assistant, text: "Reply") }
        timeline.display(items, order: order)
        while let task = timeline.rendering { await task.value }
        timeline.jumpToMessage("20")
        timeline.scrollToBottom()
        items.append(TimelineItem(id: "new", kind: .assistant, text: "Arrived during the jump"))
        timeline.display(items, order: order)
        let list = timeline.scrollView
        timeline.scrollViewDidEndScrollingAnimation(list)
        while let task = timeline.rendering { await task.value }
        XCTAssertNil(timeline.bookmark)
        XCTAssertEqual(list.contentOffset.y + list.bounds.height, list.contentSize.height + list.contentInset.bottom, accuracy: 1)
    }

    @MainActor
    func testStatusBarTapTakesPrecedenceOverRestoringOlderHistory() async throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 700)
        timeline.view.layoutIfNeeded()
        let items = (0..<80).map { TimelineItem(id: "\($0)", kind: .assistant, text: "Reply \($0)") }
        timeline.display(items, snapshot: UUID())
        timeline.jumpToMessage("12")
        let snapshot = UUID()
        timeline.display(Array(items.suffix(30)), hasEarlier: true, snapshot: snapshot)
        XCTAssertEqual(timeline.historyTarget, "12")
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        XCTAssertTrue(timeline.scrollViewShouldScrollToTop(list))
        list.contentOffset.y = -list.contentInset.top
        timeline.scrollViewDidScrollToTop(list)
        XCTAssertNil(timeline.historyTarget)
        func position(_ index: Int) throws -> CGFloat {
            let frame = try XCTUnwrap(list.layoutAttributesForItem(at: IndexPath(item: index, section: 0))).frame
            return frame.minY - list.contentOffset.y
        }
        let before = try position(1)
        timeline.display(items, snapshot: snapshot)
        while let task = timeline.rendering { await task.value }
        XCTAssertEqual(try position(50), before, accuracy: 1)
    }

    func testFinishingAnAnswerKeepsOnlyTextWhoseFormattingIsUnchanged() {
        let metrics = TimelineMetrics(width: 390, category: .large)
        let live = TimelineText(item: TimelineItem(id: "reply", kind: .assistant,
                                                   text: "First.\n\nSecond", isStreaming: true), metrics: metrics)
        func finish(_ text: String) -> TimelineText {
            TimelineText(item: TimelineItem(id: "reply", kind: .assistant, text: text), metrics: metrics, previous: live)
        }
        XCTAssertTrue(finish("First.\n\nSecond").string === live.string)
        XCTAssertEqual(finish("First.\n\nSecond paragraph").unchangedLength(since: live), live.string.length)
        let restyled = finish("First.\n\n**Second**")
        XCTAssertEqual(restyled.string.string, live.string.string)
        XCTAssertFalse(restyled.string === live.string)
        let next = TimelineText(item: TimelineItem(id: "reply", kind: .assistant, text: "First.\n\n**Second** paragraph"),
                                metrics: metrics, previous: restyled)
        XCTAssertEqual(next.unchangedLength(since: live), "First.".utf16.count)
    }

    @MainActor
    func testStreamingKeepsReadingPositionWhenReturningToAnEvictedLongReply() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let timeline = TimelineViewController()
        window.rootViewController = timeline
        window.isHidden = false
        defer { window.isHidden = true }
        timeline.view.layoutIfNeeded()
        let reply = (0..<800).map { "Paragraph \($0) in a long reply." }.joined(separator: "\n\n")
        var items = (0..<280).map { index in
            TimelineItem(id: "\(index)", kind: .assistant,
                         text: index == 10 ? reply : "Reply \(index)")
        }
        timeline.display(items)
        while let task = timeline.rendering { await task.value }
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        func top(_ index: Int) throws -> CGFloat {
            let path = IndexPath(item: index, section: 0)
            return try XCTUnwrap(list.layoutAttributesForItem(at: path)).frame.minY
        }
        timeline.scrollViewWillBeginDragging(list)
        for index in stride(from: 10, to: 270, by: 10) {
            list.contentOffset.y = try top(index)
            while let task = timeline.rendering { await task.value }
        }

        // An update can arrive after a fling but before text is ready again.
        timeline.didReceiveMemoryWarning()
        let path = IndexPath(item: 10, section: 0)
        let height = try XCTUnwrap(list.layoutAttributesForItem(at: path)).frame.height
        for fraction in [0.7, 0.4] {
            list.contentOffset.y = try top(10) + fraction * height
            list.layoutIfNeeded()
            let cell = try XCTUnwrap(list.cellForItem(at: path))
            cell.layoutIfNeeded()
            let body = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
            let visible = body.convert(list.bounds, from: list).intersection(body.bounds)
            XCTAssertFalse(visible.isEmpty)
            guard !visible.isEmpty else { continue }
            let glyphs = body.layoutManager.glyphRange(forBoundingRect: visible, in: body.textContainer)
            XCTAssertGreaterThan(glyphs.length, 0)
            XCTAssertTrue(body.layoutManager.boundingRect(forGlyphRange: glyphs, in: body.textContainer).intersects(visible))
            XCTAssertLessThan(body.textStorage.length, reply.utf16.count)
        }
        let offset = list.contentOffset.y - (try top(10))
        items[items.count - 1] = TimelineItem(id: "279", kind: .assistant, text: "Still working", isStreaming: true)
        timeline.display(items)
        XCTAssertEqual(list.contentOffset.y - (try top(10)), offset, accuracy: 1)
        while let task = timeline.rendering { await task.value }
        XCTAssertEqual(list.contentOffset.y - (try top(10)), offset, accuracy: 1)
        let cell = try XCTUnwrap(list.cellForItem(at: path))
        let body = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
        XCTAssertTrue(body.text.contains("Paragraph 799"))
    }

    func testMultipleMeasurementsChangeOnlySubsequentBoundaries() {
        var frames = TimelineFrames(heights: [20, 30, 40, 50, 60])
        frames.resize([0: 80, 2: 10, 4: 100])
        XCTAssertEqual((0...5).map(frames.top), [0, 80, 110, 120, 170, 270])
        XCTAssertEqual(frames.rows(in: CGRect(x: 0, y: 80, width: 300, height: 40)), 1..<3)
        XCTAssertEqual(frames.rows(in: CGRect(x: 0, y: -10, width: 300, height: 11)), 0..<1)
        XCTAssertEqual(frames.rows(in: CGRect(x: 0, y: 270, width: 300, height: 50)), 5..<5)
        frames.append(50)
        frames.append(10)
        frames.append(40)
        frames.resize([1: 20, 7: 60])
        XCTAssertEqual((0...8).map(frames.top), [0, 80, 100, 110, 160, 260, 310, 320, 380])
        XCTAssertEqual(frames.height, 380)
        XCTAssertEqual(frames.rows(in: CGRect(x: 0, y: 310, width: 300, height: 11)), 6..<8)
    }

    @MainActor
    func testFastScrollKeepsVisibleToolAndMessageFramesInSync() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let timeline = TimelineViewController()
        window.rootViewController = timeline
        window.isHidden = false
        defer { window.isHidden = true }
        timeline.view.layoutIfNeeded()
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let layout = try XCTUnwrap(list.collectionViewLayout as? TimelineLayout)
        let order = UUID()
        let paragraph = "The next step reads the module, compares it with the previous step and records what changed. "
        var items = (0..<120).flatMap { step in
            [
                TimelineItem(id: "tool-\(step)", kind: .tool, title: "Ran command", text: "Done"),
                TimelineItem(id: "reply-\(step)", kind: .assistant,
                             text: step.isMultiple(of: 2) ? String(repeating: paragraph, count: 4) : "Done.")
            ]
        }
        func checkFrames() throws {
            list.layoutIfNeeded()
            // Include any stale cell that UIKit still draws over the viewport.
            let cells = list.subviews.compactMap { $0 as? UICollectionViewCell }
                .filter { !$0.isHidden && $0.alpha > 0 && $0.frame.intersection(list.bounds).height > 0 }
                .sorted { $0.frame.minY < $1.frame.minY }
            let expected = try XCTUnwrap(layout.layoutAttributesForElements(in: list.bounds))
            XCTAssertFalse(expected.isEmpty)
            XCTAssertEqual(cells.count, expected.count)
            for (cell, attributes) in zip(cells, expected) {
                XCTAssertEqual(list.indexPath(for: cell), attributes.indexPath)
                XCTAssertEqual(cell.frame.minY, attributes.frame.minY, accuracy: 0.5)
                XCTAssertEqual(cell.frame.height, attributes.frame.height, accuracy: 0.5)
            }
        }

        timeline.display(items, order: order)
        while let work = timeline.rendering { await work.value }
        timeline.scrollViewWillBeginDragging(list)
        for step in 0..<64 {
            list.contentOffset.y += step < 40 ? -170 : 170
            try checkFrames()
            if step.isMultiple(of: 5) {
                while let work = timeline.rendering { await work.value }
                // Move a tool above the viewport without changing total height.
                let first = layout.frames.rows(in: list.bounds).lowerBound
                let next = first.isMultiple(of: 2) ? first - 1 : first
                let previous = next - 2
                let a = items[previous], b = items[next]
                items[previous] = TimelineItem(id: a.id, kind: .assistant, text: b.text)
                items[next] = TimelineItem(id: b.id, kind: .assistant, text: a.text)
                timeline.display(items, order: order)
                while let work = timeline.rendering { await work.value }
            } else {
                await timeline.rendering?.value
            }
            try checkFrames()
        }
        while let work = timeline.rendering { await work.value }
        try checkFrames()
    }

    func testAppendingAcrossABatchBoundaryKeepsExpandedStepsAndGroupsOnlyTheirRun() {
        let items = [
            TimelineItem(id: "a", kind: .tool, text: "Read", runId: "1"),
            TimelineItem(id: "b", kind: .reasoning, text: "Review", runId: "1"),
            TimelineItem(id: "c", kind: .tool, text: "Edit", runId: "1"),
            TimelineItem(id: "d", kind: .tool, text: "Read", runId: "2"),
            TimelineItem(id: "e", kind: .tool, text: "Edit", runId: "2"),
            TimelineItem(id: "f", kind: .assistant, text: "Done")
        ]
        var open: Set<TimelineRow.ID> = [.item("a")]
        var rows = TimelineRow.build([items[0]], earlier: true, open: &open)
        XCTAssertTrue(TimelineRow.append(Array(items.prefix(2)), from: 1, open: &open, to: &rows))
        XCTAssertFalse(TimelineRow.append(items, from: 2, open: &open, to: &rows))
        XCTAssertEqual(rows.map(\.id), [.history, .group("a"), .item("a"), .item("b"), .item("c"), .group("d"), .item("f")])
        XCTAssertEqual(rows[1].range, 0..<3)
        XCTAssertEqual(rows[2].body(in: items), items[0])
        XCTAssertEqual(rows[5].range, 3..<5)
        XCTAssertEqual(rows.map(\.id), TimelineRow.build(items, earlier: true, open: &open).map(\.id))
    }

    func testAdjacentRunsStaySeparateWhenExpandingSteps() {
        let items = [
            TimelineItem(id: "a", kind: .tool, text: "Read", runId: "1"),
            TimelineItem(id: "b", kind: .reasoning, text: "Review", runId: "1"),
            TimelineItem(id: "c", kind: .tool, text: "Edit", runId: "2")
        ]
        var open = Set<TimelineRow.ID>()
        let closed = TimelineRow.build(items, earlier: true, open: &open)
        XCTAssertEqual(closed.map(\.id), [.history, .group("a"), .item("c")])
        open = [.group("a"), .item("b")]
        let expanded = TimelineRow.build(items, earlier: false, open: &open)
        XCTAssertEqual(expanded.map(\.id), [.group("a"), .item("a"), .item("b"), .item("c")])
        XCTAssertNil(expanded[1].body(in: items))
        XCTAssertEqual(expanded[2].body(in: items), items[1])
    }

    @MainActor
    func testPrependingHistoryKeepsTheSameLineUnderTheReader() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let timeline = TimelineViewController()
        window.rootViewController = timeline
        window.isHidden = false
        defer { window.isHidden = true }
        timeline.view.layoutIfNeeded()
        let items = (0..<80).map {
            TimelineItem(id: "message-\($0)", kind: .assistant, text: "Line \($0)\n\nA second paragraph")
        }
        timeline.display(Array(items.suffix(40)), hasEarlier: true)
        while let task = timeline.rendering { await task.value }
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let layout = list.collectionViewLayout
        func top(_ index: Int) throws -> CGFloat {
            try XCTUnwrap(layout.layoutAttributesForItem(at: IndexPath(item: index, section: 0))).frame.minY
        }
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = try top(4) + 11
        while let task = timeline.rendering { await task.value }
        list.layoutIfNeeded()
        let path = try XCTUnwrap(list.indexPathForItem(at: CGPoint(x: list.bounds.midX, y: list.bounds.midY)))
        let before = try top(path.item) - list.contentOffset.y
        let cell = try XCTUnwrap(list.cellForItem(at: path))
        let text = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
        text.selectedRange = NSRange(location: 0, length: 4)

        // The history control also disappears when this last page arrives.
        timeline.display(items)
        while let task = timeline.rendering { await task.value }
        let moved = path.item + 40 - 1
        XCTAssertEqual(try top(moved) - list.contentOffset.y, before, accuracy: 1)
        XCTAssertTrue(list.cellForItem(at: IndexPath(item: moved, section: 0)) === cell)
        XCTAssertEqual(text.selectedRange, NSRange(location: 0, length: 4))
    }

    @MainActor
    func testPagingAcrossAnExpandedRunKeepsTheStepAndSelection() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let timeline = TimelineViewController()
        window.rootViewController = timeline
        window.isHidden = false
        defer { window.isHidden = true }
        timeline.view.layoutIfNeeded()
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let steps = ["a", "b", "c"].map {
            TimelineItem(id: $0, kind: .reasoning, text: String(repeating: "A line of reasoning.\n", count: 90), runId: "run")
        }
        func cell(_ index: Int) throws -> TimelineCell {
            try XCTUnwrap(list.cellForItem(at: IndexPath(item: index, section: 0)) as? TimelineCell)
        }
        timeline.display([steps[2]], hasEarlier: true)
        try cell(1).activate?()
        while let work = timeline.rendering { await work.value }
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = 230
        list.layoutIfNeeded()
        let reading = try cell(1)
        let text = try XCTUnwrap(reading.contentView.subviews.compactMap { $0 as? UITextView }.first)
        let selection = NSRange(location: 180, length: 9)
        text.selectedRange = selection
        let before = reading.frame.minY - list.contentOffset.y
        let height = reading.frame.height
        for start in [1, 0] {
            // First the standalone step joins a group, then an older step replaces its header.
            timeline.display(Array(steps[start...]), hasEarlier: start != 0)
            while let work = timeline.rendering { await work.value }
            XCTAssertEqual(list.numberOfItems(inSection: 0), 4)
            XCTAssertTrue(try cell(3) === reading)
            XCTAssertEqual(reading.frame.minY - list.contentOffset.y, before, accuracy: 1)
            XCTAssertEqual(text.selectedRange, selection)
        }
        let bookmark = try XCTUnwrap(timeline.bookmark)
        timeline.reset()
        timeline.restore(bookmark)
        timeline.display(Array(steps.suffix(2)), hasEarlier: true)
        while let work = timeline.rendering { await work.value }
        XCTAssertEqual(list.numberOfItems(inSection: 0), 4)
        let step = IndexPath(item: 3, section: 0)
        XCTAssertEqual(try cell(3).frame.minY - list.contentOffset.y, before, accuracy: 1)

        // Closing the group must still win when the original first step arrives.
        list.contentOffset.y = -list.contentInset.top
        list.layoutIfNeeded()
        try cell(1).activate?()
        timeline.display(steps)
        XCTAssertEqual(list.numberOfItems(inSection: 0), 1)
        try cell(0).activate?()
        while let work = timeline.rendering { await work.value }
        XCTAssertEqual(list.numberOfItems(inSection: 0), 4)
        XCTAssertEqual(try XCTUnwrap(list.layoutAttributesForItem(at: step)).frame.height, height, accuracy: 1)
    }

    @MainActor
    func testAppendingKeepsTheSelectedMessageAndDoesNotPullTheReaderToTheEnd() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let timeline = TimelineViewController()
        window.rootViewController = timeline
        window.isHidden = false
        defer { window.isHidden = true }
        timeline.view.layoutIfNeeded()
        var items = (0..<80).map { TimelineItem(id: "\($0)", kind: .assistant, text: "Message number \($0)") }
        let order = UUID()
        timeline.display(items, order: order)
        while let task = timeline.rendering { await task.value }
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = 300
        while let task = timeline.rendering { await task.value }
        let point = CGPoint(x: list.bounds.midX, y: list.bounds.midY)
        let index = try XCTUnwrap(list.indexPathForItem(at: point))
        let cell = try XCTUnwrap(list.cellForItem(at: index))
        let selection = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
        selection.selectedRange = NSRange(location: 0, length: 7)
        let before = try XCTUnwrap(list.layoutAttributesForItem(at: index)).frame.minY - list.contentOffset.y

        items.append(TimelineItem(id: "next", kind: .assistant, text: "New reply"))
        timeline.display(items, order: order)
        while let task = timeline.rendering { await task.value }
        let after = try XCTUnwrap(list.layoutAttributesForItem(at: index)).frame.minY - list.contentOffset.y
        XCTAssertEqual(after, before, accuracy: 1)
        XCTAssertTrue(list.cellForItem(at: index) === cell)
        XCTAssertEqual(selection.selectedRange, NSRange(location: 0, length: 7))
    }

    @MainActor
    func testReconnectRequestsTheMissingMessageAndRestoresTheReadingOffset() async throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 700)
        timeline.view.layoutIfNeeded()
        let items = (0..<80).map { index in
            TimelineItem(id: "item-\(index)", kind: .assistant, text: "Reply \(index)",
                         raw: ["messageId": .string("message-\(index)")])
        }
        timeline.display(items, snapshot: UUID())
        while let task = timeline.rendering { await task.value }
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let path = IndexPath(item: 15, section: 0)
        func top() throws -> CGFloat {
            try XCTUnwrap(list.layoutAttributesForItem(at: path)).frame.minY
        }
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = try top() + 11
        while let task = timeline.rendering { await task.value }
        let before = try top() - list.contentOffset.y

        var targets: [String?] = []
        timeline.onLoadEarlier = { [weak timeline] _ in targets.append(timeline?.historyTarget) }
        let snapshot = UUID()
        timeline.display(Array(items.suffix(20)), hasEarlier: true, snapshot: snapshot)
        XCTAssertEqual(targets, ["message-15"])
        timeline.display(items, snapshot: snapshot)
        while let task = timeline.rendering { await task.value }
        XCTAssertEqual(try top() - list.contentOffset.y, before, accuracy: 1)
        XCTAssertNil(timeline.historyTarget)
    }

    @MainActor
    func testBookmarkLoadsMissingHistoryAndRestoresOffsetInsideALongMessage() async throws {
        let items = (0..<50).map { index in
            TimelineItem(id: "\(index)", kind: .assistant,
                         text: index == 10 ? String(repeating: "A long reply.\n\n", count: 80) : "Reply \(index)")
        }
        let path = IndexPath(item: 10, section: 0)
        let first = makeTimeline()
        first.display(items)
        while let task = first.rendering { await task.value }
        let list = try XCTUnwrap(first.scrollView as? UICollectionView)
        first.scrollViewWillBeginDragging(list)
        list.contentOffset.y = try XCTUnwrap(list.collectionViewLayout.layoutAttributesForItem(at: path)).frame.minY
        while let task = first.rendering { await task.value }
        list.contentOffset.y = try XCTUnwrap(list.collectionViewLayout.layoutAttributesForItem(at: path)).frame.minY + 850
        let data = try JSONEncoder().encode(XCTUnwrap(first.bookmark))
        let bookmark = try JSONDecoder().decode(TimelineViewController.Bookmark.self, from: data)

        let next = makeTimeline()
        next.restore(bookmark)
        next.display(Array(items.suffix(20)), isCached: true)
        next.onLoadEarlier = { [weak next] _ in next?.display(items) }
        next.display(Array(items.suffix(20)), hasEarlier: true)
        while let task = next.rendering { await task.value }
        let restored = try XCTUnwrap(next.scrollView as? UICollectionView)
        let top = try XCTUnwrap(restored.collectionViewLayout.layoutAttributesForItem(at: path)).frame.minY
        XCTAssertEqual(restored.contentOffset.y - top, 850, accuracy: 1)
    }

    @MainActor
    func testServerSearchRevealsTheRequestedMessageEvenWhenANewerMessageAlsoMatches() async throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 700)
        timeline.view.layoutIfNeeded()
        let recent = (0..<50).map { TimelineItem(id: "\($0)", kind: .assistant, text: "Reply \($0)") }
        timeline.display(recent, hasEarlier: true)
        var targets: [String?] = []
        timeline.onLoadEarlier = { [weak timeline] _ in targets.append(timeline?.historyTarget) }
        let session = timeline.findInThread("reply", messageID: "old-message")
        await session.searching?.value
        XCTAssertEqual(targets, ["old-message"])

        let older = TimelineItem(id: "item", kind: .assistant, text: "A **reply**", raw: ["messageId": "old-message"])
        timeline.display([older] + recent)
        await session.searching?.value
        while let task = timeline.rendering { await task.value }
        XCTAssertEqual(session.resultCount, 51)
        XCTAssertEqual(session.highlightedResultIndex, 0)
        XCTAssertNil(timeline.historyTarget)
        XCTAssertLessThan(timeline.scrollView.contentOffset.y, 1)
    }

    @MainActor
    func testFindLoadsOneGapWithALocalMatchAndKeepsItsHighlight() async throws {
        let timeline = makeTimeline()
        let session = timeline.findInThread()
        let recent = TimelineItem(id: "recent", kind: .assistant, text: "Needle")
        let older = TimelineItem(id: "older", kind: .assistant, text: "Needle")
        let gap = HistoryGap(seamItemID: recent.id, cursor: "gap", ordinal: 10, afterOrdinal: 1)
        var requests: [TimelineRequest] = []
        var highlighted: [String?] = []
        var more = false
        timeline.onLoadEarlier = { requests.append($0) }
        session.onHighlight = { match, _ in highlighted.append(match?.id) }
        session.showMore = { more = $0 }
        timeline.display([recent], hasEarlier: true, gaps: [gap])
        session.setQuery("needle")
        await session.searching?.value
        XCTAssertTrue(more)
        XCTAssertEqual(highlighted, [recent.id])
        XCTAssertTrue(requests.isEmpty)
        session.continueSearch()
        await session.searching?.value
        XCTAssertEqual(requests, [.gap(recent.id)])
        timeline.display([recent], hasEarlier: true, gaps: [gap], loading: .gap(recent.id))
        await session.searching?.value
        XCTAssertFalse(more)
        timeline.display([older, recent], hasEarlier: true)
        await session.searching?.value
        XCTAssertTrue(more)
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(session.resultCount, 2)
        XCTAssertEqual(session.highlightedResultIndex, 1)
        XCTAssertEqual(highlighted, [recent.id])
        session.highlightNextResult(in: .backward)
        XCTAssertEqual(highlighted, [recent.id, older.id])
        timeline.display([older, recent])
        await session.searching?.value
        XCTAssertFalse(more)
    }

    @MainActor
    func testMissingSearchResultLimitsAutomaticPagingAndLetsTheReaderContinue() async {
        let session = TimelineFindSession()
        var targets: [String?] = []
        var canContinue = false
        session.findEntry = { _ in "older" }
        session.loadEarlier = { [weak session] in targets.append(session?.historyTarget) }
        session.showMore = { canContinue = $0 }
        let metrics = TimelineMetrics(width: 390, category: .large)
        func page(_ id: String) {
            session.update(items: [TimelineItem(id: id, kind: .assistant, text: "Other text")],
                           metrics: metrics, pages: TimelinePages(top: id), loadingEarlier: false, isCached: false)
        }
        page("1")
        session.seek("missing", messageID: nil)
        await session.searching?.value
        await session.lookup?.value
        await session.searching?.value
        page("2")
        await session.searching?.value
        page("3")
        await session.searching?.value
        XCTAssertEqual(targets, ["older", "older"])
        XCTAssertTrue(canContinue)
        session.continueSearch()
        await session.searching?.value
        XCTAssertEqual(targets.count, 3)
        session.invalidateFoundResults()
        XCTAssertFalse(canContinue)
        XCTAssertNil(session.historyTarget)
    }

    @MainActor
    func testFindWrapsAndHighlightsRenderedTextInsideCollapsedSteps() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let timeline = TimelineViewController()
        window.rootViewController = timeline
        window.isHidden = false
        defer { window.isHidden = true }
        timeline.view.layoutIfNeeded()
        let steps = [
            TimelineItem(id: "a", kind: .reasoning, text: "Review **Needle**"),
            TimelineItem(id: "b", kind: .tool, text: "Edit")
        ]
        let replies = (0..<60).map { TimelineItem(id: "\($0)", kind: .assistant, text: $0 == 59 ? "needle" : "Reply") }
        timeline.display(steps + replies)
        let session = timeline.findInThread()
        session.field.text = "needle"
        session.field.sendActions(for: .editingChanged)
        await session.searching?.value
        XCTAssertEqual(session.resultCount, 2)
        XCTAssertEqual(session.highlightedResultIndex, 1)
        session.forward()
        while let task = timeline.rendering { await task.value }
        XCTAssertEqual(session.highlightedResultIndex, 0)
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let cell = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 1, section: 0)))
        let text = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
        XCTAssertEqual(text.text, "Review Needle")
        let match = try XCTUnwrap(text.text.range(of: "Needle"))
        let offset = NSRange(match, in: text.text).location
        XCTAssertEqual(text.textStorage.attribute(.backgroundColor, at: offset, effectiveRange: nil) as? UIColor, .systemYellow)
        session.back()
        XCTAssertEqual(session.highlightedResultIndex, 1)
    }
}
