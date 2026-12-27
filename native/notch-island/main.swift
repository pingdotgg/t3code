// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import AppKit
import Foundation

final class NDJSONEmitter {
    func emit(_ message: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(0x0A)
        FileHandle.standardOutput.write(data)
    }

    func emitReady() {
        emit(["type": "ready"])
    }
}

let emitter = NDJSONEmitter()
_ = NSApplication.shared.setActivationPolicy(.accessory)

let (controller, commandListener, parentProcessMonitor): (
    NotchIslandController, NotchIslandCommandListener, ParentProcessMonitor
) = MainActor.assumeIsolated {
    let controller = NotchIslandController(emitter: emitter)
    controller.start()
    let commandListener = NotchIslandCommandListener(emitter: emitter, controller: controller)
    let parentProcessMonitor = ParentProcessMonitor()
    parentProcessMonitor.start()
    commandListener.start()
    return (controller, commandListener, parentProcessMonitor)
}

// NSApplication.run() dispatches the pointer events the island's
// buttons and hover need; a bare RunLoop never delivers them.
withExtendedLifetime((controller, commandListener, parentProcessMonitor)) {
    NSApplication.shared.run()
}
