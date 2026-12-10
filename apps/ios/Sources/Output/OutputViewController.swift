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
        page.navigationItem.setTitle(name, machine: machine)
        (source.presentedViewController ?? source).present(
            UINavigationController(rootViewController: page), animated: true)
    }
}

// Keep one document alive as its row scrolls out of view or expands to full screen.
// The cell owns only the space. The timeline owns the controller and the sandbox.
@MainActor
final class InlineOutput {
    let view = UIView()
    let row: TimelineRow.ID
    let file: JSON
    private let page: OutputViewController
    private let navigation: UINavigationController
    private weak var timeline: TimelineViewController?
    private(set) var fullscreen = false
    private(set) var height: CGFloat = 148
    private var documentHeight: CGFloat
    private var loading = true
    var loadingHeight: CGFloat? { loading && !fullscreen ? documentHeight : nil }
    var revealWhenReady = true
    static let maximum: CGFloat = 420

    init?(item: TimelineItem, rpc: RPCClient, environment: SavedEnvironment, machine: String,
          conversation: OutputConversation?) {
        guard item.raw["type"] == "dynamic_tool", let file = item.attachments.first,
              file["htmlRender"] == true || file["resultItem"] == item.raw["id"],
              let id = file["id"].string, let name = file["name"].string else { return nil }
        self.file = file
        row = .item(item.id)
        documentHeight = Self.height(for: item.raw["output"]["htmlRender"]["height"].double ?? Self.maximum)
        page = OutputViewController(name: name, attachmentID: id, rpc: rpc, environment: environment,
                                    file: file, conversation: conversation)
        page.navigationItem.setTitle(name, machine: machine)
        navigation = UINavigationController(rootViewController: page)
        page.inlineOutput = self
    }

    private static func height(for points: CGFloat) -> CGFloat {
        52 + min(maximum, max(80, points.rounded()))
    }

    func resize(to points: CGFloat) {
        guard !fullscreen, points.isFinite, view.window != nil else { return }
        documentHeight = Self.height(for: points)
        guard !loading, height != documentHeight else { return }
        height = documentHeight
        timeline?.resizeOutput(self)
    }

    func didLoad() {
        guard loading else { return }
        loading = false
        height = documentHeight
        timeline?.resizeOutput(self, reveal: revealWhenReady && !fullscreen)
    }

    func prepare(_ browser: OutputPage.Preparation?) {
        page.preparation = browser
        browser?.start()
    }

    func attach(to timeline: TimelineViewController) {
        self.timeline = timeline
        move(to: timeline, in: view)
    }

    private func move(to parent: UIViewController, in container: UIView) {
        detach()
        fullscreen = parent !== timeline
        navigation.setNavigationBarHidden(!fullscreen, animated: false)
        parent.addChild(navigation)
        navigation.view.frame = container.bounds
        navigation.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.addSubview(navigation.view)
        navigation.didMove(toParent: parent)
        page.updateDisplayMode()
    }

    private func detach() {
        guard navigation.parent != nil else { return }
        navigation.willMove(toParent: nil)
        navigation.view.removeFromSuperview()
        navigation.removeFromParent()
    }

    // Move the live document to its destination before the transition. UIKit
    // animates a picture of the old view while WebKit lays out at the new size.
    private func snapshot() -> UIView? {
        guard let container = navigation.view.superview,
              let copy = navigation.view.snapshotView(afterScreenUpdates: false) else { return nil }
        copy.frame = navigation.view.frame
        copy.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        copy.isUserInteractionEnabled = false
        copy.accessibilityElementsHidden = true
        container.addSubview(copy)
        return copy
    }

    func expand() {
        guard let timeline, !fullscreen, view.window != nil, timeline.presentedViewController == nil,
              timeline.transitionCoordinator == nil, navigation.presentedViewController == nil else { return }
        let cover = UIViewController()
        cover.modalPresentationStyle = .overFullScreen
        let copy = snapshot()
        move(to: cover, in: cover.view)
        timeline.present(cover, animated: true) { copy?.removeFromSuperview() }
    }

    @discardableResult func collapse() -> Bool {
        guard fullscreen, let timeline, let cover = navigation.parent,
              !cover.isBeingDismissed, !cover.isBeingPresented,
              navigation.presentedViewController == nil else { return false }
        let copy = snapshot()
        move(to: timeline, in: view)
        cover.dismiss(animated: true) { copy?.removeFromSuperview() }
        return true
    }

    func close() { timeline?.closeOutput(self) }

    func stop() {
        timeline = nil
        page.stop()
        if fullscreen { navigation.parent?.dismiss(animated: false) }
        detach()
        view.removeFromSuperview()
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
    private var completedResult: JSON?
    private let modes: [Mode]
    private let picker: UISegmentedControl
    private let body = UIViewController()
    private let text = UITextView(usingTextLayoutManager: true)
    private var task: Task<Void, Never>?
    private var download: Task<LocalAsset, Error>?
    var preparation: OutputPage.Preparation?
    private var page: OutputPage?
    private var suspendedPage: (page: OutputPage, notice: String?)?
    private lazy var actions = OutputActions(self)
    weak var inlineOutput: InlineOutput?
    private let expand = UIButton(type: .system)
    private let bar = UIStackView()
    private let notice = promptLabel("", style: .footnote)
    private var modeConstraints: [NSLayoutConstraint] = []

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
        if inlineOutput == nil, navigationController?.isBeingDismissed == true || navigationController?.presentingViewController == nil {
            stop()
        }
    }

    func stop() {
        task?.cancel()
        download?.cancel()
        completedResult = nil
        page?.stop()
        discardSuspendedPage()
        actions.cancel()
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        completedResult = nil
        preparation = nil
        discardSuspendedPage()
    }

    private func discardSuspendedPage() {
        suspendedPage?.page.stop()
        suspendedPage = nil
    }

    func updateDisplayMode() {
        guard isViewLoaded else { return }
        let inline = inlineOutput?.fullscreen == false
        expand.isHidden = !inline
        // The timeline already clears the keyboard. A keyboard guide inside a scrolling
        // row can collapse the document to zero height when its position changes.
        let safe = view.safeAreaLayoutGuide
        let bottom = inline ? view.bottomAnchor : view.keyboardLayoutGuide.topAnchor
        NSLayoutConstraint.deactivate(modeConstraints)
        modeConstraints = [
            bar.topAnchor.constraint(equalTo: inline ? view.topAnchor : safe.topAnchor),
            bar.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: inline ? 0 : 16),
            bar.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: inline ? 0 : -16),
            body.view.bottomAnchor.constraint(equalTo: bottom),
        ]
        NSLayoutConstraint.activate(modeConstraints)
        page?.setInline(inline)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .close,
            primaryAction: UIAction { [weak self] _ in
                if let output = self?.inlineOutput { output.collapse() }
                else { self?.dismiss(animated: true) }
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
        expand.setImage(UIImage(systemName: "arrow.up.left.and.arrow.down.right"), for: .normal)
        expand.accessibilityLabel = String(localized: "Full screen")
        expand.addAction(UIAction { [weak self] _ in self?.inlineOutput?.expand() }, for: .touchUpInside)
        bar.addArrangedSubview(picker)
        bar.addArrangedSubview(expand)
        bar.alignment = .center
        bar.spacing = 4
        bar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(bar)
        notice.textAlignment = .center
        notice.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(notice)
        addChild(body)
        body.view.clipsToBounds = true
        body.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(body.view)
        body.didMove(toParent: self)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            picker.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            expand.heightAnchor.constraint(equalToConstant: 44),
            notice.topAnchor.constraint(equalTo: bar.bottomAnchor, constant: 4),
            notice.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
            notice.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
            body.view.topAnchor.constraint(equalTo: notice.bottomAnchor, constant: 4),
            body.view.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            body.view.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
        ])
        updateDisplayMode()
        let target = expand.widthAnchor.constraint(equalToConstant: 44)
        target.priority = .defaultHigh
        target.isActive = true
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
        layoutPage()
    }

    private func layoutPage() {
        guard let page else { return }
        var frame = body.view.bounds
        // Render the whole document behind the short summary before revealing it.
        if let height = inlineOutput?.loadingHeight {
            frame.size.height = max(0, height - body.view.frame.minY)
        }
        if page.web.frame != frame { page.web.frame = frame }
        page.resize()
    }

    private func display(_ content: UIView) {
        content.frame = body.view.bounds
        content.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        body.view.insertSubview(content, at: 0)
    }

    private func displayText(_ value: String, partial: Bool = false) {
        let limit = 512 * 1024
        let clipped = partial || value.utf8.count > limit
        notice.text = clipped ? String(localized: "Showing the first 512 KB.") : nil
        text.text = clipped ? String(decoding: value.utf8.prefix(limit), as: UTF8.self) : value
        text.setContentOffset(.zero, animated: false)
        body.contentUnavailableConfiguration = nil
        display(text)
        inlineOutput?.didLoad()
    }

    @objc private func showMode() {
        task?.cancel()
        actions.cancel()
        let mode = modes[picker.selectedSegmentIndex]
        if mode != .interactive { preparation = nil }
        if mode == .preview { discardSuspendedPage() }
        if mode == .result || mode == .source, let page, page.suspendForText() {
            suspendedPage = (page, notice.text)
        } else {
            page?.stop()
        }
        page = nil
        text.findInteraction?.dismissFindNavigator()
        text.removeFromSuperview()
        notice.text = mode == .preview ? String(localized: "Static preview. Scripts are off.") : nil
        if mode == .interactive, let saved = suspendedPage {
            suspendedPage = nil
            notice.text = saved.notice
            page = saved.page
            body.contentUnavailableConfiguration = nil
            display(saved.page.web)
            saved.page.resume(inline: inlineOutput?.fullscreen == false)
            return
        }
        if mode != .result || completedResult == nil { showLoading() }
        task = Task { [weak self] in
            do {
                try await self?.load(mode)
            } catch {
                if !Task.isCancelled { self?.showError(error.localizedDescription) }
            }
        }
    }

    private func showLoading(result: String? = nil) {
        var loading = UIContentUnavailableConfiguration.empty()
        loading.background.backgroundColor = .black
        loading.text = String(localized: "Loading output…")
        loading.textProperties.font = .preferredFont(forTextStyle: .subheadline)
        loading.textProperties.color = .secondaryLabel
        if let result {
            loading.secondaryText = String(result.prefix(180))
            loading.secondaryTextProperties.color = .label
            loading.secondaryTextProperties.numberOfLines = 3
        }
        body.contentUnavailableConfiguration = loading
    }

    private func load(_ mode: Mode) async throws {
        var host: MCPAppHost?
        var network = OutputNetwork()
        let local: LocalAsset
        if let resultRequest, mode == .result {
            let result: JSON
            if let completedResult {
                result = completedResult
            } else {
                let item = try await rpc.call("orchestration.getTurnItem", resultRequest)["item"]
                try Task.checkCancellation()
                guard item["id"] == resultRequest["itemId"], item["threadId"] == resultRequest["threadId"] else {
                    throw CocoaError(.fileReadUnknown)
                }
                result = item["output"]["result"]
                if item["status"] == "completed" { completedResult = result }
            }
            let value = await RichToolOutput.resultText(["result": result])
            try Task.checkCancellation()
            displayText(value.isEmpty ? String(localized: "This tool returned no text.") : value)
            return
        }
        if let resultRequest, mode == .interactive {
            let item = try await rpc.call("orchestration.getTurnItem", resultRequest)["item"]
            try Task.checkCancellation()
            guard let app = MCPApp(attachment: file, item: item) else { throw CocoaError(.fileReadUnknown) }
            if item["status"] == "completed" { completedResult = item["output"]["result"] }
            if let blocks = app.result?["content"].array {
                for block in blocks where block["type"] == "text" {
                    guard let text = block["text"].string, text.contains(where: { !$0.isWhitespace }) else { continue }
                    showLoading(result: text)
                    break
                }
            }
            if !app.network.origins.isEmpty {
                do {
                    try await actions.confirm(
                        String(localized: "Allow \(app.server) to share app data with these sites?"),
                        detail: app.network.origins.joined(separator: "\n"))
                    network = app.network
                } catch {
                    try Task.checkCancellation()
                    notice.text = String(localized: "External sites are blocked.")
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
                if let output = self?.inlineOutput { output.close() }
                else { self?.navigationController?.dismiss(animated: true) }
            }
            host?.inlineOutput = inlineOutput
            host?.setInline(inlineOutput?.fullscreen == false)
        } else {
            local = try await attachment()
        }
        let bytes = try await Self.read(local, preview: mode != .source)
        try Task.checkCancellation()
        if mode == .source {
            displayText(String(decoding: bytes.prefix(512 * 1024), as: UTF8.self), partial: bytes.count > 512 * 1024)
            return
        }
        let browser = preparation
        preparation = nil
        let page = try await OutputPage(data: bytes, interactive: mode == .interactive, actions: actions,
                                        host: host, preparation: browser)
        try Task.checkCancellation()
        page.onLoad = { [weak self, weak page] in
            guard let self, self.page === page else { return }
            body.contentUnavailableConfiguration = nil
            inlineOutput?.didLoad()
        }
        page.onError = { [weak self, weak page] message in
            guard let self, let page else { return }
            if suspendedPage?.page === page { discardSuspendedPage(); return }
            guard self.page === page else { return }
            page.stop()
            self.page = nil
            showError(message)
        }
        self.page = page
        display(page.web)
        layoutPage()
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
        preparation = nil
        inlineOutput?.didLoad()
        notice.text = nil
        var state = UIContentUnavailableConfiguration.empty()
        state.text = String(localized: "Couldn’t show output")
        state.secondaryText = message
        state.button.title = String(localized: "Try Again")
        state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.showMode() }
        body.contentUnavailableConfiguration = state
    }
}
