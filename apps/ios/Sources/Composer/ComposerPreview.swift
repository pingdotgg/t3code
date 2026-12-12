import QuickLook

// Draft files have no extension and can disappear when a send is confirmed.
final class ComposerPreview: NSObject, Sendable {
    let files: [LocalAsset]
    let index: Int
    @MainActor var machine: String?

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
        files[index].previewItem(machine: machine)
    }
}

extension ComposerViewController: QLPreviewControllerDelegate {
    func presentPreview(_ preview: ComposerPreview, source: ComposerAttachment) {
        let file = preview.files[preview.index]
        let chat = parent as? ChatController
        let machine = chat?.machineName ?? destination?.label
        if file.prefersText || file.type == .zip || AttachmentPreview.isMovie(file.url.pathExtension) {
            let viewer = AssetViewer(name: file.url.lastPathComponent, mime: source.mimeType) { file }
            viewer.open(from: chat ?? self, machine: machine, archive: file.type == .zip ? source : nil)
        } else if QLPreviewController.canPreview(file.url as NSURL) {
            preview.machine = machine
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
