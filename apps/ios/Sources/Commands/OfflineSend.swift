import Foundation

extension ThreadDetail {
    var offlineRepliesPaused: Bool {
        if stopRequest != nil || latestRunStopRequested || thread.status == "interrupted" { return true }
        // The queue menu omits notifications and delegated results that Stop can also hold.
        return rewindRuns.values.contains { $0["status"] == "queued" && $0["queueHeld"] == true }
    }
}

struct OfflineSend: Codable, Equatable, Sendable {
    enum PauseReason: String, Codable, Error {
        case checkout, thread
        case queuePaused = "queue_paused"
    }

    let environmentID: String
    var attempt: PendingSend
    let projectID: String
    let directory: String
    let branch: String?
    let selection: ChatSelection
    let previous: ChatSelection?
    var launchDraft: String?
    var cachedModelFingerprint: Data?
    var followsAcceptedSelection: Bool?
    var paused = false
    var pauseReason: PauseReason?

    var expectedBranch: String? {
        guard pauseReason == .checkout else { return nil }
        return attempt.workspace?["expectedBranch"].string ?? attempt.workspace?["branch"].string ?? branch
    }

    var key: String { launchDraft ?? environmentID + "/thread/" + attempt.threadID }

    var preview: String {
        let text = attempt.message.text.prefix(85).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return text.isEmpty ? attempt.message.attachments.first?.name ?? selection.model : text
    }

    func belongs(to draft: SidebarDraft, on machine: String) -> Bool {
        guard environmentID == machine, key == draft.id else { return false }
        switch draft.target {
        case .project(let id, _):
            return launchDraft != nil && projectID == id && attempt.workspace != nil
        case .reply(let id):
            return launchDraft == nil && attempt.threadID == id && attempt.workspace == nil
        }
    }

    func asReply(to thread: ThreadSummary, after selection: ChatSelection) -> Self {
        let next = PendingSend(messageID: attempt.messageID, threadID: thread.id, workspace: nil, message: attempt.message)
        return Self(environmentID: environmentID, attempt: next, projectID: projectID,
                    directory: thread.worktreePath ?? directory, branch: thread.branch,
                    selection: self.selection, previous: selection, paused: paused)
    }

    func requiresHostUpdate(_ catalog: ProviderCatalog) -> Bool {
        if launchDraft == nil { return !catalog.supportsGuardedReplies || !catalog.supportsQueuePreconditions }
        return attempt.workspace?["expectedBranch"].string != nil && !catalog.supportsRootBranchCheck
    }

    func accepts(project: Project, catalog: ProviderCatalog) -> Bool {
        guard !paused, project.id == projectID, project.raw["archivedAt"] == .null,
              let provider = catalog.providers.first(where: { $0.id == selection.instanceId }),
              !provider.checkingModels, provider.allowsLaunch(selection) else { return false }
        if launchDraft != nil {
            if requiresHostUpdate(catalog) { return false }
            return project.workspaceRoot.utf8.elementsEqual(directory.utf8) &&
                !project.isScratch(root: catalog.scratchWorkspaceRoot) && !attempt.message.freshContext
        }
        return !attempt.message.freshContext || catalog.supportsFreshContext
    }

    func matchesCheckout(_ thread: ThreadSummary, project: Project) -> Bool {
        let path = thread.worktreePath ?? project.workspaceRoot
        guard path.utf8.elementsEqual(directory.utf8) else { return false }
        guard let branch else { return thread.branch == nil }
        return thread.branch?.utf8.elementsEqual(branch.utf8) == true
    }

    func resolvedSelection(_ detail: ThreadDetail, project: Project, catalog: ProviderCatalog) -> ChatSelection? {
        let thread = detail.thread
        let handoff = thread.raw["handoff"]["state"].string
        guard let previous, accepts(project: project, catalog: catalog),
              detail.lockedProviderID == nil || detail.lockedProviderID == selection.instanceId,
              !detail.isCached, thread.id == attempt.threadID, thread.projectId == projectID, thread.archivedAt == nil,
              matchesCheckout(thread, project: project),
              !thread.isProviderAgent, handoff != "departing", handoff != "departed",
              !detail.offlineRepliesPaused, detail.pendingRequests.isEmpty, !thread.needsAttention,
              let model = thread.modelSelection, thread.runtimeMode == previous.runtimeMode,
              thread.interactionMode == previous.interactionMode,
              thread.runtimeMode == selection.runtimeMode, thread.interactionMode == selection.interactionMode,
              let live = catalog.selection(modelSelection: model, runtimeMode: thread.runtimeMode,
                                           interactionMode: thread.interactionMode) else { return nil }
        // An accepted message may start immediately or wait behind an active run.
        // Only the first case changes the thread's model before the next send.
        if followsAcceptedSelection == true, live == selection { return selection }
        guard let cachedModelFingerprint else { return live == previous ? selection : nil }
        guard OfflineModel.digest(live) == cachedModelFingerprint else { return nil }
        if selection != previous { return selection }
        return catalog.providers.first { $0.id == live.instanceId }?.allowsLaunch(live) == true ? live : nil
    }

    func command(for thread: ThreadSummary, choice: ChatSelection, attachments: [JSON]) throws -> JSON {
        let message = attempt.message
        let wire = message.wire
        let turn = ChatTurn(messageID: attempt.messageID, text: wire.text.trimmingCharacters(in: .whitespacesAndNewlines),
                            selection: choice, attachments: attachments, context: try message.uploadedContext(attachments))
        var command = turn.dispatch(threadID: thread.id, delivery: .queue, freshContext: message.freshContext)
        command["expectedThread"] = [
            "directory": .string(directory),
            "projectId": .string(thread.projectId), "branch": thread.branch.map(JSON.string) ?? .null,
            "worktreePath": thread.worktreePath.map(JSON.string) ?? .null,
            "runtimeMode": .string(thread.runtimeMode), "interactionMode": .string(thread.interactionMode),
            "modelSelection": thread.modelSelection ?? .null
        ]
        return command
    }
}

@MainActor
extension WorkspaceController {
    func stopOfflineSends() {
        for task in offlineSends.values { task.cancel() }
        offlineSends.removeAll()
    }

    func deliverOfflineSends() {
        guard canOperate, catalogReady, let socketID, let catalog else { return }
        for preview in sidebar.drafts where preview.queued {
            let key = preview.id
            guard offlineSends[key] == nil, let draft = ComposerDrafts.readIfValid(key), draft.waitingToSend,
                  let reply = draft.queue.first, reply.belongs(to: preview, on: environment.id) else { continue }
            // Discovery publishes another catalog when the model list is ready.
            if let project = project(reply.projectID),
               catalog.forProject(project).providers.first(where: { $0.id == reply.selection.instanceId })?.checkingModels == true {
                continue
            }
            offlineSends[key] = Task { [weak self] in
                guard let self else { return }
                defer {
                    if !Task.isCancelled {
                        offlineSends[key] = nil
                        // A launch moves its remaining messages to the new thread's storage key.
                        if self.socketID != socketID || ComposerDrafts.readIfValid(key)?.queue.first != reply {
                            deliverOfflineSends()
                        }
                    }
                }
                do {
                    if let target = reply.attempt.workspace {
                        try await launch(reply, workspace: target, on: socketID)
                    } else {
                        try await deliver(reply, on: socketID)
                    }
                } catch {
                    if !ComposerViewController.transition(reply, to: .unconfirmed),
                       !Task.isCancelled, canOperate, self.socketID == socketID,
                       await rpc.connectedSocketID == socketID {
                        ComposerViewController.transition(reply, to: .review(error as? OfflineSend.PauseReason))
                    }
                }
            }
        }
    }

    private func launch(_ send: OfflineSend, workspace: JSON, on socketID: Int) async throws {
        func validatedProject() throws -> Project {
            try Task.checkCancellation()
            guard self.socketID == socketID, canOperate, catalogReady, let project = project(send.projectID),
                  let catalog,
                  let draft = ComposerDrafts.readIfValid(send.key), draft.queue.first == send,
                  draft.workspace == workspace, draft.reviewOrigin == nil else { throw WorkspaceError.unavailable }
            guard project.workspaceRoot.utf8.elementsEqual(send.directory.utf8) else { throw OfflineSend.PauseReason.checkout }
            guard send.accepts(project: project, catalog: catalog.forProject(project)) else { throw WorkspaceError.unavailable }
            return project
        }
        let attempt = send.attempt
        let message = attempt.message
        let original = try validatedProject()
        guard let subscription = configuration?.subscription else { throw WorkspaceError.unavailable }
        let files = try await ComposerAttachment.upload(message.attachments, rpc: rpc)
        let context: JSON?
        do {
            do { context = try message.uploadedContext(files) }
            catch { throw WorkspaceError.unavailable }
            // A branch can move to another checkout while the draft waits or files upload.
            _ = try await ChatCommands.validateWorkspace(workspace, project: original) {
                try await self.rpc.call("vcs.listRefs", $0, whileActive: subscription)
            }
            _ = try validatedProject()
            guard ComposerViewController.transition(send, to: .sending) else { throw CancellationError() }
        } catch {
            for file in files {
                _ = try? await rpc.call("attachments.delete", ["attachmentId": file["id"]], whileActive: subscription)
            }
            if error is ComposerProblem { throw OfflineSend.PauseReason.checkout }
            throw error
        }
        let wire = message.wire
        let text = wire.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = try await commands.launch(projectID: send.projectID, text: text, selection: send.selection,
            attachments: files, context: context, workspace: workspace, threadID: attempt.threadID, messageID: attempt.messageID,
            generateTitle: send.selection.instanceId != "devReplay", socketID: socketID)
        guard id == attempt.threadID else { throw WorkspaceError.unavailable }
        let created: ThreadSummary
        if (ComposerDrafts.readIfValid(send.key)?.queue.count ?? 0) > 1 {
            // New worktree paths and branches are assigned by the host.
            created = try await data.lookupThread(id)
        } else {
            created = attempt.launchedThread(projectID: send.projectID, text: text, selection: send.selection)
        }
        try completeLaunch(send, created: created)
    }

    private func completeLaunch(_ send: OfflineSend, created: ThreadSummary) throws {
        let attempt = send.attempt
        guard created.id == attempt.threadID, created.projectId == send.projectID else { throw WorkspaceError.unavailable }
        let drafts = openChats.filter { $0.draftID == send.key && $0.threadID == nil }
        guard ComposerViewController.transition(send, to: .sent, created: created) else { return }
        for draft in drafts { draft.adopt(created, attempt: attempt) }
        if drafts.isEmpty { finishBackgroundLaunch(created, send: send) }
    }

    // A lost response leaves the claimed message at the front. A check never sends it again.
    func checkOfflineSend(_ send: OfflineSend, detail: ThreadDetail?) async throws {
        guard send.environmentID == environment.id, canOperate, catalogReady, let socketID,
              send.launchDraft != nil || detail?.subscription?.socketID == socketID,
              ComposerViewController.transition(send, to: .checking) else { throw WorkspaceError.unavailable }
        do {
            let accepted = try await send.attempt.wasAccepted(detail: detail) { [rpc] in try await rpc.call($0, $1) }
            guard self.socketID == socketID else { throw RPCSubscription.changed }
            if !accepted {
                ComposerViewController.transition(send, to: .retry)
            } else if send.launchDraft != nil {
                try completeLaunch(send, created: try await data.lookupThread(send.attempt.threadID))
            } else {
                ComposerViewController.transition(send, to: .sent)
            }
            deliverOfflineSends()
        } catch {
            ComposerViewController.transition(send, to: .unconfirmed)
            throw error
        }
    }

    private func deliver(_ reply: OfflineSend, on socketID: Int) async throws {
        func validate(_ detail: ThreadDetail) throws -> ChatSelection {
            try Task.checkCancellation()
            guard self.socketID == socketID, canOperate, catalogReady,
                  let project = project(reply.projectID), let catalog, !reply.requiresHostUpdate(catalog),
                  ComposerDrafts.readIfValid(reply.key)?.queue.first == reply else { throw WorkspaceError.unavailable }
            guard let choice = reply.resolvedSelection(detail, project: project, catalog: catalog.forProject(project)) else {
                if detail.offlineRepliesPaused { throw OfflineSend.PauseReason.queuePaused }
                throw reply.matchesCheckout(detail.thread, project: project)
                    ? OfflineSend.PauseReason.thread : OfflineSend.PauseReason.checkout
            }
            return choice
        }
        let stream = await data.thread(reply.attempt.threadID, includePreview: false)
        for try await detail in stream {
            try Task.checkCancellation()
            guard let subscription = detail.subscription, subscription.socketID == socketID else { continue }
            _ = try validate(detail)
            let message = reply.attempt.message
            let files = try await ComposerAttachment.upload(message.attachments, rpc: rpc)
            let payload: JSON
            do {
                guard let latest = await data.liveThread(reply.attempt.threadID, on: subscription) else { throw RPCSubscription.changed }
                let choice = try validate(latest)
                payload = try reply.command(for: latest.thread, choice: choice, attachments: files)
                // From here on, a crash or lost reply needs the normal message ID check.
                guard ComposerViewController.transition(reply, to: .sending) else { throw CancellationError() }
            } catch {
                for file in files {
                    _ = try? await rpc.call("attachments.delete", ["attachmentId": file["id"]], whileActive: subscription)
                }
                throw error
            }
            // A queued reply must never update modes in separate, unguarded calls.
            do {
                _ = try await rpc.call("orchestration.dispatchCommand", payload, whileActive: subscription)
            } catch let error as RPCError where error.detail["rejected"] == true &&
                error.detail["commandId"].string == reply.attempt.messageID &&
                error.detail["commandType"] == "message.dispatch" {
                let reason = error.detail["reason"].string.flatMap(OfflineSend.PauseReason.init(rawValue:))
                ComposerViewController.transition(reply, to: .rejected(reason))
                return
            }
            ComposerViewController.transition(reply, to: .sent)
            return
        }
        throw WorkspaceError.unavailable
    }
}
