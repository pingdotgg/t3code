import UIKit

@MainActor
final class OutputActions: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private enum Decision {
        case allow, picked(Int), cancel
    }

    private weak var presenter: UIViewController?
    private weak var prompt: UIViewController?
    private var decision: CheckedContinuation<Decision, Never>?

    init(_ presenter: UIViewController) {
        self.presenter = presenter
    }

    func cancel() {
        prompt?.dismiss(animated: false)
        finish(.cancel)
    }

    private func finish(_ result: Decision) {
        let controller = prompt
        prompt = nil
        var pending = decision
        decision = nil
        func resume() {
            pending?.resume(returning: result)
            pending = nil
        }
        // The next action can present another sheet or announce the export.
        // UIKit can call completion even if it declines to queue the animation.
        if let controller, controller.isBeingDismissed,
           controller.transitionCoordinator?.animate(alongsideTransition: nil, completion: { _ in resume() }) == true {
            return
        }
        resume()
    }

    private func present(_ controller: UIViewController) async throws -> Decision {
        try Task.checkCancellation()
        guard let presenter, let view = presenter.viewIfLoaded, view.window != nil, presenter.presentedViewController == nil,
            !presenter.isBeingDismissed, decision == nil
        else { throw CancellationError() }
        // The cover editor can hide its chat without removing it from the window.
        var visible = view.bounds
        var ancestor: UIView? = view
        while let current = ancestor {
            guard !current.isHidden, current.alpha > 0 else { throw CancellationError() }
            if current.clipsToBounds { visible = visible.intersection(current.bounds) }
            guard !visible.isEmpty else { throw CancellationError() }
            ancestor = current.superview
            visible = current.convert(visible, to: ancestor)
        }
        let result: Decision = await withCheckedContinuation { continuation in
            decision = continuation
            prompt = controller
            presenter.present(controller, animated: true)
            controller.presentationController?.delegate = self
        }
        // The system holds both delegates weakly, including for one-off exports.
        withExtendedLifetime(self) {}
        try Task.checkCancellation()
        return result
    }

    func confirm(_ title: String, detail: String, action: String = String(localized: "Allow")) async throws {
        guard let presenter else { throw CancellationError() }
        let alert = presenter.paneAlert(title: title, message: detail)
        alert.addAction(
            UIAlertAction(title: String(localized: "Cancel"), style: alert.preferredStyle == .actionSheet ? .default : .cancel) { [weak self, weak alert] _ in
                if let alert, self?.prompt === alert { self?.finish(.cancel) }
            })
        alert.addAction(
            UIAlertAction(title: action, style: .default) { [weak self, weak alert] _ in
                if let alert, self?.prompt === alert { self?.finish(.allow) }
            })
        guard case .allow = try await present(alert) else { throw CancellationError() }
    }

    func open(_ url: URL) async throws {
        guard MCPApp.link(url.absoluteString) != nil else { throw URLError(.badURL) }
        try await confirm(
            String(localized: "Open this link outside T3 Code?"), detail: url.absoluteString,
            action: String(localized: "Open"))
        guard await UIApplication.shared.open(url) else { throw URLError(.unsupportedURL) }
    }

    func save(_ files: [(String, Data)], report: ((String) -> Void)? = nil) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let urls = try await Self.write(files, to: directory)
        let picker = UIDocumentPickerViewController(forExporting: urls, asCopy: true)
        (presenter?.navigationController as? ThreadTools)?.placeSheet(picker)
        if report != nil { picker.sheetPresentationController?.sourceView = presenter?.viewIfLoaded }
        picker.delegate = self
        switch try await present(picker) {
        case .picked(let count) where count > 0:
            report?(String(localized: "Files confirmed \(count) of \(files.count)"))
        case .cancel:
            report?(String(localized: "Export cancelled"))
            throw CancellationError()
        default:
            report?(String(localized: "Files did not confirm the export"))
            throw CancellationError()
        }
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
        if controller === prompt { finish(.picked(urls.count)) }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === prompt { finish(.cancel) }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        if presentationController.presentedViewController === prompt { finish(.cancel) }
    }
}
