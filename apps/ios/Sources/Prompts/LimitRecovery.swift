import Foundation

struct LimitRecovery {
    static let personal = "subscription_sharing_usage_limit_exceeded"
    static let workspace = "subscription_sharing_workplace_individual_usage_limit_exceeded"
    static let adminRequest = "I've reached the limit for using my ChatGPT plan in T3 Code. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!"

    static func prompt(_ thread: ThreadSummary) -> ThreadPrompt? {
        let row = thread.raw
        guard thread.status == "failed", let runID = row["latestRunId"].string,
              row["lastErrorClass"] == "usage_limit" || [personal, workspace].contains(row["lastErrorCode"].string ?? "")
        else { return nil }
        let fields = ["latestRunId", "latestRunCompletedAt", "lastErrorCode", "usageLimitResetAt",
                      "settledOverride", "snoozedUntil", "limitRecovery"]
        var item = JSON.object(Dictionary(uniqueKeysWithValues: fields.map { ($0, row[$0]) }))
        if item["latestRunCompletedAt"] == .null { item["latestRunCompletedAt"] = row["updatedAt"] }
        return ThreadPrompt(threadID: thread.id, id: runID, kind: .usage, request: .null,
                            item: item, actionable: thread.archivedAt == nil)
    }

    let item: JSON
    let reset: Date?
    let resumes: Bool
    let snoozed: Bool
    let canSchedule: Bool

    init(_ item: JSON) {
        self.item = item
        reset = item["usageLimitResetAt"].workspaceDate
        let recovery = item["limitRecovery"]
        let sameRun = recovery["runId"] == item["latestRunId"] && recovery["resetAt"].workspaceDate == reset
        resumes = sameRun && recovery["autoResume"] == true
        snoozed = sameRun && recovery["snooze"] == true && item["snoozedUntil"].workspaceDate == reset
        canSchedule = item["settledOverride"] != "settled" && reset != nil &&
            (reset ?? .distantPast) > (item["latestRunCompletedAt"].workspaceDate ?? .distantPast)
    }

    func update(resume: Bool) -> JSON {
        var fields: JSON = ["runId": item["latestRunId"], "resetAt": item["usageLimitResetAt"]]
        if resume { fields["autoResume"] = .bool(!resumes) }
        else { fields["snooze"] = .bool(!snoozed) }
        return fields
    }
}
