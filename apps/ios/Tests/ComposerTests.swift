import XCTest
import UIKit
@testable import T3Code

final class ComposerTests: XCTestCase {
    @MainActor
    func testNarrowComposerKeepsTheDestinationBesideSendWhileReadingAndTyping() throws {
        let composer = ComposerViewController()
        let host = "Build machine in the studio 02"
        composer.destination = host
        composer.canReviewChanges = true
        composer.shortViewport = true
        composer.view.frame = CGRect(x: 0, y: 0, width: 368, height: 101)
        composer.update(catalog: nil, selection: ChatSelection(instanceId: "one", model: "test"),
                        isRunning: true, canSend: true)
        composer.insert("Ship it")
        let timeline = TimelineViewController()
        let tools = composer.tools
        timeline.hostJump(in: tools)
        let jump = try XCTUnwrap(tools.arrangedSubviews.first { $0.accessibilityIdentifier == "timeline.jump" })
        let changes = try XCTUnwrap(tools.arrangedSubviews.first { $0.accessibilityIdentifier == "chat.changes" })
        let send = try XCTUnwrap(tools.arrangedSubviews.first { $0.accessibilityIdentifier == "composer.send" } as? UIButton)
        let label = try XCTUnwrap(tools.arrangedSubviews.first { $0.accessibilityIdentifier == "composer.destination" } as? UILabel)
        let editor = try XCTUnwrap(tools.superview?.subviews.compactMap { $0 as? ComposerEditor }.first)
        for visible in [false, true, false] {
            jump.isHidden = !visible
            composer.view.layoutIfNeeded()
            XCTAssertEqual(editor.text, "Ship it")
            XCTAssertTrue(editor.placeholder.isHidden)
            XCTAssertEqual(editor.bounds.width, tools.bounds.width)
            XCTAssertGreaterThanOrEqual(tools.frame.minY, editor.frame.maxY)
            XCTAssertFalse(changes.isHidden)
            XCTAssertTrue(send.isEnabled)
            XCTAssertEqual(send.accessibilityValue, host)
            XCTAssertEqual(label.text, host)
            XCTAssertFalse(label.isHidden)
            XCTAssertGreaterThanOrEqual(label.bounds.width, 44)
            XCTAssertEqual(label.frame.maxX, send.frame.minX, accuracy: 1)
            for button in tools.arrangedSubviews where button is UIButton && !button.isHidden {
                XCTAssertGreaterThanOrEqual(button.bounds.width, 44)
                XCTAssertGreaterThanOrEqual(button.bounds.height, 44)
            }
        }
        composer.shortViewport = false
        composer.destination = "Laptop"
        composer.view.layoutIfNeeded()
        XCTAssertEqual(label.text, "Laptop")
        XCTAssertGreaterThanOrEqual(label.bounds.width, label.intrinsicContentSize.width)
        XCTAssertGreaterThan(tools.frame.minY, editor.frame.minY)
        composer.destination = nil
        XCTAssertTrue(label.isHidden)
        XCTAssertNil(send.accessibilityValue)
    }

    @MainActor
    func testKeyboardKeepsThePromptAboveTheSameToolsInADuoPane() throws {
        let composer = ComposerViewController()
        composer.destination = "Laptop"
        composer.canReviewChanges = true
        composer.view.frame = CGRect(x: 0, y: 0, width: 455, height: 120)
        composer.update(catalog: nil, selection: ChatSelection(instanceId: "one", model: "Swift review"),
                        isRunning: false, canSend: true)
        let tools = composer.tools
        let timeline = TimelineViewController()
        timeline.hostJump(in: tools)
        let jump = try XCTUnwrap(tools.arrangedSubviews.first { $0.accessibilityIdentifier == "timeline.jump" })
        jump.isHidden = false
        let editor = try XCTUnwrap(tools.superview?.subviews.compactMap { $0 as? ComposerEditor }.first)
        let font = UIFont.systemFont(ofSize: 17)
        editor.font = font
        composer.insert("The retry checks pass. Review duplicate uploads next.")
        composer.view.layoutIfNeeded()
        let model = try XCTUnwrap(tools.arrangedSubviews.compactMap { $0 as? UIButton }.first {
            $0.configuration?.title == "Swift review"
        })
        let modelX = model.frame.minX
        for typing in [true, false] {
            composer.shortViewport = typing
            composer.view.layoutIfNeeded()
            XCTAssertFalse(model.isHidden)
            XCTAssertEqual(model.frame.minX, modelX, accuracy: 1)
            XCTAssertGreaterThanOrEqual(tools.frame.minY, editor.frame.maxY)
            let first = editor.caretRect(for: editor.beginningOfDocument)
            let last = editor.caretRect(for: editor.endOfDocument)
            XCTAssertGreaterThan(last.height, 0)
            XCTAssertLessThan(last.minY - first.minY, 2 * font.lineHeight)
        }
    }

    @MainActor
    func testShortLandscapeWindowKeepsTheEditorAndToolsSideBySide() throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.bounds.size = CGSize(width: 844, height: 390)
        let composer = ComposerViewController()
        composer.view.frame = CGRect(x: 0, y: 0, width: 740, height: 57)
        window.addSubview(composer.view)
        withExtendedLifetime(window) { composer.view.layoutIfNeeded() }
        let tools = composer.tools
        let editor = try XCTUnwrap(tools.superview?.subviews.compactMap { $0 as? ComposerEditor }.first)
        XCTAssertGreaterThanOrEqual(editor.bounds.width, 104)
        XCTAssertGreaterThanOrEqual(tools.frame.minX, editor.frame.maxX)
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
            let url = try XCTUnwrap(preview.urls.first)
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
        composer.configure(draftID: environment + "/new", rpc: rpc, baseURL: URL(filePath: "/"))
        composer.selectedWorkspace = worktree
        ComposerDrafts.persist()
        let reopened = ComposerViewController()
        reopened.configure(draftID: environment + "/new", rpc: rpc, baseURL: URL(filePath: "/"))
        XCTAssertEqual(reopened.selectedWorkspace, worktree)
        reopened.promoteDraft(to: environment + "/thread")
        ComposerDrafts.persist()
        XCTAssertEqual(reopened.selection, draft.choice)
        XCTAssertNil(reopened.selectedWorkspace)
        XCTAssertEqual(ComposerDrafts.read(environment + "/thread"), draft)
        XCTAssertEqual(ComposerDrafts.read(environment + "/new"), ComposerDraft())
        ComposerDrafts.remove(environmentID: environment)
        XCTAssertEqual(ComposerDrafts.read(environment + "/thread"), ComposerDraft())
        XCTAssertEqual(ComposerDrafts.read(other + "/new"), draft)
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

    func testQueuedEditOnlyReplacesChangedFieldsAndRemovesStaleContext() throws {
        let original = ChatSelection(instanceId: "one", model: "alpha")
        let kept: JSON = ["id": "one", "name": "one.png"]
        let removed: JSON = ["id": "two", "name": "two.png"]
        let item: JSON = [
            "text": "Before", "attachments": .array([kept, removed]),
            "context": ["version": 1, "records": [["attachmentId": "one"], ["kind": "image", "contextId": "img", "attachmentId": "two"], ["kind": "thread"]]],
        ]
        var edit = try XCTUnwrap(QueuedEdit(run: ["id": "queued"], item: item, selection: original))
        let textOnly = edit.command(threadID: "thread", text: "First\nSecond", choice: original, uploads: [])
        XCTAssertEqual(textOnly["text"], "First\nSecond")
        XCTAssertNil(textOnly.object?["modelSelection"])
        XCTAssertNil(textOnly.object?["attachments"])
        XCTAssertNil(textOnly.object?["context"])
        XCTAssertEqual(edit.removingReferences(to: removed, from: "See ![photo](t3-context://v1/image/img)"), "See ")
        edit.files.removeLast()
        let upload: JSON = ["id": "pending", "name": "new.png"]
        let replacement = ChatSelection(instanceId: "two", model: "beta")
        let changed = edit.command(threadID: "thread", text: "", choice: replacement, uploads: [upload])
        XCTAssertEqual(changed["attachments"], .array([kept, upload]))
        XCTAssertEqual(changed["text"], .string(ChatTurn.attachmentPrompt))
        XCTAssertEqual(changed["modelSelection"], replacement.modelSelection)
        XCTAssertEqual(changed["context"]["records"], [["attachmentId": "one"], ["kind": "thread"]])
    }

    @MainActor
    func testAnEditThatLeavesTheQueueReturnsToTheOriginalDraft() async throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let key = environment + "/thread/example"
        let run: JSON = ["id": "queued"]
        let rpc = RPCClient(environmentID: environment)
        let composer = ComposerViewController()
        composer.configure(draftID: key, rpc: rpc, baseURL: URL(filePath: "/"))
        try composer.prefill("Unsent message")
        composer.updateQueuedRuns([run])
        composer.editQueued(run: run, item: ["text": "Queued message"])
        composer.insert(" revised")
        XCTAssertEqual(ComposerDrafts.read(key).text, "Unsent message")
        composer.updateQueuedRuns([])
        XCTAssertEqual(ComposerDrafts.read(key).text, "Unsent message\n\nQueued message revised")
        XCTAssertNil(ComposerDrafts.read(key + "/edit").edit)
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
