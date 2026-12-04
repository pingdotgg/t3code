import UIKit

extension WorkspaceController {
    func startTriage() {
        guard connected, !showingCache, canWrite, catalog?.supportsTriage == true, presentedViewController == nil else { return }
        cancelOpening()
        let progress = UIAlertController(title: String(localized: "Preparing triage on \(environment.name)…"),
                                         message: nil, preferredStyle: .alert)
        progress.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in
            self?.cancelOpening()
        })
        let device = UIDevice.current
        var client: JSON = [
            "label": "T3 Native", "surface": "mobile", "os": "iOS",
            "deviceType": device.userInterfaceIdiom == .pad ? "tablet" : "mobile",
            "deviceModel": .string(device.model),
            "osMajorVersion": .number(Double(ProcessInfo.processInfo.operatingSystemVersion.majorVersion)),
        ]
        if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String, !version.isEmpty {
            client["appVersion"] = .string(version)
        }
        present(progress, animated: true) { [weak self, weak progress] in
            guard let self, let progress else { return }
            opening = Task { [weak self, weak progress, rpc, data, client, weak origin = chat, id = chat?.threadID] in
                defer {
                    if Task.isCancelled, let progress, !progress.isBeingDismissed { progress.dismiss(animated: true) }
                }
                do {
                    let draft = try await ReviewTriage.prepare(client: client) { try await rpc.call($0, $1) }
                    let project = try await Project.scratch(draft.projectID, in: data.shell())
                    guard !Task.isCancelled, let self, let progress, presentedViewController === progress else { return }
                    opening = nil
                    progress.dismiss(animated: true) { [weak self] in
                        guard let self, viewIfLoaded?.window != nil, chat === origin, chat?.threadID == id else { return }
                        openReviewDraft(project: project, prompt: draft.prompt, checkout: ["type": "root"], origin: nil)
                    }
                } catch {
                    guard !Task.isCancelled, let self, let progress, presentedViewController === progress else { return }
                    opening = nil
                    progress.dismiss(animated: true) { [weak self] in self?.triageFailed(error) }
                }
            }
        }
    }

    private func triageFailed(_ error: Error) {
        guard viewIfLoaded?.window != nil else { return }
        let command = "npx t3 triage"
        let message = String(localized: "\(error.localizedDescription)\n\nRun \(command) in a terminal on \(environment.name).")
        let alert = UIAlertController(title: String(localized: "Could not start triage"), message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Copy command"), style: .default) { _ in
            UIPasteboard.general.string = command
        })
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .cancel))
        present(alert, animated: true)
    }
}
