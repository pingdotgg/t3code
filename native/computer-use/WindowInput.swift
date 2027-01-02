import AppKit
import Carbon.HIToolbox
import ScreenCaptureKit

struct Request: Decodable {
    let action: String
    let thread: String?
    let control: Bool?
    let x: Int?
    let y: Int?
    let delta: Int?
    let text: String?
    let key: String?
}

struct Refusal: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

// A key may still be down in the app. The helper must end this grant.
struct UnreleasedKey: Error {}

// The picker authorizes pixels. Input requires a separate grant, a live owner
// and the same focused window. Never fall back to system-wide input.
@MainActor
struct WindowInput {
    let windowID: CGWindowID
    let pid: pid_t

    // AX doesn't expose a public window ID attribute. Resolve the private bridge
    // at runtime so view-only sharing still works if the symbol disappears.
    private typealias WindowLookup = @convention(c) (
        AXUIElement, UnsafeMutablePointer<CGWindowID>
    ) -> AXError
    private static let windowLookup: WindowLookup? = {
        guard let services = CFBundleGetBundleWithIdentifier("com.apple.ApplicationServices" as CFString),
              let symbol = CFBundleGetFunctionPointerForName(services, "_AXUIElementGetWindow" as CFString)
        else { return nil }
        return unsafeBitCast(symbol, to: WindowLookup.self)
    }()

    private func requireInputFocus() throws {
        guard AXIsProcessTrusted(), !IsSecureEventInputEnabled() else {
            throw Refusal("Input is unavailable. Check Accessibility access or let the user handle secure input.")
        }
        guard let lookup = Self.windowLookup else {
            throw Refusal("Input is unavailable. This Mac cannot verify the focused window.")
        }
        // A floating panel can be key while the selected window is still first on layer zero.
        let app = AXUIElementCreateApplication(pid)
        var focused: CFTypeRef?
        var focusedID = kCGNullWindowID
        guard AXUIElementSetMessagingTimeout(app, 0.25) == .success,
              AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID(),
              lookup(focused as! AXUIElement, &focusedID) == .success,
              focusedID != kCGNullWindowID, focusedID == windowID,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            throw Refusal("Input paused. Ask the user to bring the shared window to the front.")
        }
    }

    func bounds(forInput: Bool) throws -> CGRect {
        let windows = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
        ) as? [[String: Any]] ?? []
        let owned = windows.filter {
            $0[kCGWindowOwnerPID as String] as? pid_t == pid &&
            $0[kCGWindowLayer as String] as? Int == 0 &&
            ($0[kCGWindowAlpha as String] as? Double ?? 0) > 0
        }
        guard let target = owned.first(where: { $0[kCGWindowNumber as String] as? CGWindowID == windowID }),
              let dictionary = target[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: dictionary),
              frame.width >= 1, frame.height >= 1 else {
            throw Refusal("The shared window is no longer visible.")
        }
        if forInput {
            guard owned.first?[kCGWindowNumber as String] as? CGWindowID == windowID else {
                throw Refusal("Input paused. Ask the user to bring the shared window to the front.")
            }
            try requireInputFocus()
        }
        return frame
    }

    static func point(_ request: Request, in frame: CGRect, pixels: CGSize) throws -> CGPoint {
        guard let x = request.x, let y = request.y,
              x >= 0, y >= 0, CGFloat(x) < pixels.width, CGFloat(y) < pixels.height else {
            throw Refusal("Choose a point inside the last screenshot.")
        }
        return CGPoint(
            x: frame.minX + (CGFloat(x) + 0.5) * frame.width / pixels.width,
            y: frame.minY + (CGFloat(y) + 0.5) * frame.height / pixels.height
        )
    }

    func perform(_ request: Request, previousFrame: CGRect, pixels: CGSize) async throws {
        let frame = try bounds(forInput: true)
        guard previousFrame == frame else {
            throw Refusal("Window moved or resized. Take a new screenshot before acting.")
        }
        switch request.action {
        case "click", "double_click", "scroll":
            let point = try Self.point(request, in: frame, pixels: pixels)
            guard NSWindow.windowNumber(at: NSEvent.mouseLocationFromQuartz(point),
                                        belowWindowWithWindowNumber: 0) == windowID else {
                throw Refusal("The point is covered. Ask the user to uncover the shared window.")
            }
            if request.action == "scroll" {
                guard let delta = request.delta, (-2000...2000).contains(delta), delta != 0,
                      let scroll = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1,
                                           wheel1: Int32(-delta), wheel2: 0, wheel3: 0) else {
                    throw Refusal("Scroll requires a nonzero delta from -2000 to 2000.")
                }
                scroll.location = point
                scroll.postToPid(pid)
                return
            }
            for count in 1...(request.action == "double_click" ? 2 : 1) {
                guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
                                         mouseCursorPosition: point, mouseButton: .left),
                      let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp,
                                       mouseCursorPosition: point, mouseButton: .left) else {
                    throw Refusal("Could not create a click.")
                }
                for event in [down, up] {
                    event.flags = []
                    event.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                    event.postToPid(pid)
                }
            }
        case "type":
            guard let text = request.text, !text.isEmpty, text.utf16.count <= 1000 else {
                throw Refusal("Type requires 1 to 1000 characters.")
            }
            // Use Unicode events, never the user's clipboard. Do not split a surrogate pair.
            var chunk = [UniChar]()
            for scalar in text.unicodeScalars {
                if chunk.count + scalar.utf16.count > 20 {
                    try await key(0, text: chunk)
                    chunk.removeAll(keepingCapacity: true)
                }
                chunk.append(contentsOf: scalar.utf16)
            }
            try await key(0, text: chunk)
        case "key":
            guard let name = request.key else { throw Refusal("Unsupported key.") }
            let shortcuts = ["cmd+a": "a", "cmd+l": "l", "cmd+z": "z"]
            if let letter = shortcuts[name] {
                try await shortcut(letter)
                return
            }
            let codes = ["enter": kVK_Return, "tab": kVK_Tab, "escape": kVK_Escape,
                         "backspace": kVK_Delete, "space": kVK_Space, "left": kVK_LeftArrow,
                         "right": kVK_RightArrow, "up": kVK_UpArrow, "down": kVK_DownArrow]
            guard let code = codes[name] else { throw Refusal("Unsupported key.") }
            try await key(CGKeyCode(code))
        default:
            throw Refusal("Unsupported action.")
        }
    }

    private func shortcut(_ letter: String) async throws {
        // Search the main typing block with Command held. The US A position
        // produces Command-Q on French AZERTY, and some layouts change under Command.
        for code in 0...CGKeyCode(kVK_ANSI_Grave) {
            if let probe = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
               probe.commandLetter == letter {
                try await key(code, command: letter)
                return
            }
        }
        throw Refusal("This shortcut is unavailable on the current keyboard layout.")
    }

    private func key(_ code: CGKeyCode, text: [UniChar] = [], command: String? = nil) async throws {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
            throw Refusal("Could not create a key event.")
        }
        down.flags = command == nil ? [] : .maskCommand
        up.flags = down.flags
        if !text.isEmpty {
            down.keyboardSetUnicodeString(stringLength: text.count, unicodeString: text)
        }
        try requireInputFocus()
        if let command, down.commandLetter != command {
            throw Refusal("The keyboard layout changed. Check the window before continuing.")
        }
        down.postToPid(pid)
        do {
            try requireInputFocus()
        } catch {
            // Key-down can open a panel. Retry only the release, only in the
            // original window, and never continue the interrupted text.
            try await Task.sleep(for: .milliseconds(180))
            guard (try? bounds(forInput: true)) != nil else { throw UnreleasedKey() }
            up.postToPid(pid)
            throw Refusal("Input interrupted. The key was released. Check the window before continuing.")
        }
        up.postToPid(pid)
    }
}

private extension CGEvent {
    var commandLetter: String? {
        NSEvent(cgEvent: self)?.characters(byApplyingModifiers: .command)
    }
}

private extension NSEvent {
    static func mouseLocationFromQuartz(_ point: CGPoint) -> CGPoint {
        CGPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
    }
}
