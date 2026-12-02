import AppKit

final class TestWindow: NSObject, NSApplicationDelegate {
    private let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 360, height: 190),
        styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
    private let textField = NSTextField(string: "")
    private let result = NSTextField(labelWithString: "Clicks: 0")
    private var clicks = 0

    func applicationDidFinishLaunching(_ note: Notification) {
        window.title = "Y3 AppKit fixture"
        textField.placeholderString = "Disposable text"
        textField.setAccessibilityLabel("Disposable text")
        let button = NSButton(title: "Count a click", target: self, action: #selector(increment))
        let controls = NSStackView(views: [textField, button, result])
        controls.orientation = .vertical
        controls.alignment = .leading
        controls.spacing = 16
        controls.translatesAutoresizingMaskIntoConstraints = false
        window.contentView?.addSubview(controls)
        if let content = window.contentView {
            NSLayoutConstraint.activate([
                controls.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
                controls.topAnchor.constraint(equalTo: content.topAnchor, constant: 24),
                textField.widthAnchor.constraint(equalToConstant: 300),
            ])
        }
        if let visibleFrame = NSScreen.main?.visibleFrame {
            let margin: CGFloat = 24
            window.setFrameOrigin(NSPoint(
                x: max(visibleFrame.minX, visibleFrame.maxX - window.frame.width - margin),
                y: visibleFrame.minY + margin
            ))
        }
        window.orderFrontRegardless()
    }

    @objc private func increment() {
        clicks += 1
        result.stringValue = "Clicks: \(clicks)"
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
let fixture = TestWindow()
app.delegate = fixture
app.run()
