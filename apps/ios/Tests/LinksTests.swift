import XCTest
@testable import T3Code

final class LinksTests: XCTestCase {
    private func parse(_ raw: String) throws -> ConversationLink {
        let link = try ConversationLink(XCTUnwrap(URL(string: raw)))
        return try XCTUnwrap(link)
    }

    func testHostedAndNativeRoutesDecodeExactlyOnce() throws {
        for prefix in ["https://app.t3.codes/threads/", "t3code-native://threads/", "t3code-dev://threads/"] {
            let link = try parse(prefix + "machine%2F1/thread%3A%252B%2Fchild/?prompt=C%2B%2B+%26+Swift")
            XCTAssertEqual(link.environmentID, "machine/1")
            XCTAssertEqual(link.threadID, "thread:%2B/child")
            XCTAssertEqual(link.text, "C++ & Swift")
            XCTAssertNil(link.alternateThreadID)
        }
        XCTAssertEqual(try parse("https://app.t3.codes/m/t?prompt=go").threadID, "t")
        let legacy = try parse("t3-thread://v1/task%3A1/child")
        XCTAssertNil(legacy.environmentID)
        XCTAssertEqual(legacy.threadID, "task%3A1/child")
        XCTAssertEqual(legacy.alternateThreadID, "task:1/child")
        XCTAssertEqual(try parse("t3-thread://v2/m/task:1/child").environmentID, "m")
    }

    func testUnrelatedLinksDoNotOpenConversations() throws {
        for raw in ["https://example.org/new?prompt=go", "https://app.t3.codes.example.org/new?prompt=go",
                    "https://user@app.t3.codes/new?prompt=go", "http://app.t3.codes/new?prompt=go",
                    "https://app.t3.codes/settings/general", "t3code-native://pair?pairingUrl=x",
                    "t3code-native://threads/m/t/extra"] {
            XCTAssertNil(try ConversationLink(XCTUnwrap(URL(string: raw))))
        }
    }

    func testSanitizesBeforeReviewWithoutBreakingEmoji() throws {
        var components = try XCTUnwrap(URLComponents(string: "t3code-native://new"))
        components.queryItems = [.init(name: "prompt", value: " a\u{200B}b\u{202E}c\u{E0041}\u{200D}d\r\n👩‍💻\u{2028}❤️ ")]
        let link = try XCTUnwrap(ConversationLink(XCTUnwrap(components.url)))
        XCTAssertTrue(link.removedHiddenCharacters)
        XCTAssertEqual(link.text, "abcd\n👩‍💻\n❤️")
        XCTAssertEqual(link.newDraft, link.text)
        XCTAssertThrowsError(try parse("t3code://new?prompt=%E2%80%8B"))
        XCTAssertThrowsError(try parse("https://app.t3.codes/threads/m/t?prompt=" + String(repeating: "😀", count: 4_001)))
        XCTAssertThrowsError(try parse("t3code://new?prompt=first&prompt=second"))
    }

    func testRepositoryMatchesOriginAndNeverAFork() throws {
        let link = try parse("t3code://new?prompt=read&repo=https://github.com/Org/Repo.git")
        XCTAssertEqual(link.repository, "Org/Repo")
        var project = Project(id: "p", title: "Repo")
        project.raw["repositoryIdentity"] = ["canonicalKey": "git.cafe/org/repo"]
        XCTAssertTrue(link.matches(project))
        project.raw["repositoryIdentity"]["origin"] = ["canonicalKey": "github.com/fork/repo"]
        XCTAssertFalse(link.matches(project))
        XCTAssertThrowsError(try parse("t3code://new?prompt=x&repo=../etc"))
        XCTAssertThrowsError(try parse("t3code://new?prompt=x&repo=https://github.com/org/repo/tree/main"))
    }

    func testPullRequestUsesVisibleLinkedThreadAndShowsFallbackURL() throws {
        let link = try parse("t3code-native://new?pr=org/repo%2342")
        XCTAssertEqual(link.newDraft, "https://github.com/org/repo/pull/42")
        XCTAssertEqual(try parse("t3code://new?pr=https://github.com/org/repo/pull/42/files"), link)
        XCTAssertThrowsError(try parse("t3code://new?pr=org%23repo/42"))
        var thread = ThreadSummary(id: "t", projectId: "p", title: "Review")
        thread.raw["pullRequests"] = [["repository": "Org/Repo", "host": "github.com", "number": 42]]
        XCTAssertEqual(link.linkedThread(in: [thread])?.id, "t")
        thread.raw["lineage"]["sideChat"] = true
        XCTAssertNil(link.linkedThread(in: [thread]))
        thread.raw["lineage"] = .null
        thread.raw["pullRequests"] = [["repository": "org/repo", "host": "github.com", "number": 42, "source": "stack-dismissed"]]
        XCTAssertNil(link.linkedThread(in: [thread]))
    }

    func testModelMustBeAvailableOnSelectedProjectAndLinkCannotChoosePermissions() throws {
        let link = try parse("t3code://new?prompt=go&provider=claude&model=small&runtimeMode=full-access&send=true")
        let catalog = ProviderCatalog(config: [
            "providers": [
                ["instanceId": "work", "driver": "claudeAgent", "status": "warning", "models": [["slug": "small"]]],
                ["instanceId": "personal", "driver": "claudeAgent", "status": "ready", "models": [["slug": "small"]]]
            ],
            "settings": ["projectSettingsOverrides": ["p": ["providerInstances": ["personal": ["enabled": false]]]]]
        ])
        XCTAssertEqual(link.requestedSelection(in: catalog).choice?.instanceId, "personal")
        let choice = try XCTUnwrap(link.requestedSelection(in: catalog.forProject("p")).choice)
        XCTAssertEqual(choice.instanceId, "work")
        XCTAssertEqual(choice.runtimeMode, "approval-required")
        XCTAssertNil(link.requestedSelection(in: ProviderCatalog()).choice)
    }
}
