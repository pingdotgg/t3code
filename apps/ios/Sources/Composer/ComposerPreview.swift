import QuickLook

// Draft files have no extension and can disappear when a send is confirmed.
final class ComposerPreview: NSObject, Sendable {
    private let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    let urls: [URL]
    let index: Int

    init(file: ComposerAttachment, attachments: [ComposerAttachment]) throws {
        let files = file.isImage ? attachments.filter(\.isImage) : [file]
        let root = directory
        guard let selected = files.firstIndex(of: file) else { throw CocoaError(.fileNoSuchFile) }
        index = selected
        do {
            urls = try files.map { item in
                let folder = root.appending(path: item.id.uuidString)
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                let url = folder.appending(path: LocalAsset.filename(item.name, mime: item.mimeType))
                try FileManager.default.copyItem(at: item.fileURL, to: url)
                return url
            }
        } catch {
            try? FileManager.default.removeItem(at: root)
            throw error
        }
    }

    deinit { try? FileManager.default.removeItem(at: directory) }
}

extension ComposerPreview: QLPreviewControllerDataSource {
    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { urls.count }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
        urls[index] as NSURL
    }
}

extension ComposerViewController: QLPreviewControllerDelegate {
    func presentPreview(_ preview: ComposerPreview) {
        let url = preview.urls[preview.index]
        if QLPreviewController.canPreview(url as NSURL) {
            draftPreview = preview
            let viewer = QLPreviewController()
            viewer.dataSource = preview
            viewer.delegate = self
            viewer.currentPreviewItemIndex = preview.index
            present(viewer, animated: true)
        } else {
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = view
            sheet.completionWithItemsHandler = { _, _, _, _ in withExtendedLifetime(preview) {} }
            present(sheet, animated: true)
        }
    }

    func previewControllerDidDismiss(_ controller: QLPreviewController) {
        draftPreview = nil
    }
}
