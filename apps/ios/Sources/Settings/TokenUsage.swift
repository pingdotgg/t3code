import Foundation

struct TokenUsage: Sendable {
    enum Metric {
        case cost, tokens

        func value(_ total: Total) -> Double {
            self == .cost ? total.cost : Double(total.tokens)
        }

        func ranked<Key>(_ groups: [Key: Total]) -> [(key: Key, value: Total)] where Key: Comparable {
            groups.sorted { a, b in
                let first = value(a.value), second = value(b.value)
                if first != second { return first > second }
                if a.value.tokens != b.value.tokens { return a.value.tokens > b.value.tokens }
                if a.value.cost != b.value.cost { return a.value.cost > b.value.cost }
                return a.key < b.key
            }
        }
    }

    struct Model: Hashable, Comparable, Sendable {
        let provider: String
        let name: String

        static func < (lhs: Self, rhs: Self) -> Bool {
            (lhs.provider, lhs.name) < (rhs.provider, rhs.name)
        }
    }

    struct Total: Sendable {
        var tokens = 0
        var cost = 0.0
        var records = 0
        var unpricedRecords = 0

        var unpriced: Bool { unpricedRecords > 0 }
        var unknownCost: Bool { unpriced && unpricedRecords >= records }
        var active: Bool { tokens > 0 || cost > 0 }

        static func += (lhs: inout Self, rhs: Self) {
            lhs.tokens += rhs.tokens
            lhs.cost += rhs.cost
            lhs.records += rhs.records
            lhs.unpricedRecords += rhs.unpricedRecords
        }

        var amount: String {
            if unknownCost { return String(localized: "Unpriced") }
            let value = cost.formatted(.currency(code: "USD"))
            return unpriced ? String(localized: "\(value) priced") : value
        }

        var tokenCount: String {
            tokens == 1 ? String(localized: "1 token") : String(localized: "\(tokens.formatted()) tokens")
        }
    }

    private(set) var total = Total()
    private(set) var models: [Model: Total] = [:]
    private(set) var providers: [String: Total] = [:]
    private(set) var days: [String: Total] = [:]
    private(set) var byProvider: [String: [String: Total]] = [:]
    private(set) var sessions = 0
    private(set) var cached = 0, uncached = 0, written = 0, output = 0, reasoning = 0
    private(set) var savings = 0.0, inputCost = 0.0, readCost = 0.0, writeCost = 0.0, outputCost = 0.0
    private(set) var fast = 0.0, ultrafast = 0.0, premium = 0.0
    private(set) var notices: [String] = []
    let accessRequests: [String]

    var standard: Double { max(0, total.cost - fast - ultrafast) }
    var other: Double {
        let rest = total.cost - inputCost - readCost - writeCost - outputCost
        return rest >= 0.005 ? rest : 0
    }
    var cachedShare: Double { Double(cached) / Double(max(1, cached + uncached)) }
    var activeAverage: Int {
        let count = days.values.count { $0.tokens > 0 }
        return Int((Double(total.tokens) / Double(max(1, count))).rounded())
    }

    init(_ summary: JSON, provider: String? = nil, period: String? = nil) {
        accessRequests = (summary["accessRequests"].array ?? []).compactMap { $0["instanceId"].string }
        func priority(_ source: JSON) -> Int {
            switch source["status"].string {
            case "ok": 0
            case "partial": 1
            case "failed": 2
            default: 3
            }
        }
        let sources = (summary["sources"].array ?? []).sorted { priority($0) < priority($1) }
        var directories: Set<[String]> = []
        var paths: [String: Set<String>] = [:]
        for source in sources {
            let fingerprint = source["fingerprint"]
            guard let kind = fingerprint["provider"].string, provider == nil || kind == provider else { continue }
            let status = source["status"].string
            if status == "partial" || status == "failed" || kind == "cursor" || (source["malformedRecords"].int ?? 0) > 0,
               let message = source["message"].string, !notices.contains(message) { notices.append(message) }
            guard status != "missing" else { continue }
            // A host can see the same transcript directory through two mounts. Prefer the complete scan.
            if let path = fingerprint["resolvedHomePath"].string {
                guard directories.insert([kind, fingerprint["physicalSourceId"].string ?? path]).inserted else { continue }
                paths[kind, default: []].insert(path)
            }
            // Only the source knows distinct sessions across models and days.
            if period == nil { sessions += source["distinctSessions"].int ?? 0 }
        }
        for bucket in summary["buckets"].array ?? [] {
            guard let kind = bucket["provider"].string, provider == nil || kind == provider,
                  let key = bucket["hourStart"].string ?? bucket["day"].string, period == nil || key == period,
                  let model = bucket["model"].string else { continue }
            if !sources.isEmpty, let path = bucket["sourcePath"].string, paths[kind]?.contains(path) != true { continue }
            let fields = bucket["totals"]
            let input = fields["uncachedInputTokens"].int ?? 0
            let read = fields["cachedInputTokens"].int ?? 0
            let write = fields["cacheCreationTokens"].int ?? 0
            let generated = fields["outputTokens"].int ?? 0
            uncached += input
            cached += read
            written += write
            output += generated
            reasoning += fields["reasoningTokens"].int ?? 0

            // Reasoning is already in output. Cache writes and reads are separate inputs.
            let records = bucket["records"].int ?? 1
            let missing = bucket["unpricedRecords"].int ?? (bucket["costSource"].string == "unpriced" ? records : 0)
            let value = Total(tokens: input + read + write + generated, cost: bucket["costUsd"].double ?? 0,
                              records: records, unpricedRecords: missing)
            total += value
            models[Model(provider: kind, name: model), default: Total()] += value
            providers[kind, default: Total()] += value
            days[key, default: Total()] += value
            byProvider[key, default: [:]][kind, default: Total()] += value

            let category = bucket["categoryCostUsd"]
            inputCost += category["input"].double ?? 0
            readCost += category["cacheRead"].double ?? 0
            writeCost += category["cacheWrite"].double ?? 0
            outputCost += category["output"].double ?? 0
            savings += bucket["cacheSavingsUsd"].double ?? 0
            fast += bucket["fastCostUsd"].double ?? 0
            ultrafast += bucket["ultrafastCostUsd"].double ?? 0
            premium += bucket["speedPremiumUsd"].double ?? 0
        }
        if total.unpriced { notices.append(String(localized: "Some tokens have no price and are excluded from cost.")) }
    }
}
