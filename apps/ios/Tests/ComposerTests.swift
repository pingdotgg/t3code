import XCTest
import UIKit
@testable import T3Code

final class ComposerTests: XCTestCase {
    @MainActor
    private func find(_ view: UIView, _ id: String) -> UIView? {
        if view.accessibilityIdentifier == id { return view }
        for child in view.subviews {
            if let item = find(child, id) { return item }
        }
        return nil
    }

    @MainActor
    func testReopenedDraftWaitsForDiscoveryAndRechecksTheDestinationAfterUpload() async throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let key = environment + "/new/project"
        let rpc = RPCClient(environmentID: environment)
        let settled: JSON = [
            "instanceId": "work", "driver": "acpRegistry", "status": "ready",
            "nativeSessions": ["canList": false, "canLoad": false, "canResume": false],
            "models": [["slug": "swift", "name": "Swift review"]]
        ]
        var checking = settled
        checking["nativeSessions"] = .null
        checking["models"] = [["slug": "default", "isDefault": true], ["slug": "swift"]]
        func update(_ composer: ComposerViewController, _ provider: JSON, mode: String = "auto") {
            let catalog = ProviderCatalog(config: [
                "providers": [provider], "settings": ["defaultRuntimeMode": .string(mode)]
            ])
            composer.update(catalog: catalog, selection: catalog.defaultSelection, isRunning: false, canSend: true)
        }

        let first = ComposerViewController()
        first.configure(draftID: key, rpc: rpc)
        update(first, settled)
        // Start typing while the host checks the model shown on the empty draft.
        update(first, checking)
        first.insert("Check the changes")
        ComposerDrafts.persist()

        let reopened = ComposerViewController()
        reopened.configure(draftID: key, rpc: rpc)
        let send = try XCTUnwrap(find(reopened.view, "composer.send") as? UIButton)
        XCTAssertFalse(send.isEnabled)
        var other = settled
        other["instanceId"] = "personal"
        update(reopened, other)
        XCTAssertFalse(send.isEnabled)
        update(reopened, checking)
        XCTAssertFalse(send.isEnabled)
        reopened.insert(" again")
        update(reopened, settled)
        XCTAssertTrue(send.isEnabled)
        let submitted = try XCTUnwrap(reopened.selection)
        XCTAssertEqual(submitted.model, "swift")
        XCTAssertNoThrow(try reopened.validateLaunch(submitted))

        update(reopened, settled, mode: "approval-required")
        XCTAssertThrowsError(try reopened.validateLaunch(submitted))
        XCTAssertEqual(reopened.selection?.runtimeMode, "approval-required")
        XCTAssertEqual(try ComposerDrafts.read(key).text, "Check the changes again")
        await rpc.close()
    }

    @MainActor
    func testReplyKeepsItsExplicitChoiceUntilSentAndSynced() async throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let key = environment + "/thread/t"
        let rpc = RPCClient(environmentID: environment)
        let catalog = ProviderCatalog(config: ["providers": [
            ["instanceId": "work", "models": [["slug": "swift"]]]
        ]])
        let picked = try XCTUnwrap(catalog.defaultSelection)
        let other = ChatSelection(instanceId: "personal", model: "default", runtimeMode: "full-access")
        ComposerDrafts.save(ComposerDraft(choice: picked), for: key)

        let composer = ComposerViewController()
        composer.threadID = "t"
        composer.configure(draftID: key, rpc: rpc)
        // The saved preview has no model. Only the project catalog has arrived.
        composer.update(catalog: catalog, selection: nil, isRunning: false, canSend: false)
        XCTAssertEqual(try ComposerDrafts.read(key).choice, picked)
        composer.update(catalog: catalog, selection: picked, isRunning: false, canSend: true)
        composer.insert("Review the change")
        composer.update(catalog: catalog, selection: other, isRunning: false, canSend: true)
        XCTAssertEqual(composer.selection, picked)

        let message = try ComposerDrafts.read(key).message
        _ = try composer.beginSend(message, threadID: "t", workspace: nil, selection: picked)
        composer.update(catalog: catalog, selection: picked, isRunning: false, canSend: true)
        try composer.acknowledge(message)
        composer.update(catalog: catalog, selection: other, isRunning: false, canSend: true)
        XCTAssertEqual(composer.selection, other)
        await rpc.close()
    }

    @MainActor
    func testFollowUpKeepsTheDraftAndSendDestinationWhenTheTurnEnds() throws {
        let composer = ComposerViewController()
        composer.threadID = "thread"
        composer.destination = "Laptop"
        composer.view.frame = CGRect(x: 0, y: 0, width: 368, height: 100)
        let selection = ChatSelection(instanceId: "one", model: "test")
        composer.update(catalog: nil, selection: selection, isRunning: true, canSend: true)

        let send = try XCTUnwrap(find(composer.view, "composer.send") as? UIButton)
        let editor = try XCTUnwrap(find(composer.view, "composer.editor") as? ComposerEditor)
        XCTAssertTrue(send.isHidden)
        composer.insert("Check the retry")
        composer.view.layoutIfNeeded()
        XCTAssertTrue(send.isEnabled)
        XCTAssertFalse(send.isHidden)
        XCTAssertEqual(send.accessibilityLabel, ComposerFollowUp.queue.title)
        XCTAssertEqual(send.accessibilityValue, "Laptop")

        editor.selectedRange = NSRange(location: 6, length: 3)
        composer.update(catalog: nil, selection: selection, isRunning: false, canSend: true)
        composer.view.layoutIfNeeded()
        XCTAssertEqual(editor.text, "Check the retry")
        XCTAssertEqual(editor.selectedRange, NSRange(location: 6, length: 3))
        XCTAssertTrue(send.isEnabled)
        XCTAssertFalse(send.isHidden)
        XCTAssertEqual(send.accessibilityLabel, String(localized: "Send"))
        XCTAssertEqual(send.accessibilityValue, "Laptop")
    }

    func testOneSendOverridesRespectTheCurrentTurnAndLeaveTheDefaultAlone() {
        let settings = ChatInputPreferences(followUp: .queue)
        XCTAssertEqual(settings.action(running: true, supportsSteer: true, redirectingApproval: false, override: .steer), .steer)
        XCTAssertEqual(settings.action(running: true, supportsSteer: true, redirectingApproval: false), .queue)
        XCTAssertEqual(settings.action(running: true, supportsSteer: true, redirectingApproval: true), .steer)
        XCTAssertEqual(settings.action(running: true, supportsSteer: false, redirectingApproval: false, override: .steer), .queue)
        XCTAssertNil(settings.action(running: false, supportsSteer: true, redirectingApproval: false, override: .queue))
    }

    @MainActor
    func testHardwareReturnFollowsThePreferenceAndAcceptsSelectedCompletionsFirst() throws {
        let editor = ComposerEditor()
        let suggestions = ComposerStrip()
        editor.completions = suggestions
        var sends: [Bool] = []
        editor.submit = { sends.append($0) }
        func command(_ flags: UIKeyModifierFlags) -> UIKeyCommand? {
            editor.keyCommands?.last { $0.input == "\r" && $0.modifierFlags == flags && $0.wantsPriorityOverSystemBehavior }
        }
        func press(_ flags: UIKeyModifierFlags) throws {
            let key = try XCTUnwrap(command(flags))
            let action = try XCTUnwrap(key.action)
            XCTAssertTrue(UIApplication.shared.sendAction(action, to: editor, from: key, for: nil))
        }

        try press([])
        try press(.command)
        try press(.shift)
        XCTAssertEqual(editor.text, "\n")
        XCTAssertEqual(sends, [false, true])

        editor.returnKey = .newline
        XCTAssertNil(command([]))
        try press(.command)
        try press([.shift, .command])
        var completed = false
        let item = UIButton(type: .system)
        item.addAction(UIAction { _ in completed = true }, for: .touchUpInside)
        suggestions.show([item])
        suggestions.handle(UIKeyCommand.inputDownArrow)
        try press([])
        XCTAssertTrue(completed)
        XCTAssertEqual(sends, [false, true, false, true])
    }

    func testQuoteStartsItsOwnParagraphAndCountsTheReplacedSelection() throws {
        let draft = ComposerDraft(text: "👋 replace this")
        let selection = (draft.text as NSString).range(of: "replace")
        let insertion = try draft.quoteInsertion("first\r\n\r\nlast", replacing: selection)
        XCTAssertEqual((draft.text as NSString).replacingCharacters(in: selection, with: insertion),
                       "👋 \n\n> first\n> \n> last\n\n this")
        let full = ComposerDraft(text: String(repeating: "a", count: ComposerDraft.maxInputLength))
        XCTAssertThrowsError(try full.quoteInsertion("x", replacing: NSRange(location: 0, length: 0)))
        XCTAssertEqual(try full.quoteInsertion("x", replacing: NSRange(location: 0, length: 5)), "> x\n\n")
    }

    func testLargePasteUsesBytesAndFallsBackToInlineOnlyWhenItFits() throws {
        let draft = ComposerDraft(text: String(repeating: "a", count: ComposerDraft.maxInputLength))
        let all = NSRange(location: 0, length: draft.text.utf16.count)
        let caret = NSRange(location: 0, length: 0)
        let text = String(repeating: "📝", count: 8192)
        XCTAssertEqual(try draft.pastedFileName(text, replacing: all, maxBytes: 32768, pending: ["pasted-text.txt"]), "pasted-text-2.txt")
        XCTAssertNil(try draft.pastedFileName(text, replacing: all, maxBytes: 32767, pending: []))
        XCTAssertEqual(try draft.pastedFileName("x", replacing: caret, maxBytes: 100, pending: []), "pasted-text.txt")
        XCTAssertThrowsError(try draft.pastedFileName("x", replacing: caret, maxBytes: nil, pending: []))
    }

    func testPastedAttachmentSurvivesDraftRestoreAndPreviewOutlivesAcknowledgement() throws {
        let file = try ComposerAttachment.paste("first\nsecond", name: "pasted-text.txt")
        defer { file.remove() }
        let draft = ComposerDraft(attachments: [file])
        let restored = try JSONDecoder().decode(ComposerDraft.self, from: JSONEncoder().encode(draft))
        XCTAssertEqual(restored.attachments.first?.pastedText, true)
        let preview = try ComposerPreview(file: file, attachments: restored.attachments)
        file.remove()
        try withExtendedLifetime(preview) {
            let url = try XCTUnwrap(preview.files.first?.url)
            XCTAssertEqual(url.lastPathComponent, file.name)
            XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "first\nsecond")
        }
    }

    func testAcknowledgementKeepsNewTextAndOnlyRemovesSubmittedFiles() {
        let first = ComposerAttachment(id: UUID(), name: "first", mimeType: "text/plain", sizeBytes: 10)
        let second = ComposerAttachment(id: UUID(), name: "second", mimeType: "text/plain", sizeBytes: 12)
        let sent = ComposerDraft(text: "Check this", attachments: [first])
        var editing = ComposerDraft(text: "Check thisAnd the second one", attachments: [first, second])
        editing.acknowledge(sent.message)
        XCTAssertEqual(editing.text, "And the second one")
        XCTAssertEqual(editing.attachments, [second])

        editing.text = "An unrelated edit"
        editing.acknowledge(sent.message)
        XCTAssertEqual(editing.text, "An unrelated edit")
    }

    @MainActor
    func testLaunchingMovesTheDraftAndKeepsEnvironmentCleanupScoped() async throws {
        let environment = UUID().uuidString
        let other = environment + "-other"
        defer {
            ComposerDrafts.remove(environmentID: environment)
            ComposerDrafts.remove(environmentID: other)
        }
        let draft = ComposerDraft(text: "Continue", choice: ChatSelection(instanceId: "devReplay", model: "multi-turn"))
        let worktree: JSON = ["type": "worktree", "baseRef": "main", "branch": "review", "startFromOrigin": true]
        ComposerDrafts.save(draft, for: environment + "/new")
        ComposerDrafts.save(draft, for: other + "/new")
        let composer = ComposerViewController()
        let rpc = RPCClient(environmentID: environment)
        composer.configure(draftID: environment + "/new", rpc: rpc)
        let catalog = ProviderCatalog(config: ["providers": [
            ["instanceId": "devReplay", "displayName": "Replay",
             "models": [["slug": "multi-turn", "name": "Multi-turn"]]]
        ]])
        // A deliberate pick stays with the draft even when it happens to match today's default.
        composer.update(catalog: catalog, selection: catalog.defaultSelection, isRunning: false, canSend: true)
        composer.selectedWorkspace = worktree
        ComposerDrafts.persist()
        let reopened = ComposerViewController()
        reopened.configure(draftID: environment + "/new", rpc: rpc)
        XCTAssertEqual(reopened.selectedWorkspace, worktree)
        try reopened.acknowledge(ComposerDraft().message, movingTo: environment + "/thread")
        ComposerDrafts.persist()
        XCTAssertEqual(reopened.selection, draft.choice)
        XCTAssertNil(reopened.selectedWorkspace)
        var promoted = draft
        promoted.modelHint = DraftModel(instanceId: "devReplay", model: "multi-turn", name: "Multi-turn", providerName: "Replay")
        XCTAssertEqual(try ComposerDrafts.read(environment + "/thread"), promoted)
        XCTAssertEqual(try ComposerDrafts.read(environment + "/new"), ComposerDraft())
        ComposerDrafts.remove(environmentID: environment)
        XCTAssertEqual(try ComposerDrafts.read(environment + "/thread"), ComposerDraft())
        XCTAssertEqual(try ComposerDrafts.read(other + "/new"), draft)
        await rpc.close()
    }

    func testFileInsertionUsesTheEditorUTF16RangeAndEscapesTheMarkdown() throws {
        let text = "👩🏽‍💻 See @Read"
        let trigger = try XCTUnwrap(ComposerTrigger(text: text, selection: NSRange(location: text.utf16.count, length: 0)))
        XCTAssertEqual((text as NSString).substring(with: trigger.range), "@Read")
        XCTAssertEqual(ComposerTrigger.link("docs/Read [me](1).md"), "[Read &#91;me&#93;(1).md](docs/Read%20%5Bme%5D%281%29.md) ")
        for literal in ["name@host", "cost $10k", "Use `echo $HOME", "```sh\ncat @file", "~~~\n/command"] {
            XCTAssertNil(ComposerTrigger(text: literal, selection: NSRange(location: literal.utf16.count, length: 0)))
        }
        let outside = "```swift\nlet x = 1\n```\n@file"
        XCTAssertNotNil(ComposerTrigger(text: outside, selection: NSRange(location: outside.utf16.count, length: 0)))
    }

    func testWorkspaceCommandsRespectThreadAndSkillAvailability() throws {
        let catalog = ComposerCommands(snapshot: [
            "skills": [
                ["name": "review", "enabled": true, "userInvocationOnly": true],
                ["name": "REVIEW", "enabled": true],
                ["name": "internal", "enabled": true, "userInvocable": false],
                ["name": "disabled", "enabled": false],
            ],
            "slashCommands": [
                ["name": "review"], ["name": "feedback"], ["name": "internal"], ["name": "clear"],
                ["name": "compact"], ["name": "init", "input": ["hint": "scope"]],
            ],
        ], driver: "codex")
        let slash = try XCTUnwrap(ComposerTrigger(text: "/", selection: NSRange(location: 1, length: 0)))
        let draft = catalog.matches(slash, local: ["model"], inThread: false)
        XCTAssertEqual(draft.map(\.token), ["/model", "/init", "$review"])
        XCTAssertEqual(draft[1].detail, "scope")
        let thread = catalog.matches(slash, local: ["clear"], inThread: true)
        XCTAssertEqual(thread.map(\.token), ["/clear", "/compact", "/init", "$review"])
        let inline = try XCTUnwrap(ComposerTrigger(text: "Run $re", selection: NSRange(location: 7, length: 0)))
        XCTAssertEqual(catalog.matches(inline, local: ["model"], inThread: true).map(\.token), ["$review"])
        XCTAssertEqual(catalog.expandingSkill(in: "/REVIEW  staged\nKeep formatting"), "$review  staged\nKeep formatting")
        XCTAssertEqual(catalog.expandingSkill(in: "/init custom scope"), "/init custom scope")
    }

    func testEditingACommandTargetsTheWholeTokenAndKeepsTheArguments() throws {
        let text = "/revie  staged changes\nInclude tests"
        let trigger = try XCTUnwrap(ComposerTrigger(text: text, selection: NSRange(location: 4, length: 0)))
        XCTAssertEqual(trigger.query, "rev")
        let replacement = try XCTUnwrap(trigger.replacement(in: text, with: "$review "))
        XCTAssertEqual((text as NSString).replacingCharacters(in: replacement.range, with: replacement.text),
                       "$review  staged changes\nInclude tests")
        XCTAssertNil(ComposerTrigger(text: "/tmp/project", selection: NSRange(location: 3, length: 0)))
        XCTAssertEqual(SlashInput("/btw  first line\nsecond line")?.arguments, "first line\nsecond line")
    }

    func testPromptLinkAndBrowserContextPreserveExistingWork() throws {
        let choice = ChatSelection(instanceId: "devReplay", model: "multi-turn")
        var draft = ComposerDraft()
        try draft.prefill("First prompt", selection: choice)
        XCTAssertThrowsError(try draft.prefill("Replace this", selection: nil))
        let screenshot = ComposerAttachment(id: UUID(), name: "page.png", mimeType: "image/png", sizeBytes: 100)
        try draft.append("Browser selection", files: [screenshot])
        XCTAssertEqual(draft.text, "First prompt\n\nBrowser selection")
        XCTAssertEqual(draft.choice, choice)
        XCTAssertEqual(draft.attachments, [screenshot])
        let previous = draft
        XCTAssertThrowsError(try draft.append("Too many files", files: Array(repeating: screenshot, count: 100)))
        XCTAssertEqual(draft, previous)
    }

    func testThreadReferencesKeepTheirMachineThroughDraftRestoreAndQueueEdits() throws {
        let thread = ThreadSummary(id: "shared", projectId: "maps", title: "Route")
        let text = "Compare @Route to @Route"
        let draft = ComposerDraft(text: text, references: [
            ComposerReference(range: (text as NSString).range(of: "@Route"),
                              record: ComposerReference.thread(thread, on: "studio")),
            ComposerReference(range: (text as NSString).range(of: "@Route", options: .backwards),
                              record: ComposerReference.thread(thread, on: "laptop"))
        ])
        let saved = try JSONEncoder().encode(draft)
        let wire = try JSONDecoder().decode(ComposerDraft.self, from: saved).message.wire
        let context = try XCTUnwrap(wire.context)
        let decoded = ComposerReference.decode(wire.text, context: context)
        XCTAssertEqual(decoded.text, text)
        let refs = try XCTUnwrap(decoded.references)
        XCTAssertEqual(refs.map { $0.record["environmentId"] }, ["studio", "laptop"])

        let item: JSON = ["id": "m", "updatedAt": "2026-12-01T14:00:00.000Z", "text": .string(wire.text), "context": context]
        let edit = try XCTUnwrap(QueuedEdit(run: ["id": "q"], item: item, selection: nil))
        var revised = ComposerDraft(text: text, references: refs)
        let first = try XCTUnwrap(refs.first?.range)
        revised.text = (text as NSString).replacingCharacters(in: first, with: "this")
        revised.adjustReferences(replacing: first, delta: 4 - first.length)
        let update = revised.message.wire
        let command = try edit.command(threadID: "active", text: update.text, choice: nil, uploads: [], references: update.context)
        XCTAssertEqual(command["context"]["records"].array?.map { $0["environmentId"] }, ["laptop"])
        XCTAssertEqual(ComposerReference.display(update.text, context: command["context"]), "Compare this to @Route")
    }

    func testRestoredAttachmentLinksFollowTheirFilesWhenUploadedAgain() throws {
        let image: JSON = ["id": "newMap", "type": "image", "name": "map.png", "mimeType": "image/png", "sizeBytes": 48]
        let report: JSON = ["id": "newReport", "type": "file", "name": "rule.txt", "mimeType": "text/plain", "sizeBytes": 32]
        let files = try [image, report].map(ComposerAttachment.restored)
        let records: [JSON] = [
            ["version": 1, "kind": "file", "contextId": "rule", "label": "rule.txt", "attachmentId": "oldReport",
             "name": "rule.txt", "mimeType": "text/plain", "sizeBytes": 32],
            ["version": 1, "kind": "image", "contextId": "map", "label": "map.png", "attachmentId": "oldMap",
             "name": "map.png", "mimeType": "image/png", "sizeBytes": 48]
        ]
        let local = try ComposerAttachment.rebind(records, from: ["oldMap", "oldReport"], to: files.map(\.localFile))
        let text = "Compare [rule.txt](t3-context://v1/file/rule) with ![map.png](t3-context://v1/image/map)"
        let decoded = ComposerReference.decode(text, context: ["version": 1, "records": .array(local)])
        let draft = ComposerDraft(text: decoded.text, references: decoded.references, attachments: files)
        XCTAssertEqual(draft.text, "Compare rule.txt with map.png")
        XCTAssertEqual(draft.message.wire.text, text)
        let uploaded = try XCTUnwrap(draft.message.uploadedContext([image, report]))
        XCTAssertEqual(uploaded["records"].array?.map { $0["attachmentId"] }, ["newReport", "newMap"])
        XCTAssertThrowsError(try draft.message.uploadedContext([report, image]))
    }

    func testQueuedEditOnlyReplacesChangedFieldsAndRemovesStaleContext() throws {
        let original = ChatSelection(instanceId: "one", model: "alpha")
        let kept: JSON = ["id": "one", "name": "one.png"]
        let removed: JSON = ["id": "two", "name": "two.png"]
        let item: JSON = [
            "id": "m", "updatedAt": "2026-12-01T14:00:00.000Z",
            "text": "Before", "attachments": .array([kept, removed]),
            "context": ["version": 1, "records": [["attachmentId": "one"], ["kind": "image", "contextId": "img", "attachmentId": "two"], ["kind": "thread"]]],
        ]
        var edit = try XCTUnwrap(QueuedEdit(run: ["id": "queued"], item: item, selection: original))
        let textOnly = try edit.command(threadID: "thread", text: "First\nSecond", choice: original, uploads: [])
        XCTAssertEqual(textOnly["text"], "First\nSecond")
        XCTAssertNil(textOnly.object?["modelSelection"])
        XCTAssertNil(textOnly.object?["attachments"])
        XCTAssertNil(textOnly.object?["context"])
        XCTAssertEqual(edit.removingReferences(to: removed, from: "See ![photo](t3-context://v1/image/img)"), "See ")
        edit.files.removeLast()
        let upload: JSON = ["id": "pending", "name": "new.png"]
        let replacement = ChatSelection(instanceId: "two", model: "beta")
        let changed = try edit.command(threadID: "thread", text: "", choice: replacement, uploads: [upload])
        XCTAssertEqual(changed["expectedMessage"], ["id": item["id"], "updatedAt": item["updatedAt"]])
        XCTAssertEqual(changed["attachments"], .array([kept, upload]))
        XCTAssertEqual(changed["text"], .string(ChatTurn.attachmentPrompt))
        XCTAssertEqual(changed["modelSelection"], replacement.modelSelection)
        XCTAssertEqual(changed["context"]["records"], [["attachmentId": "one"], ["kind": "thread"]])
    }

    @MainActor
    func testAnEditThatLeavesTheQueueStaysSeparateFromTheOriginalDraft() async throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let key = environment + "/thread/example"
        let run: JSON = ["id": "queued"]
        let item: JSON = ["id": "m", "runId": "queued", "updatedAt": "2026-12-01T14:00:00.000Z", "text": "Queued message"]
        let rpc = RPCClient(environmentID: environment)
        let composer = ComposerViewController()
        composer.configure(draftID: key, rpc: rpc)
        try composer.prefill("Unsent message")
        composer.updateQueuedRuns([run], items: [item])
        composer.editQueued(run: run, item: item)
        composer.insert(" revised")
        XCTAssertEqual(try ComposerDrafts.read(key).text, "Unsent message")
        composer.updateQueuedRuns([], items: [])
        let original = try ComposerDrafts.read(key)
        XCTAssertEqual(original.message.text, "Unsent message")
        XCTAssertEqual(original.savedMessages?.first?.message.text, "Queued message revised")
        XCTAssertNil(try ComposerDrafts.read(key + "/edit").edit)
        await rpc.close()
    }

    func testReturningAnOfflineReplyKeepsTheOccupiedDraftAndItsFilesSeparate() throws {
        let previous = ChatSelection(instanceId: "work", model: "swift")
        let current = ChatSelection(instanceId: "work", model: "review")
        let report = ComposerAttachment(id: UUID(), name: "north.txt", mimeType: "text/plain", sizeBytes: 7)
        let note = ComposerAttachment(id: UUID(), name: "west.txt", mimeType: "text/plain", sizeBytes: 5)
        let reference = ComposerReference(range: NSRange(location: 7, length: 6),
                                          record: ComposerReference.machine("host", name: "North"))
        let reply = DraftMessage(text: "Review @North", attachments: [report], freshContext: false, references: [reference])
        let send = OfflineSend(environmentID: "host", attempt: PendingSend(threadID: "t", workspace: nil, message: reply),
                               projectID: "maps", directory: "/maps", branch: "main", selection: previous, previous: previous)
        var draft = ComposerDraft(text: "Keep West", attachments: [note], choice: current, freshContext: true)
        let original = draft.message
        draft.queue = [send]
        XCTAssertTrue(draft.restoreOffline(send))
        var reopened = try JSONDecoder().decode(ComposerDraft.self, from: JSONEncoder().encode(draft))
        XCTAssertEqual(reopened.message, reply)
        XCTAssertEqual(reopened.choice, previous)
        XCTAssertTrue(reopened.queue.isEmpty)
        reopened.acknowledge(reply)
        XCTAssertEqual(reopened.localFiles, [note])
        let saved = try XCTUnwrap(reopened.savedMessages?.first)
        XCTAssertTrue(reopened.takeSavedMessage(saved, discard: false))
        XCTAssertEqual(reopened.message, original)
        XCTAssertEqual(reopened.choice, current)
    }

    @MainActor
    func testAQueuedEditKeepsLocalWorkWhenAnotherClientChangesOnlyTheAttachments() async throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let key = environment + "/thread/example"
        let run: JSON = ["id": "queued"]
        var item: JSON = ["id": "m", "runId": "queued", "updatedAt": "2026-12-01T14:00:00.000Z",
                          "text": "Review", "attachments": [["id": "old", "name": "old.txt"]]]
        let initial = ChatSelection(instanceId: "work", model: "review", runtimeMode: "full-access")
        let edit = try XCTUnwrap(QueuedEdit(run: run, item: item, selection: initial))
        var choice = initial
        choice.options["effort"] = "high"
        let local = try ComposerAttachment.paste("Local change", name: "new.txt")
        ComposerDrafts.save(ComposerDraft(text: "Unsent"), for: key)
        let ref = ComposerReference(range: NSRange(location: 7, length: 6),
                                    record: ComposerReference.machine("host", name: "Build"))
        let localEdit = ComposerDraft(text: "Review @Build", references: [ref], attachments: [local], choice: choice, edit: edit)
        ComposerDrafts.save(localEdit, for: key + "/edit")
        ComposerDrafts.persist()

        let rpc = RPCClient(environmentID: environment)
        let composer = ComposerViewController()
        composer.configure(draftID: key, rpc: rpc)
        composer.updateQueuedRuns([run], items: [item])
        XCTAssertEqual(composer.editingQueuedRunID, "queued")
        item["updatedAt"] = "2026-12-01T14:00:00.001Z"
        item["attachments"] = [["id": "remote", "name": "remote.txt"]]
        composer.updateQueuedRuns([run], items: [item])
        ComposerDrafts.persist()
        var recovered = try ComposerDrafts.read(key)
        XCTAssertNil(composer.editingQueuedRunID)
        let saved = try XCTUnwrap(recovered.savedMessages?.first)
        XCTAssertEqual(saved.message, localEdit.message)
        XCTAssertEqual(recovered.message.text, "Unsent")
        XCTAssertTrue(recovered.message.attachments.isEmpty)
        XCTAssertEqual(SavedDraft.read(key, environmentID: environment)?.messages, [recovered.message, saved.message])
        let current = ChatSelection(instanceId: "work", model: "review")
        let replacement = try saved.replacing(XCTUnwrap(QueuedEdit(run: run, item: item, selection: current)))
        XCTAssertEqual(replacement.choice?.runtimeMode, current.runtimeMode)
        let revised = try XCTUnwrap(replacement.edit)
        let upload: JSON = ["id": "local", "name": "new.txt"]
        let command = try revised.command(threadID: "example", text: replacement.message.wire.text, choice: replacement.choice,
                                          uploads: [upload], references: replacement.message.context)
        XCTAssertEqual(command["expectedMessage"]["updatedAt"], item["updatedAt"])
        XCTAssertEqual(command["attachments"], [item["attachments"][0], upload])
        XCTAssertEqual(command["modelSelection"], choice.modelSelection)
        XCTAssertTrue(recovered.takeSavedMessage(saved, discard: false, current: current))
        XCTAssertEqual(recovered.choice, replacement.choice)
        XCTAssertEqual(recovered.message, localEdit.message)
        recovered.acknowledge(saved.message)
        XCTAssertEqual(recovered.savedMessages?.first?.message.text, "Unsent")
        ComposerDrafts.removeUnused([local])
        XCTAssertEqual(try String(contentsOf: local.fileURL, encoding: .utf8), "Local change")
        await rpc.close()
    }

    func testRecentModelsAreScopedAndFavoritesUseAnAtomicPatch() {
        let environment = UUID().uuidString
        defer { ComposerModelKey.forget(in: environment) }
        let first = ComposerModelKey("one", "shared")
        let second = ComposerModelKey("two", "shared")
        first.remember(in: environment)
        second.remember(in: environment)
        first.remember(in: environment)
        XCTAssertEqual(ComposerModelKey.recent(in: environment), [first, second])
        XCTAssertTrue(ComposerModelKey.recent(in: environment + "-other").isEmpty)
        XCTAssertEqual(first.favoritePatch(true), [
            "patch": ["setModelFavorites": [["provider": "one", "model": "shared", "favorite": true]]],
        ])
    }
}
