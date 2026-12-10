import UIKit

// A linked child uses its owner's read-only thread stream. Never resolve its item IDs on the local server.
private actor LinkedAgentFeed {
    private let rpc: RPCClient
    private let input: JSON
    private var projection: ThreadProjection?
    private var loading = false
    private var flush: Task<Void, Never>?
    private let display: @MainActor @Sendable (ThreadDetail, Bool) -> Void

    init(rpc: RPCClient, input: JSON, display: @escaping @MainActor @Sendable (ThreadDetail, Bool) -> Void) {
        self.rpc = rpc
        self.input = input
        self.display = display
    }

    func follow() async throws {
        defer { flush?.cancel(); flush = nil }
        let updates = try await rpc.stream("peerLinks.subscribeThread", input)
        for try await update in updates {
            try Task.checkCancellation()
            if update["kind"] == "snapshot" {
                projection = try ThreadProjection(snapshot: update)
                await publish()
            } else if let projection, try projection.apply(update), flush == nil {
                flush = Task {
                    do { try await Task.sleep(for: .milliseconds(32)) } catch { return }
                    flush = nil
                    await publish()
                }
            }
        }
        await publish()
    }

    private func publish() async {
        if let projection { await display(projection.detail, loading) }
    }

    func older() async throws {
        guard !loading, let projection, let cursor = projection.cursor else { return }
        loading = true
        await publish()
        var payload = input
        payload["cursor"] = .string(cursor)
        do {
            let page = try await rpc.call("peerLinks.threadHistoryPage", payload)
            try projection.prepend(page, requestedCursor: cursor)
        } catch {
            loading = false
            await publish()
            throw error
        }
        loading = false
        await publish()
    }

    func item(_ id: String) async throws -> JSON {
        var payload = input
        payload["itemId"] = .string(id)
        let result = try await rpc.call("peerLinks.threadItem", payload)
        return result["item"]
    }
}

final class LinkedAgentViewController: UIViewController {
    private let timeline = TimelineViewController()
    private let rpc: RPCClient
    private let input: JSON
    private let label: String
    private var assetClient: RPCClient?
    private var subscription: Task<Void, Never>?
    private var history: Task<Void, Never>?

    init(rpc: RPCClient, environment: String, thread: String, label: String) {
        self.rpc = rpc
        self.label = label
        self.input = ["environmentId": .string(environment), "threadId": .string(thread)]
        super.init(nibName: nil, bundle: nil)
        title = label
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        subscription?.cancel()
        history?.cancel()
        if let assetClient { Task { await assetClient.close() } }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        addChild(timeline)
        timeline.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(timeline.view)
        let notice = promptLabel(label + " · " + String(localized: "Linked thread · Read only"), style: .footnote)
        notice.textAlignment = .center
        notice.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(notice)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            timeline.view.topAnchor.constraint(equalTo: view.topAnchor),
            timeline.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            timeline.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            timeline.view.bottomAnchor.constraint(equalTo: notice.topAnchor, constant: -4),
            notice.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 12),
            notice.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -12),
            notice.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -8),
        ])
        timeline.didMove(toParent: self)
        setContentScrollView(timeline.scrollView, for: .top)
        timeline.onOpenAttachment = { [weak self] item, siblings in
            self?.performAction { [weak self] in
                guard let self, let id = input["environmentId"].string else { throw WorkspaceError.missingMachine }
                let machines = try await EnvironmentAuth.shared.saved()
                guard let owner = machines.first(where: { $0.id == id }) else { throw WorkspaceError.missingMachine }
                let client = assetClient ?? RPCClient(environmentID: owner.id)
                assetClient = client
                AttachmentPreview.present(item, siblings: siblings, rpc: client,
                                          machine: MachineInbox.name(owner, among: machines), from: self)
            }
        }
        timeline.onOpenURL = { url in
            guard url.scheme == "https" || url.scheme == "http" else { return }
            UIApplication.shared.open(url)
        }
        timeline.onSelectItem = { [weak self] item in
            guard let self else { return }
            if item.raw["type"] == "subagent", let id = item.raw["childThreadId"].string,
               let environment = input["environmentId"].string {
                let next = LinkedAgentViewController(rpc: rpc, environment: environment, thread: id, label: label)
                navigationController?.pushViewController(next, animated: true)
            } else if !item.text.isEmpty {
                let next = AgentTextController(title: item.title ?? String(localized: "Details"), text: item.text)
                navigationController?.pushViewController(next, animated: true)
            }
        }
        let messages = UIAction(title: String(localized: "Your messages"), image: UIImage(systemName: "list.bullet")) { [weak self] _ in
            self?.timeline.showMessageIndex()
        }
        let refresh = UIAction(title: String(localized: "Refresh"), image: UIImage(systemName: "arrow.clockwise")) { [weak self] _ in
            self?.load()
        }
        let actions = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: UIMenu(children: [messages, refresh]))
        actions.accessibilityLabel = String(localized: "Thread actions")
        navigationItem.rightBarButtonItem = actions
        load()
    }

    private func load() {
        subscription?.cancel()
        history?.cancel()
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        let feed = LinkedAgentFeed(rpc: rpc, input: input) { [weak self] detail, loading in
            guard let self, !Task.isCancelled else { return }
            contentUnavailableConfiguration = nil
            title = detail.thread.title
            timeline.cwd = detail.thread.worktreePath
            timeline.display(detail, loading: loading ? .earlier : nil)
        }
        timeline.loadItem = { try await feed.item($0) }
        timeline.onLoadEarlier = { [weak self] _ in
            self?.history = Task { [weak self] in
                do { try await feed.older() }
                catch { self?.failed(error) }
            }
        }
        subscription = Task { [weak self] in
            do { try await feed.follow() }
            catch { self?.failed(error) }
        }
    }

    private func failed(_ error: Error) {
        guard !Task.isCancelled else { return }
        var state = UIContentUnavailableConfiguration.empty()
        state.text = String(localized: "Couldn’t read linked thread")
        state.secondaryText = error.localizedDescription
        state.button.title = String(localized: "Try again")
        state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.load() }
        contentUnavailableConfiguration = state
    }
}
