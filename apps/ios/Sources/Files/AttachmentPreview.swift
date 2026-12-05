import AVKit
import QuickLook
import UniformTypeIdentifiers

enum AttachmentPreview {
    @MainActor private static let caches = NSMapTable<RPCClient, NSCache<NSData, UIImage>>(
        keyOptions: [.weakMemory, .objectPointerPersonality], valueOptions: .strongMemory
    )

    private static func resource(_ attachment: JSON) -> JSON? {
        if attachment["resource"]["_tag"].string == "tool-output-image" { return attachment["resource"] }
        if attachment["_tag"].string == "tool-output-image" { return attachment }
        guard let id = attachment["id"].string ?? attachment["attachmentId"].string, !id.isEmpty else { return nil }
        return ["_tag": "attachment", "attachmentId": .string(id)]
    }

    struct Item: Sendable {
        let resource: JSON
        let name: String
        let mime: String?
        let isImage: Bool

        init?(_ attachment: JSON) {
            guard let resource = AttachmentPreview.resource(attachment) else { return nil }
            self.resource = resource
            name = attachment["name"].string ?? attachment["fileName"].string ?? String(localized: "Attachment")
            mime = attachment["mimeType"].string?.components(separatedBy: ";").first?
                .trimmingCharacters(in: .whitespaces).lowercased()
            let type: UTType?
            switch mime {
            case nil, "", "application/octet-stream", "binary/octet-stream", "application/unknown":
                type = UTType(filenameExtension: (name as NSString).pathExtension)
            default:
                type = mime.flatMap { UTType(mimeType: $0) }
            }
            // Keep vector files in Quick Look. ImageIO can return an empty bitmap for SVG.
            isImage = type != .svg && (type?.conforms(to: .image) == true
                || attachment["type"].string == "image" || resource["_tag"].string == "tool-output-image")
        }

        func gallery(siblings: [JSON]) -> (items: [Item], index: Int)? {
            guard isImage else { return nil }
            var seen = Set<JSON>()
            var items = siblings.compactMap(Item.init).filter { $0.isImage && seen.insert($0.resource).inserted }
            if let index = items.firstIndex(where: { $0.resource == resource }) {
                return (items, index)
            }
            items.insert(self, at: 0)
            return (items, 0)
        }
    }

    @MainActor static func thumbnail(_ attachment: JSON, rpc: RPCClient) async -> UIImage? {
        guard !Task.isCancelled, let resource = resource(attachment) else { return nil }
        return await cachedThumbnail(resource, rpc: rpc)
    }

    @MainActor static func workspaceThumbnail(_ url: URL, files: WorkspaceFiles) async -> UIImage? {
        guard !Task.isCancelled, url.scheme == "t3-file", url.host?.isEmpty != false else { return nil }
        let path = WorkspaceLink(url).path
        let root = files.cwd.hasSuffix("/") ? files.cwd : files.cwd + "/"
        let relative = path.hasPrefix(root) ? String(path.dropFirst(root.count)) : path
        guard !WorkspaceFiles.isAbsolute(relative), !relative.split(separator: "/").contains("..") else { return nil }
        return await cachedThumbnail(files.resource(path: relative), rpc: files.rpc)
    }

    private static func cacheKey(_ resource: JSON) -> NSData? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return try? encoder.encode(resource) as NSData
    }

    @MainActor static func placeholder(_ resource: JSON, rpc: RPCClient) -> UIImage? {
        guard let key = cacheKey(resource) else { return nil }
        return caches.object(forKey: rpc)?.object(forKey: key)
    }

    @MainActor private static func cachedThumbnail(_ resource: JSON, rpc: RPCClient) async -> UIImage? {
        guard let key = cacheKey(resource) else { return nil }
        let cache: NSCache<NSData, UIImage>
        if let existing = caches.object(forKey: rpc) {
            cache = existing
        } else {
            cache = NSCache()
            cache.totalCostLimit = 24 * 1024 * 1024
            caches.setObject(cache, forKey: rpc)
        }
        if let image = cache.object(forKey: key) { return image }
        guard let file = try? await download(resource, name: "image", mime: nil, rpc: rpc),
            let image = try? await AttachmentImageDecoder.shared.thumbnail(file)
        else { return nil }
        cache.setObject(image, forKey: key, cost: Int(image.size.width * image.size.height) * 4)
        return image
    }

    @MainActor static func present(
        _ attachment: JSON, siblings: [JSON] = [], rpc: RPCClient, from source: UIViewController
    ) {
        guard let item = Item(attachment) else {
            let message = UIAlertController(
                title: String(localized: "This attachment is unavailable"), message: nil, preferredStyle: .alert)
            message.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
            source.present(message, animated: true)
            return
        }
        if let gallery = item.gallery(siblings: siblings) {
            let viewer = ImageGalleryController(items: gallery.items, index: gallery.index, rpc: rpc)
            let navigation = UINavigationController(rootViewController: viewer)
            navigation.modalPresentationStyle = .fullScreen
            (source.presentedViewController ?? source).present(navigation, animated: true)
        } else {
            show(item.resource, name: item.name, mime: item.mime, rpc: rpc, from: source)
        }
    }

    @MainActor static func presentWorkspaceFile(_ path: String, files: WorkspaceFiles, from source: UIViewController) {
        show(
            files.resource(path: path), name: (path as NSString).lastPathComponent, mime: nil,
            rpc: files.rpc, from: source)
    }

    @MainActor private static func show(
        _ resource: JSON, name: String, mime: String?, rpc: RPCClient, from source: UIViewController
    ) {
        let viewer = AssetViewer(name: name) {
            try await download(resource, name: name, mime: mime, rpc: rpc)
        }
        let navigation = HorizontalNavigation(rootViewController: viewer)
        navigation.modalPresentationStyle = .pageSheet
        (source.presentedViewController ?? source).present(navigation, animated: true)
    }

    static func download(_ resource: JSON, name: String, mime: String?, rpc: RPCClient) async throws -> LocalAsset {
        let asset = try await rpc.callWithOrigin("assets.createUrl", ["resource": resource])
        try Task.checkCancellation()
        let url = try asset.signedURL(under: "/api/assets/")
        return try await LocalAsset.download(url, name: name, mime: mime)
    }
}

// A draft can disappear after Send and a signed URL can expire while the share sheet is open.
final class LocalAsset: Sendable {
    let url: URL
    private let directory: URL

    private init(filename: String) throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        self.url = directory.appendingPathComponent(filename, isDirectory: false)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    }

    deinit { try? FileManager.default.removeItem(at: directory) }

    var type: UTType? { UTType(filenameExtension: url.pathExtension) }

    var prefersText: Bool {
        guard let type else { return false }
        return type.conforms(to: .plainText) || type.conforms(to: .json) || type.conforms(to: .yaml)
    }

    static func copy(_ file: ComposerAttachment) throws -> LocalAsset {
        let copy = try LocalAsset(filename: filename(file.name, mime: file.mimeType))
        try FileManager.default.copyItem(at: file.fileURL, to: copy.url)
        return copy
    }

    @MainActor func share(from source: UIViewController, anchor: UIBarButtonItem?) {
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        if let anchor {
            sheet.popoverPresentationController?.sourceItem = anchor
        } else {
            sheet.popoverPresentationController?.sourceView = source.view
        }
        sheet.completionWithItemsHandler = { [self] _, _, _, _ in withExtendedLifetime(self) {} }
        source.present(sheet, animated: true)
    }

    static func filename(_ name: String, mime: String?) -> String {
        let candidate = (name.replacingOccurrences(of: "\\", with: "/") as NSString).lastPathComponent
        var result = candidate.replacingOccurrences(of: "\0", with: "")
        if result.isEmpty || result == "." || result == ".." || result == "/" { result = "Attachment" }
        if (result as NSString).pathExtension.isEmpty, let mime,
            let ext = UTType(mimeType: mime)?.preferredFilenameExtension
        {
            result += "." + ext
        }
        if result.utf8.count > 255 {
            let ext = (result as NSString).pathExtension
            result = ext.isEmpty || ext.utf8.count > 100 ? "Attachment" : "Attachment." + ext
        }
        return result
    }

    static func download(_ url: URL, name: String, mime: String?) async throws -> LocalAsset {
        let (temporary, response) = try await URLSession.signedAssets.download(from: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        try Task.checkCancellation()
        let copy = try LocalAsset(filename: filename(name, mime: mime ?? response.mimeType))
        try FileManager.default.moveItem(at: temporary, to: copy.url)
        return copy
    }

    @concurrent func readText() async -> String? {
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
            size <= 8 * 1024 * 1024,
            let data = try? Data(contentsOf: url)
        else { return nil }
        let utf16 = data.starts(with: [0xff, 0xfe]) || data.starts(with: [0xfe, 0xff])
        guard let string = String(data: data, encoding: utf16 ? .utf16 : .utf8), !string.contains("\0") else { return nil }
        return string
    }
}

final class AssetViewer: UIViewController, QLPreviewControllerDataSource {
    private let download: @Sendable () async throws -> LocalAsset
    private var asset: LocalAsset?
    private var request: Task<Void, Never>?

    init(name: String, download: @escaping @Sendable () async throws -> LocalAsset) {
        self.download = download
        super.init(nibName: nil, bundle: nil)
        title = name
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit { request?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .close,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        load()
    }

    private func load() {
        request?.cancel()
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        request = Task { [weak self, download] in
            do {
                let file = try await download()
                guard let self, !Task.isCancelled else { return }
                asset = file
                contentUnavailableConfiguration = nil
                navigationItem.rightBarButtonItem = UIBarButtonItem(
                    systemItem: .action,
                    primaryAction: UIAction { [weak self] _ in
                        self?.share()
                    })
                if file.type?.conforms(to: .audiovisualContent) == true {
                    let player = AVPlayerViewController()
                    player.player = AVPlayer(url: file.url)
                    embed(player)
                    return
                }
                // Quick Look compares the entire document for each accessible paragraph in a text file.
                let canPreview = !file.prefersText && QLPreviewController.canPreview(file.url as NSURL)
                if !canPreview, let contents = await file.readText() {
                    let reader = OutputReaderController()
                    embed(reader)
                    reader.text.text = contents
                    // On the cover, the sheet fits one toolbar above the keyboard.
                    reader.find.onVisibilityChange = { [weak self] visible in
                        self?.navigationController?.setNavigationBarHidden(visible, animated: false)
                    }
                    navigationItem.rightBarButtonItems?.append(reader.searchButton)
                } else if canPreview {
                    let preview = QLPreviewController()
                    preview.dataSource = self
                    embed(preview)
                } else {
                    var state = UIContentUnavailableConfiguration.empty()
                    state.text = String(localized: "No preview available")
                    state.image = UIImage(systemName: "doc")
                    state.button.title = String(localized: "Open or Share")
                    state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.share() }
                    contentUnavailableConfiguration = state
                }
            } catch {
                guard let self, !Task.isCancelled else { return }
                var state = UIContentUnavailableConfiguration.empty()
                state.text = String(localized: "Couldn’t load file")
                state.image = UIImage(systemName: "exclamationmark.triangle")
                state.secondaryText = error.localizedDescription
                state.button.title = String(localized: "Try Again")
                state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.load() }
                contentUnavailableConfiguration = state
            }
        }
    }

    private func embed(_ child: UIViewController) {
        addChild(child)
        child.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(child.view)
        NSLayoutConstraint.activate([
            child.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            child.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            child.view.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            child.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        child.didMove(toParent: self)
    }

    private func share() {
        asset?.share(from: self, anchor: navigationItem.rightBarButtonItem)
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { asset == nil ? 0 : 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
        asset!.url as NSURL
    }
}
