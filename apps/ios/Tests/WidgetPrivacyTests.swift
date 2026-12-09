import XCTest
@testable import T3Code

final class WidgetPrivacyTests: XCTestCase {
    func testOnlyVisibleWorkCanLeaveTheAppOrBecomeAWidgetLink() throws {
        let visible = ThreadSummary(id: "shared", projectId: "p", title: "Build maps", preview: "message body", isRunning: true)
        let hidden = ThreadSummary(id: "shared", projectId: "p", title: "Hidden", isRunning: true, raw: ["tags": ["private"]])
        let child = ThreadSummary(id: "child", projectId: "p", title: "Child", parentThreadId: hidden.id, needsAttention: true,
                                  raw: ["lineage": ["relationshipToParent": "subagent", "parentThreadId": "shared"]])
        let content = WidgetContents([
            .init(id: "host-1", name: "Studio", threads: [hidden, child], hiddenTags: ["private"]),
            .init(id: "host-2", name: "Laptop", threads: [visible])
        ], now: Date())
        XCTAssertEqual(content.agents.active, 1)
        XCTAssertEqual(content.agents.waiting, 0)
        let row = try XCTUnwrap(content.agents.rows.first)
        XCTAssertEqual(content.destinations, [row.id: ["host-2", visible.id]])
        let data = String(decoding: try JSONEncoder().encode(content.agents), as: UTF8.self)
        for detail in ["Hidden", "Child", "message body", "shared", "host-2"] { XCTAssertFalse(data.contains(detail)) }
    }
}
