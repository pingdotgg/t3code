import UIKit
import UniformTypeIdentifiers

@MainActor
final class BrowserTransfers: NSObject, UIDocumentPickerDelegate {
    private struct Chooser {
        let tab: String
        let id: String
        let multiple: Bool
        let accept: String
    }

    private struct Download {
        let tab: String
        let id: String
        let name: String
    }

    private weak var host: UIViewController?
    private let stream: BrowserStream
    private let environmentID: String
    private let threadID: String
    private var chooser: Chooser?
    private weak var prompt: UIAlertController?
    private weak var picker: UIDocumentPickerViewController?
    private var upload: Task<Void, Never>?
    private var downloads: [Download] = []

    init(host: UIViewController, stream: BrowserStream, environmentID: String, threadID: String) {
        self.host = host
        self.stream = stream
        self.environmentID = environmentID
        self.threadID = threadID
    }

    deinit { upload?.cancel() }

    func withdraw(id: String? = nil) {
        guard id == nil || id == chooser?.id else { return }
        chooser = nil
        upload?.cancel()
        upload = nil
        picker?.dismiss(animated: true)
        picker = nil
        prompt?.dismiss(animated: true)
        prompt = nil
    }

    func offerUpload(_ event: JSON, tab: String, page: String) {
        guard let id = event["id"].string, id != chooser?.id else { return }
        withdraw()
        chooser = Chooser(tab: tab, id: id, multiple: event["multiple"].bool == true, accept: event["accept"].string ?? "")
        guard let host, host.presentedViewController == nil else { return }
        let alert = UIAlertController(title: String(localized: "Choose files for this page?"),
                                      message: URL(string: page)?.host(), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in
            if self?.chooser?.id == id { self?.answer([]) }
        })
        alert.addAction(UIAlertAction(title: String(localized: "Choose files"), style: .default) { [weak self] _ in
            if self?.chooser?.id == id { self?.pick() }
        })
        prompt = alert
        host.present(alert, animated: true)
    }

    private func pick() {
        guard let chooser, upload == nil else { return }
        let types = chooser.accept.split(separator: ",").compactMap { raw -> UTType? in
            let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            switch value {
            case "image/*": return .image
            case "video/*": return .movie
            case "audio/*": return .audio
            default:
                if value.hasPrefix(".") { return UTType(filenameExtension: String(value.dropFirst())) }
                return UTType(mimeType: value)
            }
        }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: types.isEmpty ? [.data] : types)
        picker.allowsMultipleSelection = chooser.multiple
        picker.delegate = self
        self.picker = picker
        host?.present(picker, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if controller === picker { answer(urls) }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === picker { answer([]) }
    }

    private func answer(_ urls: [URL]) {
        guard let chooser, upload == nil else { return }
        picker = nil
        upload = Task { [weak self, stream, environmentID, threadID] in
            defer { if self?.chooser?.id == chooser.id { self?.upload = nil } }
            do {
                try await stream.upload(urls, environmentID: environmentID, threadID: threadID, tabID: chooser.tab, chooser: chooser.id)
                if self?.chooser?.id == chooser.id { self?.chooser = nil }
            } catch {
                guard !Task.isCancelled, let self, self.chooser?.id == chooser.id else { return }
                if case BrowserUpload.Failure.expired = error { self.chooser = nil }
                host?.reportFailure(error, retry: self.chooser == nil ? nil : { [weak self] in self?.pick() })
            }
        }
    }

    func offerDownload(_ event: JSON, tab: String) {
        guard let id = event["id"].string, let name = event["fileName"].string else { return }
        let item = Download(tab: tab, id: id, name: name)
        downloads.removeAll { $0.tab == tab && $0.id == id }
        downloads.insert(item, at: 0)
        downloads = Array(downloads.prefix(20))
        guard let host, host.presentedViewController == nil else { return }
        let alert = UIAlertController(title: String(localized: "Download ready"), message: name, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Not now"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Save or share"), style: .default) { [weak self] _ in self?.share(item) })
        host.present(alert, animated: true)
    }

    private func share(_ item: Download) {
        host?.performAction { [weak host, stream, environmentID, threadID] in
            let asset = try await stream.download(item.id, name: item.name, environmentID: environmentID,
                                                  threadID: threadID, tabID: item.tab)
            guard let host, host.viewIfLoaded?.window != nil else { return }
            let share = UIActivityViewController(activityItems: [asset.url], applicationActivities: nil)
            share.popoverPresentationController?.sourceItem = host.navigationItem.rightBarButtonItem
            share.completionWithItemsHandler = { [asset] _, _, _, _ in _ = asset }
            host.present(share, animated: true)
        }
    }

    func menu() -> [UIMenuElement] {
        var items: [UIMenuElement] = []
        if chooser != nil {
            items.append(UIAction(title: String(localized: "Choose files"), image: UIImage(systemName: "doc"),
                                  attributes: upload == nil ? [] : .disabled) { [weak self] _ in self?.pick() })
            items.append(UIAction(title: String(localized: "Cancel file selection"),
                                  attributes: upload == nil ? [] : .disabled) { [weak self] _ in self?.answer([]) })
        }
        if !downloads.isEmpty {
            items.append(UIMenu(title: String(localized: "Downloads"), image: UIImage(systemName: "arrow.down.circle"),
                                children: downloads.map { item in
                UIAction(title: item.name) { [weak self] _ in self?.share(item) }
            }))
        }
        return items
    }
}
