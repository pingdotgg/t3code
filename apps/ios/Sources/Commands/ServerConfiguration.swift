import Foundation

struct ServerConfiguration: Sendable {
    private var subscription: RPCSubscription?
    private(set) var value: JSON = [:]

    mutating func apply(_ event: JSON, from source: RPCSubscription) -> Bool {
        if event["type"] == "snapshot" {
            var next = event["config"]
            // Late discovery of editors and endpoints sends another snapshot.
            // Pressure and quota sources arrive separately on each connection.
            if subscription == source {
                for key in ["usageLimitSources", "hostPressure"] where next[key] == .null && value[key] != .null {
                    next[key] = value[key]
                }
            }
            subscription = source
            value = next
            return true
        }
        guard subscription == source else { return false }
        let payload = event["payload"]
        switch event["type"].string {
        case "providerStatuses": value["providers"] = payload["providers"]
        case "settingsUpdated": value["settings"] = payload["settings"]
        case "usageLimitSourcesUpdated": value["usageLimitSources"] = payload["sources"]
        case "hostPressureUpdated": value["hostPressure"] = payload
        default: return false
        }
        return true
    }
}
