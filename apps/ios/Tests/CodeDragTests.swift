import UIKit
import XCTest
@testable import T3Code

@MainActor
final class CodeDragTests: XCTestCase {
    private final class Session: NSObject, UIDragSession {
        var localContext: Any?
        let items: [UIDragItem] = []
        let allowsMoveOperation = false
        let isRestrictedToDraggingApplication = false
        func location(in view: UIView) -> CGPoint { .zero }
        func hasItemsConforming(toTypeIdentifiers types: [String]) -> Bool { false }
        func canLoadObjects(ofClass type: NSItemProviderReading.Type) -> Bool { false }
    }

    func testHandleDragsCurrentSourceAndKeepsItAfterReuse() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let root = AppearanceObserver()
        window.rootViewController = root
        defer { window.isHidden = true }
        await root.waitForAppearance(in: self) { window.isHidden = false }
        let cell = UIView(frame: CGRect(x: 0, y: 0, width: 320, height: 240))
        root.view.addSubview(cell)
        let view = MarkdownTextView()
        view.frame = cell.bounds
        view.isEditable = false
        cell.addSubview(view)
        let id = UUID().uuidString
        view.attributedText = ChatMarkdown.render("~~~swift\nlet", streamingID: id, interactive: true)
        let header = try XCTUnwrap(MarkdownAccessory.collect(in: view.textStorage).first)
        let lines = [header: CGRect(x: 0, y: 0, width: 320, height: 44)]
        view.updateAccessories(lines)
        view.layoutAccessories(lines, in: cell)
        let button = try XCTUnwrap(cell.subviews.compactMap { $0 as? UIButton }.first)
        XCTAssertNotNil(button.menu)
        let handle = try XCTUnwrap(cell.subviews.first { $0.accessibilityLabel == String(localized: "Drag code") })
        XCTAssertTrue(cell.hitTest(CGPoint(x: 254, y: 22), with: nil) === handle)
        let drag = try XCTUnwrap(handle.interactions.compactMap { $0 as? UIDragInteraction }.first)
        let delegate = try XCTUnwrap(drag.delegate)
        XCTAssertTrue(drag.isEnabled)

        let source = "let cafe\u{301} = 1  \n\n// " + String(repeating: "wide", count: 24) + "\n"
            + String(repeating: "\tprint(cafe\u{301})\n", count: 100)
        view.attributedText = ChatMarkdown.render("~~~swift\n\(source)\n", streamingID: id, interactive: true)
        let selection = NSRange(location: header.index, length: 2)
        view.selectedRange = selection
        let session = Session()
        let items = delegate.dragInteraction(drag, itemsForBeginning: session)
        XCTAssertEqual(delegate.dragInteraction?(drag, sessionAllowsMoveOperation: session), false)
        XCTAssertEqual(view.selectedRange, selection)
        let item = try XCTUnwrap(items.first)
        let lift = try XCTUnwrap(delegate.dragInteraction?(drag, previewForLifting: item, session: session))
        let label = try XCTUnwrap(lift.view.subviews.compactMap { $0 as? UILabel }.first)
        let excerpt = try XCTUnwrap(label.text)
        XCTAssertTrue(excerpt.hasPrefix("let cafe\u{301} = 1"))
        XCTAssertLessThan(excerpt.count, source.count)
        XCTAssertGreaterThan(lift.size.width, handle.bounds.width)
        XCTAssertLessThanOrEqual(lift.size.width, 320)
        XCTAssertLessThanOrEqual(lift.size.height, 180)

        view.updateAccessories([:])
        view.attributedText = ChatMarkdown.render("~~~swift\nother\n~~~", interactive: true)
        XCTAssertTrue(delegate.dragInteraction(drag, itemsForBeginning: session).isEmpty)
        let preview = try XCTUnwrap(item.previewProvider?())
        XCTAssertEqual(preview.view.subviews.compactMap { $0 as? UILabel }.first?.text, excerpt)
        let loaded = expectation(description: "Load the original plain text after reuse")
        item.itemProvider.loadObject(ofClass: NSString.self) { value, error in
            XCTAssertNil(error)
            XCTAssertEqual((value as? String).map { Data($0.utf8) }, Data(source.utf8))
            loaded.fulfill()
        }
        await fulfillment(of: [loaded], timeout: 2)
    }
}
