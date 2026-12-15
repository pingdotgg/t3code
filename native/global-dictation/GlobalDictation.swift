import AppKit
import ApplicationServices
import Carbon

private func emit(_ fields: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: fields) else { return }
    data.append(10)
    FileHandle.standardOutput.write(data)
}

private func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

private struct Target {
    let pid: pid_t
    let element: AXUIElement

    func stillFocused() -> Bool {
        guard let current = Target.current() else { return false }
        return current.pid == pid && CFEqual(current.element, element)
    }

    func insert(_ text: String, onUnchanged: @escaping () -> Void) -> Bool {
        guard !text.isEmpty, stillFocused() else { return false }
        let before = attribute(element, kAXValueAttribute) as? String
        let selection = attribute(element, kAXSelectedTextAttribute) as? String
        guard send(text) else { return false }
        if let before, selection != text {
            // Editors may acknowledge an edit before updating the accessibility tree.
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(500)) {
                if self.stillFocused(), let after = attribute(self.element, kAXValueAttribute) as? String, after == before {
                    onUnchanged()
                }
            }
        }
        return true
    }

    private func send(_ text: String) -> Bool {
        // These editors can report writable selected text without applying the edit.
        // Choose one insertion method up front to avoid duplicating a delayed write.
        switch NSRunningApplication(processIdentifier: pid)?.bundleIdentifier {
        case "com.anthropic.claudefordesktop", "com.microsoft.Outlook":
            return sendUnicode(text)
        default:
            return stillFocused() && AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFString) == .success
        }
    }

    private func sendUnicode(_ text: String) -> Bool {
        let source = CGEventSource(stateID: .privateState)
        for character in text {
            let units = Array(String(character).utf16)
            guard units.count <= 20, stillFocused(),
                  let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { return false }
            for event in [down, up] {
                event.flags = []
                event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                event.postToPid(pid)
            }
        }
        return true
    }

    static func current() -> Target? {
        guard !IsSecureEventInputEnabled(),
              let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
              pid != getppid(),
              let focused = attribute(AXUIElementCreateApplication(pid), kAXFocusedUIElementAttribute),
              CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
        let element = focused as! AXUIElement
        guard let role = attribute(element, kAXRoleAttribute) as? String,
              [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role) else { return nil }
        var subrole: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subrole)
        guard status == .success || status == .attributeUnsupported || status == .noValue,
              subrole as? String != kAXSecureTextFieldSubrole else { return nil }
        var writable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &writable) == .success,
              writable.boolValue else { return nil }
        return Target(pid: pid, element: element)
    }
}

@main
private final class Helper {
    var session: (id: String, target: Target)?
    var recording = false
    var held = false
    var lastStartedID: String?

    func changed(_ event: NSEvent) {
        guard event.keyCode == UInt16(kVK_RightOption) else { return }
        let down = event.modifierFlags.rawValue & UInt(NX_DEVICERALTKEYMASK) != 0
        guard down != held else { return }
        held = down
        if down {
            guard session == nil, let target = Target.current() else { return }
            let id = UUID().uuidString
            lastStartedID = id
            recording = true
            session = (id, target)
            emit(["type": "start", "id": id])
        } else if recording, let session {
            recording = false
            emit(["type": "stop", "id": session.id])
        }
    }

    func command(_ line: String) {
        guard let message = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: String],
              let session, message["id"] == session.id else { return }
        if message["type"] == "cancel" {
            recording = false
            self.session = nil
        } else if message["type"] == "insert", !recording, let text = message["text"] {
            self.session = nil
            let id = session.id
            let sent = session.target.insert(text) { [weak self] in
                guard self?.lastStartedID == id else { return }
                emit(["type": "error", "message": "The focused field did not change after dictation."])
            }
            if !sent {
                emit(["type": "error", "message": "Could not finish inserting the transcript into the original field."])
            }
        }
    }

    static func main() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        switch arguments {
        case [], ["--start"], ["--check-permissions"]:
            break
        default:
            emit(["type": "error", "message": "Expected --start or --check-permissions."])
            exit(64)
        }
        let accessibility = AXIsProcessTrusted()
        let inputMonitoring = CGPreflightListenEventAccess()
        emit(["type": "permissions", "accessibility": accessibility, "inputMonitoring": inputMonitoring])
        guard (arguments.isEmpty || arguments == ["--start"]), accessibility, inputMonitoring else { return }
        _ = NSApplication.shared
        let helper = Helper()
        guard let monitor = NSEvent.addGlobalMonitorForEvents(matching: .flagsChanged, handler: helper.changed) else {
            emit(["type": "error", "message": "macOS could not monitor modifier changes."])
            exit(1)
        }
        DispatchQueue.global().async {
            while let line = readLine() {
                DispatchQueue.main.sync { helper.command(line) }
            }
            exit(0)
        }
        withExtendedLifetime(monitor) { NSApp.run() }
    }
}
