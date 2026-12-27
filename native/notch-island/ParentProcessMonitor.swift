// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import Darwin
import Foundation

final class ParentProcessMonitor {
    private let originalParentProcessIdentifier = getppid()
    private var processSource: DispatchSourceProcess?

    func start(onParentExit: @escaping () -> Void = { exit(EXIT_SUCCESS) }) {
        guard originalParentProcessIdentifier > 1 else {
            exit(EXIT_SUCCESS)
        }

        // Use a kqueue process exit source instead of a polling timer so idle helpers wake zero times.
        let source = DispatchSource.makeProcessSource(
            identifier: originalParentProcessIdentifier,
            eventMask: .exit,
            queue: .main
        )
        source.setEventHandler { [weak self] in
            self?.stop()
            onParentExit()
        }
        processSource = source
        source.resume()

        if getppid() != originalParentProcessIdentifier ||
            (Darwin.kill(originalParentProcessIdentifier, 0) != 0 && errno == ESRCH) {
            stop()
            onParentExit()
        }
    }

    private func stop() {
        processSource?.cancel()
        processSource = nil
    }
}
