import UIKit

@MainActor
final class OutputActions: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private weak var presenter: UIViewController?
    private weak var prompt: UIViewController?
    private var decision: CheckedContinuation<Bool, Never>?

    init(_ presenter: UIViewController) {
        self.presenter = presenter
    }

    func cancel() {
        prompt?.dismiss(animated: false)
        finish(false)
    }

    private func finish(_ allowed: Bool) {
        prompt = nil
        let pending = decision
        decision = nil
        pending?.resume(returning: allowed)
    }

    private func present(_ controller: UIViewController) async throws {
        try Task.checkCancellation()
        guard let presenter, presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil,
            !presenter.isBeingDismissed, decision == nil
        else { throw CancellationError() }
        let allowed = await withCheckedContinuation { continuation in
            decision = continuation
            prompt = controller
            presenter.present(controller, animated: true)
            controller.presentationController?.delegate = self
        }
        guard allowed else { throw CancellationError() }
        try Task.checkCancellation()
    }

    func confirm(_ title: String, detail: String, action: String = String(localized: "Allow")) async throws {
        let alert = UIAlertController(title: title, message: detail, preferredStyle: .alert)
        alert.addAction(
            UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self, weak alert] _ in
                if self?.prompt === alert { self?.finish(false) }
            })
        alert.addAction(
            UIAlertAction(title: action, style: .default) { [weak self, weak alert] _ in
                guard let self, let alert, prompt === alert else { return }
                // A file picker may need to present immediately after this decision.
                if let transition = alert.transitionCoordinator, alert.isBeingDismissed {
                    transition.animate(alongsideTransition: nil) { [weak self] _ in
                        if self?.prompt === alert { self?.finish(true) }
                    }
                } else {
                    finish(true)
                }
            })
        try await present(alert)
    }

    func open(_ url: URL) async throws {
        guard MCPApp.link(url.absoluteString) != nil else { throw URLError(.badURL) }
        try await confirm(
            String(localized: "Open this link outside T3 Code?"), detail: url.absoluteString,
            action: String(localized: "Open"))
        guard await UIApplication.shared.open(url) else { throw URLError(.unsupportedURL) }
    }

    func save(_ files: [(String, Data)]) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let urls = try await Self.write(files, to: directory)
        let picker = UIDocumentPickerViewController(forExporting: urls, asCopy: true)
        (presenter?.navigationController as? ThreadTools)?.placeSheet(picker)
        picker.delegate = self
        try await present(picker)
    }

    @concurrent private static func write(_ files: [(String, Data)], to directory: URL) async throws -> [URL] {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        return try files.map { name, data in
            try Task.checkCancellation()
            let url = directory.appendingPathComponent(LocalAsset.filename(name, mime: nil))
            try data.write(to: url, options: [.withoutOverwriting, .completeFileProtection])
            return url
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if controller === prompt { finish(!urls.isEmpty) }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === prompt { finish(false) }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        if presentationController.presentedViewController === prompt { finish(false) }
    }
}
