import Foundation

struct ThreadDevice: Identifiable, Equatable {
    struct ID: Hashable {
        let host: String
        let device: String
    }

    enum Platform: String { case ios, android }

    // Reopening the same device starts a new stream, even if the host never sent an empty list.
    struct Target: Equatable {
        let id: ID
        let platform: Platform
        let simlock: Bool
        let openedAt: String?
        var usesHelper: Bool { platform == .ios || simlock }

        var shutdown: JSON {
            ["hostId": .string(id.host), "deviceId": .string(id.device), "platform": .string(platform.rawValue)]
        }
    }

    var id: ID { target.id }
    let target: Target
    let name: String
    let subtitle: String
    let physical: Bool
}

extension ThreadDevice {
    enum Video { case helper, socket, peer, snapshots }

    func allowsInput(_ permissions: Set<String>) -> Bool {
        permissions.isSuperset(of: ["orchestration:read", "orchestration:operate"]) &&
            !(physical && target.platform == .ios)
    }

    func video(permissions: Set<String>, webRTC: Bool) -> Video? {
        guard permissions.contains("orchestration:read") else { return nil }
        if webRTC { return .peer }
        if target.usesHelper { return .helper }
        // The Android video socket also accepts input. The hub permits read-only screenshots.
        return allowsInput(permissions) ? .socket : .snapshots
    }
}

struct DevicePreviewState {
    let devices: [ThreadDevice]
    let hosts: [JSON]
    let statuses: JSON
    let supportsRetry: Bool
    let supportsInspection: Bool

    init(_ wire: JSON, threadID: String) throws {
        guard let sessions = wire["sessions"].array else { throw EnvironmentAuthError.invalidResponse }
        let sources = ["hosts", "easHosts", "simlockHosts"].flatMap { wire[$0].array ?? [] }
        hosts = sources
        statuses = wire["hostStatuses"]
        supportsRetry = wire["supportsHostRetry"].bool == true
        supportsInspection = wire["supportsToolInspection"].bool == true
        devices = sessions.compactMap { session in
            guard session["threadId"].string == threadID,
                  let hostID = session["hostId"].string, !hostID.isEmpty,
                  let id = session["deviceId"].string, !id.isEmpty, id != ".", id != "..",
                  let platform = session["platform"].string.flatMap(ThreadDevice.Platform.init) else { return nil }
            let host = sources.first { $0["id"].string == hostID } ?? .null
            let device = wire["devices"].array?.first {
                $0["hostId"].string == hostID && $0["id"].string == id
            } ?? .null
            let fallback = platform == .ios ? String(localized: "iOS Simulator") : String(localized: "Android Emulator")
            let details = [device["version"].string, host["label"].string ?? hostID].compactMap { $0 }.filter { !$0.isEmpty }
            return ThreadDevice(
                target: .init(id: .init(host: hostID, device: id), platform: platform,
                              simlock: host["kind"] == "simlock", openedAt: session["openedAt"].string),
                name: device["name"].string ?? fallback, subtitle: details.joined(separator: " · "),
                physical: device["physical"].bool == true
            )
        }
    }

    func selected(_ id: ThreadDevice.ID?) -> ThreadDevice? {
        devices.first { $0.id == id } ?? devices.first
    }
}

extension ThreadDevice.Target {
    enum Route: Equatable {
        case settings, video, prime, config, screenshot, socket(video: Bool), offer, close
    }

    func path(_ route: Route) -> String {
        func encode(_ value: String) -> String {
            value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? ""
        }
        let device = encode(id.device)
        let root = "/api/device-hub/vendor/" + (usesHelper ? "serve-sim" : "serve-emu")
        let helper = "/helper/" + device
        let host = "hostId=" + encode(id.host)
        let query = "?device=" + device + "&" + host
        switch route {
        case .settings: return root + "/api" + query
        case .video: return root + helper + "/stream.avcc?" + host
        case .prime: return root + helper + "/stream.mjpeg?" + host
        case .config: return root + helper + "/config?" + host
        case .screenshot: return root + "/api/screenshot" + query
        case .socket(let video):
            if usesHelper { return root + "/helper/ws" + query }
            return root + "/ws" + query + (video ? "&frame-meta=1" : "&video=0")
        case .offer, .close:
            let action = route == .offer ? "offer" : "close"
            return root + (usesHelper ? helper + "/webrtc/" + action + "?" + host : "/webrtc/" + action + query)
        }
    }
}

struct DeviceInput {
    enum Orientation: String {
        case portrait, left = "landscape_left", inverted = "portrait_upside_down", right = "landscape_right"
        var next: Self {
            switch self {
            case .portrait: .left
            case .left: .inverted
            case .inverted: .right
            case .right: .portrait
            }
        }

        var angle: CGFloat {
            switch self {
            case .portrait: 0
            case .left: .pi / 2
            case .inverted: .pi
            case .right: -.pi / 2
            }
        }
    }

    enum Button { case home, back, switcher, rotate }
    enum Phase: String { case begin, move, end }

    let target: ThreadDevice.Target
    private(set) var admitted = false
    private(set) var unavailable = false
    private(set) var orientation = Orientation.portrait
    private var rawPortrait = true
    var ready: Bool { admitted && !unavailable }
    var rotation: Orientation { target.platform == .ios && rawPortrait ? orientation : .portrait }

    init(target: ThreadDevice.Target) { self.target = target }

    mutating func opened() { admitted = !target.usesHelper }
    mutating func disconnected() { admitted = false }

    mutating func receive(_ data: Data) {
        guard target.usesHelper else { return }
        if data.first == 0x83 { admitted = true }
        if data.first == 0x82, let config = try? JSON(data: data.dropFirst()) { configure(config) }
    }

    mutating func configure(_ config: JSON) {
        guard let width = config["width"].double, width > 0, let height = config["height"].double, height > 0,
              let value = config["orientation"].string.flatMap(Orientation.init) else { return }
        orientation = value
        rawPortrait = width <= height
        unavailable = config["inputUnavailable"].bool == true
    }

    func touch(_ phase: Phase, at point: CGPoint) -> URLSessionWebSocketTask.Message? {
        var payload: JSON = ["x": .number(min(1, max(0, point.x))), "y": .number(min(1, max(0, point.y)))]
        if target.usesHelper {
            payload["type"] = .string(phase.rawValue)
        } else {
            payload["type"] = "touch"
            payload["action"] = phase == .begin ? "down" : phase == .move ? "move" : "up"
        }
        return message(0x03, payload)
    }

    func press(_ button: Button) -> URLSessionWebSocketTask.Message? {
        let name: JSON
        switch button {
        case .home: name = "home"
        case .switcher: name = target.usesHelper ? "app_switcher" : "recents"
        case .back:
            guard target.platform == .android else { return nil }
            name = "back"
        case .rotate:
            guard target.platform == .ios, !target.simlock else { return nil }
            return message(0x07, ["orientation": .string(orientation.next.rawValue)])
        }
        return message(0x04, target.usesHelper ? ["button": name] : ["type": name])
    }

    private func message(_ tag: UInt8, _ value: JSON) -> URLSessionWebSocketTask.Message? {
        guard ready, let data = try? JSONEncoder().encode(value) else { return nil }
        return target.usesHelper ? .data(Data([tag]) + data) : .string(String(decoding: data, as: UTF8.self))
    }
}
