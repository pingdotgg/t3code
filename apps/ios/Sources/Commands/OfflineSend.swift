import Foundation

struct OfflineSend: Codable, Equatable, Sendable {
    let environmentID: String
    let attempt: PendingSend
    let projectID: String
    let directory: String
    let branch: String?
    let selection: ChatSelection
    let previous: ChatSelection?
    var launchDraft: String?
    var paused = false

    var key: String { launchDraft ?? environmentID + "/thread/" + attempt.threadID }

    func belongs(to draft: SidebarDraft, on machine: String) -> Bool {
        guard environmentID == machine, key == draft.id else { return false }
        switch draft.target {
        case .project(let id, _):
            return launchDraft != nil && projectID == id && attempt.workspace != nil
        case .reply(let id):
            return launchDraft == nil && attempt.threadID == id && attempt.workspace == nil
        }
    }

    func accepts(project: Project, catalog: ProviderCatalog) -> Bool {
        guard !paused, project.id == projectID, project.raw["archivedAt"] == .null,
              let provider = catalog.providers.first(where: { $0.id == selection.instanceId }),
              !provider.checkingModels, provider.allowsLaunch(selection) else { return false }
        if launchDraft != nil {
            return project.workspaceRoot.utf8.elementsEqual(directory.utf8) &&
                !project.isScratch(root: catalog.scratchWorkspaceRoot) && !attempt.message.freshContext
        }
        return !attempt.message.freshContext || catalog.supportsFreshContext
    }

    func accepts(_ detail: ThreadDetail, project: Project, catalog: ProviderCatalog) -> Bool {
        let thread = detail.thread
        let handoff = thread.raw["handoff"]["state"].string
        guard let previous, accepts(project: project, catalog: catalog),
              !detail.isCached, thread.id == attempt.threadID, thread.projectId == projectID, thread.archivedAt == nil,
              thread.branch == branch, (thread.worktreePath ?? project.workspaceRoot).utf8.elementsEqual(directory.utf8),
              !thread.isProviderAgent, handoff != "departing", handoff != "departed",
              detail.pendingRequests.isEmpty, !thread.needsAttention else { return false }
        guard let model = thread.modelSelection, thread.runtimeMode == previous.runtimeMode,
              thread.interactionMode == previous.interactionMode else { return false }
        return catalog.selection(modelSelection: model, runtimeMode: thread.runtimeMode,
                                 interactionMode: thread.interactionMode) == previous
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
            guard offlineSends[key] == nil, let reply = ComposerDrafts.readIfValid(key)?.outbox,
                  !reply.paused, reply.belongs(to: preview, on: environment.id) else { continue }
            // Discovery publishes another catalog when the model list is ready.
            if let project = project(reply.projectID),
               catalog.forProject(project).providers.first(where: { $0.id == reply.selection.instanceId })?.checkingModels == true {
                continue
            }
            offlineSends[key] = Task { [weak self] in
                guard let self else { return }
                defer { if !Task.isCancelled { offlineSends[key] = nil } }
                do {
                    if let target = reply.attempt.workspace {
                        try await launch(reply, workspace: target, on: socketID)
                    } else {
                        try await deliver(reply, on: socketID)
                    }
                } catch {
                    if !ComposerViewController.transition(reply, to: .unconfirmed),
                       !Task.isCancelled, canOperate, self.socketID == socketID {
                        ComposerViewController.transition(reply, to: .review)
                    }
                }
            }
        }
    }

    private func launch(_ send: OfflineSend, workspace: JSON, on socketID: Int) async throws {
        func validatedProject() throws -> Project {
            try Task.checkCancellation()
            guard self.socketID == socketID, canOperate, catalogReady, let project = project(send.projectID),
                  let catalog, send.accepts(project: project, catalog: catalog.forProject(project)),
                  let draft = ComposerDrafts.readIfValid(send.key), draft.outbox == send,
                  draft.workspace == workspace, draft.reviewOrigin == nil else { throw WorkspaceError.unavailable }
            return project
        }
        let attempt = send.attempt
        let message = attempt.message
        let original = try validatedProject()
        guard let subscription = configuration?.subscription else { throw WorkspaceError.unavailable }
        let files = try await ComposerAttachment.upload(message.attachments, rpc: rpc)
        do {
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
            throw error
        }
        let text = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = try await commands.launch(projectID: send.projectID, text: text, selection: send.selection,
            attachments: files, workspace: workspace, threadID: attempt.threadID, messageID: attempt.messageID,
            generateTitle: send.selection.instanceId != "devReplay", socketID: socketID)
        guard id == attempt.threadID else { throw WorkspaceError.unavailable }
        guard ComposerViewController.transition(send, to: .sent) else { return }
        let created = attempt.launchedThread(projectID: send.projectID, text: text, selection: send.selection)
        if let chat = openChats.first(where: { $0.draftID == send.key && $0.threadID == nil }),
           !hasReplacement(for: chat, sentTo: id), chat.selectedWorkspace == workspace {
            chat.adopt(created, attempt: attempt)
        } else {
            finishBackgroundLaunch(created, send: send)
        }
    }

    private func deliver(_ reply: OfflineSend, on socketID: Int) async throws {
        func validate(_ detail: ThreadDetail) throws {
            try Task.checkCancellation()
            guard self.socketID == socketID, canOperate, catalogReady,
                  let project = project(reply.projectID), let catalog,
                  reply.accepts(detail, project: project, catalog: catalog.forProject(project)),
                  ComposerDrafts.readIfValid(reply.key)?.outbox == reply else { throw WorkspaceError.unavailable }
        }
        let stream = await data.thread(reply.attempt.threadID, includePreview: false)
        for try await detail in stream {
            try Task.checkCancellation()
            guard let subscription = detail.subscription, subscription.socketID == socketID else { continue }
            try validate(detail)
            let message = reply.attempt.message
            let files = try await ComposerAttachment.upload(message.attachments, rpc: rpc)
            let current: ThreadDetail
            do {
                guard let latest = await data.liveThread(reply.attempt.threadID, on: subscription) else { throw RPCSubscription.changed }
                try validate(latest)
                current = latest
                // From here on, a crash or lost reply needs the normal message ID check.
                guard ComposerViewController.transition(reply, to: .sending) else { throw CancellationError() }
            } catch {
                for file in files {
                    _ = try? await rpc.call("attachments.delete", ["attachmentId": file["id"]], whileActive: subscription)
                }
                throw error
            }
            let commands = ChatCommands(rpc: rpc, subscription: subscription)
            try await commands.send(thread: current.thread, text: message.text.trimmingCharacters(in: .whitespacesAndNewlines),
                                    selection: reply.selection, attachments: files, delivery: .queue,
                                    freshContext: message.freshContext, messageID: reply.attempt.messageID)
            ComposerViewController.transition(reply, to: .sent)
            return
        }
        throw WorkspaceError.unavailable
    }
}
