import Foundation

struct WorkflowRuns: Sendable {
    private(set) var runs: [String: JSON] = [:]
    private(set) var updated: [String: String] = [:]
    private(set) var questions: [String: [String: JSON]] = [:]
    private(set) var children: [String: [String]] = [:]
    private(set) var roots: [String] = []
    private(set) var needsYou: Set<String> = []
    private(set) var kinds: [String: String] = [:]
    private(set) var questionKinds: [String: Set<String>] = [:]
    private(set) var changed: Set<String>?

    enum Tab: Int { case attention, running, all }

    func listed(_ tab: Tab, kind: String?, skipped: Bool) -> [String] {
        roots.filter { id in
            switch tab {
            case .attention: needsYou.contains(id) && (kind.map { questionKinds[id]?.contains($0) == true } ?? true)
            case .running: !needsYou.contains(id) && runs[id]?["endedAt"] == .null
            case .all: skipped || runs[id]?["status"] != "skipped"
            }
        }
    }

    mutating func apply(_ frame: JSON) {
        if frame["_tag"] == "changed" {
            var ids = Set(frame["removed"].array?.compactMap(\.string) ?? [])
            for key in ["runs", "questions", "closed"] {
                for value in frame[key].array ?? [] {
                    if let id = value["runId"].string { ids.insert(id) }
                }
            }
            changed = ids
            // The server sends an empty delta when only the steps of an open run changed.
            if ids.isEmpty { return }
            includeParents()
        } else {
            self = WorkflowRuns()
            for workflow in frame["workflows"].array ?? [] {
                for ask in workflow["asks"].array ?? [] {
                    if let kind = ask["kind"].string { kinds[kind] = ask["label"].string ?? kind }
                }
            }
        }
        for id in frame["removed"].array?.compactMap(\.string) ?? [] {
            runs[id] = nil
            questions[id] = nil
            updated[id] = nil
        }
        for run in frame["runs"].array ?? [] {
            guard let id = run["runId"].string else { continue }
            runs[id] = run
            updated[id] = run["updatedAt"].workspaceDate?.formatted(date: .abbreviated, time: .shortened)
        }
        for closed in frame["closed"].array ?? [] {
            if let id = closed["runId"].string, let name = closed["name"].string {
                questions[id]?[name] = nil
            }
        }
        for question in frame["questions"].array ?? [] {
            if let id = question["runId"].string, let name = question["name"].string {
                questions[id, default: [:]][name] = question
            }
        }
        includeParents()
        children = [:]
        roots = []
        needsYou = []
        questionKinds = [:]
        for (id, run) in runs {
            if let parent = run["parentRunId"].string, runs[parent] != nil {
                children[parent, default: []].append(id)
            } else {
                roots.append(id)
            }
            let pending = questions[id] ?? [:]
            guard !pending.isEmpty || run["status"] == "paused" else { continue }
            let labels = pending.values.map { $0["kind"].string.flatMap { kinds[$0] == nil ? nil : $0 } ?? "" }
            var cursor: String? = id
            var seen = Set<String>()
            while let current = cursor, seen.insert(current).inserted {
                needsYou.insert(current)
                questionKinds[current, default: []].formUnion(labels)
                cursor = runs[current]?["parentRunId"].string
            }
        }
        for parent in children.keys {
            children[parent]?.sort { (runs[$0]?["startedAt"].string ?? "") < (runs[$1]?["startedAt"].string ?? "") }
        }
        let ordered = roots.map { id in
            (id, needsYou.contains(id) ? 0 : runs[id]?["endedAt"] == .null ? 1 : 2, runs[id]?["updatedAt"].string ?? "")
        }
        roots = ordered.sorted { a, b in
            if a.1 != b.1 { return a.1 < b.1 }
            return a.2 == b.2 ? a.0 < b.0 : a.2 > b.2
        }.map(\.0)
    }

    private mutating func includeParents() {
        guard var ids = changed else { return }
        for id in ids {
            var current = id
            while let parent = runs[current]?["parentRunId"].string, ids.insert(parent).inserted {
                current = parent
            }
        }
        changed = ids
    }

    // The subscription reduces deltas in order off the main actor, even while the user scrolls.
    static func follow(_ rpc: RPCClient, update: @MainActor @Sendable (Self) -> Void) async throws {
        var state = Self()
        for try await frame in try await rpc.stream("workflows.subscribe", ["changes": true]) {
            try Task.checkCancellation()
            state.apply(frame)
            await update(state)
        }
    }
}

struct WorkflowDecision {
    let choice: String?
    let author: String?
    let reason: String?
    let date: Date?

    init?(_ step: JSON) {
        guard step["kind"] == "ask" else { return nil }
        let result = step["result"]
        let explanation: String?
        if let answer = result["choice"].string {
            choice = answer
            author = result["answeredBy"].string
            explanation = result["reason"].string
            date = result["answeredAt"].workspaceDate
        } else if let by = result["withdrawn"]["by"].string {
            choice = nil
            author = by
            explanation = result["withdrawn"]["reason"].string
            date = step["endedAt"].workspaceDate
        } else {
            return nil
        }
        reason = explanation?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? explanation : nil
    }

    var title: String {
        if let choice { return String(localized: "Answered \(choice)") }
        return String(localized: "Withdrawn")
    }
}

enum WorkflowContent {
    static func status(_ value: JSON) -> String? {
        switch value.string {
        case "running": String(localized: "Running")
        case "waiting": String(localized: "Waiting")
        case "paused": String(localized: "Paused")
        case "completed", "succeeded": String(localized: "Completed")
        case "failed": String(localized: "Failed")
        case "stopped": String(localized: "Stopped")
        case "skipped": String(localized: "Skipped")
        case "cancelled": String(localized: "Cancelled")
        default: value.string
        }
    }

    static func stepStatus(_ step: JSON) -> String? {
        guard step["status"] == "running" else { return status(step["status"]) }
        switch step["kind"] {
        case "queue":
            guard let ahead = step["ahead"].int else { return String(localized: "Queued") }
            return ahead == 0 ? String(localized: "Next in queue") : String(localized: "\(ahead) ahead in queue")
        case "sleep": return String(localized: "Sleeping")
        case "wait", "ask": return String(localized: "Waiting")
        default: return String(localized: "Running")
        }
    }

    static func stepKind(_ step: JSON) -> String? {
        switch step["kind"] {
        case "agent": String(localized: "Agent")
        case "ask": String(localized: "Question")
        case "wait": String(localized: "Wait")
        case "queue": String(localized: "Queue")
        case "sleep": String(localized: "Sleep")
        case "step": nil
        default: step["kind"].string
        }
    }

    static func pausedStep(_ run: JSON, steps: [JSON]) -> String? {
        guard run["status"] == "paused", let failed = steps.last(where: { $0["status"] == "failed" }),
              let end = failed["endedAt"].workspaceDate else { return nil }
        // A step that started after this failure means the workflow handled it and continued.
        let continued = steps.contains { step in
            step["name"] != failed["name"] && (step["startedAt"].workspaceDate ?? .distantPast) >= end
        }
        if continued { return nil }
        return failed["name"].string
    }

    static func review(_ value: JSON) -> ReviewItem? {
        var entry = value["address"]
        guard entry["expectedAccountId"] == .null, entry["host"].string?.isEmpty == false else { return nil }
        entry["url"] = value["url"]
        entry["title"] = value["title"]
        switch value["kind"] {
        case "pullRequest":
            guard let number = entry["number"].int, number > 0 else { return nil }
            if entry["title"].string?.isEmpty != false { entry["title"] = entry["repository"] }
            entry["state"] = value["state"]
            return ReviewItem(entry, kind: .pullRequest)
        case "issue":
            guard let key = entry["key"].string, !key.isEmpty else { return nil }
            entry["displayKey"] = .string(key.allSatisfy(\.isNumber) ? "#" + key : key)
            if entry["title"].string?.isEmpty != false { entry["title"] = entry["scope"] }
            entry["state"] = ["name": value["state"]]
            return ReviewItem(entry, kind: .issue)
        default: return nil
        }
    }

    private static func elapsed(_ value: JSON) -> Double? {
        guard let start = value["startedAt"].workspaceDate, let end = value["endedAt"].workspaceDate else { return nil }
        return max(0, end.timeIntervalSince(start))
    }

    static func duration(_ value: JSON) -> String? {
        guard let seconds = elapsed(value) else { return nil }
        if seconds < 1 { return Duration.milliseconds(Int((seconds * 1_000).rounded())).formatted(.units(allowed: [.milliseconds])) }
        return Duration.seconds(seconds.rounded()).formatted(.units(allowed: [.hours, .minutes, .seconds]))
    }

    static func timeline(_ steps: [JSON]) -> [[JSON]] {
        var rows: [[JSON]] = []
        var quick: [JSON] = []
        for step in steps {
            if (step["kind"] == "step" || step["kind"] == "queue"), step["status"] == "completed",
               (step["attempts"].int ?? 1) <= 1, let seconds = elapsed(step), seconds < 1 {
                quick.append(step)
                continue
            }
            if !quick.isEmpty { rows.append(quick); quick = [] }
            rows.append([step])
        }
        if !quick.isEmpty { rows.append(quick) }
        return rows
    }

    static func preview(_ value: JSON) -> String? {
        let message = WorkflowDecision(value)?.title ?? value["detail"].string ?? value["said"].string ?? value["result"].string ??
            value["result"]["summary"].string ?? value["result"]["choice"].string
        guard let message, !message.isEmpty else { return nil }
        let prefix = message.prefix(140)
        return prefix.replacingOccurrences(of: "\n", with: " ") + (prefix.endIndex == message.endIndex ? "" : "…")
    }

    static func text(_ value: JSON) -> String? {
        if value == .null { return nil }
        if let text = value.string { return text.isEmpty ? nil : text }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) }
    }

    static func webURL(_ value: JSON) -> URL? {
        guard let raw = value.string, let url = URL(string: raw), url.host != nil,
              ["http", "https"].contains(url.scheme?.lowercased()) else { return nil }
        return url
    }

    static func answer(_ question: JSON, choice: String, reason: String) -> JSON? {
        let request = question["request"]
        guard request["choices"].array?.contains(.string(choice)) == true else { return nil }
        let option = request["choiceDetails"].array?.first { $0["value"].string == choice }
        let reason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !reason.isEmpty || option?["requireReason"].bool != true else { return nil }
        var input: JSON = ["runId": question["runId"], "name": question["name"], "choice": .string(choice)]
        if !reason.isEmpty { input["reason"] = .string(reason) }
        return input
    }
}
