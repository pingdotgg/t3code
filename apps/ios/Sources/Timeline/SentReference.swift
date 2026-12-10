import UIKit

struct SentReference: Sendable {
    enum Target: Sendable {
        case machine(String)
        case thread(machine: String, id: String)
        case pullRequest(number: Int, title: String, url: URL)
        case terminal(JSON)
        case review(JSON)
    }

    let label: String
    let target: Target
    let citation: AssistantCitation?

    init?(_ record: JSON) {
        guard let label = ComposerReference.label(record), label.utf16.count <= 201,
              label.rangeOfCharacter(from: .newlines) == nil else { return nil }
        self.label = label
        citation = record["kind"] == "assistant-citation" ? record["source"].string.flatMap(AssistantCitation.init) : nil
        func id(_ field: String) -> String? {
            guard let value = record[field].string, !["", ".", ".."].contains(value), value.utf8.count <= 4096,
                  value == value.trimmingCharacters(in: .whitespacesAndNewlines),
                  value.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
            return value
        }
        switch record["kind"] {
        case "assistant-citation":
            guard let citation, citation.matchesLabel(label) else { return nil }
            target = .thread(machine: citation.machine, id: citation.thread)
        case "terminal":
            target = .terminal(record)
        case "environment":
            guard let machine = id("environmentId") else { return nil }
            target = .machine(machine)
        case "thread":
            guard let machine = id("environmentId"), let thread = id("threadId"),
                  record["title"] == record["label"] else { return nil }
            target = .thread(machine: machine, id: thread)
        case "review-comment":
            if ComposerReference.isReview(record) {
                target = .review(record)
                return
            }
            let pull = record["pullRequest"]
            guard let number = pull["number"].int, number > 0, number <= 9_007_199_254_740_991,
                  label == "#\(number)", record["sectionId"].string == "pull-request:\(number)",
                  let title = pull["title"].string, !title.isEmpty, title.utf16.count <= 2048,
                  let url = ReviewItem.webURL(pull["url"]), url.user == nil, url.password == nil,
                  url.host?.isEmpty == false, url.absoluteString.utf16.count <= 2048,
                  url.query == nil, url.fragment == nil else { return nil }
            target = .pullRequest(number: number, title: title, url: url)
        default:
            return nil
        }
    }

    static let scheme = "t3-sent-reference"
    private static let prefix = UUID().uuidString

    static func review(in entries: [JSON], projectID: String, number: Int, url: URL) -> ReviewItem? {
        guard var row = entries.first(where: {
            $0["projectId"].string == projectID && $0["number"].int == number && ReviewItem.webURL($0["url"]) == url
        }) else { return nil }
        // The exact lookup returns a detail, which omits the list entry's host.
        if row["host"] == .null, let verified = ReviewItem.webURL(row["url"]), let host = verified.host {
            row["host"] = .string(host + (verified.port.map { ":\($0)" } ?? ""))
        }
        return ReviewItem(row, kind: .pullRequest)
    }

    // Markdown can remove delimiters, reflow tables and repeat headers. Carry each
    // occurrence through parsing without searching the result for a non-unique label.
    static func render(_ item: TimelineItem, markdown: (String) -> NSAttributedString)
        -> (text: NSAttributedString, links: [URL: Self]?) {
        guard item.kind == .user, item.sender == nil, let original = item.raw["text"].string,
              item.raw["context"]["version"] == 1 || original.utf8.count != item.text.utf8.count else {
            return (markdown(item.text), nil)
        }
        let decoded = ComposerReference.decode(original, context: item.raw["context"])
        guard let references = decoded.references, decoded.text.utf8.elementsEqual(item.text.utf8) else {
            return (markdown(item.text), nil)
        }
        // Keep the Markdown cache stable across width changes. Recycled cells
        // still get different links for a replacement with the same visible text.
        let nonce = "\(prefix)X\(item.revision)X"
        let source = decoded.text as NSString
        var marked = ""
        var start = 0
        for (index, reference) in references.enumerated() {
            marked += source.substring(with: NSRange(location: start, length: reference.range.location - start))
            marked += "\(nonce)\(index)Z"
            start = NSMaxRange(reference.range)
        }
        marked += source.substring(from: start)
        let result = NSMutableAttributedString(attributedString: markdown(marked))
        let pattern = try! NSRegularExpression(pattern: nonce + "([0-9]+)Z")
        let matches = pattern.matches(in: result.string, range: NSRange(location: 0, length: result.length))
        guard matches.count >= references.count else { return (markdown(item.text), nil) }
        var links: [URL: Self] = [:]
        for match in matches.reversed() {
            guard let index = Int(result.mutableString.substring(with: match.range(at: 1))),
                  references.indices.contains(index) else { continue }
            let reference = references[index]
            let label = source.substring(with: reference.range)
            var attributes = result.attributes(at: match.range.location, effectiveRange: nil)
            let nested = attributes.removeValue(forKey: .link) != nil
            attributes.removeValue(forKey: .textItemTag)
            if !nested, attributes[.chatInlineCode] == nil, attributes[.chatCodeSurface] == nil,
               let target = Self(reference.record), let url = URL(string: "\(scheme)://\(nonce)/\(index)") {
                links[url] = target
                attributes[.link] = url
                attributes[.foregroundColor] = UIColor.systemBlue
            }
            result.replaceCharacters(in: match.range, with: NSAttributedString(string: label, attributes: attributes))
        }
        guard !result.string.contains(nonce) else { return (markdown(item.text), nil) }
        return (NSAttributedString(attributedString: result), links)
    }
}

extension ChatController {
    private struct ReferenceDetails {
        let message: String
        var open: (() -> Void)?
        var copyLink: (() -> Void)?
    }

    private struct FetchedThread {
        weak var owner: WorkspaceController?
        let socket: Int
        let row: ThreadSummary
    }

    private func referenceMachine(_ id: String) -> WorkspaceController? {
        guard let owner = workspace?.sessions?.machine(id), owner.environment.id.utf8.elementsEqual(id.utf8),
              !owner.requiresSignIn, owner.environment.permissions.contains("orchestration:read") else { return nil }
        return owner
    }

    func inspectReference(_ reference: SentReference) {
        guard workspace?.chat === self, isChatVisible, presentedViewController == nil else { return }
        if case let .review(record) = reference.target {
            let nav = UINavigationController(rootViewController: CitationViewController(review: record))
            workspace?.placeSheet(nav)
            present(nav, animated: true)
            return
        }
        if case let .terminal(record) = reference.target {
            if let reader = TerminalContextViewController.reader(for: record, in: workspace) { present(reader, animated: true) }
            return
        }
        // A linked child or older settled thread may be outside the current shell.
        guard case let .thread(id, threadID) = reference.target, let owner = referenceMachine(id),
              owner.shellReady, let socket = owner.socketID, !owner.snapshot.threads.contains(where: { $0.id == threadID }) else {
            presentReference(reference, fetched: nil)
            return
        }
        Task { [weak self, weak owner, data = owner.data] in
            let row = try? await data.lookupThread(threadID)
            self?.presentReference(reference, fetched: row.map { FetchedThread(owner: owner, socket: socket, row: $0) })
        }
    }

    private func presentReference(_ reference: SentReference, fetched: FetchedThread?) {
        guard workspace?.chat === self, isChatVisible, presentedViewController == nil else { return }
        let details = referenceDetails(reference, fetched: fetched)
        if let citation = reference.citation {
            let sheet = CitationViewController(citation: citation, source: details.message)
            if details.open != nil {
                sheet.goToMessage = { [weak self, message = details.message] in
                    guard let self, workspace?.chat === self, isChatVisible else { return }
                    let current = referenceDetails(reference, fetched: fetched)
                    guard let open = current.open, current.message == message else { inspectReference(reference); return }
                    open()
                }
            }
            let nav = UINavigationController(rootViewController: sheet)
            nav.sheetPresentationController?.detents = [.medium(), .large()]
            nav.sheetPresentationController?.prefersGrabberVisible = true
            present(nav, animated: true)
            return
        }
        let alert = UIAlertController(title: reference.label, message: details.message, preferredStyle: .alert)
        func action(_ title: String, _ key: KeyPath<ReferenceDetails, (() -> Void)?>) {
            guard details[keyPath: key] != nil else { return }
            alert.addAction(UIAlertAction(title: title, style: .default) { [weak self, weak alert, message = details.message] _ in
                let resume = { [weak self] in
                    guard let self, workspace?.chat === self, isChatVisible else { return }
                    // A machine can disconnect or a conversation can move while this alert is open.
                    let current = referenceDetails(reference, fetched: fetched)
                    guard let perform = current[keyPath: key], current.message == message else {
                        inspectReference(reference)
                        return
                    }
                    perform()
                }
                if let transition = alert?.transitionCoordinator,
                   transition.animate(alongsideTransition: nil, completion: { _ in resume() }) { return }
                DispatchQueue.main.async(execute: resume)
            })
        }
        action(String(localized: "Open"), \.open)
        alert.addAction(UIAlertAction(title: String(localized: "Copy"), style: .default) { _ in
            UIPasteboard.general.string = reference.label
        })
        action(String(localized: "Copy link"), \.copyLink)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        present(alert, animated: true)
    }

    private func referenceDetails(_ reference: SentReference, fetched: FetchedThread? = nil) -> ReferenceDetails {
        let offline = String(localized: "Offline")
        let unavailable = ReferenceDetails(message: String(localized: "Machine unavailable"))
        guard let workspace, let sessions = workspace.sessions else { return unavailable }
        func machine(_ id: String) -> (WorkspaceController, String)? {
            guard let owner = referenceMachine(id) else { return nil }
            let name = MachineInbox.name(owner.environment, among: sessions.machines.map(\.environment))
            return (owner, owner.shellReady ? name : name + " · " + offline)
        }
        switch reference.target {
        case .terminal, .review:
            return ReferenceDetails(message: reference.label)
        case .machine(let id):
            guard let (owner, name) = machine(id) else { return unavailable }
            let message = String(localized: "Linked machine") + " · " + name
            guard owner.shellReady || owner.showingCache else { return ReferenceDetails(message: message) }
            return ReferenceDetails(message: message, open: {
                sessions.select(id, combined: false) { $0.showThreadList() }
            })
        case let .thread(id, threadID):
            guard let (owner, name) = machine(id) else { return unavailable }
            let shell = owner.snapshot
            let resolved = fetched?.owner === owner && owner.shellReady && fetched?.socket == owner.socketID ? fetched?.row : nil
            guard owner.shellReady || (shell.isCached && owner.sidebar.canOpenCachedThread(threadID, in: shell)),
                  let target = shell.threads.first(where: { $0.id == threadID }) ?? resolved,
                  target.id.utf8.elementsEqual(threadID.utf8),
                  target.archivedAt == nil, target.raw["handoff"]["state"] != "departed",
                  !owner.sidebar.visibleThreads([target]).isEmpty,
                  let project = owner.project(target.projectId), project.raw["archivedAt"] == .null else {
                return ReferenceDetails(message: name + "\n" + String(localized: "This thread is no longer available."))
            }
            let title = reference.citation == nil && reference.label == "@" + target.title ? "" : "\n" + target.title
            let message = name + " · " + project.title + title
            return ReferenceDetails(message: message, open: {
                var destination = ThreadDestination(id: threadID, linked: true)
                destination.citationMessageID = reference.citation?.message
                if workspace === owner { owner.openThread(destination) }
                else { workspace.onSwitch?(owner.environment, .thread(destination)) }
            }, copyLink: {
                if let link = ThreadLinks.hosted(environmentID: id, threadID: threadID) { UIPasteboard.general.string = link.absoluteString }
            })
        case let .pullRequest(number, title, url):
            let message = "\(machineName) · \(project.title)\n\(title)\n\(url.host ?? "")"
            guard workspace.shellReady, !showingCache, !workspace.requiresSignIn else {
                return ReferenceDetails(message: message + "\n" + offline)
            }
            guard environment.permissions.contains("orchestration:read"), thread?.projectId == project.id,
                  workspace.project(project.id)?.raw["archivedAt"] == .null else {
                return ReferenceDetails(message: message + "\n" + String(localized: "Project unavailable"))
            }
            return ReferenceDetails(message: message, open: { [weak self] in
                self?.resolvePullRequest(number, url: url, copy: false)
            }, copyLink: { [weak self] in
                self?.resolvePullRequest(number, url: url, copy: true)
            })
        }
    }

    // Never follow the URL from a message. Resolve the number against this
    // project and require the forge to return the very same change.
    private func resolvePullRequest(_ number: Int, url: URL, copy: Bool) {
        guard let workspace, let socket = workspace.socketID else { return }
        let clipboard = copy ? UIPasteboard.general.changeCount : nil
        performAction { [weak self, weak workspace, project, threadID, rpc] in
            let entries = await ComposerMatches.pullRequests(String(number), project: project, links: [], rpc: rpc)
            guard let self, let workspace, workspace.chat === self, isChatVisible, self.threadID == threadID else { return }
            guard self.project.id == project.id, workspace.socketID == socket, workspace.shellReady,
                  workspace.project(project.id)?.raw["archivedAt"] == .null,
                  ComposerMatches.repository(self.project) == ComposerMatches.repository(project),
                  let item = SentReference.review(in: entries, projectID: project.id, number: number, url: url),
                  let verified = item.url else {
                throw RPCError(String(localized: "This pull request is unavailable in this project."))
            }
            if let clipboard {
                if UIPasteboard.general.changeCount == clipboard { UIPasteboard.general.string = verified.absoluteString }
            } else {
                workspace.showInspector(ReviewDetailViewController(rpc: rpc, environment: environment, item: item))
            }
        }
    }
}
