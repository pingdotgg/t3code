import UIKit

final class TerminalViewController: UIViewController {
    private let rpc: RPCClient
    private let cwd: String
    private let worktreePath: String?
    private let canRead: Bool
    private let canOperate: Bool
    private var sessions: TerminalTabs
    private var selection: String?
    private var stopped = false
    private var writer: TerminalWriter? {
        didSet { if oldValue != nil { command?.invalidate() } }
    }
    private var attached: (tab: TerminalTab, subscription: RPCSubscription, restoration: TerminalRestoration?)?
    private var buffer: (session: TerminalRestoration, socket: Int, sequence: Int)?
    private enum Opening: Equatable {
        case initial, restoring(TerminalRestoration), active, unavailable
    }
    private var opening: Opening

    var restorableTerminal: TerminalRestoration? {
        guard canRead, hasSessionList, !stopped, !isReviewingCommand, terminalChat != nil,
              let attached, let terminal = attached.restoration,
              terminal.matches(attached.tab, cwd: cwd, worktreePath: worktreePath),
              sessions.tabs.contains(where: { terminal.matches($0, cwd: cwd, worktreePath: worktreePath) })
        else { return nil }
        return terminal
    }

    private var command: TerminalCommandReview?
    private var pendingScript: TerminalScriptRun?
    private var hasSessionList = false
    var isReviewingCommand: Bool { command != nil || pendingScript != nil || delivery?.state == .sending }
    static let insertionChanged = Notification.Name("TerminalViewController.insertionChanged")
    private var lastReviewingCommand = false
    private var acceptsInput: Bool {
        command == nil && pendingScript == nil && !(deliveryHere && delivery?.state == .sending)
    }
    private var metadata: Task<Void, Never>?
    private var attachment: Task<Void, Never>?
    private var connection: Task<Void, Never>?
    private var resizing: Task<Void, Never>?
    private var sentGrid: TerminalGrid?

    private let surface = TerminalSurface()
    // On the cover UIKit moves the buttons into a menu and uses their titles for the rows.
    private lazy var keyboard = UIBarButtonItem(primaryAction: UIAction(
        title: String(localized: "Show keyboard"), image: UIImage(systemName: "keyboard")
    ) { [weak self] _ in self?.surface.focus() })
    private let more = UIBarButtonItem(title: String(localized: "Terminal actions"),
                                       image: UIImage(systemName: "ellipsis.circle"), menu: nil)
    private let status = UILabel()
    private let retry = UIButton(configuration: .plain())
    private lazy var notice = UIStackView(arrangedSubviews: [status, retry])
    private let branch = UILabel()
    private lazy var context = UIStackView(arrangedSubviews: [branch, surface.historyKey])
    // A system input accessory spans both panes. VoiceOver needs the keys outside the output element.
    private lazy var stack = UIStackView(arrangedSubviews: [notice, context, surface, surface.keys])
    private lazy var bottomLimit = stack.bottomAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.bottomAnchor)

    init(rpc: RPCClient, environment: SavedEnvironment, cwd: String, threadID: String, worktreePath: String? = nil,
         restoringTerminal: TerminalRestoration? = nil) {
        self.rpc = rpc
        self.cwd = cwd
        self.worktreePath = worktreePath
        canRead = environment.permissions.contains("terminal:read")
        canOperate = environment.permissions.contains("terminal:operate")
        sessions = TerminalTabs(threadID: threadID)
        opening = restoringTerminal.map(Opening.restoring) ?? .initial
        selection = restoringTerminal?.id
        super.init(nibName: nil, bundle: nil)
        title = String(localized: "Terminal")
    }

    required init?(coder: NSCoder) { nil }

    deinit {
        metadata?.cancel()
        attachment?.cancel()
        connection?.cancel()
        resizing?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        NotificationCenter.default.addObserver(self, selector: #selector(preferencesChanged),
                                               name: ReadingPreferences.didChange, object: nil)
        surface.fontSize = ReadingPreferences().terminalSize
        keyboard.accessibilityLabel = keyboard.title
        more.accessibilityLabel = more.title
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.rightBarButtonItems = canOperate ? [more, keyboard] : [more]

        status.font = .preferredFont(forTextStyle: .subheadline)
        status.adjustsFontForContentSizeCategory = true
        status.textColor = .secondaryLabel
        status.numberOfLines = 0
        retry.addAction(UIAction { [weak self] _ in self?.retryConnection() }, for: .touchUpInside)
        retry.setContentCompressionResistancePriority(.required, for: .horizontal)
        retry.setContentHuggingPriority(.required, for: .horizontal)
        let minimumHeight = retry.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        minimumHeight.priority = .init(999)
        minimumHeight.isActive = true
        notice.isLayoutMarginsRelativeArrangement = true
        notice.directionalLayoutMargins = .init(top: 0, leading: 10, bottom: 0, trailing: 10)

        context.isHidden = true
        context.spacing = 10
        context.isLayoutMarginsRelativeArrangement = true
        context.directionalLayoutMargins = .init(top: 2, leading: 2, bottom: 5, trailing: 2)
        branch.lineBreakMode = .byTruncatingMiddle
        branch.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for label in [branch, surface.historyKey] {
            label.font = UIFontMetrics(forTextStyle: .footnote).scaledFont(
                for: .systemFont(ofSize: 13, weight: .medium), maximumPointSize: 18)
            label.adjustsFontForContentSizeCategory = true
        }
        surface.alpha = 0
        surface.onInput = { [weak self] text, reply in
            guard let self, reply || acceptsInput else { return }
            writer?.write(text, as: reply ? .reply : .keys)
        }
        surface.onPaste = { [weak self] in self?.pasteText() }
        surface.fileActions = { [weak self] in self?.fileActions(in: $0) ?? [] }
        surface.attachAction = { [weak self] in self?.attachAction(for: $0) }
        surface.onSelectText = { [weak self] text in
            guard let self else { return }
            let controller = TerminalTextSelectionViewController(
                text: text, font: .monospacedSystemFont(ofSize: max(14, surface.fontSize), weight: .regular))
            let nav = HorizontalNavigation(rootViewController: controller)
            (navigationController as? ThreadTools)?.placeSheet(nav)
            present(nav, animated: true)
        }
        surface.onResize = { [weak self] _ in self?.sendSizeIfNeeded() }
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        let bottom = stack.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        bottom.priority = .init(999)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 6),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -6),
            stack.topAnchor.constraint(equalTo: safe.topAnchor),
            bottom, bottomLimit,
        ])
        show(String(localized: "Connecting…"))
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        surface.fitKeys(for: self)
        #if canImport(UIKit, _version: 9127.0.85)
        guard #available(iOS 27.1, *), view.window != nil else { return }
        let clearance = WorkspaceGeometry.composerInsets(
            bounds: view.bounds, safe: view.safeAreaInsets,
            divisions: view.reservedRegions(kind: .division).map(\.frame), occlusions: [],
            controlsHeight: surface.keys.isHidden ? 0 : surface.keys.bounds.height,
            keyboardTop: view.keyboardLayoutGuide.layoutFrame.minY)
        if bottomLimit.constant != -clearance.bottom { bottomLimit.constant = -clearance.bottom }
        #endif
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        connect()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // Keep the edited line with this tool. Its next attachment needs a fresh review.
        command?.invalidate()
        cancelPendingScript()
        disconnect()
    }

    private func connect() {
        disconnect()
        guard canRead || canOperate else {
            show(String(localized: "You do not have terminal access."))
            return
        }
        connection = Task { [weak self, rpc] in
            for await event in await rpc.statusUpdates() {
                guard !Task.isCancelled else { return }
                if case .disconnected = event, self?.opening != .unavailable {
                    self?.writer = nil
                    self?.show(String(localized: "Reconnecting…"))
                }
            }
        }
        guard canRead else {
            if let pendingScript { startNewTerminal(script: pendingScript) }
            else if opening == .initial { attach("term-1", start: true) }
            else if opening == .active, let selection { attach(selection) }
            else { restorationUnavailable() }
            return
        }
        metadata = Task { [weak self, rpc] in
            do {
                for try await event in try await rpc.stream("subscribeTerminalMetadata", [:]) {
                    guard !Task.isCancelled else { return }
                    self?.receiveMetadata(event)
                }
            } catch {
                if !Task.isCancelled {
                    if self?.hasSessionList == false { self?.cancelPendingScript() }
                    self?.show(error.localizedDescription, action: .retry)
                }
            }
        }
    }

    private func disconnect() {
        hasSessionList = false
        metadata?.cancel()
        connection?.cancel()
        detach()
    }

    private func detach() {
        attachment?.cancel()
        attachment = nil
        resizing?.cancel()
        resizing = nil
        writer = nil
        attached = nil
        surface.isWritable = false
        keyboard.isEnabled = false
        more.isEnabled = false
        stopped = false
        sentGrid = nil
    }

    private func receiveMetadata(_ event: JSON) {
        guard sessions.receive(event) else { return }
        if delivery != nil { refreshNotice() }
        if !hasSessionList {
            hasSessionList = true
            if let pendingScript {
                startNewTerminal(script: pendingScript)
                return
            }
        }
        // The metadata snapshot and a lookup failure can arrive in either order after a restart.
        if opening == .unavailable {
            restorationUnavailable()
        } else if case .restoring(let terminal) = opening {
            guard selection == terminal.id,
                  sessions.tabs.contains(where: { terminal.matches($0, cwd: cwd, worktreePath: worktreePath) }) else {
                restorationUnavailable()
                return
            }
            if attachment == nil { attach(terminal.id, restoring: terminal) }
            else { updateControls() }
        } else if event["type"] == "remove", event["terminalId"].string == selection {
            closed()
        } else if attachment == nil {
            if let selection {
                guard sessions.tabs.contains(where: { $0.id == selection }) else {
                    restorationUnavailable()
                    return
                }
                attach(selection)
            } else if let id = sessions.preferred {
                attach(id)
            } else if opening == .initial && canOperate {
                attach(sessions.nextID, start: true)
            } else {
                selection = nil
                buffer = nil
                surface.alpha = 0
                show(String(localized: "No open terminals."), action: canOperate ? .create : nil)
            }
        } else {
            updateControls()
        }
    }

    private func restorationUnavailable() {
        detach()
        opening = .unavailable
        selection = nil
        buffer = nil
        surface.alpha = 0
        show(String(localized: "The previous terminal is no longer available."), action: canOperate ? .create : nil)
    }

    private func target(_ id: String) -> JSON {
        ["threadId": .string(sessions.threadID), "terminalId": .string(id)]
    }

    private func attach(_ id: String, start: Bool = false, restoring: TerminalRestoration? = nil,
                        requestedBy review: TerminalCommandReview? = nil,
                        script run: TerminalScriptRun? = nil) {
        let origin = review == nil ? nil : activeChat
        let socket = origin?.terminalSocket
        if let selection, selection != id { command?.invalidate() }
        if run == nil { cancelPendingScript() }
        detach()
        opening = restoring.map(Opening.restoring) ?? .active
        pendingScript = run
        selection = id
        var parameters = target(id)
        parameters["maxHistoryBytes"] = 524288
        // Keep this tab visible but read-only until the host confirms its generation.
        if !start, restoring == nil, let buffer, bufferedChat != nil {
            parameters["afterSequence"] = .number(Double(buffer.sequence))
            parameters["sessionGeneration"] = .string(buffer.session.generation)
            show(nil)
        } else {
            buffer = nil
            surface.alpha = 0
            show(String(localized: "Connecting…"))
        }
        // Supplying cwd can create a missing shell, including when reopening a tab from the list.
        if canOperate, start {
            if let tab = sessions.tabs.first(where: { $0.id == id }) {
                parameters["cwd"] = .string(tab.cwd)
                parameters["worktreePath"] = tab.worktreePath.map(JSON.string) ?? .null
            } else {
                parameters["cwd"] = .string(cwd)
                parameters["worktreePath"] = worktreePath.map(JSON.string) ?? .null
                run?.script.configure(&parameters, worktreePath: worktreePath)
            }
            parameters["restartIfNotRunning"] = true
            if let grid = surface.grid { parameters = grid.applying(to: parameters) }
        }
        let method = canOperate ? "terminal.attach" : "terminal.observe"
        attachment = Task { [weak self, weak review, weak origin, rpc, parameters, startsScript = run != nil] in
            do {
                let events = try await rpc.stream(method, parameters) { ($0, $1) }
                var first = true
                for try await (event, subscription) in events {
                    guard !Task.isCancelled else { return }
                    self?.receive(event, id: id, subscription: subscription)
                    if first, startsScript, let self, let pendingScript {
                        sendScript(pendingScript, to: id, firstEvent: event)
                    }
                    // Only the first snapshot of a tab created from this review can go straight to Insert.
                    if first, event["type"] == "snapshot", let self, let review, command === review,
                       view.window != nil, selection == id, activeChat === origin,
                       let writer, writer.subscription.socketID == socket {
                        if let (chat, writer) = refreshReview() { review.reviewed(writer, in: chat) }
                    }
                    first = false
                }
            } catch {
                guard !Task.isCancelled, let self else { return }
                cancelPendingScript()
                if (error as? RPCError)?.detail["_tag"] == "TerminalSessionLookupError" {
                    // A host restart can remove the shell before the next metadata snapshot arrives.
                    restorationUnavailable()
                } else {
                    writer = nil
                    show(error.localizedDescription, action: .retry)
                }
            }
        }
    }

    private func receive(_ event: JSON, id: String, subscription: RPCSubscription) {
        switch event["type"] {
        case "snapshot", "restarted":
            let snapshot = event["snapshot"]
            let tab = TerminalTab(snapshot, threadID: sessions.threadID)
            let terminal = TerminalRestoration(snapshot)
            if case .restoring(let restoringTerminal) = opening {
                guard let tab, let terminal, terminal.generation == restoringTerminal.generation,
                      restoringTerminal.matches(tab, cwd: cwd, worktreePath: worktreePath) else {
                    restorationUnavailable()
                    return
                }
            }
            writer = nil
            attached = nil
            sentGrid = nil
            resizing?.cancel()
            resizing = nil
            view.layoutIfNeeded()
            let history = snapshot["history"].string ?? ""
            if snapshot["incremental"] == true {
                guard let buffer, let tab, buffer.socket == subscription.socketID,
                      buffer.session == terminal, buffer.session.matches(tab, cwd: cwd, worktreePath: worktreePath),
                      let sequence = snapshot["sequence"].int, sequence >= buffer.sequence else {
                    self.buffer = nil
                    attach(id)
                    return
                }
                surface.updateSharedGrid(snapshot)
                surface.replay(history)
            } else if !surface.reset(history: history, size: snapshot) {
                buffer = nil
                show(String(localized: "Could not start the terminal display."), action: .retry)
                return
            }
            buffer = nil
            if let terminal, let tab, terminal.matches(tab, cwd: cwd, worktreePath: worktreePath),
               let sequence = snapshot["sequence"].int {
                buffer = (terminal, subscription.socketID, sequence)
            }
            // After the first verified snapshot, a restart or close is a normal live tab change.
            opening = .active
            surface.alpha = 1
            if let tab { attached = (tab, subscription, terminal) }
            stopped = snapshot["status"] == "exited" || snapshot["status"] == "error"
            if stopped {
                showExit(snapshot)
            } else if canOperate {
                var destination = target(id)
                if snapshot["supportsConditionalWrites"].bool == true, snapshot["pid"].int != nil {
                    destination["expectedPid"] = snapshot["pid"]
                }
                writer = TerminalWriter(rpc: rpc, target: destination, subscription: subscription) { [weak self] error in
                    self?.show(error.localizedDescription, action: .retry)
                }
                if command != nil { surface.showPrompt() }
                command?.hasOutput = surface.hasOutput
                show(nil)
                sendSizeIfNeeded()
            } else {
                show(String(localized: "Read only"))
            }
        case "output":
            if let data = event["data"].string { surface.feed(data) }
            if let sequence = event["sequence"].int { buffer?.sequence = sequence }
            else { buffer = nil }
            if command?.hasOutput == false { command?.hasOutput = surface.hasOutput }
        case "activity":
            surface.updateSharedGrid(event)
        case "cleared":
            guard selection == id, attached?.tab.id == id, attached?.subscription == subscription,
                  event["threadId"].string == sessions.threadID, event["terminalId"].string == id else { return }
            buffer = nil
            if let generation = event["sessionGeneration"].string, !generation.isEmpty {
                attached?.restoration?.generation = generation
            } else {
                attached?.restoration = nil
            }
            activeChat?.workspace?.rememberTool()
            _ = surface.reset(history: event["pendingControlSequence"].string ?? "")
            updateContext()
            command?.hasOutput = surface.hasOutput
        case "closed":
            closed()
        case "exited", "error":
            buffer = nil
            writer = nil
            resizing?.cancel()
            resizing = nil
            stopped = true
            showExit(event)
        default:
            break
        }
    }

    private func showExit(_ event: JSON) {
        let message: String
        if let error = event["error"].string ?? event["message"].string {
            message = error
        } else if let signal = event["exitSignal"].int, signal > 0 {
            message = String(localized: "The shell stopped on signal \(signal).")
        } else if let code = event["exitCode"].int, code != 0 || (!deliveryHere && pendingScript == nil) {
            message = String(localized: "The shell exited with code \(code).")
        } else {
            message = String(localized: "The shell exited.")
        }
        show(message, action: canOperate ? .restart : nil)
    }

    private func closed() {
        cancelPendingScript()
        if deliveryHere {
            restorationUnavailable()
            return
        }
        if case .restoring = opening {
            restorationUnavailable()
            return
        }
        let previous = selection
        command?.invalidate()
        detach()
        selection = nil
        buffer = nil
        surface.alpha = 0
        if let next = sessions.tabs.first(where: { $0.id != previous }) {
            attach(next.id)
        } else {
            show(String(localized: "Terminal closed."), action: canOperate ? .create : nil)
        }
    }

    private enum NoticeAction {
        case retry, create, restart

        var title: String {
            switch self {
            case .retry: String(localized: "Reconnect")
            case .create: String(localized: "New Terminal")
            case .restart: String(localized: "Restart")
            }
        }
    }

    private var noticeAction: NoticeAction?
    private var terminalMessage: String?

    // The write belongs to the script tab. Switching the output stream must not cancel its reply.
    private enum Delivery {
        case sending, notSent, unconfirmed

        var title: String {
            switch self {
            case .sending: String(localized: "Sending…")
            case .notSent: String(localized: "Script not sent")
            case .unconfirmed: String(localized: "Delivery unconfirmed")
            }
        }
    }

    private var delivery: (id: String?, label: String, state: Delivery)? {
        didSet {
            guard isViewLoaded else { return }
            refreshNotice()
            updateControls()
        }
    }
    private var deliveryHere: Bool { delivery != nil && delivery?.id == selection }
    private var otherScriptTab: String? {
        guard let id = delivery?.id, id != selection, sessions.tabs.contains(where: { $0.id == id }) else { return nil }
        return id
    }

    var unconfirmedScriptTab: String? { delivery?.state == .unconfirmed ? delivery?.label : nil }

    func revealUnconfirmedScript() {
        guard unconfirmedScriptTab != nil, let otherScriptTab else { return }
        if hasSessionList { attach(otherScriptTab) }
        else { selection = otherScriptTab }
    }

    private func cancelPendingScript() {
        guard pendingScript != nil else { return }
        pendingScript = nil
        delivery = (selection, tabLabel, .notSent)
    }

    private func retryConnection() {
        cancelPendingScript()
        switch noticeAction {
        case .retry: connect()
        case .create: if canOperate { startNewTerminal() }
        case .restart:
            if canOperate, stopped, let selection {
                if deliveryHere, delivery?.state == .notSent { delivery = nil }
                attach(selection, start: true)
            }
        case nil:
            if let otherScriptTab { attach(otherScriptTab) }
            else if delivery?.state != .sending { delivery = nil }
        }
    }

    func run(_ script: TerminalScriptRun) {
        guard canOperate, !isReviewingCommand else { return }
        if unconfirmedScriptTab != nil {
            revealUnconfirmedScript()
            return
        }
        if delivery != nil { delivery = nil }
        // Opening Terminal from chat can precede its first session list.
        pendingScript = script
        if hasSessionList || (!canRead && connection != nil) { startNewTerminal(script: script) }
    }

    private func startNewTerminal(requestedBy review: TerminalCommandReview? = nil, script: TerminalScriptRun? = nil) {
        if let script, !script.isCurrent(in: activeChat) {
            pendingScript = nil
            show(String(localized: "This script changed. Choose it again."))
            return
        }
        // Two clients can choose the same next number before metadata catches up.
        command?.invalidate()
        attach(sessions.nextID + "-" + UUID().uuidString, start: true, requestedBy: review, script: script)
    }

    private func sendScript(_ run: TerminalScriptRun, to id: String, firstEvent: JSON) {
        pendingScript = nil
        guard firstEvent["type"] == "snapshot", firstEvent["snapshot"]["status"] == "running",
              let tab = attached?.tab, tab.id == id, selection == id, tab.cwd.utf8.elementsEqual(cwd.utf8),
              tab.worktreePath == worktreePath, view.window != nil, command == nil, let writer,
              run.isCurrent(in: activeChat), let project = activeChat?.project, writer.subscription.socketID == run.socket else {
            delivery = (id, tabLabel, .notSent)
            return
        }
        guard writer.checksProcess else {
            show(String(localized: "This server cannot verify the terminal process. Copy the command instead."))
            return
        }
        guard firstEvent["snapshot"]["supportsCheckoutWrites"].bool == true else {
            show(String(localized: "This server can’t verify the checkout. Update it to run scripts."))
            return
        }
        delivery = (id, tabLabel, .sending)
        Task { [weak self, rpc, cwd, worktreePath] in
            guard self?.writer === writer, run.isCurrent(in: self?.activeChat) else {
                self?.delivery?.state = .notSent
                return
            }
            do {
                try await writer.writeScript(run.script, checkout: run.checkout)
                self?.delivery = nil
            } catch {
                switch (error as? RPCError)?.detail["_tag"].string {
                case "TerminalProcessChangedError", "TerminalNotRunningError", "TerminalSessionLookupError":
                    self?.delivery?.state = .notSent
                case "TerminalCheckoutChangedError":
                    self?.delivery?.state = .notSent
                    // The host has already refused the write. This lookup only explains the refusal.
                    guard self?.writer === writer else { return }
                    let status = try? await rpc.checkoutStatus(in: cwd, project: project, worktreePath: worktreePath,
                                                              whileActive: writer.subscription)
                    guard let self, self.writer === writer, delivery?.id == id else { return }
                    showCheckoutWarning(run, status: status)
                default:
                    self?.delivery?.state = .unconfirmed
                }
            }
        }
    }

    private func showCheckoutWarning(_ run: TerminalScriptRun, status: JSON?) {
        let title = String(localized: "Script not sent")
        let message = run.checkoutWarning(status)
        guard let chat = activeChat, view.window != nil, presentedViewController == nil else {
            show(title + "\n" + message)
            return
        }
        let canOpen = chat.workspace?.availableActions(for: chat).contains(.changes) == true
        let alert = paneConfirmation(title: title, message: message, cancel: canOpen ? String(localized: "Cancel") : String(localized: "OK"))
        if canOpen {
            alert.addAction(UIAlertAction(title: String(localized: "Open Changes"), style: .default) { [weak self, weak chat] _ in
                guard let self, let chat, activeChat === chat, chat.checkoutSocket == run.socket else { return }
                chat.workspace?.runTool(.changes, from: chat)
            })
        }
        present(alert, animated: true)
    }

    private func sendSizeIfNeeded() {
        guard writer != nil, resizing == nil, let id = selection, let grid = surface.grid, grid != sentGrid else { return }
        sentGrid = grid
        let payload = grid.applying(to: target(id))
        resizing = Task { [weak self, rpc] in
            do {
                _ = try await rpc.call("terminal.resize", payload)
            } catch {
                if !Task.isCancelled { self?.show(error.localizedDescription, action: .retry) }
            }
            guard !Task.isCancelled else { return }
            self?.resizing = nil
            self?.sendSizeIfNeeded()
        }
    }

    private func show(_ message: String?, action: NoticeAction? = nil) {
        terminalMessage = message
        noticeAction = action
        refreshNotice()
        updateControls()
    }

    private func refreshNotice() {
        let warning: String?
        if let delivery, otherScriptTab != nil {
            warning = delivery.label + " · " + delivery.state.title
        } else {
            switch delivery?.state {
            case .sending, nil: warning = nil
            case .notSent:
                warning = terminalMessage == nil
                    ? String(localized: "Script not sent. Check the terminal and choose the script again.")
                    : String(localized: "Script not sent")
            case .unconfirmed:
                warning = String(localized: "The host didn’t confirm the script. Check the terminal before running it again.")
            }
        }
        let resolve = otherScriptTab == nil ? String(localized: "Dismiss") : String(localized: "Show")
        let action = noticeAction?.title ?? (warning == nil ? nil : resolve)
        status.text = [warning, terminalMessage].compactMap { $0 }.joined(separator: "\n")
        status.textColor = warning == nil || delivery?.state == .sending ? .secondaryLabel : .warningInk
        status.isHidden = warning == nil && terminalMessage == nil
        retry.configuration?.title = action
        retry.isHidden = action == nil
        notice.isHidden = status.isHidden && retry.isHidden
    }

    @objc private func preferencesChanged() {
        surface.fontSize = ReadingPreferences().terminalSize
        updateControls()
    }

    private var tabLabel: String {
        sessions.tabs.first(where: { $0.id == selection })?.label ?? attached?.tab.label ?? String(localized: "Terminal")
    }

    private func updateControls() {
        if lastReviewingCommand != isReviewingCommand {
            lastReviewingCommand = isReviewingCommand
            NotificationCenter.default.post(name: Self.insertionChanged, object: self)
        }
        refreshReview()
        surface.isWritable = writer != nil && acceptsInput
        keyboard.isEnabled = surface.isWritable
        navigationItem.title = tabLabel
        (navigationController as? ThreadTools)?.updateMachineSubtitle(self)
        var choices = sessions.tabs.map { tab in
            let result = delivery?.id == tab.id ? delivery?.state : nil
            let folder = visibleApprovalText(tab.startingFolder(in: cwd))
            let action = UIAction(
                title: tab.label, subtitle: result?.title ?? (tab.running ? String(localized: "Started in \(folder)") : String(localized: "Exited")),
                image: result == nil || result == .sending ? nil : UIImage(systemName: "exclamationmark.triangle"),
                state: tab.id == selection ? .on : .off
            ) { [weak self] _ in
                guard let self, selection != tab.id, sessions.tabs.contains(tab) else { return }
                attach(tab.id)
            }
            if result == nil && tab.running { action.accessibilityValue = visibleApprovalText(tab.cwd) }
            return action
        }
        if let tab = attached?.tab, tab.id == selection {
            choices.append(UIAction(title: String(localized: "Folder path"), image: UIImage(systemName: "folder")) {
                [weak self] _ in
                guard let self, attached?.tab == tab else { return }
                let path = visibleApprovalText(tab.cwd)
                let alert = paneConfirmation(title: tabLabel, message: String(localized: "Started in \(path)"), cancel: String(localized: "Close"))
                alert.addAction(UIAlertAction(title: String(localized: "Copy full path"), style: .default) { _ in
                    UIPasteboard.general.string = tab.cwd
                })
                present(alert, animated: true)
            })
        }
        if canOperate {
            choices.append(
                UIAction(title: String(localized: "New Terminal"), image: UIImage(systemName: "plus")) { [weak self] _ in
                    self?.startNewTerminal()
                })
        }
        navigationItem.titleMenuProvider = { [weak self] _ in
            var items: [UIMenuElement] = choices
            if let self, let scripts = activeChat?.projectScriptsMenu(in: self) { items.append(scripts) }
            return items.isEmpty ? nil : UIMenu(title: self?.projectTitle ?? "", children: items)
        }

        let range = ReadingPreferences.terminalRange
        let step = ReadingPreferences.terminalStep
        let smaller = max(range.lowerBound, surface.fontSize - step)
        let larger = min(range.upperBound, surface.fontSize + step)
        let automatic = ReadingPreferences().terminal == nil
        var actions: [UIMenuElement] = [
            UIDeferredMenuElement.uncached { [weak self] done in
                guard let self else { done([]); return }
                var items = fileActions(in: surface.diagnosticText)
                if let action = attachAction(for: surface.visibleText) { items.append(action) }
                done(items)
            },
            UIMenu(
                title: String(localized: "Text size"), options: .displayInline,
                children: [
                    UIAction(
                        title: String(localized: "Smaller"), subtitle: ReadingPreferences.points(smaller),
                        image: UIImage(systemName: "textformat.size.smaller"),
                        attributes: surface.fontSize <= range.lowerBound ? .disabled : []
                    ) { _ in
                        ReadingPreferences.update { $0.terminal = smaller }
                    },
                    UIAction(
                        title: String(localized: "Larger"), subtitle: ReadingPreferences.points(larger),
                        image: UIImage(systemName: "textformat.size.larger"),
                        attributes: surface.fontSize >= range.upperBound ? .disabled : []
                    ) { _ in
                        ReadingPreferences.update { $0.terminal = larger }
                    },
                    UIAction(
                        title: String(localized: "Follow text size"), state: automatic ? .on : .off
                    ) { _ in
                        ReadingPreferences.update { $0.terminal = nil }
                    },
                ]),
            UIAction(title: String(localized: "Select Text"), image: UIImage(systemName: "text.cursor")) { [weak self] _ in
                self?.surface.selectText()
            },
        ]
        if surface.isWritable {
            actions.append(
                UIAction(title: String(localized: "Paste"), image: UIImage(systemName: "doc.on.clipboard")) { [weak self] _ in
                    self?.pasteText()
                })
            actions.append(
                UIAction(title: String(localized: "Interrupt"), image: UIImage(systemName: "stop")) { [weak self] _ in
                    self?.surface.send("\u{3}")
                })
        }
        if canOperate, let selection {
            actions.append(
                UIAction(title: String(localized: "Clear History"), image: UIImage(systemName: "eraser")) { [weak self] _ in
                    self?.confirm(
                        String(localized: "Clear terminal history?"),
                        message: String(localized: "This clears the shared scrollback."), action: String(localized: "Clear")
                    ) { owner in
                        owner.mutate("terminal.clear", id: selection)
                    }
                })
            actions.append(
                UIAction(
                    title: String(localized: "Close Terminal"), image: UIImage(systemName: "xmark.circle"),
                    attributes: .destructive
                ) { [weak self] _ in
                    self?.confirm(
                        String(localized: "Close terminal?"),
                        message: String(localized: "This stops its processes on all devices."), action: String(localized: "Close")
                    ) { owner in
                        owner.mutate("terminal.close", id: selection)
                    }
                })
        }
        more.menu = UIMenu(children: actions)
        more.isEnabled = attached != nil && selection != nil && surface.alpha > 0
        // The session list, first snapshot and end of script review can arrive in any order.
        activeChat?.workspace?.rememberTool()
    }

    private func mutate(_ method: String, id: String) {
        let payload = target(id)
        Task { [weak self, rpc] in
            do { _ = try await rpc.call(method, payload) } catch {
                self?.show(error.localizedDescription, action: .retry)
            }
        }
    }

    func review(_ code: String, from chat: ChatController, socket: Int) {
        loadViewIfNeeded()
        guard !isReviewingCommand else { return }
        let review = TerminalCommandReview(code, chat: chat, socket: socket)
        command = review
        stack.addArrangedSubview(review)
        review.cancel.addAction(UIAction { [weak self, weak review] _ in
            if let self, let review, command === review { endReview() }
        }, for: .primaryActionTriggered)
        review.newTerminal.addAction(UIAction { [weak self, weak review] _ in
            guard let self, let review, command === review, view.window != nil else { return }
            refreshReview()
            if review.newTerminal.isEnabled { startNewTerminal(requestedBy: review) }
        }, for: .primaryActionTriggered)
        review.reviewAgain.addAction(UIAction { [weak self, weak review] _ in
            guard let self, let review, command === review, view.window != nil,
                  let (chat, writer) = refreshReview(), surface.hasOutput else { return }
            surface.showPrompt()
            review.reviewed(writer, in: chat)
        }, for: .primaryActionTriggered)
        review.insert.addAction(UIAction { [weak self, weak review] _ in
            guard let self, let review, command === review, view.window != nil else { return }
            review.hasOutput = surface.hasOutput
            guard let (chat, writer) = refreshReview(), let text = review.approvedLine(for: writer, in: chat) else { return }
            writer.write(text, as: .insertion)
            endReview()
            surface.focus()
        }, for: .primaryActionTriggered)
        surface.showPrompt()
        review.hasOutput = surface.hasOutput
        updateControls()
    }

    private var activeChat: ChatController? {
        guard navigationController?.topViewController === self,
              let chat = (navigationController as? ThreadTools)?.activeSource,
              chat.rpc === rpc, chat.threadID == sessions.threadID,
              chat.thread?.worktreePath == worktreePath, chat.cwd.utf8.elementsEqual(cwd.utf8) else { return nil }
        return chat
    }

    private var terminalChat: ChatController? {
        guard viewIfLoaded?.window != nil, let chat = activeChat, let attached, attached.tab.id == selection,
              attached.tab.cwd.utf8.elementsEqual(cwd.utf8), attached.tab.worktreePath == worktreePath,
              chat.workspace?.socketID == attached.subscription.socketID else { return nil }
        return chat
    }

    private var bufferedChat: ChatController? {
        guard let chat = activeChat, let buffer, selection == buffer.session.id,
              chat.workspace?.socketID == buffer.socket,
              sessions.tabs.contains(where: { buffer.session.matches($0, cwd: cwd, worktreePath: worktreePath) })
        else { return nil }
        return chat
    }

    // The tab can predate a move to another checkout. Its shell can also change
    // directory, so identify the owning project without promising the current path.
    var projectTitle: String? {
        (terminalChat ?? bufferedChat)?.checkoutProject
    }

    func updateContext() {
        guard isViewLoaded else { return }
        let name = (terminalChat ?? bufferedChat)?.thread?.branch
        branch.text = name.map { String(localized: "Thread") + " · " + visibleApprovalText($0) }
        branch.isHidden = name == nil
        context.isHidden = surface.alpha == 0 || (name == nil && surface.historyKey.isHidden)
    }

    private func attachAction(for text: String) -> UIAction? {
        guard let chat = terminalChat, chat.canCompose, chat.thread?.archivedAt == nil,
              let attached, text.contains(where: { !$0.isWhitespace }) else { return nil }
        let label = tabLabel
        let disabled = chat.composer.editingQueuedRunID != nil || chat.composer.sendBusy || chat.composer.pendingSend != nil
        return UIAction(title: String(localized: "Attach output to chat"), image: UIImage(systemName: "paperclip"),
                        attributes: disabled ? .disabled : []) { [weak self, weak chat] _ in
            guard let self, let chat, terminalChat === chat, self.attached?.subscription == attached.subscription else { return }
            surface.endEditing(true)
            let picker = TerminalContextViewController(text: text, terminalID: attached.tab.id, label: label)
            picker.onAttach = { [weak self, weak chat, weak picker] record in
                // A full-screen sheet can detach the terminal stream. The captured lines belong to this chat and tab.
                guard let self, let chat, activeChat === chat, chat.canCompose, chat.thread?.archivedAt == nil,
                      selection == attached.tab.id else { throw WorkspaceError.unavailable }
                try chat.composer.insertTerminalContext(record)
                picker?.dismiss(animated: true) { [weak self, weak chat] in
                    guard let self, let chat, activeChat === chat else { return }
                    (navigationController?.parent as? ToolPane)?.showThread()
                    chat.focusComposerIfVisible()
                }
            }
            let nav = HorizontalNavigation(rootViewController: picker)
            (navigationController as? ThreadTools)?.placeSheet(nav)
            present(nav, animated: true)
        }
    }

    private var fileChat: ChatController? {
        guard let chat = terminalChat, chat.workspace?.availableActions(for: chat).contains(.files) == true else { return nil }
        return chat
    }

    private func fileActions(in text: String) -> [UIMenuElement] {
        guard let chat = fileChat, let subscription = attached?.subscription, CheckoutPath.root(cwd) != nil else { return [] }
        let destination = chat.checkoutLabel
        let files = WorkspaceFiles(rpc: rpc, environment: chat.environment, cwd: cwd)
        let current = { [weak self, weak chat] () -> ChatController? in
            guard let self, let chat, fileChat === chat, attached?.subscription == subscription else { return nil }
            return chat
        }
        let locations = TerminalLocation.visible(in: text, cwd: cwd)
        guard !locations.isEmpty else { return [] }
        let items: [UIMenuElement] = locations.map { location in
            let file = (location.path as NSString).lastPathComponent
            let folder = (location.path as NSString).deletingLastPathComponent
            let position = String(location.line) + (location.column.map { ":\($0.number)" } ?? "")
            let label = "\(file) · \(position)"
            func open(_ path: String, title: String, subtitle: String) -> UIAction {
                UIAction(title: title, subtitle: subtitle, image: UIImage(systemName: "doc")) { _ in
                    current()?.files(path: path, line: location.line, column: location.column)
                }
            }
            if location.absolute {
                return open(location.path, title: file, subtitle: folder.isEmpty ? position : "\(position) · \(folder)")
            }

            let choices = UIDeferredMenuElement.uncached { done in
                Task { @MainActor in
                    guard current() != nil else { done([]); return }
                    let result = try? await files.list(directory: "", query: location.path, contents: false)
                    guard current() != nil else { done([]); return }
                    let paths = (result?.entries ?? []).compactMap { entry in
                        !entry.folder && location.matches(entry.path) ? entry.path : nil
                    }
                    // Keep the first differing folder visible even in a narrow menu.
                    var shared = ""
                    if paths.count > 1 {
                        let prefix = paths.dropFirst().reduce(paths[0]) { $0.commonPrefix(with: $1, options: .literal) }
                        if let slash = prefix.lastIndex(of: "/") { shared = String(prefix[...slash]) }
                    }
                    var actions = paths.map { path in
                        let directory = (String(path.dropFirst(shared.count)) as NSString).deletingLastPathComponent
                        return open(path, title: directory.isEmpty ? "./" : directory, subtitle: label)
                    }
                    if actions.isEmpty || result?.truncated == true {
                        let detail: String
                        if result?.truncated == true {
                            detail = String(localized: "Only the first results are shown. Refine your search to see more.")
                        } else {
                            detail = result == nil ? String(localized: "Couldn’t load files") : String(localized: "No matches")
                        }
                        actions.append(UIAction(title: String(localized: "Files"), subtitle: detail,
                                                image: UIImage(systemName: "folder")) { _ in current()?.files() })
                    }
                    let heading = shared.isEmpty ? destination : "\(destination) / \(shared.dropLast())"
                    done([UIMenu(title: heading, options: .displayInline, children: actions)])
                }
            }
            let subtitle = locations.count > 1 && !folder.isEmpty ? "\(label)\n\(folder)" : label
            return UIMenu(title: String(localized: "Choose file"), subtitle: subtitle,
                          image: UIImage(systemName: "doc.text.magnifyingglass"), children: [choices])
        }
        return [UIMenu(title: destination, options: .displayInline, children: items)]
    }

    @discardableResult
    func refreshReview() -> (ChatController, TerminalWriter)? {
        guard let command else { return nil }
        let machine = (navigationController as? ThreadTools)?.source?.machineName ?? ""
        guard let chat = activeChat, let writer, writer.subscription.socketID == chat.terminalSocket,
              let attached = attached?.tab, attached.running, attached.id == selection else {
            command.newTerminal.isEnabled = false
            command.wait(machine: machine, folder: cwd, noticeVisible: !notice.isHidden)
            return nil
        }
        command.newTerminal.isEnabled = writer.checksProcess
        let problem: String?
        if !writer.checksProcess {
            problem = String(localized: "This server cannot verify the terminal process. Copy the command instead.")
        } else if !attached.cwd.utf8.elementsEqual(cwd.utf8) || attached.worktreePath != worktreePath {
            problem = String(localized: "This terminal started in another folder. Choose New Terminal.")
        } else {
            problem = nil
        }
        command.show(machine: machine, project: projectTitle, folder: attached.cwd, label: tabLabel, chat: chat, writer: writer, problem: problem)
        return problem == nil ? (chat, writer) : nil
    }

    private func endReview() {
        command?.removeFromSuperview()
        command = nil
        updateControls()
    }

    private func pasteText() {
        guard let writer, let raw = UIPasteboard.general.string else { return }
        let text = TerminalInput.paste(raw)
        if text.contains("\r") {
            confirm(
                String(localized: "Paste multiple lines?"), message: String(localized: "Each line can run a command."),
                action: String(localized: "Paste")
            ) { [weak writer] owner in
                if owner.writer === writer { owner.surface.send(text) }
            }
        } else {
            surface.send(text)
        }
    }

    private func confirm(_ title: String, message: String, action: String, perform: @escaping (TerminalViewController) -> Void) {
        let alert = paneConfirmation(title: title, message: message)
        alert.addAction(
            UIAlertAction(title: action, style: .destructive) { [weak self] _ in
                if let self { perform(self) }
            })
        present(alert, animated: true)
    }
}
