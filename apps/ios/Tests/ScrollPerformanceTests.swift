import UIKit
import XCTest
@testable import T3Code

final class ScrollPerformanceTests: TimelineTestCase {
    func testReflowKeepsWidthDependentMarkdownInSyncWithFreshRendering() {
        for source in ["- Parent\n    - Nested item", "![Diagram](./diagram.png)"] {
            let item = TimelineItem(id: UUID().uuidString, kind: .assistant, text: source)
            let narrow = TimelineMetrics(width: 80, category: .large, workspacePreviews: true, sizes: ReadingSizes())
            let wide = TimelineMetrics(width: 700, category: .large, workspacePreviews: true, sizes: ReadingSizes())
            let first = TimelineText(item: item, metrics: narrow)
            let resized = TimelineText(item: item, metrics: wide, previous: first)
            // A new stream bypasses the completed-message cache.
            let fresh = ChatMarkdown.render(source, category: wide.category, width: wide.width, streamingID: item.id,
                                            interactive: true, previews: true, sizes: wide.sizes)
            XCTAssertNotEqual(first.string, fresh)
            XCTAssertEqual(resized.string, fresh)
        }
    }

    @MainActor
    func testScrollWhileNewStepsArrive() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let timeline = TimelineViewController()
        window.rootViewController = timeline
        window.isHidden = false
        defer { window.isHidden = true }
        timeline.view.layoutIfNeeded()
        let order = UUID()
        var items = Self.history(turns: 1_000)
        timeline.display(items, order: order)
        await drain(timeline)
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        timeline.scrollViewWillBeginDragging(list)
        let start = list.contentOffset.y
        await sampleFrames("scroll while steps arrive", scene: scene) { tick in
            let frame = tick - 1
            list.contentOffset.y -= 36
            if frame.isMultiple(of: 24) {
                items.append(TimelineItem(id: "step\(frame)", kind: .tool, title: "Read file", text: "Done"))
                items.append(TimelineItem(id: "answer\(frame)", kind: .assistant, text: "Checking", isStreaming: true))
            }
            if frame.isMultiple(of: 3), let last = items.last {
                items[items.count - 1] = TimelineItem(id: last.id, kind: .assistant, text: last.text + " more",
                                                       isStreaming: frame % 24 != 21)
                timeline.display(items, order: order)
            }
        }
        await drain(timeline)
        XCTAssertLessThan(list.contentOffset.y, start - 3000)
        XCTAssertFalse(list.visibleCells.isEmpty)
    }

    @MainActor
    func testScrollFileAndExpandedToolWhileChatStreamsCode() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        defer { window.isHidden = true }
        let timeline = TimelineViewController()
        let editor = InlineSourceTextView()
        editor.isEditable = false
        let file = UIViewController()
        file.title = "Reports.swift"
        file.view = editor
        let columns = ChatColumns(inspector: WorkspaceColumn(rootViewController: file))
        columns.main.setViewControllers([timeline], animated: false)
        let size = CGSize(width: 866, height: 460)
        mount(columns, in: window, size: size)
        columns.display(trailingWidth: size.width / 2)
        columns.view.layoutIfNeeded()

        let source = (0..<1_500).map { "    reports.append(Report(id: \($0)))" }
        let font = ReadingSizes.current.codeFont(for: editor.traitCollection.preferredContentSizeCategory, base: 14)
        let (styled, starts) = InlineSourceTextView.styleSource(
            source.joined(separator: "\n"), language: "swift", font: font, indexed: false
        )
        editor.attributedText = styled
        editor.showLines(starts, font: font)
        editor.layoutIfNeeded()

        let history = Self.history(turns: 1_000)
        let lines = (0..<1_500).map { "Passed ReportTests.testExport\($0) (0.003 seconds)" }
        let log = lines.joined(separator: "\n")
        let tool = TimelineItem(id: "tests", kind: .tool, title: "Run report tests", text: log)
        let order = UUID()
        var code = "Here is the catalog.\n\n~~~swift\n" + source.prefix(300).joined(separator: "\n")
        var items = history + [tool, TimelineItem(id: "reply", kind: .assistant, text: code, isStreaming: true)]
        timeline.display(items, order: order)
        await drain(timeline)
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let reply = IndexPath(item: list.numberOfItems(inSection: 0) - 1, section: 0)
        let path = IndexPath(item: reply.item - 1, section: 0)
        let ticksPerUpdate = 6
        let updates = FrameSampler.intervalCount / ticksPerUpdate
        let step: CGFloat = 100
        let workload = "\(history.count) history items, \(updates) Swift updates, \(Int(step)) pt/tick"
        var progress = 0
        func publish() {
            progress += 1
            code += "\n    reportProgress(\(progress))"
            items[items.count - 1] = TimelineItem(id: "reply", kind: .assistant, text: code, isStreaming: true)
            timeline.display(items, order: order)
        }
        func body(at index: IndexPath) throws -> UITextView {
            let cell = try XCTUnwrap(list.cellForItem(at: index))
            let text = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
            XCTAssertNotNil(text.window)
            XCTAssertFalse(text.isHidden)
            return text
        }
        func bottomGap() -> CGFloat {
            list.contentSize.height + list.adjustedContentInset.bottom - list.bounds.maxY
        }
        func checkFollowing() throws {
            XCTAssertEqual(bottomGap(), 0, accuracy: 1)
            let tail = try body(at: reply)
            let (_, visible) = viewport(of: tail, in: list)
            XCTAssertTrue(tail.textStorage.mutableString.substring(with: visible).contains("reportProgress(\(progress))"))
        }

        let tail = try body(at: reply)
        let initialLength = tail.textStorage.length
        var halfwayLength = 0
        var largestBottomGap: CGFloat = 0
        XCTAssertNotNil(editor.window)
        editor.beginReadingScroll()
        let fileStart = editor.contentOffset.y
        await sampleFrames("scroll \(source.count)-line Swift file (\(workload))", scene: scene) { tick in
            editor.contentOffset.y += step
            largestBottomGap = max(largestBottomGap, abs(bottomGap()))
            if tick.isMultiple(of: ticksPerUpdate) { publish() }
            if tick == FrameSampler.intervalCount / 2 { halfwayLength = tail.textStorage.length }
        }
        await drain(timeline)
        XCTAssertGreaterThan(halfwayLength, initialLength)
        XCTAssertLessThanOrEqual(largestBottomGap, 1)
        try checkFollowing()

        // Inspect visible text outside the timed callbacks. TextKit can force layout here.
        XCTAssertGreaterThan(editor.contentOffset.y - fileStart, 30 * editor.bounds.height)
        let page = editor.bounds.inset(by: editor.adjustedContentInset)
        let middle = try XCTUnwrap(editor.closestPosition(to: CGPoint(x: page.midX, y: page.midY)))
        XCTAssertTrue(page.intersects(editor.caretRect(for: middle)))
        let offset = editor.offset(from: editor.beginningOfDocument, to: middle)
        let line = editor.textStorage.mutableString.lineRange(for: NSRange(location: offset, length: 0))
        XCTAssertTrue(editor.textStorage.mutableString.substring(with: line).contains("reports.append"))
        let fileOffset = editor.contentOffset.y

        timeline.jumpToMessage(tool.id)
        await drain(timeline)
        try XCTUnwrap(list.cellForItem(at: path) as? TimelineCell).activate?()
        await drain(timeline)
        let frame = try XCTUnwrap(list.layoutAttributesForItem(at: path)).frame
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = frame.maxY + 1_500
        await drain(timeline)
        let start = list.contentOffset.y
        let leg = FrameSampler.intervalCount / 4
        var toolVisible: [Bool] = []
        // Cross the boundary between the log and the growing reply four times.
        await sampleFrames("scroll expanded tool (\(lines.count) output lines, \(workload))", scene: scene) { tick in
            let completed = tick - 1
            if completed.isMultiple(of: leg) { toolVisible.append(list.indexPathsForVisibleItems.contains(path)) }
            list.contentOffset.y += (completed / leg).isMultiple(of: 2) ? -step : step
            if tick.isMultiple(of: ticksPerUpdate) { publish() }
        }
        await drain(timeline)
        toolVisible.append(list.indexPathsForVisibleItems.contains(path))
        XCTAssertEqual(toolVisible, [false, true, false, true, false])
        XCTAssertEqual(list.contentOffset.y, start, accuracy: 1)
        XCTAssertTrue(try body(at: reply).text.hasSuffix("reportProgress(\(progress))"))

        let boundary = try XCTUnwrap(list.layoutAttributesForItem(at: path)).frame.maxY
        let near = list.bounds.height / 2
        var positions: [Int] = []
        var last: UITextView?
        for distance in [near, 3_000, near] {
            list.contentOffset.y = boundary - distance
            await drain(timeline)
            let output = try body(at: path)
            last = output
            XCTAssertEqual(output.textStorage.length, log.utf16.count)
            let (_, visible) = viewport(of: output, in: list)
            XCTAssertTrue(output.textStorage.mutableString.substring(with: visible).contains("Passed ReportTests.testExport"))
            positions.append(visible.location)
        }
        XCTAssertLessThan(positions[1], positions[0])
        XCTAssertEqual(positions[2], positions[0])
        timeline.scrollToBottom(animated: false)
        await drain(timeline)
        // A hidden text view left in the window can allocate a bitmap for all 1,500 lines on a fold.
        XCTAssertNil(last?.window)
        try checkFollowing()
        XCTAssertEqual(editor.contentOffset.y, fileOffset, accuracy: 1)
    }

    @MainActor
    private func sampleFrames(_ name: String, scene: UIWindowScene, update: @escaping (Int) -> Void) async {
        let count = FrameSampler.intervalCount
        let finished = expectation(description: name)
        let sampler = FrameSampler(update: update, finished: finished)
        let link = CADisplayLink(target: sampler, selector: #selector(FrameSampler.tick))
        let rate = Float(scene.screen.maximumFramesPerSecond)
        link.preferredFrameRateRange = CAFrameRateRange(minimum: min(60, rate), maximum: rate, preferred: rate)
        link.add(to: .main, forMode: .common)
        await fulfillment(of: [finished], timeout: 20)
        link.invalidate()
        XCTAssertEqual(sampler.intervals.count, count)
        guard sampler.intervals.count == count else { return }
        func report(_ label: String, _ samples: [Double]) -> String {
            let values = samples.sorted()
            return String(format: "Timeline scripted \(name) (\(count) \(label)) ms p50 %.3f p95 %.3f p99 %.3f max %.3f",
                          values[(count - 1) / 2], values[(count * 95 - 1) / 100], values[(count * 99 - 1) / 100], values[count - 1])
        }
        let summary = [
            report("display-link intervals", sampler.intervals.map { $0.display }),
            report("callback start intervals", sampler.intervals.map { $0.callbacks }),
            report("synchronous updates", sampler.intervals.map { $0.update }),
            "Scripted scrolling does not measure frames presented by the compositor."
        ].joined(separator: "\n")
        print(summary)
        let attachment = XCTAttachment(string: summary)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    private final class FrameSampler: NSObject {
        static let intervalCount = 180
        private let update: (Int) -> Void
        private let finished: XCTestExpectation
        private var last: (timestamp: CFTimeInterval, start: CFTimeInterval, update: CFTimeInterval)?
        var intervals: [(display: Double, callbacks: Double, update: Double)] = []

        init(update: @escaping (Int) -> Void, finished: XCTestExpectation) {
            self.update = update
            self.finished = finished
        }

        @objc func tick(_ link: CADisplayLink) {
            let start = CACurrentMediaTime()
            let timestamp = link.timestamp
            if let last {
                intervals.append(((timestamp - last.timestamp) * 1000, (start - last.start) * 1000, last.update * 1000))
            }
            // The last callback closes the interval for the final update.
            if intervals.count == Self.intervalCount {
                link.invalidate()
                finished.fulfill()
                return
            }
            let beforeUpdate = CACurrentMediaTime()
            update(intervals.count + 1)
            last = (timestamp, start, CACurrentMediaTime() - beforeUpdate)
        }
    }

    @MainActor
    private func mount(_ controller: UIViewController, in window: UIWindow, size: CGSize) {
        let host = UIViewController()
        window.rootViewController = host
        window.isHidden = false
        window.layoutIfNeeded()
        host.view.layoutIfNeeded()

        // Fit the layout inside the test phone without changing text wrapping.
        let canvas = UIView(frame: CGRect(origin: .zero, size: size))
        let safe = host.view.safeAreaLayoutGuide.layoutFrame
        canvas.center = CGPoint(x: safe.midX, y: safe.midY)
        let scale = min(1, safe.width / size.width, safe.height / size.height)
        canvas.transform = CGAffineTransform(scaleX: scale, y: scale)
        host.view.addSubview(canvas)
        host.addChild(controller)
        controller.view.frame = canvas.bounds
        canvas.addSubview(controller.view)
        controller.didMove(toParent: host)
        canvas.layoutIfNeeded()
    }

    @MainActor
    func testLongConversation() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        defer { window.isHidden = true }
        let controller = TimelineViewController()
        mount(controller, in: window, size: CGSize(width: 720, height: 720))
        let compact = CGRect(x: 0, y: 0, width: 390, height: 700)
        let wide = CGRect(x: 0, y: 0, width: 700, height: 390)
        controller.view.frame = compact
        controller.view.layoutIfNeeded()

        let list = try XCTUnwrap(controller.scrollView as? UICollectionView)
        var order = UUID()
        var items = Self.history(turns: 1_000)
        var answer = "I reviewed the changes.\n"
        items.append(TimelineItem(id: "live", kind: .assistant, text: answer, isStreaming: true))
        controller.display(items, order: order)
        await drain(controller)
        XCTAssertFalse(list.visibleCells.isEmpty)
        XCTAssertGreaterThan(list.contentSize.height, 100 * compact.height)

        func advance(_ step: Int) {
            answer += step.isMultiple(of: 5) ? "\n- Updated `File\(step).swift`." : " The tests passed."
            items[items.count - 1] = TimelineItem(id: "live", kind: .assistant, text: answer, isStreaming: true)
        }

        await sample("follow", count: 80, controller: controller, prepare: advance) { _ in
            controller.display(items, order: order)
        } check: {
            XCTAssertEqual(list.contentOffset.y + list.bounds.height,
                           list.contentSize.height + list.adjustedContentInset.bottom, accuracy: 1)
        }

        let start = list.contentOffset.y
        controller.scrollViewWillBeginDragging(list)
        await sample("scroll", count: 120, controller: controller, prepare: { step in
            if step.isMultiple(of: 4) { advance(step) }
        }) { step in
            list.contentOffset.y -= 88
            if step.isMultiple(of: 4) { controller.display(items, order: order) }
        } check: {
            XCTAssertFalse(list.visibleCells.isEmpty)
        }
        XCTAssertLessThan(list.contentOffset.y, start - 5 * compact.height)

        func readingRow() -> IndexPath? {
            let point = CGPoint(x: list.bounds.midX, y: list.contentOffset.y + list.adjustedContentInset.top + 0.25)
            return list.indexPathForItem(at: point)
        }
        order = UUID()
        items = Self.history(turns: 5_000)
        controller.display(items, order: order)
        let initialRows = list.numberOfItems(inSection: 0)
        let row = IndexPath(item: initialRows / 2, section: 0)
        let frame = try XCTUnwrap(list.layoutAttributesForItem(at: row)).frame
        list.contentOffset.y = frame.midY - list.adjustedContentInset.top
        await drain(controller)
        let before = try XCTUnwrap(list.layoutAttributesForItem(at: row)).frame.minY - list.contentOffset.y
        await sample("append while reading 20k items", count: 60, controller: controller, prepare: { step in
            let run = "burst-\(step / 4)"
            switch step % 4 {
            case 0, 1:
                items.append(TimelineItem(id: "step-\(step)", kind: .tool, text: "Read file", runId: run))
            case 2:
                for index in 0..<12 {
                    items.append(TimelineItem(id: "step-\(step)-\(index)", kind: .tool, text: "Edit file", runId: run))
                }
            default:
                items.append(TimelineItem(id: "reply-\(step)", kind: .assistant, text: "The changes are ready.", runId: run))
            }
        }) { _ in
            controller.display(items, order: order)
        } check: {
            XCTAssertEqual(list.layoutAttributesForItem(at: row).map { $0.frame.minY - list.contentOffset.y } ?? .infinity,
                           before, accuracy: 1)
        }
        XCTAssertEqual(list.numberOfItems(inSection: 0), initialRows + 30)
        await sample("resize", count: 20, controller: controller) { step in
            controller.view.frame = step.isMultiple(of: 2) ? wide : compact
        } check: {
            XCTAssertEqual(list.bounds.width, controller.view.bounds.width, accuracy: 1)
            XCTAssertEqual(readingRow(), row)
        }
        await sample("resize through new widths", count: 20, controller: controller) { step in
            controller.view.frame.size.width = compact.width + CGFloat(step + 1) * 15
        } check: {
            XCTAssertEqual(list.bounds.width, controller.view.bounds.width, accuracy: 1)
            XCTAssertEqual(readingRow(), row)
        }
    }

    @MainActor
    func testLoadingEarlierPagesWhileReading() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let controller = TimelineViewController()
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }
        controller.view.layoutIfNeeded()
        let list = try XCTUnwrap(controller.scrollView as? UICollectionView)
        let history = Self.history(turns: 680)
        var items = Array(history.suffix(160))
        controller.display(items, hasEarlier: true)
        await drain(controller)
        controller.scrollViewWillBeginDragging(list)
        list.contentOffset.y = 300
        await drain(controller)
        let point = CGPoint(x: list.bounds.midX, y: list.bounds.midY)
        let cell = try XCTUnwrap(list.indexPathForItem(at: point).flatMap(list.cellForItem))
        let offset = cell.frame.minY - list.contentOffset.y
        await sample("prepend 64 older items", count: 40, controller: controller, prepare: { _ in
            items = Array(history.suffix(items.count + 64))
        }) { _ in
            controller.display(items, hasEarlier: items.count < history.count)
        } check: {
            XCTAssertNotNil(list.indexPath(for: cell))
            XCTAssertEqual(cell.frame.minY - list.contentOffset.y, offset, accuracy: 1)
        }
    }

    @MainActor
    func testFillingAGapWhileReadingLongHistory() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let controller = TimelineViewController()
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }
        controller.view.layoutIfNeeded()
        let list = try XCTUnwrap(controller.scrollView as? UICollectionView)
        let history = Self.history(turns: 5_320)
        var items = Array(history.prefix(10_000) + history.suffix(10_000))
        func show() {
            let seam = items[10_000].id
            controller.display(items, gaps: items.count == history.count ? [] : [HistoryGap(seamItemID: seam, cursor: seam)])
        }
        show()
        controller.jumpToMessage("u3000")
        await drain(controller)
        let point = CGPoint(x: list.bounds.midX, y: list.bounds.midY)
        let cell = try XCTUnwrap(list.indexPathForItem(at: point).flatMap(list.cellForItem))
        let offset = cell.frame.minY - list.contentOffset.y
        await sample("fill gap in 20k items", count: 20, controller: controller, prepare: { _ in
            items = Array(history.prefix(10_000) + history.suffix(items.count - 10_000 + 64))
        }) { _ in
            show()
        } check: {
            XCTAssertNotNil(list.indexPath(for: cell))
            XCTAssertEqual(cell.frame.minY - list.contentOffset.y, offset, accuracy: 1)
        }
    }

    @MainActor
    func testHiddenToolCompletionsInLongHistory() async throws {
        useVisibility(.zen)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let controller = TimelineViewController()
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }
        controller.view.layoutIfNeeded()

        var tool: JSON = ["id": "command", "threadId": "t", "ordinal": 1, "type": "command_execution", "status": "running"]
        let state = try ThreadProjection(snapshot: [
            "snapshotSequence": 1, "projection": [
                "thread": ["id": "t", "projectId": "p", "title": "Long history"],
                "visibleTurnItems": [["item": tool]]
            ]
        ])
        var detail = state.detail
        detail.items = Self.history(turns: 5_000) + detail.items
        controller.display(detail)
        await drain(controller)
        let list = try XCTUnwrap(controller.scrollView as? UICollectionView)
        XCTAssertEqual(list.numberOfItems(inSection: 0), 10_000)
        controller.scrollViewWillBeginDragging(list)
        list.contentOffset.y = list.contentSize.height / 2
        await drain(controller)
        let offset = list.contentOffset.y
        // Apply real projection updates before timing the UIKit work for each completion.
        var changes: [ThreadDetail] = []
        for step in 0..<40 {
            tool["status"] = step.isMultiple(of: 2) ? "completed" : "running"
            try state.apply(["kind": "event", "sequence": .number(Double(step + 2)),
                             "event": ["threadId": "t", "type": "turn-item.updated", "payload": tool]])
            changes.append(state.detail)
        }
        await sample("hidden tool updates in Zen (20k items)", count: changes.count, controller: controller, prepare: { step in
            detail.items[detail.items.count - 1] = changes[step].items[0]
            detail.visibilityRevision = changes[step].visibilityRevision
        }) { _ in
            controller.display(detail)
        } check: {
            XCTAssertEqual(list.numberOfItems(inSection: 0), 10_000)
            XCTAssertEqual(list.contentOffset.y, offset, accuracy: 1)
        }
    }

    @MainActor
    func testLargeStreamingCodeFence() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let controller = TimelineViewController()
        window.rootViewController = controller
        window.isHidden = false
        defer { window.isHidden = true }
        controller.view.layoutIfNeeded()

        let order = UUID()
        let prompt = TimelineItem(id: "prompt", kind: .user, text: "Generate the report catalog.")
        var answer = "Here is the complete catalog.\n\n```swift\nfunc catalog() -> [Report] {\n    var reports: [Report] = []\n"
        for id in 0..<120 {
            answer += """
                // Include the source path so readers can open report \(id) in the editor.
                reports.append(Report(
                    id: \(id),
                    title: "Report \(id)",
                    path: "Sources/Projects/Project\(id % 7)/Reports/File\(id).swift"
                ))

            """
        }
        var reply = TimelineItem(id: "reply", kind: .assistant, text: answer, isStreaming: true)
        controller.display([prompt, reply], order: order)
        await drain(controller)

        let list = try XCTUnwrap(controller.scrollView as? UICollectionView)
        let path = IndexPath(item: 1, section: 0)
        let cell = try XCTUnwrap(list.cellForItem(at: path))
        let body = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
        var viewport = CGRect.zero
        var visible = NSRange()
        func layoutCode() {
            cell.layoutIfNeeded()
            (viewport, visible) = self.viewport(of: body, in: list)
        }
        func visibleCode() -> String {
            XCTAssertTrue(list.cellForItem(at: path) === cell)
            XCTAssertFalse(body.isHidden)
            XCTAssertGreaterThan(visible.length, 0)
            return body.textStorage.mutableString.substring(with: visible)
        }
        var lastLine = ""
        func advance(_ step: Int) {
            let id = 120 + step / 2
            let chunk = step.isMultiple(of: 2)
                ? "\n    reports.append(Report(id: \(id),"
                : " title: \"Report \(id)\", path: \"Sources/Reports/File\(id).swift\"))"
            answer += chunk
            lastLine = step.isMultiple(of: 2) ? String(chunk.dropFirst()) : lastLine + chunk
            reply = TimelineItem(id: "reply", kind: .assistant, text: answer, isStreaming: true)
        }
        func checkBottom() {
            XCTAssertEqual(list.contentOffset.y + list.bounds.height,
                           list.contentSize.height + list.adjustedContentInset.bottom, accuracy: 1)
            XCTAssertTrue(visibleCode().contains(lastLine))
            guard body.textStorage.length > 0 else { return }
            let last = body.layoutManager.glyphIndexForCharacter(at: body.textStorage.length - 1)
            let line = body.layoutManager.lineFragmentUsedRect(forGlyphAt: last, effectiveRange: nil)
            XCTAssertGreaterThan(line.height, 0)
            XCTAssertLessThanOrEqual(line.maxY, viewport.maxY + 1)
            XCTAssertGreaterThanOrEqual(line.minY, viewport.minY - 1)
        }

        await sample("stream visible Swift fence", count: 60, controller: controller, prepare: advance) { _ in
            controller.display([prompt, reply], order: order)
        } layout: {
            layoutCode()
        } check: {
            checkBottom()
        }

        controller.scrollViewWillBeginDragging(list)
        let distance = floor(list.contentOffset.y * 0.65 / 80)
        var target = list.contentOffset.y
        var previous = visible.location
        await sample("scroll streaming Swift fence", count: 80, controller: controller, prepare: { step in
            if step.isMultiple(of: 4) { advance(60 + step / 4) }
        }) { step in
            target -= distance
            list.contentOffset.y = target
            if step.isMultiple(of: 4) { controller.display([prompt, reply], order: order) }
        } layout: {
            layoutCode()
        } check: {
            XCTAssertEqual(list.contentOffset.y, target, accuracy: 1)
            XCTAssertLessThan(visible.location, previous)
            XCTAssertTrue(visibleCode().contains("Report"))
            previous = visible.location
        }

        controller.scrollToBottom(animated: false)
        await drain(controller)
        layoutCode()
        checkBottom()
        answer += "\n    return reports\n}\n```"
        lastLine = "return reports\n}"
        reply = TimelineItem(id: "reply", kind: .assistant, text: answer)
        controller.display([prompt, reply], order: order)
        await drain(controller)
        layoutCode()
        checkBottom()
    }

    @MainActor
    private func viewport(of body: UITextView, in list: UICollectionView) -> (CGRect, NSRange) {
        body.layoutIfNeeded()
        let rect = list.bounds.inset(by: list.adjustedContentInset)
        let viewport = body.convert(rect, from: list).intersection(body.bounds)
            .offsetBy(dx: -body.textContainerInset.left, dy: -body.textContainerInset.top)
        guard !viewport.isEmpty else { return (viewport, NSRange()) }
        let glyphs = body.layoutManager.glyphRange(forBoundingRect: viewport, in: body.textContainer)
        return (viewport, body.layoutManager.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil))
    }

    @MainActor
    private func drain(_ controller: TimelineViewController) async {
        controller.view.layoutIfNeeded()
        controller.scrollView.layoutIfNeeded()
        while let work = controller.rendering {
            await work.value
            controller.view.layoutIfNeeded()
            controller.scrollView.layoutIfNeeded()
        }
    }

    // Elapsed time includes the wait for background measurements. Neither
    // clock measures which frames the compositor presented.
    @MainActor
    private func sample(_ name: String, count: Int, controller: TimelineViewController,
                        prepare: (Int) -> Void = { _ in },
                        update: (Int) -> Void, layout: () -> Void = {}, check: () -> Void) async {
        var costs: [Double] = []
        var elapsed: [Double] = []
        for step in 0..<count {
            prepare(step)
            let wall = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            update(step)
            await drain(controller)
            layout()
            let end = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            elapsed.append(Double(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) - wall) / 1_000_000)
            costs.append(Double(end - start) / 1_000_000)
            check()
        }
        func percentiles(_ samples: [Double]) -> String {
            let values = samples.sorted()
            return String(format: "ms p50 %.3f p95 %.3f max %.3f",
                          values[count / 2 - 1], values[count * 95 / 100 - 1], values[count - 1])
        }
        let summary = "Timeline \(name) (\(count) steps) main CPU \(percentiles(costs)), elapsed \(percentiles(elapsed))"
        print(summary)
        let result = XCTAttachment(string: summary)
        result.name = name
        result.lifetime = .keepAlways
        add(result)
    }

    private static func history(turns: Int) -> [TimelineItem] {
        (0..<turns).flatMap { turn -> [TimelineItem] in
            let id = String(turn)
            let code = turn.isMultiple(of: 3) ? "\n\n```swift\nlet value = items[\(turn)]\n```" : ""
            return [
                TimelineItem(id: "u\(id)", kind: .user, text: "Can you check the changes in File\(id).swift?"),
                TimelineItem(id: "r\(id)", kind: .reasoning, text: "Checking callers.", runId: id),
                TimelineItem(id: "t\(id)", kind: .tool, title: "Read File\(id).swift", text: "Done", runId: id),
                TimelineItem(id: "a\(id)", kind: .assistant,
                             text: "**Review \(id)**\n\nI checked the callers of `value`. The new branch handles an empty list and keeps the previous selection. [Details](https://example.org/\(id))\(code)",
                             createdAt: Date(timeIntervalSince1970: 1_790_000_000), runId: id)
            ]
        }
    }
}
