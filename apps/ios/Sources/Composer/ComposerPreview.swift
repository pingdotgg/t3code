import QuickLook

// Draft files have no extension and can disappear when a send is confirmed.
final class ComposerPreview: NSObject, Sendable {
    let files: [LocalAsset]
    let index: Int

    init(file: ComposerAttachment, attachments: [ComposerAttachment]) throws {
        let items = file.isImage ? attachments.filter(\.isImage) : [file]
        guard let selected = items.firstIndex(of: file) else { throw CocoaError(.fileNoSuchFile) }
        index = selected
        files = try items.map(LocalAsset.copy)
    }
}

extension ComposerPreview: QLPreviewControllerDataSource {
    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { files.count }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
        files[index].url as NSURL
    }
}

extension ComposerViewController: QLPreviewControllerDelegate {
    func presentPreview(_ preview: ComposerPreview) {
        let file = preview.files[preview.index]
        if file.prefersText {
            let viewer = AssetViewer(name: file.url.lastPathComponent) { file }
            let chat = parent as? ChatController
            viewer.open(from: chat ?? self, machine: destination ?? chat?.environment.name)
        } else if QLPreviewController.canPreview(file.url as NSURL) {
            draftPreview = preview
            let viewer = QLPreviewController()
            viewer.dataSource = preview
            viewer.delegate = self
            viewer.currentPreviewItemIndex = preview.index
            present(viewer, animated: true)
        } else {
            file.share(from: self, anchor: nil)
        }
    }

    func previewControllerDidDismiss(_ controller: QLPreviewController) {
        draftPreview = nil
    }
}
