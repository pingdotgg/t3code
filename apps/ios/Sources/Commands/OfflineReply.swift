import Foundation

struct OfflineReply: Codable, Equatable, Sendable {
    let environmentID: String
    let attempt: PendingSend
    let projectID: String
    let directory: String
    let branch: String?
    let selection: ChatSelection
    let previous: ChatSelection
    var paused = false

    var key: String { environmentID + "/thread/" + attempt.threadID }

    func accepts(_ detail: ThreadDetail, project: Project, catalog: ProviderCatalog) -> Bool {
        let thread = detail.thread
        let handoff = thread.raw["handoff"]["state"].string
        guard !paused, !detail.isCached, thread.id == attempt.threadID, thread.projectId == projectID,
              project.id == projectID, project.raw["archivedAt"] == .null, thread.archivedAt == nil,
              thread.branch == branch, (thread.worktreePath ?? project.workspaceRoot).utf8.elementsEqual(directory.utf8),
              !thread.isProviderAgent, handoff != "departing", handoff != "departed",
              detail.pendingRequests.isEmpty, !thread.needsAttention,
              !attempt.message.freshContext || catalog.supportsFreshContext,
              let provider = catalog.providers.first(where: { $0.id == selection.instanceId }),
              !provider.checkingModels, provider.allowsLaunch(selection) else { return false }
        guard let model = thread.modelSelection, thread.runtimeMode == previous.runtimeMode,
              thread.interactionMode == previous.interactionMode else { return false }
        return catalog.selection(modelSelection: model, runtimeMode: thread.runtimeMode,
                                 interactionMode: thread.interactionMode) == previous
    }
}

@MainActor
extension WorkspaceController {
    func stopOfflineReplies() {
        for task in offlineSends.values { task.cancel() }
        offlineSends.removeAll()
    }

    func deliverOfflineReplies() {
        guard canOperate, catalogReady, let socketID, let catalog else { return }
        for preview in sidebar.drafts where preview.queued {
            let key = preview.id
            guard offlineSends[key] == nil, let reply = ComposerDrafts.readIfValid(key)?.outbox,
                  !reply.paused, key == reply.key, reply.environmentID == environment.id else { continue }
            // Discovery publishes another catalog when the model list is ready.
            if let project = project(reply.projectID),
               catalog.forProject(project).providers.first(where: { $0.id == reply.selection.instanceId })?.checkingModels == true {
                continue
            }
            offlineSends[key] = Task { [weak self] in
                guard let self else { return }
                defer { if !Task.isCancelled { offlineSends[key] = nil } }
                do {
                    try await deliver(reply, on: socketID)
                } catch {
                    if !ComposerViewController.transition(reply, to: .unconfirmed),
                       !Task.isCancelled, canOperate, self.socketID == socketID {
                        ComposerViewController.transition(reply, to: .review)
                    }
                }
            }
        }
    }

    private func deliver(_ reply: OfflineReply, on socketID: Int) async throws {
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
