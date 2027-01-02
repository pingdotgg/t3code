import AppKit
import ScreenCaptureKit
import SwiftUI

private struct PermissionView: View {
    let thread: String
    let requestedControl: Bool
    let choose: (Bool) -> Void
    @State private var control = false
    @State private var needsAccess = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                Image(systemName: "macwindow.and.cursorarrow")
                    .font(.system(size: 30, weight: .medium))
                    .foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Share a window with T3 Code?").font(.headline)
                    Text(thread).foregroundStyle(.secondary).lineLimit(2).truncationMode(.tail)
                }
            }
            Text("Your AI provider receives screenshots of one window until the turn ends or you click Stop.")
                .fixedSize(horizontal: false, vertical: true)
            if requestedControl {
                Toggle(isOn: $control) {
                    Text("Allow clicks, scrolling and typing").fontWeight(.medium)
                    Text("Leave off to share a view only.").font(.callout).foregroundStyle(.secondary)
                }
                .toggleStyle(.switch)
                if needsAccess && control {
                    Text("Allow access in [Accessibility settings](x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility), then choose your window. You can also turn control off.")
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Divider()
            HStack {
                Button("Cancel") { ComputerUse.finish("The user declined to share a window.") }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button("Choose Window…") {
                    if control && !AXIsProcessTrusted() {
                        needsAccess = true
                        let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
                        _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
                        return
                    }
                    choose(control)
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(22)
        .frame(width: 400)
    }
}

private struct SharingView: View {
    let application: String
    let control: Bool

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: control ? "cursorarrow.click.2" : "eye")
                .foregroundStyle(Color.accentColor).font(.title3)
            VStack(alignment: .leading, spacing: 1) {
                Text(application).fontWeight(.semibold).lineLimit(1)
                Text(control ? "T3 Code can control this window" : "T3 Code can view this window")
                    .foregroundStyle(.secondary).font(.caption)
            }
            Spacer()
            Button("Stop", role: .destructive) { ComputerUse.finish("The user stopped sharing.") }
                .buttonStyle(.borderedProminent).tint(.red)
        }
        .padding(.horizontal, 14).padding(.vertical, 10).frame(width: 340)
    }
}

@main
@MainActor
final class ComputerUse: NSObject, SCContentSharingPickerObserver {
    private let picker = SCContentSharingPicker.shared
    private var panel: NSPanel?
    private var target: WindowInput?
    private var filter: SCContentFilter?
    private var application = ""
    private var control = false
    private var frame = CGRect.zero
    private var pixels = CGSize.zero
    private var timer: Timer?

    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let session = ComputerUse()
        // Keep reading while the picker is open. Losing the server must close
        // any outstanding prompt and revoke the share, even before its first frame.
        DispatchQueue.global().async {
            while let line = readLine() {
                guard let request = try? JSONDecoder().decode(Request.self, from: Data(line.utf8)) else {
                    exit(1)
                }
                Task { @MainActor in await session.receive(request) }
            }
            exit(0)
        }
        app.run()
    }

    private static func send(_ response: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: response) else { exit(1) }
        data.append(10)
        FileHandle.standardOutput.write(data)
    }

    static func finish(_ message: String) -> Never {
        send(["error": message])
        exit(0)
    }

    private func show<Content: View>(_ view: Content, floating: Bool) {
        let content = NSHostingView(rootView: view)
        let panel = NSPanel(
            contentRect: CGRect(origin: .zero, size: content.fittingSize),
            styleMask: floating ? [.nonactivatingPanel, .fullSizeContentView, .titled] : [.titled, .fullSizeContentView],
            backing: .buffered, defer: false
        )
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.contentView = content
        self.panel = panel
        if floating, let screen = NSScreen.main {
            let area = screen.visibleFrame
            panel.setFrameOrigin(NSPoint(x: area.midX - panel.frame.width / 2, y: area.minY + 16))
            panel.orderFrontRegardless()
        } else {
            panel.center()
            NSApp.activate(ignoringOtherApps: true)
            panel.makeKeyAndOrderFront(nil)
        }
    }

    private func resetTimeout() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 120, repeats: false) { _ in exit(0) }
    }

    private func receive(_ request: Request) async {
        resetTimeout()
        if request.action == "start" && panel == nil && filter == nil {
            show(PermissionView(thread: request.thread ?? "Computer use",
                                requestedControl: request.control == true) { [weak self] granted in
                guard let self else { return }
                self.control = granted
                self.panel?.orderOut(nil)
                var configuration = SCContentSharingPickerConfiguration()
                configuration.allowedPickerModes = [.singleWindow]
                configuration.allowsChangingSelectedContent = false
                configuration.excludedBundleIDs = NSWorkspace.shared.runningApplications.compactMap {
                    guard let id = $0.bundleIdentifier, id.hasPrefix("com.t3tools.t3code") else { return nil }
                    return id
                }
                self.picker.defaultConfiguration = configuration
                self.picker.add(self)
                self.picker.isActive = true
                self.picker.present(using: .window)
            }, floating: false)
            return
        }
        guard let target else { Self.finish("Choose a window first.") }
        if request.action != "screenshot" {
            guard control else {
                Self.send(["error": "The user allowed viewing only. Do not request more access."])
                return
            }
            do {
                try await target.perform(request, previousFrame: frame, pixels: pixels)
                try await Task.sleep(for: .milliseconds(180))
            } catch is UnreleasedKey {
                Self.finish("Sharing stopped. A key may still be pressed because the shared window lost focus. Ask the user to check the app.")
            } catch let error as Refusal {
                Self.send(["error": error.message])
                return
            } catch {
                Self.finish("Input stopped.")
            }
        }
        await snapshot()
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor in Self.finish("Window selection was cancelled.") }
    }

    nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Task { @MainActor in Self.finish("macOS could not open the window picker.") }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker,
                                          didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        Task { @MainActor in
            guard target == nil, filter.style == .window, filter.includedWindows.count == 1,
                  let window = filter.includedWindows.first, let owner = window.owningApplication,
                  !owner.bundleIdentifier.hasPrefix("com.t3tools.t3code"),
                  owner.processID != getpid() else {
                Self.finish("Select one app window outside T3 Code.")
            }
            self.filter = filter
            target = WindowInput(windowID: window.windowID, pid: owner.processID)
            application = owner.applicationName
            // The picker may return focus to the consent panel's process. Hand it
            // back only at selection time. A later switch away must pause input.
            if control {
                NSRunningApplication(processIdentifier: owner.processID)?.activate(options: [])
            }
            show(SharingView(application: application, control: control), floating: true)
            resetTimeout()
            await snapshot()
        }
    }

    private func snapshot() async {
        guard let target, let filter else { Self.finish("No window is shared.") }
        do {
            let bounds = try target.bounds(forInput: false)
            let scale = min(1, 1440 / max(bounds.width, bounds.height))
            let config = SCStreamConfiguration()
            config.width = max(1, Int(bounds.width * scale))
            config.height = max(1, Int(bounds.height * scale))
            config.showsCursor = false
            config.ignoreShadowsSingleWindow = true
            config.includeChildWindows = false
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            guard let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
            else { Self.finish("Could not encode the window screenshot.") }
            frame = bounds
            pixels = CGSize(width: image.width, height: image.height)
            Self.send(["app": application, "control": control, "screenshot": [
                "mimeType": "image/png", "width": image.width, "height": image.height,
                "data": data.base64EncodedString()
            ]])
        } catch let error as Refusal {
            Self.finish(error.message)
        } catch {
            Self.finish("macOS could not capture the shared window. Check window sharing permissions.")
        }
    }
}
