import UIKit

struct DeviceAccess {
    private(set) var links: [JSON] = []
    private(set) var devices: [JSON] = []
    private(set) var clients: [JSON] = []

    mutating func apply(_ event: JSON) {
        let value = event["payload"]
        switch event["type"].string {
        case "snapshot":
            links = value["pairingLinks"].array ?? []
            devices = value["connectDevices"].array ?? []
            clients = value["clientSessions"].array ?? []
        case "pairingLinkUpserted", "pairingLinkRemoved":
            guard let id = value["id"].string else { return }
            links.removeAll { $0["id"].string == id }
            if event["type"].string == "pairingLinkUpserted" { links.append(value) }
        case "clientUpserted", "clientRemoved":
            guard let id = value["sessionId"].string else { return }
            clients.removeAll { $0["sessionId"].string == id }
            if event["type"].string == "clientUpserted" { clients.append(value) }
        default: break
        }
    }
}

final class DeviceAccessViewController: SettingsList {
    private let rpc: RPCClient
    private let environment: SavedEnvironment
    private let offersLinks: () -> Bool
    private var connection: Task<Void, Never>?
    private var subscription: Task<Void, Never>?
    private var listing: Task<Void, Never>?
    private var expiry: Task<Void, Never>?
    private var source: RPCSubscription?
    private var state = DeviceAccess()
    private var status = RPCClient.Status.connecting
    private var accessError: String?
    private var outgoing: [LinkedMachineAccess]?
    private var listingFailed = false
    private var removing = false
    private weak var inspection: SettingsPane?
    private var canEdit: Bool { environment.permissions.contains("access:write") }
    private var host: String { LinkedMachineAccess.label(environment.name) }

    init(rpc: RPCClient, environment: SavedEnvironment, offersLinks: @escaping () -> Bool) {
        self.rpc = rpc
        self.environment = environment
        self.offersLinks = offersLinks
        super.init(style: .insetGrouped)
        title = String(localized: "Devices and access")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { connection?.cancel(); subscription?.cancel(); listing?.cancel(); expiry?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        guard environment.permissions.contains("access:read") else { return }
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.reloadAccess() }, for: .valueChanged)
        NotificationCenter.default.addObserver(self, selector: #selector(reloadAccess),
            name: UIApplication.didBecomeActiveNotification, object: nil)
        connection = Task { [weak self, rpc] in
            for await status in await rpc.statusUpdates() {
                guard !Task.isCancelled, let self else { return }
                self.status = status
                subscribe()
            }
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if source != nil { refreshLinks() }
    }

    private func subscribe() {
        subscription?.cancel()
        listing?.cancel()
        listing = nil
        source = nil
        accessError = nil
        outgoing = nil
        listingFailed = false
        render()
        guard status == .connected else { refreshControl?.endRefreshing(); return }
        subscription = Task { [weak self, rpc] in
            do {
                let events = try await rpc.stream("subscribeAuthAccess", [:]) { ($0, $1) }
                for try await (event, origin) in events {
                    guard !Task.isCancelled, let self else { return }
                    state.apply(event)
                    if event["type"] == "snapshot" {
                        source = origin
                        refreshLinks()
                    }
                    render()
                }
            } catch {
                guard !Task.isCancelled, let self else { return }
                source = nil
                accessError = error.localizedDescription
                refreshControl?.endRefreshing()
                render()
            }
        }
    }

    @objc private func reloadAccess() {
        guard status == .connected else {
            refreshControl?.endRefreshing()
            Task { [rpc] in await rpc.wake() }
            return
        }
        guard !removing else { refreshControl?.endRefreshing(); return }
        subscribe()
    }

    private func refreshLinks() {
        guard let source, !removing, offersLinks() else {
            refreshControl?.endRefreshing()
            return
        }
        guard listing == nil else { return }
        listing = Task { [weak self, rpc, id = environment.id] in
            let next = try? await LinkedMachineAccess.list(on: rpc, host: id, source: source)
            guard !Task.isCancelled, let self else { return }
            outgoing = next
            listingFailed = next == nil
            listing = nil
            refreshControl?.endRefreshing()
            render()
        }
    }

    private func name(_ client: JSON) -> String {
        client["label"].string ?? client["browser"].string ?? client["os"].string ?? String(localized: "Device")
    }

    private func render() {
        expiry?.cancel()
        defer { inspection?.rebuild() }
        guard source != nil else {
            let row: Row
            if let accessError {
                row = Row(String(localized: "Try again"), detail: accessError, symbol: "arrow.clockwise") { [weak self] in self?.reloadAccess() }
            } else if case .disconnected = status {
                row = Row(String(localized: "Offline"), detail: String(localized: "Reconnect"),
                          symbol: "wifi.slash") { [weak self] in self?.reloadAccess() }
            } else {
                row = Row(status == .closed ? String(localized: "Offline") : String(localized: "Loading devices…"))
            }
            sections = [Section(host, [row])]
            return
        }
        var requests: [Row] = []
        var links: [Row] = []
        for link in state.links {
            guard let id = link["id"].string else { continue }
            let request = link["connectDeviceRequest"]
            let expires = Self.date(link["expiresAt"]).map { String(localized: "Expires \($0)") }
            if let code = request["verificationCode"].string {
                let label = name(request["client"])
                requests.append(Row(label, detail: [code, expires].compactMap { $0 }.joined(separator: " · "),
                                    symbol: "person.badge.clock", accessory: canEdit ? .disclosure : .none,
                                    action: canEdit ? { [weak self] in self?.review(id, label: label, code: code) } : nil))
            } else {
                let label = link["label"].string ?? String(localized: "Pairing link")
                links.append(revocable(label, detail: expires, symbol: "link",
                    warning: String(localized: "This link will stop working."),
                    path: "pairing-links/revoke", body: ["id": .string(id)]))
            }
        }

        let devices: [Row] = state.devices.compactMap { device in
            guard let key = device["proofKeyThumbprint"].string else { return nil }
            let detail = [device["verificationCode"].string, Self.date(device["approvedAt"])].compactMap { $0 }.joined(separator: " · ")
            return revocable(name(device["client"]), detail: detail, symbol: "checkmark.shield",
                warning: String(localized: "This ends all sessions for this device, including this connection if it belongs to the device."),
                path: "connect-devices/revoke", body: ["proofKeyThumbprint": .string(key)])
        }

        var incoming: [LinkedMachineAccess] = []
        let clients: [Row] = state.clients.compactMap { client in
            if let agent = LinkedMachineAccess(session: client) {
                incoming.append(agent)
                return nil
            }
            guard let id = client["sessionId"].string else { return nil }
            let metadata = client["client"]
            let status = client["connected"].bool == true ? String(localized: "Connected") : String(localized: "Offline")
            let detail = [status, metadata["os"].string, metadata["ipAddress"].string, Self.date(client["lastConnectedAt"])]
                .compactMap { $0 }.joined(separator: " · ")
            if client["current"].bool == true {
                return Row(String(localized: "\(name(metadata)) (this session)"), detail: detail, symbol: "iphone")
            }
            return revocable(name(metadata), detail: detail, symbol: "display",
                warning: String(localized: "This ends the session. For a T3 Connect device, it also revokes the device and ends its other sessions."),
                path: "clients/revoke", body: ["sessionId": .string(id)])
        }
        var peers: [Row] = []
        if offersLinks() {
            if let outgoing {
                peers = outgoing.isEmpty ? [Row(String(localized: "No linked machines"))] : rows(outgoing)
            } else if listingFailed {
                peers = [Row(String(localized: "Try again"), detail: String(localized: "Could not load linked machines."),
                             symbol: "arrow.clockwise") { [weak self] in self?.refreshLinks() }]
            } else {
                peers = [Row(String(localized: "Loading linked machines…"))]
            }
        }
        let now = Date()
        if let next = ((outgoing ?? []) + incoming).compactMap({ $0.nextChange(after: now) }).min() {
            expiry = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(next.timeIntervalSince(now))) } catch { return }
                self?.render()
            }
        }
        sections = [
            Section(String(localized: "Waiting for approval"), requests),
            Section(String(localized: "Linked from \(host)"), peers),
            Section(String(localized: "Incoming agent sessions on \(host)"), rows(incoming)),
            Section(String(localized: "Trusted T3 Connect devices"), devices),
            Section(String(localized: "Sessions"), clients),
            Section(String(localized: "Unused links"), links)
        ].filter { !$0.rows.isEmpty }
    }

    private func rows(_ entries: [LinkedMachineAccess]) -> [Row] {
        let names = Dictionary(grouping: entries, by: \.name)
        return entries.map { entry in
            let others = names[entry.name, default: []].map(\.id).filter { $0 != entry.id }
            let name = MachineInbox.distinctName(entry.name, id: entry.id, otherIDs: others)
            let summary = [entry.access, entry.status()].compactMap { $0 }.joined(separator: " · ")
            return Row(name, detail: summary, symbol: entry.outgoing ? "arrow.up.right" : "arrow.down.left",
                       accessory: .disclosure) { [weak self] in
                guard let self else { return }
                let page = SettingsPane(style: .insetGrouped)
                page.title = name
                page.build = { [weak self] _ in self?.details(entry, name: name) ?? [] }
                inspection = page
                navigationController?.pushViewController(page, animated: true)
            }
        }
    }

    private func current(_ entry: LinkedMachineAccess) -> LinkedMachineAccess? {
        guard source != nil else { return nil }
        if entry.outgoing { return offersLinks() ? outgoing?.first(where: entry.matches) : nil }
        return state.clients.lazy.compactMap(LinkedMachineAccess.init(session:)).first(where: entry.matches)
    }

    private func details(_ entry: LinkedMachineAccess, name: String) -> [Section] {
        let changed = String(localized: "Access changed. Check the list again.")
        guard let item = current(entry) else {
            let message: String
            if self.status != .connected { message = String(localized: "Offline") }
            else if let accessError { message = accessError }
            else if entry.outgoing && listingFailed { message = String(localized: "Could not load linked machines.") }
            else if source == nil || (entry.outgoing && listing != nil) { message = String(localized: "Loading…") }
            else { message = changed }
            return [Section(host, [Row(message)])]
        }
        let direction = item.outgoing ? String(localized: "Linked from \(host)") : String(localized: "Incoming agent sessions on \(host)")
        let status = item.status()
        var rows = [Row(name, detail: status, symbol: item.outgoing ? "link" : "person.badge.key"),
                    Row(String(localized: "Access"), detail: item.access)]
        if let address = item.address { rows.append(Row(String(localized: "Address"), detail: address)) }
        if let date = Self.date(item.value[item.outgoing ? "linkedAt" : "issuedAt"]) {
            rows.append(Row(item.outgoing ? String(localized: "Linked") : String(localized: "Session"), detail: date))
        }
        if let date = Self.date(item.value["lastReachedAt"]) {
            rows.append(Row(String(localized: "Last activity"), detail: date))
        }
        if let expiry = item.expiry, status != expiry { rows.append(Row(expiry)) }
        var result = [Section(direction, rows)]
        if canEdit {
            let action = item.outgoing ? String(localized: "Remove link") : String(localized: "Revoke")
            let remove = Row(action, symbol: "trash", color: .systemRed) { [weak self] in self?.confirm(item, name: name, action: action) }
            result.append(Section(nil, [removing ? Row(String(localized: "Loading…")) : remove]))
        }
        return result
    }

    private func confirm(_ item: LinkedMachineAccess, name: String, action: String) {
        guard let inspection, let source, canEdit, !removing, current(item) != nil else { return }
        let title = item.outgoing ? String(localized: "Remove link to \(name)?") : String(localized: "Revoke access for \(name)?")
        let warning = item.outgoing
            ? String(localized: "Agents on \(host) will lose access to \(name). If it answers, its session will end too.")
            : String(localized: "This ends the agent’s session on \(host).")
        let route = item.outgoing ? [environment.address, item.address] : [item.address, environment.address]
        let message = [route.compactMap { $0 }.joined(separator: " → "), item.access, warning].joined(separator: "\n\n")
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: action, style: .destructive) { [weak self, weak inspection] _ in
            guard let self, let inspection, navigationController?.topViewController === inspection, !removing else { return }
            guard canEdit, self.source == source, current(item) != nil else {
                showChangedAccess(on: inspection)
                return
            }
            removing = true
            listing?.cancel()
            listing = nil
            inspection.rebuild()
            Task { await self.remove(item, name: name, source: source, page: inspection) }
        })
        inspection.present(alert, animated: true)
    }

    private func showChangedAccess(on page: SettingsPane) {
        // A refresh can still be in flight. Retire the old confirmation and its Remove action immediately.
        let message = String(localized: "Access changed. Check the list again.")
        page.build = { [host] _ in [Section(host, [Row(message)])] }
        page.rebuild()
    }

    private func remove(_ item: LinkedMachineAccess, name: String, source: RPCSubscription, page: SettingsPane) async {
        let outcome = try? await item.revoke(on: rpc, host: environment.id, source: source)
        removing = false
        if self.source == source, outcome == .removed || outcome == .unconfirmedPeer {
            outgoing?.removeAll(where: item.matches)
            if case .session(let id) = item.target {
                state.apply(["type": "clientRemoved", "payload": ["sessionId": .string(id)]])
            }
        }
        refreshLinks()
        render()
        guard let visible = navigationController?.topViewController as? SettingsList,
              visible === page || visible === self else { return }
        switch outcome {
        case .removed:
            if visible === page { navigationController?.popViewController(animated: true) }
        case .unconfirmedPeer:
            let alert = UIAlertController(title: String(localized: "Link removed from \(host). The session on \(name) may still be active."),
                message: String(localized: "Revoke this link in Sharing & access on the other machine."), preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { [weak page] _ in
                guard let page, page.navigationController?.topViewController === page else { return }
                page.navigationController?.popViewController(animated: true)
            })
            visible.present(alert, animated: true)
        case .changed:
            if visible === page { showChangedAccess(on: page) }
            else { visible.failure(String(localized: "Access changed. Check the list again.")) }
        case nil: visible.failure(String(localized: "Could not confirm the change. Refresh and check access."))
        }
    }

    private func revocable(_ title: String, detail: String?, symbol: String, warning: String, path: String, body: JSON) -> Row {
        guard canEdit else { return Row(title, detail: detail, symbol: symbol) }
        return Row(title, detail: detail, symbol: symbol, accessory: .disclosure) { [weak self] in
            guard let self else { return }
            let alert = UIAlertController(title: String(localized: "Revoke access for \(title)?"),
                message: [detail, warning].compactMap { $0 }.joined(separator: "\n\n"), preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: String(localized: "Revoke"), style: .destructive) { _ in
                self.respond(path, body)
            })
            present(alert, animated: true)
        }
    }

    private func review(_ id: String, label: String, code: String) {
        let alert = UIAlertController(title: String(localized: "Trust \(label) on \(environment.name)?"),
            message: String(localized: "Approve only if the device you are connecting shows this code.\n\n\(code)"),
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Deny"), style: .destructive) { _ in
            self.respond("pairing-links/revoke", ["id": .string(id)])
        })
        alert.addAction(UIAlertAction(title: String(localized: "Approve"), style: .default) { _ in
            self.respond("connect-devices/approve", ["pairingLinkId": .string(id)])
        })
        present(alert, animated: true)
    }

    private func respond(_ path: String, _ body: JSON) {
        guard canEdit else { return }
        Task {
            do {
                let data = try await EnvironmentAuth.shared.data(for: environment.id, path: "/api/auth/" + path,
                                                                 method: "POST", body: JSONEncoder().encode(body))
                let result = try JSON(data: data)
                if result["approved"].bool != true && result["revoked"].bool != true {
                    failure(String(localized: "The request expired or another device already handled it."))
                }
            } catch { failure(error.localizedDescription) }
        }
    }
}
