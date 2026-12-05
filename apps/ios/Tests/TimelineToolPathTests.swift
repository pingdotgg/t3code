import XCTest
@testable import T3Code

final class TimelineToolPathTests: XCTestCase {
    func testOnlyTheActiveCheckoutIsRelativeInToolHeaders() throws {
        let root = "/private/tmp/feature branch"
        let path = "\(root)/Sources/MapCache.swift"
        let tool = try XCTUnwrap(TimelineItem(wire: [
            "id": "read", "type": "dynamic_tool", "toolName": "Read", "title": .string("Read \(path)"),
            "input": ["path": .string(path)], "status": "running"
        ]))
        let items = [TimelineItem(id: "first", kind: .tool, text: ""), tool]
        let row = TimelineRow(id: .item(tool.id), range: 1..<2, expanded: true)
        let group = TimelineRow(id: .group("first"), range: 0..<2, expanded: false)

        XCTAssertEqual(row.header(in: items, loading: false, cwd: root + "/")?.title, "Read Sources/MapCache.swift")
        XCTAssertEqual(group.header(in: items, loading: false, cwd: root)?.title, "Read Sources/MapCache.swift")
        XCTAssertEqual(row.header(in: items, loading: false, cwd: "/main")?.title, "Read \(path)")
        XCTAssertEqual(row.body(in: items)?.title, "Read \(path)")
        XCTAssertEqual(tool.raw["input"]["path"].string, path)
    }

    func testPathsMustBeInsideTheCheckoutOnTheHost() {
        let row = TimelineRow(id: .item("step"), range: 0..<1, expanded: false)
        func header(_ title: String, cwd: String = "/repo", kind: TimelineItem.Kind = .tool,
                    raw: JSON = ["type": "dynamic_tool"]) -> String? {
            let item = TimelineItem(id: "step", kind: kind, title: title, text: "", raw: raw)
            return row.header(in: [item], loading: false, cwd: cwd)?.title
        }

        for title in ["Read /repo-copy/a", "Read /outside/repo/a", "Read /repo/../a",
                      "Read /Repo/a", "Read https://example.com/repo/a", "Read src/a", "Searched /repo/token"] {
            XCTAssertEqual(header(title), title)
        }
        XCTAssertEqual(header("Read /repo/a", kind: .reasoning), "Read /repo/a")
        XCTAssertEqual(header("/repo/tool --help", raw: ["type": "command_execution"]), "/repo/tool --help")
        XCTAssertEqual(header("/repo/a", raw: ["type": "file_change", "fileName": "/repo/a"]), "a")
        XCTAssertEqual(header("Read /repo/Two Words.swift +2 more"), "Read Two Words.swift +2 more")
        XCTAssertEqual(header(#"Edit "d:/code/App\Sources\File.swift""#, cwd: #"D:\Code\App"#),
                       #"Edit "Sources\File.swift""#)
    }
}
