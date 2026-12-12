import UIKit
import XCTest
@testable import T3Code

final class ChatCodeTests: XCTestCase {
    private let font = UIFont.monospacedSystemFont(ofSize: 15, weight: .regular)

    private func color(_ token: String, in text: NSAttributedString) throws -> UIColor {
        let range = try XCTUnwrap(text.string.range(of: token))
        let index = NSRange(range, in: text.string).location
        return try XCTUnwrap(text.attribute(.foregroundColor, at: index, effectiveRange: nil) as? UIColor)
    }

    func testKeywordsFollowLanguageAndCase() throws {
        let swift = ChatCode.highlight("let select = join + lEt", language: "Swift", font: font)
        let keyword = try color("let", in: swift)
        XCTAssertNotEqual(keyword, .appText)
        for name in ["select", "join", "lEt"] {
            XCTAssertEqual(try color(name, in: swift), .appText, name)
        }

        let sql = ChatCode.highlight("SeLeCt let FROM users", language: "sql", font: font)
        XCTAssertEqual(try color("SeLeCt", in: sql), keyword)
        XCTAssertEqual(try color("FROM", in: sql), keyword)
        XCTAssertEqual(try color("let", in: sql), .appText)

        let unknown = ChatCode.highlight("let select = 1", language: "unknown", font: font)
        XCTAssertEqual(try color("let", in: unknown), keyword)
        XCTAssertEqual(try color("select", in: unknown), .appText)
    }

    func testLabelsAndQuotedKeysStandApartFromValues() throws {
        let swift = ChatCode.highlight("fetch(from: 42)", language: "swift", font: font)
        let label = try color("from", in: swift)
        XCTAssertNotEqual(label, .appText)
        XCTAssertNotEqual(label, try color("42", in: swift))

        let json = ChatCode.highlight(#"{"count": 42, "name": "example"}"#, language: "json", font: font)
        XCTAssertEqual(try color("count", in: json), label)
        XCTAssertNotEqual(label, try color("42", in: json))
        XCTAssertNotEqual(label, try color("example", in: json))
    }
}
