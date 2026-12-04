import Foundation

struct ReviewMutation {
    let title: String
    let method: String
    let payload: JSON
    var explanation: String?
    var destructive = false
}

struct ReviewAccess {
    let detail: JSON
    let writable: Bool

    private var capabilities: JSON { detail["capabilities"] }
    private var viewer: JSON { detail["viewerPermissions"] }
    private var open: Bool { detail["state"] == "open" }
    var head: String? { detail["headSha"].string }

    var verdicts: [String] {
        guard writable, open else { return [] }
        return ["comment", "approve", "request-changes"].filter {
            capabilities["review"]["verdicts"].array?.contains(.string($0)) == true &&
                viewer["verdicts"].array?.contains(.string($0)) == true
        }
    }

    var canAnnotate: Bool {
        head != nil && !verdicts.isEmpty && capabilities["review"]["inlineComment"].bool == true && viewer["comment"].bool == true
    }

    var canSelectLines: Bool { canAnnotate && capabilities["review"]["rangeComment"].bool == true }

    func accepts(_ draft: ReviewLineDraft) -> Bool {
        canAnnotate && draft.head == head && (draft.startPosition == nil || canSelectLines)
    }

    func canEditComment(_ comment: JSON) -> Bool {
        guard writable, capabilities["edit"]["comment"].bool == true, comment["id"].string != nil,
              comment["kind"] == "issue-comment" || comment["kind"] == "review-comment" else { return false }
        if let allowed = comment["canEdit"].bool { return allowed }
        guard let login = detail["viewer"].string, let author = comment["author"]["login"].string else { return false }
        return login.caseInsensitiveCompare(author) == .orderedSame
    }

    func needsSummary(verdict: String, hasComments: Bool) -> Bool {
        if detail["provider"] == "forgejo", verdict == "request-changes" { return true }
        return verdict != "approve" && !hasComments
    }

    var canEdit: Bool {
        guard writable else { return false }
        if detail["tracker"].string != nil {
            return capabilities["edit"].bool == true && viewer["edit"].bool == true
        }
        guard capabilities["edit"]["changeRequest"].bool == true else { return false }
        if let allowed = viewer["editChangeRequest"].bool { return allowed }
        if viewer["actions"].array?.contains("merge") == true { return true }
        guard let login = detail["viewer"].string, let author = detail["author"]["login"].string else { return false }
        return login.caseInsensitiveCompare(author) == .orderedSame
    }

    // Updating an issue replaces the whole set. Preserve changes other clients made while the picker was open.
    static func updatedIssueValues(field: String, existing: [JSON], edits: [String: (candidate: JSON, selected: Bool)]) -> JSON {
        let people = field == "assignees"
        let values = existing.compactMap { $0[people ? "login" : "name"].string }
        let keys = Set(values.map { people ? $0.lowercased() : $0 })
        let retained = values.filter { edits[people ? $0.lowercased() : $0]?.selected != false }
        let added = edits.compactMap { key, change in
            change.selected && !keys.contains(key) ? change.candidate[people ? "id" : "name"].string : nil
        }
        return .array((retained + added).map(JSON.string))
    }

    func resolution(item: ReviewItem, thread: JSON) -> ReviewMutation? {
        guard writable, capabilities["review"]["resolve"].bool == true, viewer["resolve"].bool == true,
              thread["canResolve"].bool != false, thread["id"].string != nil else { return nil }
        var input = item.reference
        let resolved = thread["isResolved"].bool == true
        input["threadId"] = thread["id"]
        input["resolved"] = .bool(!resolved)
        return ReviewMutation(title: resolved ? String(localized: "Reopen discussion") : String(localized: "Resolve discussion"),
                              method: "pullRequests.setThreadResolution", payload: input)
    }

    func mutations(item: ReviewItem, stack: JSON?) -> [ReviewMutation] {
        guard writable else { return [] }
        if item.kind == .issue {
            guard viewer["setState"].bool == true else { return [] }
            return (detail["states"].array ?? []).compactMap { state in
                guard let name = state["name"].string, name != detail["state"]["name"].string else { return nil }
                var input = item.reference
                input["state"] = .string(name)
                return ReviewMutation(title: String(localized: "Move to \(name)"), method: "issues.setState",
                                      payload: input, destructive: state["category"] == "closed")
            }
        }
        func allows(_ action: JSON) -> Bool {
            capabilities["actions"].array?.contains(action) == true && viewer["actions"].array?.contains(action) == true
        }
        var result: [ReviewMutation] = []
        func add(_ action: JSON, _ title: String, destructive: Bool = false, explanation: String? = nil, fields: JSON = [:]) {
            guard allows(action) else { return }
            var input = item.reference
            input["action"] = action
            for (name, value) in fields.object ?? [:] { input[name] = value }
            result.append(ReviewMutation(title: title, method: "pullRequests.runAction", payload: input,
                                         explanation: explanation, destructive: destructive))
        }
        if detail["state"] == "closed" { add("reopen", String(localized: "Reopen")) }
        guard open else { return result }
        if capabilities["edit"]["maintainerEdits"].bool == true, viewer["maintainerEdits"].bool == true,
           let enabled = detail["maintainerCanModify"].bool {
            var input = item.reference
            input["maintainerCanModify"] = .bool(!enabled)
            result.append(ReviewMutation(
                title: enabled ? String(localized: "Stop allowing maintainer edits") : String(localized: "Allow maintainer edits"),
                method: "pullRequests.update", payload: input
            ))
        }
        if detail["isDraft"].bool == true {
            add("ready", String(localized: "Mark ready for review"))
        } else {
            let hasStack = stack?.object != nil
            let stackAuto = hasStack && capabilities["stackAutoMerge"].bool == true
            if detail["autoMergeEnabled"].bool == true {
                let resolved = capabilities["stacks"].bool != true || stack != nil
                if resolved && (!hasStack || (stackAuto && capabilities["stackActions"].bool == true)) {
                    let fields: JSON = stackAuto ? ["stackNumber": stack?["number"] ?? .null] : [:]
                    add("disable-auto-merge", stackAuto ? String(localized: "Disable stack auto-merge") :
                        String(localized: "Disable auto-merge"), fields: fields)
                }
            } else if detail["mergeability"] != "conflicting", let target = mergeTarget(item: item, stack: stack) {
                let methods = [
                    ("squash", String(localized: "Squash and merge")),
                    ("merge", String(localized: "Create merge commit")),
                    ("rebase", String(localized: "Rebase and merge")),
                    ("fast-forward", String(localized: "Fast-forward")),
                ]
                for (method, title) in methods where detail["mergeCapabilities"][method].bool == true &&
                    capabilities["mergeMethods"].array?.contains(.string(method)) == true {
                    var fields = target.fields
                    fields["mergeMethod"] = .string(method)
                    add("merge", title, destructive: true, explanation: target.description, fields: fields)
                    if detail["autoMergeEnabled"].bool == false && (!hasStack || stackAuto) {
                        add("enable-auto-merge", String(localized: "Auto-merge · \(title)"), destructive: true,
                            explanation: target.description + "\n" + String(localized: "This can merge immediately."), fields: fields)
                    }
                }
            }
            add("draft", String(localized: "Convert to draft"))
        }
        for method in ["merge", "rebase"] where
            capabilities["updateMethods"].array?.contains(.string(method)) == true &&
            viewer["updateMethods"].array?.contains(.string(method)) == true {
            let title = method == "merge" ? String(localized: "Update branch by merging") : String(localized: "Update branch by rebasing")
            add("update-branch", title, destructive: true, fields: ["updateMethod": .string(method)])
        }
        add("close", String(localized: "Close"), destructive: true)
        return result
    }

    private func mergeTarget(item: ReviewItem, stack: JSON?) -> (fields: JSON, description: String)? {
        // A failed stack lookup must never turn a stack merge into a single-branch merge.
        if capabilities["stacks"].bool == true && stack == nil { return nil }
        var fields: JSON = [:]
        if let head { fields["expectedHeadSha"] = .string(head) }
        guard let stack, stack != .null else {
            let branch = detail["baseBranch"].string ?? ""
            return (fields, String(localized: "Merge \(item.key) into \(branch)."))
        }
        guard capabilities["stackActions"].bool == true, stack["number"].int != nil,
              let layers = stack["layers"].array, let index = layers.firstIndex(where: { $0["number"] == item.reference["number"] }),
              layers[index]["state"] == "open", layers[index]["headSha"].string == head else { return nil }
        var heads: [JSON] = []
        var numbers: [String] = []
        for layer in layers[...index] where layer["state"] != "merged" {
            guard layer["state"] == "open", layer["isDraft"].bool != true,
                  let number = layer["number"].int, layer["headSha"].string != nil else { return nil }
            heads.append(["number": layer["number"], "headSha": layer["headSha"]])
            numbers.append("#\(number)")
        }
        fields["stackNumber"] = stack["number"]
        fields["expectedStackHeads"] = .array(heads)
        let names = numbers.joined(separator: " → ")
        let base = stack["base"].string ?? ""
        return (fields, String(localized: "Merge these stack layers into \(base).\n\(names)"))
    }
}
