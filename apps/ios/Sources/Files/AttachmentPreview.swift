import AVKit
import QuickLook
import UniformTypeIdentifiers

enum AttachmentPreview {
    static func isMovie(_ ext: String) -> Bool {
        switch ext.lowercased() {
        case "mp4", "mov", "m4v": true
        default: false
        }
    }

    static func isMovie(_ attachment: JSON) -> Bool {
        switch attachment["mimeType"].string?.split(separator: ";").first?.lowercased() {
        case "video/mp4", "video/quicktime", "video/x-m4v": true
        case nil, "application/octet-stream", "binary/octet-stream", "application/unknown":
            isMovie(((attachment["name"].string ?? attachment["fileName"].string ?? "") as NSString).pathExtension)
        default: false
        }
    }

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
        return await cachedThumbnail(resource, rpc: rpc, movie: isMovie(attachment))
    }

    @MainActor static func workspaceThumbnail(_ url: URL, files: WorkspaceFiles) async -> UIImage? {
        guard !Task.isCancelled, url.scheme == "t3-file", url.host?.isEmpty != false else { return nil }
        let path = WorkspaceLink(url).path
        let root = files.cwd.hasSuffix("/") ? files.cwd : files.cwd + "/"
        let relative = path.hasPrefix(root) ? String(path.dropFirst(root.count)) : path
        guard !WorkspaceFiles.isAbsolute(relative), !relative.split(separator: "/").contains("..") else { return nil }
        return await cachedThumbnail(files.resource(path: relative), rpc: files.rpc, movie: isMovie((relative as NSString).pathExtension))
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

    @MainActor private static func cachedThumbnail(_ resource: JSON, rpc: RPCClient, movie: Bool) async -> UIImage? {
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
        let image: UIImage
        do {
            let url = try await assetURL(resource, rpc: rpc)
            if movie {
                image = try await LocalAsset.poster(url)
            } else {
                let file = try await LocalAsset.download(url, name: "image", mime: nil)
                image = try await AttachmentImageDecoder.shared.thumbnail(file)
            }
        } catch { return nil }
        cache.setObject(image, forKey: key, cost: Int(image.size.width * image.size.height) * 4)
        return image
    }

    @MainActor static func present(
        _ attachment: JSON, siblings: [JSON] = [], rpc: RPCClient, machine: String, from source: UIViewController
    ) {
        guard let item = Item(attachment) else {
            let message = source.paneAlert(
                title: String(localized: "This attachment is unavailable"), message: nil)
            message.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
            source.present(message, animated: true)
            return
        }
        if let gallery = item.gallery(siblings: siblings) {
            let viewer = ImageGalleryController(items: gallery.items, index: gallery.index, rpc: rpc, machine: machine)
            let navigation = UINavigationController(rootViewController: viewer)
            navigation.modalPresentationStyle = .fullScreen
            (source.presentedViewController ?? source).present(navigation, animated: true)
        } else {
            show(item.resource, name: item.name, mime: item.mime, size: attachment["sizeBytes"].int,
                 rpc: rpc, machine: machine, from: source)
        }
    }

    @MainActor static func presentWorkspaceFile(_ path: String, files: WorkspaceFiles, from source: UIViewController) {
        let tools = source.navigationController as? ThreadTools
        show(
            files.resource(path: path), name: (path as NSString).lastPathComponent, mime: nil,
            rpc: files.rpc, machine: tools?.machineName(for: files.environment) ?? files.environment.name, from: source)
    }

    @MainActor private static func show(
        _ resource: JSON, name: String, mime: String?, size: Int? = nil,
        rpc: RPCClient, machine: String, from source: UIViewController
    ) {
        let zip = LocalAsset.isZIP(name, mime: mime)
        let viewer = AssetViewer(name: name, mime: mime) {
            if zip, let size, size > ArchiveEntry.limit { throw ArchiveEntry.Problem.tooLarge }
            return try await download(resource, name: name, mime: mime, rpc: rpc, checkSize: zip && (size ?? 0) <= 0)
        }
        if zip {
            viewer.downloadForSharing = { try await download(resource, name: name, mime: mime, rpc: rpc) }
        }
        viewer.open(from: source, machine: machine, rpc: rpc)
    }

    private static func assetURL(_ resource: JSON, rpc: RPCClient) async throws -> URL {
        let asset = try await rpc.callWithOrigin("assets.createUrl", ["resource": resource])
        try Task.checkCancellation()
        return try asset.signedURL(under: "/api/assets/")
    }

    static func download(_ resource: JSON, name: String, mime: String?, rpc: RPCClient,
                         checkSize: Bool = false) async throws -> LocalAsset {
        let url = try await assetURL(resource, rpc: rpc)
        if checkSize {
            // Workspace files have no size in the listing. Ask the same signed route before fetching the body.
            var request = URLRequest(url: url)
            request.httpMethod = "HEAD"
            request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
            let (_, response) = try await URLSession.signedAssets.data(for: request)
            try Task.checkCancellation()
            if let http = response as? HTTPURLResponse {
                let length = http.value(forHTTPHeaderField: "Content-Length").flatMap(Int64.init) ?? http.expectedContentLength
                if http.statusCode == 413 || (http.statusCode == 200 && length > ArchiveEntry.limit) {
                    throw ArchiveEntry.Problem.tooLarge
                }
            }
        }
        return try await LocalAsset.download(url, name: name, mime: mime)
    }
}

// A draft can disappear after Send and a signed URL can expire while the share sheet is open.
final class LocalAsset: Sendable {
    let url: URL
    let type: UTType?
    let tableFormat: TableFormat?
    private let directory: URL

    enum TableFormat {
        case csv, tsv

        init?(name: String, mime: String?) {
            let ext = (name as NSString).pathExtension.lowercased()
            switch mime?.components(separatedBy: ";").first?.trimmingCharacters(in: .whitespaces).lowercased() {
            case "text/csv": self = .csv
            case "text/tab-separated-values": self = .tsv
            case "application/vnd.ms-excel" where ext == "csv": self = .csv
            case nil, "", "text/plain", "application/octet-stream", "binary/octet-stream", "application/unknown",
                 "video/mp2t", "video/vnd.dlna.mpeg-tts":
                if ext == "csv" { self = .csv }
                else if ext == "tsv" { self = .tsv }
                else { return nil }
            default: return nil
            }
        }
    }

    static func isZIP(_ name: String, mime: String?) -> Bool {
        mime == "application/zip" || mime == "application/x-zip-compressed" || (name as NSString).pathExtension.lowercased() == "zip"
    }

    private init(name: String, mime: String?, prepare: (URL) throws -> Void) throws {
        let filename = Self.filename(name, mime: mime)
        tableFormat = TableFormat(name: filename, mime: mime)
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        self.url = directory.appendingPathComponent(filename, isDirectory: false)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        do {
            try prepare(url)
            if Self.isZIP(filename, mime: mime) {
                type = .zip
            } else {
                type = try Self.isTypeScript(filename, at: url) ? .plainText : UTType(filenameExtension: url.pathExtension)
            }
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }

    deinit { try? FileManager.default.removeItem(at: directory) }

    // Quick Look owns its title bar. Keep the original URL and filename for sharing.
    private final class PreviewItem: NSObject, QLPreviewItem {
        let previewItemURL: URL?
        let previewItemTitle: String?

        init(url: URL, machine: String) {
            previewItemURL = url
            previewItemTitle = machine + " · " + url.lastPathComponent
        }
    }

    func previewItem(machine: String?) -> any QLPreviewItem {
        guard let machine else { return url as NSURL }
        return PreviewItem(url: url, machine: machine)
    }

    static let typeScriptExtensions = ["ts", "tsx", "mts", "cts"]

    // iOS treats .ts as an MPEG transport stream. Check for binary bytes without
    // rejecting a UTF-8 character that crosses the end of the sample.
    static func isTypeScript(_ name: String, at url: URL) throws -> Bool {
        guard typeScriptExtensions.contains((name as NSString).pathExtension.lowercased()) else { return false }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let bytes = try file.read(upToCount: 4096) ?? Data()
        return hasUTF16BOM(bytes) || !bytes.contains { $0 == 0 || $0 > 0xf4 }
    }

    private static func hasUTF16BOM(_ data: Data) -> Bool {
        data.starts(with: [0xff, 0xfe]) || data.starts(with: [0xfe, 0xff])
    }

    var prefersText: Bool {
        tableFormat != nil || Self.prefersText(type)
    }

    static func prefersText(_ type: UTType?) -> Bool {
        guard let type else { return false }
        return type.conforms(to: .plainText) || type.conforms(to: .json) || type.conforms(to: .yaml)
    }

    static func copy(_ file: ComposerAttachment) throws -> LocalAsset {
        try LocalAsset(name: file.name, mime: file.mimeType) { try FileManager.default.copyItem(at: file.fileURL, to: $0) }
    }

    @concurrent static func extract(_ entry: ArchiveEntry) async throws -> LocalAsset {
        let data = try entry.contents()
        try Task.checkCancellation()
        return try LocalAsset(name: entry.name, mime: nil) { try data.write(to: $0, options: .withoutOverwriting) }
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
        return try LocalAsset(name: name, mime: mime ?? response.mimeType) { try FileManager.default.moveItem(at: temporary, to: $0) }
    }

    var media: AVURLAsset {
        AVURLAsset(url: url, options: [AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue])
    }

    // A fast-start movie usually has a frame near the beginning. Never fetch the rest for a thumbnail.
    @concurrent static func poster(_ url: URL) async throws -> UIImage {
        let limit = 512 * 1024
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.setValue("bytes=0-\(limit - 1)", forHTTPHeaderField: "Range")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let (bytes, response) = try await URLSession.signedAssets.bytes(for: request)
        defer { bytes.task.cancel() }
        guard let http = response as? HTTPURLResponse, http.statusCode == 206, http.url == url,
              http.expectedContentLength <= limit else { throw URLError(.badServerResponse) }
        var data = Data()
        for try await byte in bytes {
            guard data.count < limit else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        try Task.checkCancellation()
        guard data.dropFirst(4).starts(with: "ftyp".utf8) else { throw URLError(.cannotDecodeContentData) }
        let file = try LocalAsset(name: "clip.mp4", mime: nil) { try data.write(to: $0) }
        defer { withExtendedLifetime(file) {} }
        let generator = AVAssetImageGenerator(asset: file.media)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 768, height: 768)
        let frame = try await generator.image(at: .zero)
        return UIImage(cgImage: frame.image)
    }

    @concurrent func readText() async -> String? {
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
            size <= 8 * 1024 * 1024,
            let data = try? Data(contentsOf: url)
        else { return nil }
        guard let string = String(data: data, encoding: Self.hasUTF16BOM(data) ? .utf16 : .utf8),
            !string.contains("\0")
        else { return nil }
        return string
    }
}

private final class AttachmentTable: UIViewController {
    private let contents: String
    private let format: LocalAsset.TableFormat
    private let grid = DelimitedTable()
    private let notice = UILabel()
    private var layout: Task<Void, Never>?

    init(contents: String, format: LocalAsset.TableFormat) {
        self.contents = contents
        self.format = format
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit { layout?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        grid.openCells(in: self)
        notice.isHidden = true
        notice.text = String(localized: "Partial table. Choose Show Source to see more.")
        notice.textAlignment = .center
        notice.font = .preferredFont(forTextStyle: .footnote)
        notice.adjustsFontForContentSizeCategory = true
        notice.numberOfLines = 0
        notice.textColor = .secondaryLabel
        let stack = UIStackView(arrangedSubviews: [grid, notice])
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: safe.topAnchor), stack.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor), stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
        ])
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: ReadingSizes.didChange, object: nil)
        updateFont()
    }

    @objc private func updateFont() {
        layout?.cancel()
        let font = ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 14)
        layout = Task { [weak self, contents, format] in
            let content = await DelimitedTable.read(contents, tsv: format == .tsv, complete: true, font: font)
            guard !Task.isCancelled, let self else { return }
            grid.show(content)
            notice.isHidden = !grid.limited
        }
    }
}

private final class AttachmentTextReader: OutputReaderController {
    private lazy var columns = TextColumns(text)
    override var viewport: UIScrollView { columns }
    private var sizing: Task<Void, Never>?

    deinit { sizing?.cancel() }

    func show(_ contents: String, controls: UINavigationItem) {
        display(contents)
        let search = searchButton
        find.onVisibilityChange = { [weak search] visible in search?.isHidden = visible }
        controls.rightBarButtonItems = (controls.rightBarButtonItems ?? []) + [search]
        controls.titleMenuProvider = { _ in UIMenu(children: [ReadingPreferences.wrappingAction]) }
        columns.delegate = self
        NotificationCenter.default.addObserver(self, selector: #selector(updateWrapping),
                                               name: ReadingPreferences.wrappingChanged, object: nil)
        updateWrapping()
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        columns.navigation = navigationController
    }

    override func updateFont() {
        super.updateFont()
        updateWrapping()
    }

    @objc private func updateWrapping() {
        sizing?.cancel()
        let wraps = ReadingPreferences().wrapsCode
        let font = outputFont
        sizing = Task { [weak self, source = text.searchSource] in
            let width = wraps ? 0 : await TextColumns.codeWidth(source, font: font)
            guard let self, !Task.isCancelled else { return }
            let margin = text.textContainerInset.left + text.textContainerInset.right + 2 * text.textContainer.lineFragmentPadding
            text.preservingReadingPosition { self.columns.fit(width, margins: margin) }
        }
    }
}

final class AssetViewer: UIViewController, QLPreviewControllerDataSource {
    private let download: @Sendable () async throws -> LocalAsset
    private let fitsColumn: Bool
    fileprivate var downloadForSharing: (@Sendable () async throws -> LocalAsset)?
    private var asset: LocalAsset?
    private weak var player: AVPlayerViewController?
    private var machine: String?
    private var request: Task<Void, Never>?
    private var entry: ArchiveEntry?
    private weak var filesPage: UIViewController?
    private var info: UIStackView?
    private typealias Insertion = (ComposerAttachment) throws -> ChatController
    private var insert: Insertion?
    private var replace: Insertion?

    init(name: String, mime: String? = nil, download: @escaping @Sendable () async throws -> LocalAsset) {
        self.download = download
        let ext = (LocalAsset.filename(name, mime: mime) as NSString).pathExtension.lowercased()
        fitsColumn = AttachmentPreview.isMovie(ext) || LocalAsset.TableFormat(name: name, mime: mime) != nil
            || LocalAsset.prefersText(UTType(filenameExtension: ext)) || LocalAsset.typeScriptExtensions.contains(ext)
        super.init(nibName: nil, bundle: nil)
        title = name
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit { request?.cancel() }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // AVKit takes over presentation when the user expands the video.
        if presentedViewController == nil { player?.player?.pause() }
    }

    func open(from source: UIViewController, machine: String?, rpc: RPCClient? = nil, archive: ComposerAttachment? = nil) {
        self.machine = machine
        let tools = source.navigationController as? ThreadTools
        let chat = source as? ChatController ?? tools?.activeSource
        let document = archive != nil || downloadForSharing != nil || fitsColumn || rpc == nil
        if let machine, let title { navigationItem.setTitle(title, machine: machine) }
        if let chat, rpc == nil || rpc === chat.rpc {
            insert = chat.composer.archiveInsertion()
            if let archive { replace = chat.composer.archiveInsertion(replacing: archive) }
            if document, let workspace = chat.workspace,
               workspace.chat === chat, !workspace.requiresSignIn, workspace.canShowInspector,
               workspace.sessions == nil || workspace.sessions?.active?.visibleWorkspace === workspace,
               workspace.presentedViewController == nil, source.presentedViewController == nil {
                if source === chat, !workspace.hasInspector, workspace.hiddenTool == nil {
                    workspace.showInspector(self)
                    return
                }
                // A draft can come from the open archive. Back should return to that exact page.
                if let column = tools ?? chat.threadTools, column.activeSource === chat,
                   column.activeTool == .files, let page = column.topViewController,
                   source === chat || source === page, column.transitionCoordinator == nil {
                    filesPage = page
                    column.pushViewController(self, animated: true)
                    return
                }
            }
        }
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .close,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        let navigation = HorizontalNavigation(rootViewController: self)
        if document, let workspace = chat?.workspace, workspace.hasHinge {
            workspace.placeSheet(navigation, leading: false)
        } else {
            navigation.modalPresentationStyle = .fullScreen
        }
        (source.presentedViewController ?? source).present(navigation, animated: true)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        if let entry {
            let label = UILabel()
            label.text = entry.path + " · " + ByteCountFormatter.string(fromByteCount: Int64(entry.size), countStyle: .file)
            label.font = .preferredFont(forTextStyle: .footnote)
            label.adjustsFontForContentSizeCategory = true
            label.textColor = .secondaryLabel
            label.lineBreakMode = .byTruncatingMiddle
            let row = UIStackView(arrangedSubviews: [label])
            row.alignment = .center
            row.spacing = 8
            row.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(row)
            NSLayoutConstraint.activate([
                row.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
                row.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
                row.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 6),
            ])
            info = row
        }
        load()
    }

    private func load(forSharing: Bool = false) {
        request?.cancel()
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        let fetch = forSharing ? downloadForSharing ?? download : download
        request = Task { [weak self, isArchiveEntry = entry != nil] in
            do {
                let file = try await fetch()
                var entries: [ArchiveEntry]?
                var locked = false
                var reason: String?
                if isArchiveEntry, file.type == .zip {
                    reason = String(localized: "Open this nested ZIP in another app.")
                } else if file.type == .zip {
                    do { entries = try await ArchiveEntry.read(from: file.url) }
                    catch ArchiveEntry.Problem.locked { locked = true }
                    catch { reason = error.localizedDescription }
                }
                guard let self, !Task.isCancelled else { return }
                asset = file
                contentUnavailableConfiguration = nil
                navigationItem.rightBarButtonItem = UIBarButtonItem(
                    systemItem: .action,
                    primaryAction: UIAction { [weak self] _ in
                        self?.share()
                    })
                if forSharing, viewIfLoaded?.window != nil, navigationController?.topViewController === self { share() }
                if locked {
                    embed(ArchivePasswordViewController(file: file) { [weak self] in self?.browse($0) })
                    return
                }
                if let entries {
                    browse(entries)
                    return
                }
                if let info, let insert {
                    info.addArrangedSubview(attachButton(file, insert: insert))
                }
                // Files from a ZIP have no trusted base URL for linked resources.
                let sourceOnly = isArchiveEntry && (file.type?.conforms(to: .html) == true ||
                    ["xhtml", "svg", "m3u", "m3u8"].contains(file.url.pathExtension.lowercased()))
                if !sourceOnly, file.type?.conforms(to: .audiovisualContent) == true {
                    let player = AVPlayerViewController()
                    player.player = AVPlayer(playerItem: AVPlayerItem(asset: file.media))
                    self.player = player
                    embed(player)
                    return
                }
                // Quick Look compares the entire document for each accessible paragraph in a text file.
                let canPreview = !sourceOnly && QLPreviewController.canPreview(file.url as NSURL)
                // Let the user choose whether to hand an unverified or nested ZIP to Quick Look.
                if canPreview && !file.prefersText && file.type != .zip {
                    let preview = QLPreviewController()
                    preview.dataSource = self
                    embed(preview)
                } else if file.type != .zip, let contents = await file.readText() {
                    guard !Task.isCancelled else { return }
                    if let format = file.tableFormat, !contents.isEmpty {
                        showTable(contents, format: format)
                        return
                    }
                    let reader = AttachmentTextReader()
                    embed(reader)
                    reader.show(contents, controls: navigationItem)
                } else {
                    var state = UIContentUnavailableConfiguration.empty()
                    state.text = reason == nil ? String(localized: "No preview available") : String(localized: "Can’t browse this ZIP")
                    state.secondaryText = reason
                    state.image = UIImage(systemName: "doc")
                    state.button.title = String(localized: "Open or Share")
                    state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.share() }
                    if canPreview {
                        state.secondaryButton.title = String(localized: "Open in File Viewer")
                        state.secondaryButtonProperties.primaryAction = UIAction { [weak self] _ in
                            guard let self else { return }
                            let preview = QLPreviewController()
                            preview.dataSource = self
                            present(preview, animated: true)
                        }
                    }
                    contentUnavailableConfiguration = state
                }
            } catch {
                guard let self, !Task.isCancelled else { return }
                var state = UIContentUnavailableConfiguration.empty()
                let oversized = error as? ArchiveEntry.Problem == .tooLarge
                state.text = oversized ? String(localized: "Can’t browse this ZIP") : String(localized: "Couldn’t load file")
                state.image = UIImage(systemName: "exclamationmark.triangle")
                state.secondaryText = error.localizedDescription
                if oversized {
                    state.button.title = String(localized: "Download to Share")
                    state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.load(forSharing: true) }
                } else if !(error is ArchiveEntry.Problem) {
                    state.button.title = String(localized: "Try Again")
                    state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.load(forSharing: forSharing) }
                }
                contentUnavailableConfiguration = state
            }
        }
    }

    private func showTable(_ contents: String, format: LocalAsset.TableFormat) {
        let page = AttachmentTable(contents: contents, format: format)
        embed(page)
        let source = UIAction(title: String(localized: "Show Source"), image: UIImage(systemName: "doc.text")) { [weak self] _ in
            guard let self else { return }
            let reader = AttachmentTextReader()
            reader.show(contents, controls: reader.navigationItem)
            if let machine, let title { reader.navigationItem.setTitle(title, machine: machine) }
            else { reader.title = title }
            navigationController?.pushViewController(reader, animated: true)
        }
        let button = UIBarButtonItem(primaryAction: source)
        button.accessibilityLabel = source.title
        navigationItem.rightBarButtonItems?.append(button)
        navigationItem.titleMenuProvider = { _ in UIMenu(children: [source]) }
    }

    private func browse(_ entries: [ArchiveEntry]) {
        navigationItem.backButtonDisplayMode = .minimal
        embed(ArchiveViewController(entries: entries, machine: machine) { [weak self] in self?.show($0) })
    }

    private func show(_ entry: ArchiveEntry) {
        let viewer = AssetViewer(name: entry.name) { try await LocalAsset.extract(entry) }
        viewer.machine = machine
        viewer.entry = entry
        viewer.filesPage = filesPage
        viewer.insert = insert
        viewer.replace = replace
        if let machine { viewer.navigationItem.setTitle(entry.name, machine: machine) }
        navigationController?.pushViewController(viewer, animated: true)
    }

    private func attachButton(_ file: LocalAsset, insert: @escaping Insertion) -> UIButton {
        let image = UIImage(systemName: "paperclip")
        let button = UIButton(type: .system)
        button.setImage(image, for: .normal)
        button.widthAnchor.constraint(equalToConstant: 44).isActive = true
        button.heightAnchor.constraint(equalToConstant: 44).isActive = true
        let add = UIAction(title: String(localized: "Add to draft"), image: image) { [weak self, weak button] _ in
            self?.attach(file, button: button, insert: insert)
        }
        if let replace {
            let swap = UIAction(title: String(localized: "Replace ZIP with This File"),
                                image: UIImage(systemName: "arrow.triangle.2.circlepath")) { [weak self, weak button] _ in
                self?.attach(file, button: button, insert: replace)
            }
            button.accessibilityLabel = String(localized: "Attach")
            button.menu = UIMenu(children: [add, swap])
            button.showsMenuAsPrimaryAction = true
        } else {
            button.accessibilityLabel = add.title
            button.addAction(add, for: .touchUpInside)
        }
        return button
    }

    private func attach(_ file: LocalAsset, button: UIButton?, insert: @escaping Insertion) {
        guard let button, button.isEnabled else { return }
        button.isEnabled = false
        performAction { [weak self] in
            defer { button.isEnabled = true }
            let copy = try await Task.detached(priority: .userInitiated) { try ComposerAttachment.copy(from: file.url) }.value
            do {
                guard let self, let navigation = navigationController, navigation.topViewController === self,
                      !navigation.isBeingDismissed, !isMovingFromParent, viewIfLoaded?.window != nil else {
                    throw CancellationError()
                }
                let chat = try insert(copy)
                let reveal = { [weak chat] in
                    guard let chat, let workspace = chat.workspace, workspace.chat === chat,
                          workspace.sessions == nil || workspace.sessions?.active?.visibleWorkspace === workspace else { return }
                    if !chat.isChatVisible, let tools = chat.threadTools, workspace.ownsInspector(tools) {
                        workspace.parkTool()
                    }
                    chat.focusComposerIfVisible()
                }
                if let filesPage, filesPage.navigationController === navigation {
                    navigation.popToViewController(filesPage, animated: true)
                    reveal()
                } else if let workspace = chat.workspace, workspace.ownsInspector(navigation) {
                    workspace.closeInspector(completion: reveal)
                } else {
                    navigation.dismiss(animated: true, completion: reveal)
                }
            } catch {
                copy.remove()
                throw error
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
            child.view.topAnchor.constraint(equalTo: info?.bottomAnchor ?? view.safeAreaLayoutGuide.topAnchor,
                                            constant: info == nil ? 0 : 6),
            child.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        child.didMove(toParent: self)
    }

    private func share() {
        asset?.share(from: self, anchor: navigationItem.rightBarButtonItem)
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { asset == nil ? 0 : 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
        asset!.previewItem(machine: machine)
    }
}
