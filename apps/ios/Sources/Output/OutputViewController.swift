import WebKit

extension RichToolOutput {
    @MainActor static func present(
        _ attachment: JSON, siblings: [JSON] = [], rpc: RPCClient, environment: SavedEnvironment, machine: String,
        from source: UIViewController,
        conversation: OutputConversation? = nil
    ) {
        let name = attachment["name"].string ?? attachment["fileName"].string ?? "HTML"
        let type = attachment["mimeType"].string?.lowercased().split(separator: ";").first
        let ext = (name as NSString).pathExtension.lowercased()
        guard type == "text/html" || type == "application/xhtml+xml" || ["html", "htm", "xhtml"].contains(ext),
            let id = attachment["id"].string ?? attachment["attachmentId"].string
        else {
            AttachmentPreview.present(attachment, siblings: siblings, rpc: rpc, machine: machine, from: source)
            return
        }
        let page = OutputViewController(
            name: name, attachmentID: id, rpc: rpc, environment: environment,
            file: attachment, conversation: conversation
        )
        page.navigationItem.setPreviewTitle(name, machine: machine)
        (source.presentedViewController ?? source).present(
            UINavigationController(rootViewController: page), animated: true)
    }
}

private final class OutputViewController: UIViewController {
    private enum Mode {
        case interactive, result, preview, source

        var title: String {
            switch self {
            case .interactive: String(localized: "Live")
            case .result: String(localized: "Result")
            case .preview: String(localized: "Static")
            case .source: String(localized: "Source")
            }
        }
    }

    private let rpc: RPCClient
    private let environment: SavedEnvironment
    private let attachmentID: String
    private let filename: String
    private let file: JSON
    private let conversation: OutputConversation?
    private let resultRequest: JSON?
    private let modes: [Mode]
    private let picker: UISegmentedControl
    private let body = UIViewController()
    private let text = UITextView(usingTextLayoutManager: true)
    private var task: Task<Void, Never>?
    private var download: Task<LocalAsset, Error>?
    private var page: OutputPage?
    private lazy var actions = OutputActions(self)

    init(
        name: String, attachmentID: String, rpc: RPCClient, environment: SavedEnvironment,
        file: JSON, conversation: OutputConversation?
    ) {
        self.rpc = rpc
        self.environment = environment
        self.attachmentID = attachmentID
        self.file = file
        self.conversation = conversation
        let safe = name.replacingOccurrences(of: #"[\\/:*?\"<>|\p{Cc}]+"#, with: " ", options: .regularExpression)
        filename = safe.lowercased().hasSuffix(".html") ? safe : String(safe.prefix(120)) + ".html"
        if let threadID = file["resultThread"].string, let itemID = file["resultItem"].string {
            resultRequest = ["threadId": .string(threadID), "itemId": .string(itemID)]
            modes = [.interactive, .result, .preview, .source]
        } else {
            resultRequest = nil
            modes = file["htmlRender"] == true ? [.interactive, .preview, .source] : [.preview, .interactive, .source]
        }
        picker = UISegmentedControl(items: modes.map(\.title))
        super.init(nibName: nil, bundle: nil)
        title = name
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        task?.cancel()
        download?.cancel()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if navigationController?.isBeingDismissed == true || navigationController?.presentingViewController == nil {
            task?.cancel()
            download?.cancel()
            page?.stop()
            actions.cancel()
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .close,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        let export = UIBarButtonItem(
            image: UIImage(systemName: "square.and.arrow.down"),
            primaryAction: UIAction(
                title: String(localized: "Save original HTML to Files")
            ) { [weak self] _ in self?.export() })
        export.accessibilityLabel = String(localized: "Save original HTML to Files")
        let find = UIBarButtonItem(
            systemItem: .search,
            primaryAction: UIAction { [weak self] _ in
                guard let self else { return }
                let interaction = page?.web.findInteraction ?? text.findInteraction
                interaction?.presentFindNavigator(showingReplace: false)
            })
        navigationItem.rightBarButtonItems = [export, find]
        picker.selectedSegmentIndex = 0
        picker.addTarget(self, action: #selector(showMode), for: .valueChanged)
        picker.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(picker)
        addChild(body)
        body.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(body.view)
        body.didMove(toParent: self)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            picker.topAnchor.constraint(equalTo: safe.topAnchor, constant: 4),
            picker.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 16),
            picker.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -16),
            body.view.topAnchor.constraint(equalTo: picker.bottomAnchor, constant: 8),
            body.view.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            body.view.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            body.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
        text.isEditable = false
        text.isFindInteractionEnabled = true
        text.backgroundColor = .black
        text.textColor = .label
        text.font = ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory)
        text.adjustsFontForContentSizeCategory = true
        text.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if task == nil { showMode() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        page?.resize()
    }

    private func display(_ content: UIView) {
        body.contentUnavailableConfiguration = nil
        content.frame = body.view.bounds
        content.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        body.view.addSubview(content)
    }

    private func displayText(_ value: String, partial: Bool = false) {
        let limit = 512 * 1024
        let clipped = partial || value.utf8.count > limit
        navigationItem.prompt = clipped ? String(localized: "Showing the first 512 KB.") : nil
        text.text = clipped ? String(decoding: value.utf8.prefix(limit), as: UTF8.self) : value
        text.setContentOffset(.zero, animated: false)
        display(text)
    }

    @objc private func showMode() {
        task?.cancel()
        page?.stop()
        page = nil
        actions.cancel()
        text.removeFromSuperview()
        let mode = modes[picker.selectedSegmentIndex]
        navigationItem.prompt = mode == .preview ? String(localized: "Static preview. Scripts are off.") : nil
        body.contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        task = Task { [weak self] in
            do {
                try await self?.load(mode)
            } catch {
                if !Task.isCancelled { self?.showError(error.localizedDescription) }
            }
        }
    }

    private func load(_ mode: Mode) async throws {
        var host: MCPAppHost?
        var network = OutputNetwork()
        let local: LocalAsset
        if let resultRequest, mode == .interactive || mode == .result {
            let item = try await rpc.call("orchestration.getTurnItem", resultRequest)["item"]
            try Task.checkCancellation()
            if mode == .result {
                guard item["id"] == resultRequest["itemId"], item["threadId"] == resultRequest["threadId"] else {
                    throw CocoaError(.fileReadUnknown)
                }
                let value = await RichToolOutput.resultText(item["output"])
                try Task.checkCancellation()
                displayText(value.isEmpty ? String(localized: "This tool returned no text.") : value)
                return
            }
            guard let app = MCPApp(attachment: file, item: item) else { throw CocoaError(.fileReadUnknown) }
            if !app.network.origins.isEmpty {
                do {
                    try await actions.confirm(
                        String(localized: "Allow \(app.server) to share app data with these sites?"),
                        detail: app.network.origins.joined(separator: "\n"))
                    network = app.network
                } catch {
                    try Task.checkCancellation()
                    navigationItem.prompt = String(localized: "External sites are blocked.")
                }
            }
            // Only the inline response has the document handshake. Source and export use the unchanged snapshot.
            let resource: JSON = [
                "_tag": "attachment", "attachmentId": .string(attachmentID), "mimeType": "text/html",
                "disposition": "inline", "renderIntent": "mcp-app",
            ]
            local = try await AttachmentPreview.download(
                resource, name: filename, mime: "text/html", rpc: rpc)
            try Task.checkCancellation()
            host = MCPAppHost(
                app: app, rpc: rpc, canOperate: environment.permissions.contains("orchestration:operate"),
                conversation: conversation, network: network, actions: actions)
            host?.close = { [weak self] in
                self?.actions.cancel()
                self?.navigationController?.dismiss(animated: true)
            }
        } else {
            local = try await attachment()
        }
        let bytes = try await Self.read(local, preview: mode != .source)
        try Task.checkCancellation()
        if mode == .source {
            displayText(String(decoding: bytes.prefix(512 * 1024), as: UTF8.self), partial: bytes.count > 512 * 1024)
            return
        }
        let page = try await OutputPage(data: bytes, interactive: mode == .interactive, actions: actions, host: host)
        try Task.checkCancellation()
        page.onError = { [weak self, weak page] message in
            guard let self, self.page === page else { return }
            page?.stop()
            self.page = nil
            showError(message)
        }
        self.page = page
        display(page.web)
        page.resize()
        host?.loadToolInfo()
    }

    private func attachment() async throws -> LocalAsset {
        if let download { return try await download.value }
        let resource: JSON = ["_tag": "attachment", "attachmentId": .string(attachmentID)]
        let pending = Task { [filename, rpc] in
            try await AttachmentPreview.download(
                resource, name: filename, mime: "text/html", rpc: rpc)
        }
        download = pending
        do { return try await pending.value } catch {
            download = nil
            throw error
        }
    }

    @concurrent private static func read(_ file: LocalAsset, preview: Bool) async throws -> Data {
        let handle = try FileHandle(forReadingFrom: file.url)
        defer { try? handle.close() }
        // html_render accepts 25 MiB before the server adds its theme bootstrap.
        let limit = preview ? 26 * 1024 * 1024 : 512 * 1024
        var bytes = Data()
        while bytes.count <= limit, let chunk = try handle.read(upToCount: limit + 1 - bytes.count), !chunk.isEmpty {
            try Task.checkCancellation()
            bytes.append(chunk)
        }
        if preview && bytes.count > limit { throw CocoaError(.fileReadTooLarge) }
        return bytes
    }

    private func export() {
        navigationItem.rightBarButtonItems?.first?.isEnabled = false
        Task {
            defer { navigationItem.rightBarButtonItems?.first?.isEnabled = true }
            do {
                let local = try await attachment()
                guard view.window != nil else { return }
                present(UIDocumentPickerViewController(forExporting: [local.url], asCopy: true), animated: true)
            } catch {
                let alert = UIAlertController(
                    title: String(localized: "Couldn’t save file"), message: error.localizedDescription,
                    preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                present(alert, animated: true)
            }
        }
    }

    private func showError(_ message: String) {
        navigationItem.prompt = nil
        var state = UIContentUnavailableConfiguration.empty()
        state.text = String(localized: "Couldn’t show output")
        state.secondaryText = message
        state.button.title = String(localized: "Try Again")
        state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.showMode() }
        body.contentUnavailableConfiguration = state
    }
}
