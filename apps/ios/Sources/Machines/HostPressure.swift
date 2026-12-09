import Foundation

struct HostPressure: Equatable, Sendable {
    enum Kind: String, Codable, CaseIterable, Sendable { case memory, disk, cpu, io }

    struct Warning: Equatable, Sendable {
        let kind: Kind
        let since: Int?
    }

    struct Agent: Equatable, Sendable {
        let threadID: String?
        let name: String
        let bytes: Int
        let rankedByCPU: Bool
        let cores: Double?
    }

    let warnings: [Warning]
    let freeBytes: Int?
    let agents: [Agent]

    init?(_ sample: JSON) {
        warnings = Kind.allCases.compactMap { kind in
            guard sample[kind.rawValue] == "severe" else { return nil }
            return Warning(kind: kind, since: sample["severeSince"][kind.rawValue].int)
        }
        guard !warnings.isEmpty else { return nil }
        freeBytes = sample["diskFreeBytes"].int
        let rankByCPU = sample["cpu"] == "severe" && sample["memory"] != "severe"
        agents = (sample["heaviestAgents"].array ?? []).compactMap { row in
            guard let name = row["agent"].string, let bytes = row["memoryBytes"].int else { return nil }
            return Agent(threadID: row["threadId"].string, name: name, bytes: bytes, rankedByCPU: rankByCPU,
                         cores: rankByCPU ? row["cpuCores"].double : nil)
        }
    }

    struct Dismissal: Codable {
        let machine: String
        let kind: Kind
        let since: Int?
        let until: Date?

        func hides(_ warning: Warning, on id: String, now: Date) -> Bool {
            guard machine == id, kind == warning.kind else { return false }
            if let until { return now < until }
            return since != nil && since == warning.since
        }
    }
}
