import UIKit

final class DevicePreviewViewController: UIViewController {
    private let rpc: RPCClient
    private let environment: SavedEnvironment
    private let threadID: String
    private var state: DevicePreviewState?
    private var selectedID: ThreadDevice.ID?
    private var selected: ThreadDevice? { state?.selected(selectedID) }
    private var connection: Task<Void, Never>?
    private var subscription: Task<Void, Never>?
    private var reconnect: Task<Void, Never>?
    private var operation: Task<Void, Never>?
    private var stream: DeviceStreamView?
    private var retried = false
    private var failure: String?
    private var expanded = false
    var onEmpty: (() -> Void)?

    private let content = UIView()
    private let notice = UILabel()
    private lazy var reveal = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: "chevron.down")) { [weak self] _ in
        self?.hideControls(false)
    })
    private lazy var home = UIBarButtonItem(image: UIImage(systemName: "house"), primaryAction: UIAction { [weak self] _ in
        self?.stream?.press(.home)
    })
    private lazy var options = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: UIMenu(children: [
        UIDeferredMenuElement.uncached { [weak self] done in done(self?.menu() ?? []) }
    ]))

    init(rpc: RPCClient, environment: SavedEnvironment, threadID: String) {
        self.rpc = rpc
        self.environment = environment
        self.threadID = threadID
        super.init(nibName: nil, bundle: nil)
        title = String(localized: "Devices")
        navigationItem.largeTitleDisplayMode = .never
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { connection?.cancel(); subscription?.cancel(); reconnect?.cancel(); operation?.cancel() }

    // The chat can show a shortcut without starting video or inspecting any host.
    static func observeCount(rpc: RPCClient, environment: SavedEnvironment, threadID: String,
                             onChange: @escaping (Int) -> Void) -> Task<Void, Never> {
        Task {
            guard environment.permissions.contains("orchestration:read"), !threadID.isEmpty else { return onChange(0) }
            var previous: Int?
            do {
                for try await wire in try await rpc.stream("subscribeDeviceState") {
                    try Task.checkCancellation()
                    let count = (wire["sessions"].array ?? []).count { $0["threadId"].string == threadID }
                    if count != previous { previous = count; onChange(count) }
                }
            } catch {}
            if !Task.isCancelled { onChange(0) }
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        home.accessibilityLabel = String(localized: "Home")
        options.accessibilityLabel = String(localized: "Device options")
        notice.textAlignment = .center
        notice.numberOfLines = 0
        notice.textColor = .secondaryLabel
        notice.font = .preferredFont(forTextStyle: .subheadline)
        notice.adjustsFontForContentSizeCategory = true
        let stack = UIStackView(arrangedSubviews: [content, notice])
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            stack.topAnchor.constraint(equalTo: safe.topAnchor),
            stack.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
        if expanded {
            reveal.isHidden = true
            reveal.accessibilityLabel = String(localized: "Show device controls")
            reveal.backgroundColor = .black.withAlphaComponent(0.8)
            reveal.tintColor = .white
            reveal.layer.cornerRadius = 22
            reveal.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(reveal)
            NSLayoutConstraint.activate([
                reveal.centerXAnchor.constraint(equalTo: safe.centerXAnchor),
                reveal.topAnchor.constraint(equalTo: safe.topAnchor),
                reveal.widthAnchor.constraint(equalToConstant: 44),
                reveal.heightAnchor.constraint(equalToConstant: 44)
            ])
        }
        if navigationItem.leftBarButtonItem == nil, navigationController?.viewControllers.first === self {
            navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        }
        render()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        let scene = view.window?.windowScene
        NotificationCenter.default.addObserver(self, selector: #selector(start), name: UIScene.didActivateNotification, object: scene)
        NotificationCenter.default.addObserver(self, selector: #selector(stop), name: UIScene.willDeactivateNotification, object: scene)
        if scene?.activationState == .foregroundActive { start() }
        if expanded { becomeFirstResponder() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        NotificationCenter.default.removeObserver(self, name: UIScene.didActivateNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: UIScene.willDeactivateNotification, object: nil)
        stop()
    }

    @objc private func stop() {
        connection?.cancel()
        connection = nil
        unsubscribe()
    }

    private func unsubscribe() {
        subscription?.cancel()
        subscription = nil
        state = nil
        clearStream()
    }

    @objc private func start() {
        guard connection == nil, !threadID.isEmpty, environment.permissions.contains("orchestration:read") else { return }
        // A WebRTC peer can outlive the RPC connection that authorized the viewer.
        // Resume only after the host sends a fresh list of this thread's sessions.
        connection = Task { [weak self, rpc] in
            for await status in await rpc.statusUpdates() {
                guard !Task.isCancelled, let self else { return }
                unsubscribe()
                switch status {
                case .connected: subscribe()
                case .connecting, .disconnected, .closed:
                    if case .disconnected(let message, _) = status { failure = message }
                    render()
                }
            }
        }
    }

    private func subscribe() {
        failure = nil
        render()
        subscription = Task { [weak self, rpc, threadID] in
            do {
                for try await wire in try await rpc.stream("subscribeDeviceState") {
                    try Task.checkCancellation()
                    self?.apply(try DevicePreviewState(wire, threadID: threadID))
                }
                throw EnvironmentAuthError.invalidResponse
            } catch {
                guard !Task.isCancelled, let self else { return }
                unsubscribe()
                failure = error.localizedDescription
                render()
            }
        }
    }

    private func apply(_ next: DevicePreviewState) {
        let previous = selected
        let hadSelection = selectedID != nil
        state = next
        selectedID = selected?.id
        if previous?.target != selected?.target || previous?.physical != selected?.physical {
            reload()
        } else {
            render()
        }
        if hadSelection && selected == nil && operation == nil { onEmpty?() }
    }

    private func clearStream() {
        if expanded { hideControls(false) }
        reconnect?.cancel()
        reconnect = nil
        stream?.stop()
        stream?.removeFromSuperview()
        stream = nil
    }

    private func reload() {
        retried = false
        failure = nil
        if subscription == nil {
            guard connection != nil else { return }
            stop()
            Task { [rpc] in await rpc.wake() }
            start()
        } else { connect() }
    }

    private func connect() {
        clearStream()
        guard let selected else { return render() }
        let next = DeviceStreamView(device: selected, environment: environment)
        stream = next
        next.frame = content.bounds
        next.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        content.addSubview(next)
        next.onChange = { [weak self] in self?.render() }
        next.onFailure = { [weak self] ended in
            guard let self else { return }
            clearStream()
            if ended || retried {
                failure = ended ? String(localized: "The device lease ended.") : String(localized: "The device stream stopped.")
            } else {
                retried = true
                reconnect = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    self?.connect()
                }
            }
            render()
        }
        render()
        next.start()
    }

    private func render() {
        title = selected?.name ?? String(localized: "Devices")
        home.isEnabled = stream?.interactive == true
        navigationItem.rightBarButtonItems = selected?.allowsInput(environment.permissions) == true ? [options, home] : [options]
        notice.text = stream?.notice
        notice.isHidden = stream?.streaming != true || notice.text == nil
        if stream?.streaming == true {
            contentUnavailableConfiguration = nil
        } else {
            var config = UIContentUnavailableConfiguration.empty()
            config.image = UIImage(systemName: "iphone")
            if !environment.permissions.contains("orchestration:read") {
                config.text = String(localized: "No permission to read threads")
            } else if let failure {
                config.text = failure
                config.buttonProperties.primaryAction = UIAction(title: String(localized: "Reconnect")) { [weak self] _ in self?.reload() }
            } else if (state != nil && selected == nil) || threadID.isEmpty {
                config.text = String(localized: "No devices are open in this thread.")
            } else {
                config.text = String(localized: "Connecting to device…")
            }
            contentUnavailableConfiguration = config
        }
    }

    private func menu() -> [UIMenuElement] {
        guard let state else { return [] }
        var items: [UIMenuElement] = []
        if state.devices.count > 1 {
            items.append(UIMenu(options: .displayInline, children: state.devices.map { device in
                UIAction(title: device.name, subtitle: device.subtitle, state: device.id == selectedID ? .on : .off) { [weak self] _ in
                    self?.selectedID = device.id
                    self?.reload()
                }
            }))
        }
        if let device = selected {
            if !expanded {
                items.append(UIAction(title: String(localized: "Maximize device"), image: UIImage(systemName: "arrow.up.left.and.arrow.down.right")) { [weak self] _ in
                    self?.maximize()
                })
            } else if stream?.streaming == true {
                items.append(UIAction(title: String(localized: "Hide device controls"), image: UIImage(systemName: "chevron.up")) { [weak self] _ in
                    self?.hideControls(true)
                })
            }
            items.append(UIAction(title: String(localized: "Reload stream"), image: UIImage(systemName: "arrow.clockwise")) { [weak self] _ in
                self?.reload()
            })
            if device.allowsInput(environment.permissions) {
                func control(_ title: String, _ symbol: String, _ button: DeviceInput.Button) -> UIAction {
                    UIAction(title: title, image: UIImage(systemName: symbol), attributes: stream?.interactive == true ? [] : .disabled) { [weak self, weak stream] _ in
                        if self?.stream === stream { stream?.press(button) }
                    }
                }
                if device.target.platform == .android { items.append(control(String(localized: "Back"), "arrow.left", .back)) }
                items.append(control(String(localized: "App switcher"), "square.on.square", .switcher))
                if device.target.platform == .ios && !device.target.simlock {
                    items.append(control(String(localized: "Rotate device"), "arrow.clockwise", .rotate))
                }
            }
            if environment.permissions.contains("orchestration:operate"), !device.physical || device.target.simlock {
                let label = device.target.simlock ? String(localized: "Return device to the pool") : String(localized: "Shut down device")
                items.append(UIAction(title: label, image: UIImage(systemName: "power"),
                                      attributes: operation == nil ? .destructive : [.destructive, .disabled]) { [weak self] _ in
                    self?.confirmShutdown(device, label: label)
                })
            }
        }
        if state.supportsRetry && environment.permissions.contains("orchestration:operate") {
            for host in state.hosts {
                guard let id = host["id"].string, state.statuses[id]["status"] == "failed" else { continue }
                let name = host["label"].string ?? id
                items.append(UIAction(title: String(localized: "Retry \(name)")) { [weak self] _ in
                    self?.run("device.list", ["retryHostId": .string(id)])
                })
            }
        }
        if state.supportsInspection {
            items.append(UIAction(title: String(localized: "Check device tool versions")) { [weak self] _ in
                self?.run("device.list", ["inspectOnly": true])
            })
        }
        if selected != nil {
            items.append(UIAction(title: String(localized: "Device tool versions"), image: UIImage(systemName: "info.circle")) { [weak self] _ in
                self?.showVersions()
            })
        }
        return items
    }

    override var canBecomeFirstResponder: Bool { expanded }

    override func motionEnded(_ motion: UIEvent.EventSubtype, with event: UIEvent?) {
        if expanded, motion == .motionShake, stream?.streaming == true {
            hideControls(reveal.isHidden)
        } else {
            super.motionEnded(motion, with: event)
        }
    }

    private func hideControls(_ hidden: Bool) {
        guard expanded else { return }
        reveal.isHidden = !hidden
        navigationController?.setNavigationBarHidden(hidden, animated: false)
    }

    private func maximize() {
        let viewer = DevicePreviewViewController(rpc: rpc, environment: environment, threadID: threadID)
        viewer.expanded = true
        viewer.selectedID = selectedID
        viewer.onEmpty = { [weak viewer] in viewer?.dismiss(animated: true) }
        let nav = UINavigationController(rootViewController: viewer)
        nav.modalPresentationStyle = .fullScreen
        present(nav, animated: true)
    }

    private func confirmShutdown(_ device: ThreadDevice, label: String) {
        let message = device.target.simlock && !device.physical
            ? String(localized: "This ends all sessions and erases \(device.name).")
            : String(localized: "This ends all sessions for \(device.name).")
        let alert = UIAlertController(title: label, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: label, style: .destructive) { [weak self] _ in
            guard let self, selected?.target == device.target, environment.permissions.contains("orchestration:operate") else { return }
            run("device.shutdown", device.target.shutdown)
        })
        present(alert, animated: true)
    }

    private func run(_ method: String, _ payload: JSON) {
        let inspect = method == "device.list" && payload["inspectOnly"].bool == true
        guard operation == nil, inspect || environment.permissions.contains("orchestration:operate") else { return }
        let previous = selected?.target
        operation = Task { [weak self, rpc] in
            defer { self?.operation = nil }
            do {
                let result = try await rpc.call(method, payload)
                guard let self, viewIfLoaded?.window != nil else { return }
                if previous != nil, state?.devices.isEmpty == true { onEmpty?() }
                else if inspect, selected?.target == previous { showVersions(try DevicePreviewState(result, threadID: threadID)) }
                else if method == "device.list", failure != nil { reload() }
            } catch {
                if self?.viewIfLoaded?.window != nil { self?.reportFailure(error) }
            }
        }
    }

    private func showVersions(_ inspected: DevicePreviewState? = nil) {
        guard let state = inspected ?? state, let id = selectedID?.host, let host = state.hosts.first(where: { $0["id"].string == id }) else { return }
        var lines: [String] = []
        for (key, label) in [("hub", String(localized: "Device hub")), ("agent", String(localized: "Agent tools"))] {
            let tool = host["tools"][key]
            guard let required = tool["requiredVersion"].string else { continue }
            var info = [label, String(localized: "Required \(required)")]
            let installed = (tool["installedVersions"].array ?? []).compactMap(\.string).joined(separator: ", ")
            info.append(installed.isEmpty ? String(localized: "Not installed") : String(localized: "Installed \(installed)"))
            if let running = tool["runningVersion"].string { info.append(String(localized: "Running \(running)")) }
            lines.append(info.joined(separator: "\n"))
        }
        if lines.isEmpty { lines.append(String(localized: "Device tool versions have not been checked.")) }
        if let detail = host["toolInspectionError"].string ?? state.statuses[id]["detail"].string { lines.append(detail) }
        let alert = UIAlertController(title: host["label"].string, message: lines.joined(separator: "\n\n"), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        present(alert, animated: true)
    }
}
