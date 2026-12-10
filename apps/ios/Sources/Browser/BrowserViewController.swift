import UIKit

final class BrowserViewController: UIViewController, UITextFieldDelegate {
    var onAttach: ((String, ComposerAttachment) throws -> Void)?
    var previewEnabled: (() -> Bool)?
    private let rpc: RPCClient
    private let environment: SavedEnvironment
    private let threadID: String
    private var initialURL: URL?
    private var canOperate: Bool { environment.permissions.contains("preview:operate") }
    private var canPreview: Bool {
        environment.permissions.contains("terminal:operate") && previewEnabled?() == true
    }
    private let stream = BrowserStream()
    private let surface = BrowserSurface()
    private lazy var transfers = BrowserTransfers(host: self, stream: stream, environmentID: environment.id, threadID: threadID)
    private let address = UITextField()
    private let screenshot = UIButton(type: .system)
    private let back = UIButton(type: .system)
    private let forward = UIButton(type: .system)
    private let reload = UIButton(type: .system)
    private let control = UIButton(type: .system)
    private let keyboard = UIButton(type: .system)
    private let message = UIButton(type: .system)
    private var tabs = BrowserTabs()
    private var servers: [String] = []
    private var activeID: String?
    private var watching = false
    private var controls: JSON = .null
    private var lastSize = CGSize.zero
    private var tasks: [Task<Void, Never>] = []
    private var watch: Task<Void, Never>?
    private var retry: Task<Void, Never>?
    private var pendingResize: Task<Void, Never>?
    private var failures = 0
    private var loaded = false
    private var alertID: String?
    private weak var pageAlert: UIAlertController?

    init(rpc: RPCClient, environment: SavedEnvironment, threadID: String, initialURL: URL? = nil) {
        self.rpc = rpc
        self.environment = environment
        self.threadID = threadID
        self.initialURL = initialURL
        super.init(nibName: nil, bundle: nil)
        title = String(localized: "Browser")
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        tasks.forEach { $0.cancel() }
        watch?.cancel()
        retry?.cancel()
        pendingResize?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let tabsMenu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] complete in
            complete(self?.menu() ?? [])
        }])
        let tabsButton = UIBarButtonItem(image: UIImage(systemName: "square.on.square"), menu: tabsMenu)
        tabsButton.accessibilityLabel = String(localized: "Browser tabs")
        navigationItem.rightBarButtonItem = tabsButton
        if canOperate {
            let add = UIBarButtonItem(systemItem: .add, primaryAction: UIAction { [weak self] _ in self?.askForAddress() })
            add.accessibilityLabel = String(localized: "New browser tab")
            navigationItem.rightBarButtonItems = [tabsButton, add]
        }
        address.placeholder = String(localized: "URL or localhost:port")
        address.accessibilityLabel = String(localized: "Browser address")
        address.borderStyle = .roundedRect
        address.clearButtonMode = .whileEditing
        address.autocorrectionType = .no
        address.autocapitalizationType = .none
        address.smartQuotesType = .no
        address.smartDashesType = .no
        address.keyboardType = .URL
        address.returnKeyType = .go
        address.delegate = self
        address.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        configure(back, "chevron.backward", String(localized: "Back")) { $0.send(["type": "history", "delta": -1]) }
        configure(forward, "chevron.forward", String(localized: "Forward")) { $0.send(["type": "history", "delta": 1]) }
        configure(reload, "arrow.clockwise", String(localized: "Reload")) {
            $0.send(["type": $0.tabs.current?.loading == true ? "stopLoading" : "reload"])
        }
        configure(keyboard, "keyboard", String(localized: "Show keyboard")) { _ = $0.surface.becomeFirstResponder() }
        control.titleLabel?.font = .preferredFont(forTextStyle: .subheadline)
        control.titleLabel?.adjustsFontForContentSizeCategory = true
        control.titleLabel?.numberOfLines = 2
        control.titleLabel?.textAlignment = .center
        control.addAction(UIAction { [weak self] _ in
            guard let self, canOperate, controls["canOperate"].bool == true else { return }
            if surface.interactive { send(["type": "releaseControl"]) }
            else { stream.send(["type": "takeControl"]) }
        }, for: .touchUpInside)
        message.titleLabel?.numberOfLines = 0
        message.titleLabel?.textAlignment = .center
        message.addAction(UIAction { [weak self] _ in self?.restart() }, for: .touchUpInside)
        let bar = UIStackView(arrangedSubviews: [back, forward, control, keyboard, reload])
        let location = UIStackView(arrangedSubviews: [address])
        if onAttach != nil {
            configure(screenshot, "camera", String(localized: "Add screenshot to message")) { $0.capture(at: nil) }
            screenshot.isEnabled = false
            location.addArrangedSubview(screenshot)
            surface.mark = { [weak self] point in self?.capture(at: point) }
            surface.image.accessibilityHint = String(localized: "Touch and hold to mark a point. Use Browser tabs to attach a screenshot.")
        }
        let stack = UIStackView(arrangedSubviews: [location, surface, bar])
        stack.axis = .vertical
        stack.spacing = 4
        for subview in [stack, message] {
            subview.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(subview)
        }
        let safe = view.safeAreaLayoutGuide
        let bottom = stack.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        bottom.priority = .init(999)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: safe.topAnchor),
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 8),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -8),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: safe.bottomAnchor),
            bottom,
            address.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            bar.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            message.centerYAnchor.constraint(equalTo: surface.centerYAnchor),
            message.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 16),
            message.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -16)
        ])
        surface.send = { [weak self] in self?.send($0) }
        stream.onFrame = { [weak self] frame in
            guard let self else { return }
            if surface.image.image == nil {
                status(nil)
                screenshot.isEnabled = true
            }
            surface.image.image = frame
            failures = 0
        }
        stream.onEvent = { [weak self] in self?.receive($0) }
        stream.onDisconnect = { [weak self] code in self?.disconnected(code) }
        updateControls()
        NotificationCenter.default.addObserver(self, selector: #selector(stop), name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(start), name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    private func configure(_ button: UIButton, _ symbol: String, _ label: String,
                           action: @escaping (BrowserViewController) -> Void) {
        button.setImage(UIImage(systemName: symbol), for: .normal)
        button.accessibilityLabel = label
        button.widthAnchor.constraint(equalToConstant: 44).isActive = true
        button.addAction(UIAction { [weak self] _ in if let self { action(self) } }, for: .touchUpInside)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        start()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if presentedViewController == nil { stop() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        resize()
    }

    private func restart() { stop(); start() }

    @objc private func stop() {
        watching = false
        tasks.forEach { $0.cancel() }
        tasks.removeAll()
        watch?.cancel()
        watch = nil
        retry?.cancel()
        pendingResize?.cancel()
        stream.stop()
        transfers.withdraw()
        activeID = nil
        surface.reset()
        screenshot.isEnabled = false
        controls = .null
        pageAlert?.dismiss(animated: false)
        alertID = nil
    }

    @objc private func start() {
        guard !watching, viewIfLoaded?.window != nil else { return }
        watching = true
        failures = 0
        loaded = false
        status(String(localized: "Connecting…"))
        tasks.append(Task { [weak self, rpc] in
            for await state in await rpc.statusUpdates() {
                guard !Task.isCancelled, let self else { return }
                if state == .connected { subscribe() }
            }
        })
        if canOperate || canPreview {
            tasks.append(Task { [weak self, rpc] in
                guard let updates = try? await rpc.stream("subscribeDiscoveredLocalServers") else { return }
                do {
                    for try await list in updates {
                        guard !Task.isCancelled else { return }
                        self?.servers = (list["servers"].array ?? []).compactMap { $0["url"].string }
                    }
                } catch { self?.servers = [] }
            })
        }
    }

    private func subscribe() {
        watch?.cancel()
        watch = Task { [weak self, rpc, threadID] in
            do {
                let updates = try await rpc.stream("subscribePreviewEvents")
                try await self?.refresh()
                try Task.checkCancellation()
                if let url = self?.initialURL, self?.canOperate == true {
                    self?.initialURL = nil
                    self?.openTab(url.absoluteString)
                }
                for try await event in updates {
                    guard !Task.isCancelled, let self else { return }
                    guard event["threadId"].string == threadID else { continue }
                    if tabs.apply(event) { display() } else { try await refresh() }
                }
            } catch {
                if !Task.isCancelled { self?.status(error.localizedDescription, retry: true) }
            }
        }
    }

    private func refresh() async throws {
        let result = try await rpc.call("preview.list", ["threadId": .string(threadID)])
        try Task.checkCancellation()
        tabs.replace(result)
        loaded = true
        display()
    }

    private func display() {
        guard watching else { return }
        let tab = tabs.current
        if let tab { tabs.selectedID = tab.id }
        if activeID != tab?.id { address.resignFirstResponder() }
        if !address.isFirstResponder { address.text = tab?.url }
        if activeID != tab?.id || tab == nil {
            failures = 0
            connect(tab?.id)
        }
        updateControls()
    }

    private func connect(_ id: String?) {
        retry?.cancel()
        pendingResize?.cancel()
        stream.stop()
        transfers.withdraw()
        surface.reset()
        screenshot.isEnabled = false
        pageAlert?.dismiss(animated: false)
        alertID = nil
        controls = .null
        lastSize = .zero
        activeID = id
        updateControls()
        guard let id, watching else {
            status(canOperate ? String(localized: "Enter an address to open a tab on the host.")
                              : String(localized: "No browser tabs in this thread."))
            return
        }
        status(String(localized: "Connecting…"))
        let size = surface.bounds.size
        let scale = min(2, traitCollection.displayScale)
        let pixels = CGSize(width: max(480, size.width * scale), height: max(480, size.height * scale))
        stream.start(environment: environment, threadID: threadID, tabID: id, pixels: pixels)
    }

    private func disconnected(_ code: Int) {
        stream.stop()
        controls = .null
        updateControls()
        if code == 4404 {
            retry = Task { [weak self] in
                let closedID = self?.activeID
                do {
                    try await self?.refresh()
                    if self?.activeID == closedID { self?.status(String(localized: "This tab is no longer available."), retry: true) }
                } catch { if !Task.isCancelled { self?.status(error.localizedDescription, retry: true) } }
            }
            return
        }
        if code == 4503 {
            status(String(localized: "The browser needs setup on this host."), retry: true)
            return
        }
        guard failures < 4 else {
            status(String(localized: "The browser disconnected."), retry: true)
            return
        }
        failures += 1
        status(String(localized: "Reconnecting…"))
        let delay = 250 << failures
        retry = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
            if let self, watching { connect(activeID) }
        }
    }

    private func status(_ text: String?, retry: Bool = false) {
        message.isHidden = text == nil
        message.isEnabled = retry
        message.setTitle(retry ? (text ?? "") + "\n" + String(localized: "Try again") : text, for: .normal)
    }

    private func updateControls() {
        let mine = canOperate && controls["canOperate"].bool == true && controls["controller"] == "you"
        surface.interactive = mine
        address.isEnabled = mine || (loaded && activeID == nil && canOperate)
        back.isEnabled = mine && tabs.current?.back == true
        forward.isEnabled = mine && tabs.current?.forward == true
        reload.isEnabled = mine
        let loading = tabs.current?.loading == true
        reload.setImage(UIImage(systemName: loading ? "xmark" : "arrow.clockwise"), for: .normal)
        reload.accessibilityLabel = loading ? String(localized: "Stop loading") : String(localized: "Reload")
        keyboard.isEnabled = mine
        control.isEnabled = canOperate && controls["canOperate"].bool == true
        let title: String
        if activeID == nil { title = "" }
        else if !canOperate { title = String(localized: "Read only") }
        else if controls == .null { title = String(localized: "Connecting…") }
        else if mine { title = String(localized: "Release control") }
        else if controls["canOperate"].bool == true { title = String(localized: "Take control") }
        else { title = String(localized: "Read only") }
        control.setTitle(title, for: .normal)
        if mine { resize() }
        else {
            lastSize = .zero
            transfers.withdraw()
            pendingResize?.cancel()
            pageAlert?.dismiss(animated: true)
            alertID = nil
        }
    }

    private func send(_ input: JSON) {
        guard surface.interactive else { return }
        stream.send(input)
    }

    private func resize() {
        let size = surface.bounds.size
        guard surface.interactive, size != lastSize, size.width > 0, size.height > 0 else { return }
        let first = lastSize == .zero
        lastSize = size
        // Keyboard and split view transitions can otherwise trigger a host reflow for every frame.
        pendingResize?.cancel()
        pendingResize = Task { [weak self] in
            if !first {
                do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
            }
            guard !Task.isCancelled else { return }
            self?.send(["type": "resize", "width": .number(size.width.rounded()), "height": .number(size.height.rounded())])
        }
    }

    private func receive(_ event: JSON) {
        switch event["type"].string {
        case "viewport":
            if let width = event["width"].double, let height = event["height"].double {
                surface.viewport = CGSize(width: width, height: height)
            }
        case "control":
            controls = event
            updateControls()
            if surface.interactive { dialog(event["dialog"]) }
        case "probe":
            if let x = event["x"].double, let y = event["y"].double {
                surface.respondToProbe(x: x, y: y, editable: event["editable"].bool == true)
            }
        case "pointer":
            if let x = event["x"].double, let y = event["y"].double { surface.pointer(x: x, y: y) }
        case "clipboard":
            if let text = event["text"].string { surface.receiveCopy(text) }
        case "popup":
            if let id = event["tabId"].string { select(id) }
        case "fileChooser":
            if surface.interactive, let activeID { transfers.offerUpload(event, tab: activeID, page: tabs.current?.url ?? "") }
        case "fileChooserClosed":
            if let id = event["id"].string { transfers.withdraw(id: id) }
        case "download":
            if let activeID { transfers.offerDownload(event, tab: activeID) }
        case "selectMenu":
            if surface.interactive { selectMenu(event) }
        case "selectMenuClosed":
            if alertID == event["id"].string { pageAlert?.dismiss(animated: true); alertID = nil }
        default: break
        }
    }

    func textFieldDidBeginEditing(_ textField: UITextField) { textField.selectAll(nil) }

    func textFieldDidEndEditing(_ textField: UITextField) { textField.text = tabs.current?.url }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        let value = textField.text ?? ""
        textField.resignFirstResponder()
        guard let url = BrowserAddress.normalize(value) else { invalidAddress(); return true }
        if activeID == nil { openTab(value) }
        else { send(["type": "navigate", "url": .string(url.absoluteString)]) }
        return true
    }

    private func invalidAddress() {
        let alert = UIAlertController(title: String(localized: "Enter an HTTP or HTTPS address."), message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .cancel))
        present(alert, animated: true)
    }

    private func select(_ id: String) {
        tabs.selectedID = id
        if tabs.tabs.contains(where: { $0.id == id }) { display() }
        else { performAction { [self] in try await refresh() } }
    }

    private func openTab(_ value: String) {
        guard canOperate, let url = BrowserAddress.normalize(value) else { invalidAddress(); return }
        performAction { [self] in
            let tab = try await rpc.call("preview.open", [
                "threadId": .string(threadID), "runtime": "server", "url": .string(url.absoluteString)
            ])
            tabs.selectedID = tab["tabId"].string
            if watching { try await refresh() }
        }
    }

    private func askForAddress() {
        let alert = UIAlertController(title: String(localized: "New browser tab"), message: nil, preferredStyle: .alert)
        alert.addTextField {
            $0.placeholder = String(localized: "URL or localhost:port")
            $0.keyboardType = .URL
            $0.autocorrectionType = .no
            $0.autocapitalizationType = .none
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Open"), style: .default) { [weak self, weak alert] _ in
            self?.openTab(alert?.textFields?.first?.text ?? "")
        })
        present(alert, animated: true)
    }

    private func preview(_ target: LocalPreviewTarget) {
        guard canPreview, watching, navigationController?.topViewController === self else { return }
        let reader = LocalPreviewViewController(target, environment: environment, rpc: rpc)
        reader.previewEnabled = previewEnabled
        if canOperate {
            reader.openOnHost = { [weak self, weak reader] url in
                guard let self, let reader, navigationController?.topViewController === reader, canOperate else { return }
                initialURL = url
                navigationController?.popViewController(animated: true)
            }
        }
        navigationController?.pushViewController(reader, animated: true)
    }

    private func askForPreview() {
        let alert = UIAlertController(title: String(localized: "Preview local server"), message: environment.name, preferredStyle: .alert)
        alert.addTextField { [weak self] field in
            field.placeholder = "localhost:3000"
            field.keyboardType = .URL
            field.autocorrectionType = .no
            field.autocapitalizationType = .none
            if let current = self?.tabs.current?.url, LocalPreviewTarget(current) != nil { field.text = current }
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Open"), style: .default) { [weak self, weak alert] _ in
            guard let target = LocalPreviewTarget(alert?.textFields?.first?.text ?? "") else {
                self?.reportFailure(RPCError(String(localized: "Enter a local HTTP address with a port, such as localhost:3000.")))
                return
            }
            self?.preview(target)
        })
        present(alert, animated: true)
    }

    private func menu() -> [UIMenuElement] {
        let rows = tabs.tabs.map { tab in
            let action = UIAction(title: tab.label, state: tab.id == activeID ? .on : .off) { [weak self] _ in self?.select(tab.id) }
            if tab.label != tab.url { action.subtitle = tab.url }
            return action
        }
        var options: [UIMenuElement] = [UIMenu(options: .displayInline, children: rows)]
        if canPreview {
            let enter = UIAction(title: String(localized: "Preview local server…"), image: UIImage(systemName: "iphone")) {
                [weak self] _ in self?.askForPreview()
            }
            let servers = self.servers.compactMap(LocalPreviewTarget.init).map { target in
                UIAction(title: target.original.absoluteString, image: UIImage(systemName: "network")) { [weak self] _ in
                    self?.preview(target)
                }
            }
            options.append(enter)
            if !servers.isEmpty {
                options.append(UIMenu(title: String(localized: "Preview on this device"), image: UIImage(systemName: "iphone"),
                                      children: servers))
            }
        }
        options += transfers.menu()
        if surface.interactive, let id = activeID {
            let select = UIAction(title: String(localized: "Select all"), image: UIImage(systemName: "textformat")) { [weak self] _ in
                guard self?.activeID == id else { return }
                self?.surface.selectAll(nil)
            }
            let copy = UIAction(title: String(localized: "Copy selection"), image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
                guard self?.activeID == id else { return }
                self?.surface.copy(nil)
            }
            copy.subtitle = String(localized: "Double-tap a word to select it.")
            let paste = UIAction(title: String(localized: "Paste"), image: UIImage(systemName: "doc.on.clipboard")) { [weak self] _ in
                guard self?.activeID == id else { return }
                self?.surface.paste(nil)
            }
            options.append(UIMenu(options: .displayInline, children: [select, copy, paste]))
        }
        if onAttach != nil, surface.image.image != nil {
            let capture = UIAction(title: String(localized: "Add screenshot to message"), image: UIImage(systemName: "photo")) { [weak self] _ in
                self?.capture(at: nil)
            }
            capture.subtitle = String(localized: "Touch and hold the page to mark a point.")
            options.append(capture)
        }
        if let url = tabs.current?.url, !url.isEmpty {
            options.append(UIAction(title: String(localized: "Copy address"), image: UIImage(systemName: "link")) { _ in
                UIPasteboard.general.string = url
            })
        }
        if canOperate {
            if let tab = tabs.current { options.append(pageOptions(tab)) }
            if !servers.isEmpty {
                options.append(UIMenu(title: String(localized: "Open on host"), image: UIImage(systemName: "desktopcomputer"),
                                      children: servers.map { url in UIAction(title: url) { [weak self] _ in self?.openTab(url) } }))
            }
            if let id = activeID {
                options.append(UIAction(title: String(localized: "Close tab on host"), image: UIImage(systemName: "xmark"),
                                        attributes: .destructive) { [weak self] _ in
                    self?.performAction { [weak self] in
                        guard let self else { return }
                        _ = try await rpc.call("preview.close", ["threadId": .string(threadID), "tabId": .string(id)])
                        if watching { try await refresh() }
                    }
                })
            }
        }
        return options
    }

    private func selectMenu(_ event: JSON) {
        guard let id = event["id"].string, let options = event["options"].array, presentedViewController == nil else { return }
        let sheet = UIAlertController(title: nil, message: nil, preferredStyle: .actionSheet)
        for (index, option) in options.enumerated() {
            let action = UIAlertAction(title: option["label"].string, style: .default) { [weak self] _ in
                guard self?.alertID == id else { return }
                self?.send(["type": "selectMenu", "id": .string(id), "index": .number(Double(index))])
            }
            action.isEnabled = option["disabled"].bool != true
            sheet.addAction(action)
        }
        sheet.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in
            guard self?.alertID == id else { return }
            self?.send(["type": "selectMenu", "id": .string(id), "index": -1])
        })
        sheet.popoverPresentationController?.sourceView = surface
        sheet.popoverPresentationController?.sourceRect = CGRect(x: surface.bounds.midX, y: surface.bounds.midY, width: 1, height: 1)
        alertID = id
        pageAlert = sheet
        present(sheet, animated: true)
    }

    private func dialog(_ event: JSON) {
        guard let kind = event["type"].string, presentedViewController == nil else { return }
        let alert = UIAlertController(title: tabs.current?.url, message: event["message"].string, preferredStyle: .alert)
        if kind == "prompt" { alert.addTextField { $0.text = event["defaultValue"].string } }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in
            var reply: JSON = ["type": "dialog", "accept": false]
            if let id = event["authChallengeId"].string { reply["authChallengeId"] = .string(id) }
            self?.send(reply)
        })
        if kind != "auth" {
            alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { [weak self, weak alert] _ in
                var reply: JSON = ["type": "dialog", "accept": true]
                if let value = alert?.textFields?.first?.text { reply["promptText"] = .string(value) }
                self?.send(reply)
            })
        }
        pageAlert = alert
        present(alert, animated: true)
    }
}

private extension BrowserViewController {
    func capture(at point: CGPoint?) {
        guard onAttach != nil, let image = surface.image.image?.cgImage, let tab = tabs.current,
              presentedViewController == nil else { return }
        let capture = BrowserCapture(image: image, viewport: surface.viewport, mark: point.map(BrowserCapture.Mark.point), address: tab.url)
        let review = BrowserCaptureReview(capture: capture) { [weak self] text, file in
            guard let self, let onAttach, viewIfLoaded?.window != nil else { file.remove(); return }
            do { try onAttach(text, file) }
            catch { file.remove(); reportFailure(error) }
        }
        present(UINavigationController(rootViewController: review), animated: true)
    }

    func pageOptions(_ tab: BrowserTab) -> UIMenu {
        let appearances: [(String, String)] = [
            ("system", String(localized: "System")), ("light", String(localized: "Light")), ("dark", String(localized: "Dark"))
        ]
        let appearance = UIMenu(title: String(localized: "Appearance"), image: UIImage(systemName: "circle.lefthalf.filled"),
                                children: appearances.map { key, label in
            UIAction(title: label, state: tab.appearance == key ? .on : .off) { [weak self] _ in
                self?.adjust(tab.id, ["colorScheme": .string(key)])
            }
        })
        let zoomLevels: [Double] = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]
        let zoom = UIMenu(title: String(localized: "Zoom (\(Int(tab.zoom * 100))%)"), image: UIImage(systemName: "plus.magnifyingglass"),
                          children: zoomLevels.map { factor in
            UIAction(title: "\(Int((factor * 100).rounded()))%", state: factor == tab.zoom ? .on : .off) { [weak self] _ in
                self?.adjust(tab.id, ["zoomFactor": .number(factor)])
            }
        })
        let sizes: [(String, JSON)] = [
            (String(localized: "Fit to screen"), ["_tag": "fill"]),
            ("iPhone 12 Pro", ["_tag": "preset", "presetId": "iphone-12-pro", "width": 390, "height": 844]),
            ("iPad mini", ["_tag": "preset", "presetId": "ipad-mini", "width": 768, "height": 1024]),
            ("1440 × 900", ["_tag": "freeform", "width": 1440, "height": 900])
        ]
        let viewport = UIMenu(title: String(localized: "Viewport"), image: UIImage(systemName: "rectangle.expand.vertical"),
                              children: sizes.map { label, setting in
            UIAction(title: label, state: setting == tab.viewport ? .on : .off) { [weak self] _ in
                self?.adjust(tab.id, ["viewport": setting])
            }
        })
        let reload = UIAction(title: String(localized: "Reload without cache"), image: UIImage(systemName: "arrow.clockwise")) { [weak self] _ in
            self?.adjust(tab.id, ["hardReload": true])
        }
        let data = UIMenu(title: String(localized: "Site data"), image: UIImage(systemName: "trash"), children: [
            clearAction(tab.id, kind: "cookies", title: String(localized: "Clear cookies")),
            clearAction(tab.id, kind: "cache", title: String(localized: "Clear cache"))
        ])
        return UIMenu(title: String(localized: "Page settings"), image: UIImage(systemName: "slider.horizontal.3"),
                      children: [appearance, zoom, viewport, reload, data])
    }

    func clearAction(_ id: String, kind: String, title: String) -> UIAction {
        UIAction(title: title, attributes: .destructive) { [weak self] _ in
            guard let self, activeID == id, presentedViewController == nil else { return }
            let message = kind == "cookies"
                ? String(localized: "This can sign you out of websites in other tabs on the host.")
                : String(localized: "This can clear cached files for other tabs on the host.")
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: title, style: .destructive) { [weak self] _ in
                self?.adjust(id, ["clear": .string(kind)])
            })
            present(alert, animated: true)
        }
    }

    func adjust(_ id: String, _ changes: JSON) {
        guard canOperate, activeID == id else { return }
        var payload = changes
        payload["threadId"] = .string(threadID)
        payload["tabId"] = .string(id)
        let method = changes["viewport"] == .null ? "preview.adjust" : "preview.resize"
        performAction { [rpc] in _ = try await rpc.call(method, payload) }
    }
}
