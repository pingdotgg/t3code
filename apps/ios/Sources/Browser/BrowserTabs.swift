import CoreGraphics
import Foundation
import Network

enum BrowserAddress {
    static func isLoopback(_ url: URL) -> Bool {
        guard let host = url.host(percentEncoded: false)?.lowercased() else { return false }
        let name = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
        if name == "localhost" || name.hasSuffix(".localhost") || name == "0.0.0.0" || name == "::" { return true }
        if let ip = IPv4Address(name) { return ip.rawValue.first == 127 }
        return IPv6Address(name)?.isLoopback == true
    }

    static func normalize(_ text: String) -> URL? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicit = value.contains("://")
        guard var parts = URLComponents(string: explicit ? value : "https://" + value),
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              let url = parts.url, url.absoluteString.utf16.count <= 2048 else { return nil }
        if !explicit && isLoopback(url) { parts.scheme = "http" }
        return parts.url
    }
}

struct BrowserTab: Equatable, Identifiable {
    let id: String
    var url: String
    var title: String
    var updatedAt: String
    var loading: Bool
    let back: Bool
    let forward: Bool
    let zoom: Double
    let appearance: String
    let viewport: JSON
    var label: String { title.isEmpty ? (url.isEmpty ? String(localized: "New tab") : url) : title }

    init?(_ row: JSON) {
        guard row["runtime"] == "server", let id = row["tabId"].string else { return nil }
        self.id = id
        url = row["navStatus"]["url"].string ?? ""
        title = row["navStatus"]["title"].string ?? ""
        updatedAt = row["updatedAt"].string ?? ""
        loading = row["navStatus"]["_tag"] == "Loading"
        back = row["canGoBack"].bool == true
        forward = row["canGoForward"].bool == true
        zoom = row["zoomFactor"].double ?? 1
        appearance = row["colorScheme"].string ?? "system"
        viewport = row["viewport"] == .null ? ["_tag": "fill"] : row["viewport"]
    }
}

struct BrowserTabs {
    private(set) var tabs: [BrowserTab] = []
    private var epoch: String?
    private var revision = -1
    var selectedID: String?
    var current: BrowserTab? {
        tabs.first { $0.id == selectedID } ?? tabs.max { $0.updatedAt < $1.updatedAt }
    }

    mutating func replace(_ list: JSON) {
        guard let next = list["revision"].int, next >= revision || list["serverEpoch"].string != epoch else { return }
        epoch = list["serverEpoch"].string
        revision = next
        tabs = (list["sessions"].array ?? []).compactMap(BrowserTab.init)
    }

    // A restart changes the epoch and resets the revision. Only a fresh list can reconcile it.
    mutating func apply(_ event: JSON) -> Bool {
        guard event["serverEpoch"].string == epoch else { return false }
        guard let next = event["revision"].int, next > revision, let id = event["tabId"].string else { return true }
        revision = next
        let index = tabs.firstIndex { $0.id == id }
        switch event["type"].string {
        case "closed":
            if let index { tabs.remove(at: index) }
        case "failed":
            if let index {
                tabs[index].url = event["url"].string ?? ""
                tabs[index].title = event["title"].string ?? ""
                tabs[index].updatedAt = event["createdAt"].string ?? ""
                tabs[index].loading = false
            }
        default:
            if let tab = BrowserTab(event["snapshot"]) {
                if let index { tabs[index] = tab } else { tabs.append(tab) }
            } else if let index { tabs.remove(at: index) }
        }
        return true
    }
}

struct BrowserPage {
    let viewport: CGSize
    let frame: CGRect

    init?(viewport: CGSize, bounds: CGRect, imageSize: CGSize? = nil) {
        let size = imageSize ?? viewport
        guard viewport.width > 0, viewport.height > 0, size.width > 0, size.height > 0, !bounds.isEmpty else { return nil }
        self.viewport = viewport
        let scale = min(bounds.width / size.width, bounds.height / size.height)
        let width = size.width * scale
        let height = size.height * scale
        frame = CGRect(x: bounds.midX - width / 2, y: bounds.midY - height / 2, width: width, height: height)
    }

    var ratio: CGFloat { viewport.width / frame.width }
    func point(_ location: CGPoint) -> CGPoint? {
        guard frame.contains(location) else { return nil }
        return CGPoint(x: (location.x - frame.minX) * ratio, y: (location.y - frame.minY) * viewport.height / frame.height)
    }

    func area(from start: CGPoint, to end: CGPoint) -> CGRect? {
        guard frame.contains(start) else { return nil }
        let rect = CGRect(x: start.x, y: start.y, width: end.x - start.x, height: end.y - start.y)
            .standardized.intersection(frame)
        guard !rect.isEmpty else { return nil }
        let vertical = viewport.height / frame.height
        let area = CGRect(x: (rect.minX - frame.minX) * ratio, y: (rect.minY - frame.minY) * vertical,
                          width: rect.width * ratio, height: rect.height * vertical)
        return area.integral.intersection(CGRect(origin: .zero, size: viewport))
    }
}
