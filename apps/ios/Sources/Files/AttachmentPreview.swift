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

    @MainActor static func thumbnail(_ attachment: JSON, rpc: RPCClient, environment: SavedEnvironment) async
        -> UIImage?
    {
        guard !Task.isCancelled, let resource = resource(attachment) else { return nil }
        return await cachedThumbnail(resource, rpc: rpc, environment: environment)
    }

    @MainActor static func workspaceThumbnail(_ url: URL, files: WorkspaceFiles) async -> UIImage? {
        guard !Task.isCancelled, url.scheme == "t3-file", url.host?.isEmpty != false else { return nil }
        let path = WorkspaceLink(url).path
        let root = files.cwd.hasSuffix("/") ? files.cwd : files.cwd + "/"
        let relative = path.hasPrefix(root) ? String(path.dropFirst(root.count)) : path
        guard !WorkspaceFiles.isAbsolute(relative), !relative.split(separator: "/").contains("..") else { return nil }
        return await cachedThumbnail(files.resource(path: relative), rpc: files.rpc, environment: files.environment)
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

    @MainActor private static func cachedThumbnail(_ resource: JSON, rpc: RPCClient, environment: SavedEnvironment)
        async -> UIImage?
    {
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
        guard let file = try? await download(resource, name: "image", mime: nil, rpc: rpc, environment: environment),
            let image = try? await AttachmentImageDecoder.shared.thumbnail(file)
        else { return nil }
        cache.setObject(image, forKey: key, cost: Int(image.size.width * image.size.height) * 4)
        return image
    }

    @MainActor static func present(
        _ attachment: JSON, siblings: [JSON] = [], rpc: RPCClient, environment: SavedEnvironment,
        from source: UIViewController
    ) {
        guard let item = Item(attachment) else {
            let message = UIAlertController(
                title: String(localized: "This attachment is unavailable"), message: nil, preferredStyle: .alert)
            message.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
            source.present(message, animated: true)
            return
        }
        if let gallery = item.gallery(siblings: siblings) {
            let viewer = ImageGalleryController(
                items: gallery.items, index: gallery.index, rpc: rpc, environment: environment)
            let navigation = UINavigationController(rootViewController: viewer)
            navigation.modalPresentationStyle = .fullScreen
            (source.presentedViewController ?? source).present(navigation, animated: true)
        } else {
            show(item.resource, name: item.name, mime: item.mime, rpc: rpc, environment: environment, from: source)
        }
    }

    @MainActor static func presentWorkspaceFile(_ path: String, files: WorkspaceFiles, from source: UIViewController) {
        show(
            files.resource(path: path), name: (path as NSString).lastPathComponent, mime: nil,
            rpc: files.rpc, environment: files.environment, from: source)
    }

    @MainActor private static func show(
        _ resource: JSON, name: String, mime: String?, rpc: RPCClient,
        environment: SavedEnvironment, from source: UIViewController
    ) {
        let viewer = AssetViewer(name: name) {
            try await download(resource, name: name, mime: mime, rpc: rpc, environment: environment)
        }
        let navigation = UINavigationController(rootViewController: viewer)
        navigation.modalPresentationStyle = .pageSheet
        (source.presentedViewController ?? source).present(navigation, animated: true)
    }

    static func download(
        _ resource: JSON, name: String, mime: String?, rpc: RPCClient,
        environment: SavedEnvironment
    ) async throws -> LocalAsset {
        let asset = try await rpc.call("assets.createUrl", ["resource": resource])
        try Task.checkCancellation()
        guard let path = asset["relativeUrl"].string, path.hasPrefix("/api/assets/"),
            let url = URL(string: path, relativeTo: environment.baseURL)?.absoluteURL
        else {
            throw URLError(.badURL)
        }
        return try await LocalAsset.download(url, name: name, mime: mime)
    }
}

// A signed URL expires. Give Quick Look and the share sheet a private local copy for their entire lifetime.
final class LocalAsset: Sendable {
    let url: URL
    private let directory: URL
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    }()

    private init(directory: URL, filename: String) {
        self.directory = directory
        self.url = directory.appendingPathComponent(filename, isDirectory: false)
    }

    deinit { try? FileManager.default.removeItem(at: directory) }

    @MainActor func share(from source: UIViewController, anchor: UIBarButtonItem?) {
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceItem = anchor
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
        let (temporary, response) = try await session.download(from: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        try Task.checkCancellation()
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        let copy = LocalAsset(directory: directory, filename: filename(name, mime: mime ?? response.mimeType))
        try FileManager.default.moveItem(at: temporary, to: copy.url)
        return copy
    }
}

private final class AssetViewer: UIViewController, QLPreviewControllerDataSource {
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
                let type = UTType(filenameExtension: file.url.pathExtension)
                if type?.conforms(to: .audiovisualContent) == true {
                    let player = AVPlayerViewController()
                    player.player = AVPlayer(url: file.url)
                    embed(player)
                } else if QLPreviewController.canPreview(file.url as NSURL) {
                    let preview = QLPreviewController()
                    preview.dataSource = self
                    embed(preview)
                } else {
                    let contents = await Task.detached { () -> String? in
                        guard let size = try? file.url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                            size <= 8 * 1024 * 1024,
                            let string = try? String(contentsOf: file.url, encoding: .utf8), !string.contains("\0")
                        else { return nil }
                        return string
                    }.value
                    if let contents {
                        let text = PlainReadingTextView(.code)
                        text.isEditable = false
                        text.isFindInteractionEnabled = true
                        text.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
                        text.backgroundColor = .black
                        text.text = contents
                        text.frame = view.bounds
                        text.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                        view.addSubview(text)
                    } else {
                        var state = UIContentUnavailableConfiguration.empty()
                        state.text = String(localized: "No preview available")
                        state.image = UIImage(systemName: "doc")
                        state.button.title = String(localized: "Open or Share")
                        state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.share() }
                        contentUnavailableConfiguration = state
                    }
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
