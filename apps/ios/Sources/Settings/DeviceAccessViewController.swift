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
    private var subscription: Task<Void, Never>?
    private var state = DeviceAccess()
    private var canEdit: Bool { environment.permissions.contains("access:write") }

    init(rpc: RPCClient, environment: SavedEnvironment) {
        self.rpc = rpc
        self.environment = environment
        super.init(style: .insetGrouped)
        title = String(localized: "Devices and access")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { subscription?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        subscribe()
    }

    private func subscribe() {
        subscription?.cancel()
        sections = [Section(nil, [Row(String(localized: "Loading devices…"))])]
        subscription = Task { [weak self, rpc] in
            do {
                for try await event in try await rpc.stream("subscribeAuthAccess", [:]) {
                    guard !Task.isCancelled, let self else { return }
                    state.apply(event)
                    render()
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.sections = [Section(nil, [Row(String(localized: "Try again"), detail: error.localizedDescription,
                                                     symbol: "arrow.clockwise") { [weak self] in self?.subscribe() }])]
            }
        }
    }

    private func name(_ client: JSON) -> String {
        client["label"].string ?? client["browser"].string ?? client["os"].string ?? String(localized: "Device")
    }

    private func render() {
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

        let clients: [Row] = state.clients.compactMap { client in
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
        sections = [
            Section(String(localized: "Waiting for approval"), requests),
            Section(String(localized: "Trusted T3 Connect devices"), devices),
            Section(String(localized: "Sessions"), clients),
            Section(String(localized: "Unused links"), links)
        ].filter { !$0.rows.isEmpty }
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
