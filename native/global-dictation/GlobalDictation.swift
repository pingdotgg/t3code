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

    func changed(_ event: NSEvent) {
        guard event.keyCode == UInt16(kVK_RightOption) else { return }
        let down = event.modifierFlags.rawValue & UInt(NX_DEVICERALTKEYMASK) != 0
        guard down != held else { return }
        held = down
        if down {
            guard session == nil, let target = Target.current() else { return }
            let id = UUID().uuidString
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
        } else if message["type"] == "insert", let text = message["text"] {
            self.session = nil
            guard !held, let current = Target.current(), current.pid == session.target.pid,
                  CFEqual(current.element, session.target.element) else {
                emit(["type": "error", "message": "The original editable field is no longer available."])
                return
            }
            if AXUIElementSetAttributeValue(current.element, kAXSelectedTextAttribute as CFString, text as CFString) != .success {
                emit(["type": "error", "message": "The focused app could not insert the transcript using Accessibility."])
            }
        }
    }

    static func main() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        switch arguments {
        case [], ["--start"], ["--check-permissions"]:
            break
        case ["--request-permission", "accessibility"]:
            let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            _ = AXIsProcessTrustedWithOptions([promptKey: true] as CFDictionary)
        case ["--request-permission", "inputMonitoring"]:
            _ = CGRequestListenEventAccess()
        default:
            emit(["type": "error", "message": "Expected --start, --check-permissions or --request-permission accessibility|inputMonitoring."])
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
