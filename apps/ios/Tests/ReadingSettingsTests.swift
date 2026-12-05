import UIKit
import XCTest
@testable import T3Code

final class ReadingSettingsTests: XCTestCase {
    @MainActor
    func testCustomSizesSurviveTextChangesAndCanFollowTextAgain() throws {
        let name = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }

        XCTAssertEqual(ReadingPreferences(defaults: defaults).terminalSize, 13)
        defaults.set(21, forKey: "terminal.fontSize")
        ReadingPreferences.update(in: defaults) {
            $0.sizes.text = 20
            $0.sizes.code = 12
        }
        let custom = ReadingPreferences(defaults: defaults)
        XCTAssertEqual(custom.terminalSize, 21)
        XCTAssertEqual(custom.sizes.code, 12)

        ReadingPreferences.update(in: defaults) {
            $0.sizes.code = nil
            $0.terminal = nil
        }
        let automatic = ReadingPreferences(defaults: defaults)
        XCTAssertEqual(automatic.terminalSize, 15.5)
        XCTAssertNil(automatic.sizes.code)
        ReadingPreferences.update(in: defaults) { $0.terminal = 12.5 }
        XCTAssertEqual(ReadingPreferences(defaults: defaults).terminalSize, 12.5)
    }

    func testReadingSizesKeepNativeDefaultsAndScaleCustomTextAndCodeWithDynamicType() {
        let traits = UITraitCollection(preferredContentSizeCategory: .large)
        let original = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traits)
        let sizes = ReadingSizes()
        XCTAssertEqual(sizes.bodyFont(for: .large), original)
        XCTAssertEqual(sizes.markdownCodeFont(for: .large, body: original).pointSize, original.pointSize * 0.88, accuracy: 0.01)

        let custom = ReadingSizes(text: 20, code: 12)
        let normal = TimelineMetrics(width: 390, category: .large, sizes: custom)
        let accessible = TimelineMetrics(width: 390, category: .accessibilityLarge, sizes: custom)
        XCTAssertEqual(normal.bodyFont.pointSize, 20)
        XCTAssertGreaterThan(accessible.line, normal.line)
        XCTAssertGreaterThan(accessible.actionHeight, normal.actionHeight)
        XCTAssertGreaterThan(custom.codeFont(for: .accessibilityLarge).pointSize, 12)
    }

    func testSizeChangesInvalidateSettledMessagesAndStreamingPrefixes() throws {
        let id = UUID().uuidString
        let source = "Intro with `inline` code.\n\n~~~swift\n" + String(repeating: "let value = 42\n", count: 100)
        let item = TimelineItem(id: id, kind: .assistant, text: source, isStreaming: true)
        var previous: TimelineText?
        for sizes in [ReadingSizes(), ReadingSizes(text: 21), ReadingSizes(text: 21, code: 10)] {
            let metrics = TimelineMetrics(width: 390, category: .large, sizes: sizes)
            let live = TimelineText(item: item, metrics: metrics, previous: previous)
            let settled = ChatMarkdown.render(source, width: metrics.width, interactive: true, sizes: sizes)
            XCTAssertEqual(live.string, settled)
            if let previous { XCTAssertNil(live.unchangedLength(since: previous)) }
            XCTAssertEqual(live.size, TimelineText(item: item, metrics: metrics).size)
            let code = sizes.code ?? sizes.text * 0.88
            for (word, size) in [("Intro", sizes.text), ("inline", code), ("let value", code)] {
                let index = (settled.string as NSString).range(of: word).location
                guard index != NSNotFound else { return XCTFail("Missing \(word)") }
                let actual = try XCTUnwrap(settled.attribute(.font, at: index, effectiveRange: nil) as? UIFont)
                XCTAssertEqual(actual.pointSize, size, accuracy: 0.01)
            }
            if let previous { XCTAssertNotEqual(previous.size.height, live.size.height) }
            previous = live
        }
    }

    @MainActor
    func testResizingAnOpenTerminalKeepsItsOutputAndReportsTheNewGrid() throws {
        let surface = TerminalSurface(frame: CGRect(x: 0, y: 0, width: 390, height: 300))
        surface.fontSize = 10
        surface.layoutIfNeeded()
        XCTAssertTrue(surface.reset(history: "ready"))
        let original = try XCTUnwrap(surface.grid)
        var resized: TerminalGrid?
        surface.onResize = { resized = $0 }
        surface.fontSize = 18
        let grid = try XCTUnwrap(resized)
        XCTAssertLessThan(grid.columns, original.columns)
        XCTAssertLessThan(grid.rows, original.rows)
        XCTAssertTrue(surface.accessibilityValue?.contains("ready") == true)
    }
}
