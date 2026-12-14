import XCTest

@testable import T3Code

final class FilesTests: XCTestCase {
    @MainActor
    func testReplacementNeedsConsentAndRespectsProtectedSubfolders() throws {
        let machine = UUID().uuidString
        let id = FileEdits.Key(environment: machine, cwd: "/shared", path: "a").machine
        defer { UserDefaults.standard.removeObject(forKey: "fileReplacement/" + id) }
        let write: JSON = ["cwd": "/shared", "relativePath": "app/a",
                           "exchange": ["checkout": "plain", "whenIdle": ["contents": "replacement", "expectedContentSha256": "hash"]]]
        let repair: JSON = ["cwd": "/shared", "relativePath": "app/a",
                            "exchange": ["checkout": "plain", "whenIdle": ["repair": ["contents": "repair", "expectedBytesSha256": "hash"]]]]
        let copy: JSON = ["cwd": "/shared", "relativePath": "app/b", "create": ["contents": "copy"]]
        let once = FileEdits.Key(environment: machine, cwd: "/shared", path: "app/a")
        XCTAssertNoThrow(try FileEdits.checkWrite(write, environment: machine, savingOnce: once))
        XCTAssertThrowsError(try FileEdits.checkWrite(write, environment: machine))
        XCTAssertThrowsError(try FileEdits.checkWrite(repair, environment: machine, savingOnce: once))
        var otherFile = write
        otherFile["relativePath"] = "app/b"
        XCTAssertThrowsError(try FileEdits.checkWrite(otherFile, environment: machine, savingOnce: once))
        FileEdits.setSavePolicy(.replace, environment: machine, cwd: "/shared")
        XCTAssertNoThrow(try FileEdits.checkWrite(write, environment: machine))
        XCTAssertNoThrow(try FileEdits.checkWrite(repair, environment: machine))
        XCTAssertThrowsError(try FileEdits.checkWrite(write, environment: UUID().uuidString))
        FileEdits.setSavePolicy(.copies, environment: machine, cwd: "/shared/app/")
        XCTAssertNoThrow(try FileEdits.checkWrite(copy, environment: machine))
        XCTAssertThrowsError(try FileEdits.checkWrite(write, environment: machine))
        XCTAssertThrowsError(try FileEdits.checkWrite(repair, environment: machine))
        XCTAssertThrowsError(try FileEdits.checkWrite(write, environment: machine, savingOnce: once))
    }

    func testNestedProjectRecoversTheGitDraftAndKeepsBothOlderVersions() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let git = FileEdits.Key(environment: "studio", cwd: "/repo", path: "app/main.swift")
        let path = try XCTUnwrap(CheckoutPath.relative("app/main.swift", from: "/repo", in: "/repo/app"))
        let files = FileEdits.Key(environment: "studio", cwd: "/repo/app", path: path)
        XCTAssertEqual(git.identity, files.identity)

        // Old builds could leave a separate draft in each folder's slot.
        let folder = root.appending(path: git.machine)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let old = FileEdits.Draft(original: "base", text: "Git edit")
        var record = try JSON(data: JSONEncoder().encode(old))
        record["path"] = "app/main.swift"
        try JSONEncoder().encode(record).write(to: folder.appending(path: git.file))
        let edits = FileEdits(root: root)
        let paths = await edits.paths(environment: "studio", cwd: "/repo/app")
        XCTAssertEqual(paths, ["main.swift"])
        let (_, recovered) = try await edits.open(files)
        XCTAssertEqual(recovered?.text, "Git edit")

        try JSONEncoder().encode(FileEdits.Draft(original: "base", text: "Files edit"))
            .write(to: folder.appending(path: files.file))
        let reopened = FileEdits(root: root)
        let (active, draft) = try await reopened.open(files)
        XCTAssertEqual(draft?.text, "Files edit")
        let versions = await reopened.versions(files)
        let alternate = try XCTUnwrap(versions.first { $0.cwd == "/repo" })
        let export = try await reopened.read(alternate.key)
        XCTAssertEqual(export?.text, "Git edit")
        try await reopened.save(nil, for: active)
        let remaining = try await reopened.read(files)
        XCTAssertEqual(remaining?.text, "Git edit")
    }

    func testRecentEditsSurviveRelaunchAndStayInTheirCheckout() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let edits = FileEdits(root: root)
        let first = FileEdits.Key(environment: "studio", cwd: "/one", path: "./Sources//main.swift")
        let second = FileEdits.Key(environment: "studio", cwd: "/one", path: "README.md")
        let draft = FileEdits.Draft(original: "original", text: "changed")
        let initial = await edits.paths(environment: "studio", cwd: "/one")
        XCTAssertEqual(initial, [])
        try await edits.save(draft, for: first)
        try await edits.save(draft, for: second)
        try await edits.save(draft, for: .init(environment: "studio", cwd: "/two", path: "other.swift"))
        try await edits.save(draft, for: .init(environment: "laptop", cwd: "/one", path: "remote.swift"))
        let recent = await edits.paths(environment: "studio", cwd: "/one")
        XCTAssertEqual(recent, ["README.md", "Sources/main.swift"])

        try await edits.save(.init(original: "original", text: "again"), for: first)
        let reordered = await edits.paths(environment: "studio", cwd: "/one")
        XCTAssertEqual(reordered, ["Sources/main.swift", "README.md"])
        let older = root.appending(path: second.machine).appending(path: second.file)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -60)], ofItemAtPath: older.path)
        let relaunched = FileEdits(root: root)
        let reopened = await relaunched.paths(environment: "studio", cwd: "/one")
        XCTAssertEqual(reopened, reordered)
        try await relaunched.save(nil, for: first)
        let remaining = await relaunched.paths(environment: "studio", cwd: "/one")
        XCTAssertEqual(remaining, ["README.md"])
        try await relaunched.remove(environment: "studio")
        let removed = await relaunched.paths(environment: "studio", cwd: "/one")
        let laptop = await relaunched.paths(environment: "laptop", cwd: "/one")
        XCTAssertEqual(removed, [])
        XCTAssertEqual(laptop, ["remote.swift"])
    }

    func testLegacyEditBecomesDiscoverableWhenReopenedAndInvalidEntriesAreIgnored() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let edits = FileEdits(root: root)
        let key = FileEdits.Key(environment: "studio", cwd: "/repo", path: "main.swift")
        let folder = root.appending(path: key.machine)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let draft = FileEdits.Draft(original: "old", text: "local changes")
        try JSONEncoder().encode(draft).write(to: folder.appending(path: key.file))
        let before = await edits.paths(environment: "studio", cwd: "/repo")
        XCTAssertEqual(before, [])
        let recovered = try await edits.read(key)
        XCTAssertEqual(recovered?.text, draft.text)
        XCTAssertEqual(recovered?.matches("old"), true)
        let after = await edits.paths(environment: "studio", cwd: "/repo")
        XCTAssertEqual(after, ["main.swift"])

        try FileManager.default.copyItem(at: folder.appending(path: key.file), to: folder.appending(path: "mismatched"))
        try Data("broken".utf8).write(to: folder.appending(path: "corrupt"))
        try await edits.save(draft, for: .init(environment: "studio", cwd: "/repo", path: "../outside.swift"))
        try await edits.save(draft, for: .init(environment: "studio", cwd: "/repo", path: "Docs/../example.swift"))
        let reopened = await FileEdits(root: root).paths(environment: "studio", cwd: "/repo")
        XCTAssertEqual(reopened.sorted(), ["example.swift", "main.swift"])
    }

    func testExistingAliasDraftSurvivesUndoInTheOtherEditor() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let edits = FileEdits(root: root)
        let direct = FileEdits.Key(environment: "studio", cwd: "/repo", path: "main.swift")
        let link = FileEdits.Key(environment: "studio", cwd: "/repo", path: "./Docs/../main.swift")
        try await edits.save(.init(original: "old", text: "from Files"), for: direct)
        // The old filename was SHA256("/repo\0Docs/../main.swift"). This copy predates stored paths.
        let old = root.appending(path: link.machine)
            .appending(path: "3b371d67c4f6c80632a9d17cce7fe72510cd99560a198d58cc1e8c8156de9813")
        try JSONEncoder().encode(FileEdits.Draft(original: "old", text: "from link")).write(to: old)
        let (linked, recovered) = try await edits.open(link)
        XCTAssertEqual(recovered?.text, "from link")
        let paths = await edits.paths(environment: "studio", cwd: "/repo")
        XCTAssertEqual(paths.sorted(), ["Docs/../main.swift", "main.swift"])
        try await edits.save(nil, for: linked)
        try await edits.save(.init(original: "old", text: "typed again"), for: linked)
        let (opened, original) = try await edits.open(direct)
        XCTAssertEqual(original?.text, "from Files")
        try await edits.save(nil, for: opened)
        let remaining = try await FileEdits(root: root).read(direct)
        XCTAssertEqual(remaining?.text, "typed again")
    }

    func testReopeningAnEditKeepsItsOriginalBytesAndCheckout() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let edits = FileEdits(root: root)
        let file = FileEdits.Key(environment: "studio", cwd: "/one", path: "./Docs/../Sources/main.swift")
        let reopened = FileEdits.Key(environment: "studio", cwd: "/one", path: "Sources/main.swift")
        let elsewhere = FileEdits.Key(environment: "studio", cwd: "/two", path: "Sources/main.swift")
        XCTAssertEqual(file.file, reopened.file)
        XCTAssertNotEqual(file.file, FileEdits.Key(environment: "studio", cwd: "/one", path: "/Sources/main.swift").file)
        XCTAssertNotEqual(file.file, FileEdits.Key(environment: "studio", cwd: "/one", path: "../one/Sources/main.swift").file)
        var draft = FileEdits.Draft(original: "café", text: "unsaved")
        draft.position = SourcePosition(selection: NSRange(location: 3, length: 2), anchor: 1, distance: -4)
        try await edits.save(draft, for: file)
        let folder = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
        XCTAssertEqual(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        #if os(iOS) && !targetEnvironment(simulator)
        let saved = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).first)
        let attributes = try FileManager.default.attributesOfItem(atPath: saved.path)
        XCTAssertEqual(attributes[.protectionKey] as? FileProtectionType, .complete)
        #endif

        let next = FileEdits(root: root)
        let recovered = try await next.read(reopened)
        let copy = try XCTUnwrap(recovered)
        XCTAssertEqual(copy.text, "unsaved")
        XCTAssertEqual(copy.position, draft.position)
        XCTAssertTrue(copy.matches("café"))
        XCTAssertFalse(copy.matches("cafe\u{301}"))
        let other = try await next.read(elsewhere)
        XCTAssertNil(other)
        try await next.save(nil, for: reopened)
        let cleared = try await next.read(file)
        XCTAssertNil(cleared)
    }

    func testRemovingAMachineRejectsLateEditsAndKeepsOtherMachines() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let edits = FileEdits(root: root)
        let studio = FileEdits.Key(environment: "studio", cwd: "/project", path: "main.swift")
        let laptop = FileEdits.Key(environment: "laptop", cwd: "/project", path: "main.swift")
        let draft = FileEdits.Draft(original: "line", text: "")
        try await edits.save(draft, for: studio)
        try await edits.save(draft, for: laptop)
        try await edits.remove(environment: "studio")
        do {
            try await edits.save(draft, for: studio)
            XCTFail("Save must stop before a host write if the local draft was rejected")
        } catch WorkspaceError.unavailable {}
        let fresh = FileEdits.Key(environment: "studio", cwd: "/project", path: "main.swift")
        let removed = try await edits.read(fresh)
        let retained = try await edits.read(laptop)
        XCTAssertNil(removed)
        XCTAssertEqual(retained?.text, "")
    }

    func testInterruptedRepairsKeepTheOriginalAndMergedHostBytesThroughRelaunch() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let key = FileEdits.Key(environment: "studio", cwd: "/repo", path: "main.swift")
        let original = Data("old".utf8)
        var draft = FileEdits.Draft(original: "old", text: "replacement")
        XCTAssertTrue(try draft.keepBackup(original, repairing: false))
        // Reopen the single-backup format used by older versions.
        try await FileEdits(root: root).save(draft, for: key)
        let previous = try await FileEdits(root: root).read(key)
        draft = try XCTUnwrap(previous)
        XCTAssertFalse(try draft.keepBackup(original, repairing: false))
        XCTAssertNil(draft.textBackup)

        let host = try WorkspaceDocument(["contents": "host", "byteLength": 7, "truncated": false])
        draft.merge(host.text, against: host.text)
        XCTAssertTrue(draft.needsRecovery(against: host))
        draft.text = "try again"
        XCTAssertTrue(try draft.keepBackup(host.bytes, repairing: false))
        let firstDamage = Data([0xff])
        XCTAssertTrue(try draft.keepBackup(firstDamage, repairing: true))
        let edits = FileEdits(root: root)
        try await edits.save(draft, for: key)
        let damaged = Data([0xef, 0xbb, 0xbf, 0xf0])
        XCTAssertTrue(try draft.keepBackup(damaged, repairing: true))
        XCTAssertFalse(try draft.keepBackup(damaged, repairing: true))
        draft.text = "retry after another interrupted repair"
        try await edits.save(draft, for: key)
        draft.text = "try again"
        try await edits.save(draft, for: key)
        let recovered = try await FileEdits(root: root).read(key)
        XCTAssertEqual(recovered?.backup, original)
        XCTAssertEqual(recovered?.textBackup, WorkspaceDocument.bom + Data("host".utf8))
        XCTAssertEqual(recovered?.repairBackup, damaged)
        let copies = try XCTUnwrap(recovered).backupExports
        XCTAssertEqual(Set(copies.map(\.bytes)), [original, host.bytes, firstDamage, damaged])
        XCTAssertEqual(Set(copies.map { $0.filename(for: "main.swift") }).count, 4)
        XCTAssertEqual(recovered?.text, "try again")
        XCTAssertTrue(recovered?.matches(host.text) == true)

        for number in 1...7 {
            XCTAssertTrue(try draft.keepBackup(Data("host \(number)".utf8), repairing: false))
        }
        let full = draft.backupExports
        XCTAssertEqual(full.count, 11)
        XCTAssertThrowsError(try draft.keepBackup(Data([0xfe]), repairing: true)) {
            XCTAssertTrue($0 is FileEdits.BackupLimitReached)
        }
        XCTAssertEqual(draft.backupExports, full)
        try await edits.save(draft, for: key)
        draft.clearPreviousBackups()
        try await edits.save(draft, for: key)
        let cleared = try await FileEdits(root: root).read(key)
        XCTAssertEqual(cleared?.backupExports, draft.backupExports)
    }

    func testRepairUsesTheOriginalBytesEvenWhenThePreviewMatchesTheDraft() throws {
        let bytes = Data([0xef, 0xbb, 0xbf, 65, 0xf0, 66])
        var response: JSON = [
            "contents": "", "byteLength": 6, "truncated": false, "readOnly": true,
            "supportsFileExchange": true, "supportsGuardedFileExchange": true, "checkout": "plain", "supportsCreateOnly": true,
            "invalidUtf8Base64": .string(bytes.base64EncodedString()),
        ]
        XCTAssertThrowsError(try WorkspaceDocument(response)) { XCTAssertTrue($0 is DamagedFile) }
        let damage = try DamagedFile(response)
        XCTAssertEqual(damage.bytes, bytes)
        XCTAssertEqual(damage.preview, "A�B")
        let draft = FileEdits.Draft(original: "before", text: "A�B", checkout: .plain)
        let payload = damage.replacement(draft, cwd: "/repo", path: "file")
        XCTAssertEqual(payload["contents"], .null)
        XCTAssertEqual(payload["exchange"]["whenIdle"]["repair"]["contents"].string, draft.text)
        XCTAssertEqual(payload["exchange"]["whenIdle"]["repair"]["expectedBytesSha256"],
                       "24a291c9ebab9ed3b11c62b575c9383a8d1a5522efac5a6affcdb58c7b3d491b")
        let repaired = WorkspaceDocument(saved: draft.text, using: damage.writes)
        XCTAssertTrue(repaired.writes.createOnly)
        XCTAssertEqual(repaired.bytes, Data("\u{feff}A�B".utf8))
        response["truncated"] = true
        XCTAssertThrowsError(try DamagedFile(response))
        response["truncated"] = false
        for invalid in [Data([0, 0xff, 1, 2, 3, 4]), Data("intact".utf8), Data([0xff])] {
            response["invalidUtf8Base64"] = .string(invalid.base64EncodedString())
            XCTAssertThrowsError(try DamagedFile(response))
        }
    }

    func testSearchLineJumpUsesTextKitOffsets() throws {
        let file = try WorkspaceDocument(["contents": "🧩\r\nabc\r\ndef", "byteLength": 14, "truncated": false])
        let source = file.text as NSString
        XCTAssertEqual(WorkspaceDocument.range(ofLine: 2, in: source), NSRange(location: 4, length: 5))
        XCTAssertEqual(WorkspaceDocument.range(ofLine: 3, in: source), NSRange(location: 9, length: 3))
        XCTAssertEqual(WorkspaceDocument.range(ofLine: 90, in: source), NSRange(location: 12, length: 0))
    }

    func testDownloadedNamesStayInThePreviewDirectoryAndKeepTheFileType() {
        XCTAssertEqual(LocalAsset.filename("../../images/screenshot", mime: "image/png"), "screenshot.png")
        XCTAssertEqual(LocalAsset.filename("..\\..\\report.pdf", mime: nil), "report.pdf")
        XCTAssertEqual(LocalAsset.filename("..", mime: nil), "Attachment")
    }
}
