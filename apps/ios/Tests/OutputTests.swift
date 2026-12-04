import WebKit
import XCTest

@testable import T3Code

final class OutputTests: XCTestCase {
    private func tool(_ name: String, _ output: JSON, status: String = "completed") -> JSON {
        [
            "id": "item", "threadId": "source", "type": "dynamic_tool", "toolName": .string(name),
            "status": .string(status), "outputOmitted": true, "output": output,
        ]
    }

    func testCompactHTMLReferenceIsVisibleOutsideCollapsedSteps() throws {
        let output: JSON = ["htmlRender": ["attachmentId": "report-html", "title": "Report", "height": 360]]
        for name in [
            "html_render", "mcp__t3-code__html_render", "mcp__t3_code_direct__html_render",
            "t3-code.html_render", "t3-code-thread_1_html_render", "execute",
        ] {
            let row = try XCTUnwrap(TimelineItem(wire: tool(name, output)))
            XCTAssertEqual(row.kind, .assistant, name)
            XCTAssertEqual(row.attachments.first?["id"], "report-html", name)
            XCTAssertEqual(row.attachments.first?["name"], "Report", name)
            XCTAssertEqual(row.attachments.first?["htmlRender"], true, name)
        }
        XCTAssertEqual(TimelineItem(wire: tool("other.html_render", output))?.kind, .tool)
        XCTAssertEqual(TimelineItem(wire: tool("html_render", output, status: "failed"))?.kind, .tool)
    }

    func testSentMessageOnlyUsesSuccessfulT3ToolOutput() {
        let message: JSON = ["sentMessage": "The build is ready."]
        XCTAssertEqual(TimelineItem(wire: tool("send_to_user", message))?.text, "The build is ready.")
        XCTAssertNil(RichToolOutput(tool("mcp__other__send_to_user", message)))
        XCTAssertNil(RichToolOutput(tool("send_to_user", ["sentMessage": "Hidden", "isError": true])))
    }

    func testCapturedAppChecksItsSourceAndKeepsFailedResultsReadable() throws {
        let app: JSON = [
            "server": "claude.ai Asana (Beta)", "tool": "list.tasks", "resourceUri": "ui://tasks/view",
            "attachmentId": "tasks-html",
        ]
        let output: JSON = ["t3McpApp": app]
        let row = tool("mcp__claude_ai_Asana_Beta__list_tasks", output, status: "failed")
        let file = try XCTUnwrap(RichToolOutput(row)?.attachments.first)
        XCTAssertEqual(file["resultThread"], "source")
        XCTAssertEqual(file["resultItem"], "item")
        XCTAssertNil(RichToolOutput(tool("other.list.tasks", output)))
    }

    func testResultShowsTextAndStructuredDataWithoutBinaryOrPrivateMetadata() async {
        let output: JSON = [
            "result": [
                "content": [["type": "text", "text": "Done"], ["type": "image", "data": "binary"]],
                "structuredContent": ["count": 42], "_meta": ["internal": true],
            ]
        ]
        let text = await RichToolOutput.resultText(output)
        XCTAssertTrue(text.contains("Done"))
        XCTAssertTrue(text.contains("42"))
        XCTAssertFalse(text.contains("binary"))
        XCTAssertFalse(text.contains("internal"))
    }

    private func appItem() -> JSON {
        var row = tool(
            "tasks.list",
            [
                "t3McpApp": [
                    "server": "tasks", "tool": "list", "resourceUri": "ui://list", "attachmentId": "list-html",
                ],
                "result": [
                    "content": [["type": "text", "text": "Done"], ["type": "image", "mimeType": "image/png"]],
                    "_meta": ["view": "list"], "structuredContent": .null, "unrelated": "private",
                ],
            ])
        row["input"] = ["count": 3]
        return row
    }

    func testOnlyTheCapturedDocumentGetsItsOwnCall() throws {
        let item = appItem()
        let file = try XCTUnwrap(RichToolOutput(item)?.attachments.first)
        let app = try XCTUnwrap(MCPApp(attachment: file, item: item))
        XCTAssertEqual(app.target, ["threadId": "source", "itemId": "item"])
        XCTAssertEqual(app.input, ["count": 3])
        XCTAssertEqual(app.result, ["content": [["type": "text", "text": "Done"]], "_meta": ["view": "list"]])
        for key in ["id", "resultThread", "resultItem", "resultTool", "resultServer", "resultURI"] {
            var other = file
            other[key] = "different"
            XCTAssertNil(MCPApp(attachment: other, item: item), key)
        }
    }

    func testAppCannotChooseTheConversationOrImpersonateAnotherRole() {
        let text: JSON = ["type": "text", "text": "Hello"]
        XCTAssertEqual(MCPApp.message(["role": "user", "content": [text, text]]), "Hello\nHello")
        XCTAssertNil(MCPApp.message(["role": "assistant", "content": text]))
        XCTAssertNil(MCPApp.message(["role": "user", "content": [text, ["type": "image"]]]))
        XCTAssertEqual(
            MCPApp.context(
                ["threadId": "other", "conversationThreadId": "other", "content": [text]],
                conversationID: "fork"), ["conversationThreadId": "fork", "content": [text]])
        XCTAssertNil(MCPApp.context(["content": [["type": "audio"]]], conversationID: "fork"))
        XCTAssertNil(MCPApp.context(["structuredContent": .null], conversationID: "fork"))
    }

    func testOnlyDeclaredSecureOriginsCanEnterTheAppPolicy() {
        let network = OutputNetwork([
            "resourceDomains": ["https://cdn.example", "https://bad.example/path", "http://example", "*"],
            "connectDomains": ["wss://*.example:443", "https://bad.example; script-src *", "data:"],
        ])
        XCTAssertEqual(network.origins, ["https://cdn.example", "wss://*.example:443"])
        let live = network.policy(interactive: true, app: true)
        XCTAssertTrue(live.contains("connect-src wss://*.example:443;"))
        XCTAssertTrue(live.contains("script-src 'unsafe-inline' https://cdn.example;"))
        XCTAssertFalse(live.contains("allow-same-origin"))
        let plain = OutputNetwork().policy(interactive: true, app: false)
        XCTAssertTrue(plain.contains("connect-src 'none'"))
        XCTAssertTrue(plain.contains("frame-src 'none'"))
        let locked = network.policy(interactive: false, app: false)
        XCTAssertTrue(locked.contains("script-src 'none'"))
        XCTAssertFalse(locked.contains("example"))
    }

    func testLinksAndDownloadsStayWithinTheirNativeActions() throws {
        for link in ["file:///private/file", "t3://open", "javascript:void(0)", "https://name@host", "//example.com"] {
            XCTAssertNil(MCPApp.link(link), link)
        }
        XCTAssertEqual(MCPApp.link("https://example.com/page")?.host(), "example.com")
        let file = try XCTUnwrap(
            MCPApp.Download([
                "type": "resource", "resource": ["name": "../../result.txt", "blob": "SGk="],
            ]))
        XCTAssertFalse(file.name.contains("/"))
        XCTAssertEqual(file.bytes, Data("Hi".utf8))
        XCTAssertNil(MCPApp.Download(["type": "resource", "resource": ["blob": "!"]]))
    }

    @MainActor
    func testOnlyLiveHTMLRunsTheDocumentScript() async throws {
        let html = """
            <!doctype html><title>Static</title>
            <button onclick="document.title = self.origin">Run</button>
            <script>document.querySelector('button').click()</script>
            """
        for interactive in [false, true] {
            let page = try await OutputPage(
                data: Data(html.utf8), interactive: interactive,
                actions: OutputActions(UIViewController()))
            defer { page.stop() }
            let loaded = expectation(description: "Document loaded")
            let titled = expectation(description: "WebKit published the document title")
            let expected = interactive ? "null" : "Static"
            let observation = page.web.observe(\.estimatedProgress, options: [.initial, .new]) { view, _ in
                if view.estimatedProgress == 1 { loaded.fulfill() }
            }
            let title = page.web.observe(\.title, options: [.initial, .new]) { view, _ in
                if view.title == expected { titled.fulfill() }
            }
            await fulfillment(of: [loaded, titled], timeout: 10)
            observation.invalidate()
            title.invalidate()
            XCTAssertEqual(page.web.title, expected)
        }
    }

    @MainActor
    func testAppReceivesItsResultOverTheDocumentPortWithoutNativeAccess() async throws {
        let item = appItem()
        let file = try XCTUnwrap(RichToolOutput(item)?.attachments.first)
        let app = try XCTUnwrap(MCPApp(attachment: file, item: item))
        let actions = OutputActions(UIViewController())
        let network = OutputNetwork(["resourceDomains": ["https://*.example"], "connectDomains": ["wss://example:443"]])
        let host = MCPAppHost(
            app: app, rpc: RPCClient(environmentID: "unused"), canOperate: false,
            conversation: nil, network: network, actions: actions)
        let done = expectation(description: "The app received its own call")
        host.close = { done.fulfill() }
        let html = """
            <!doctype html><script>
            const {port1, port2} = new MessageChannel();
            const send = (method, id) => parent.postMessage({jsonrpc:"2.0", method, id}, "*");
            let input;
            port1.onmessage = ({data}) => {
              if ("alive" in data) return port1.postMessage(data);
              const {id, result, method, params} = data.message;
              if (id === 1 && !result.hostCapabilities.serverTools && !result.hostCapabilities.message)
                send("ui/notifications/initialized");
              if (method === "ui/notifications/tool-input") input = params.arguments;
              if (method === "ui/notifications/tool-result" && input.count === 3 && params._meta.view === "list")
                send("ui/notifications/request-teardown");
            };
            if (self.origin === "null" && !window.webkit?.messageHandlers?.output) {
              parent.postMessage({t3:"t3-mcp-app-document"}, "*", [port2]);
              send("ui/initialize", 1);
            }
            </script>
            """
        let page = try await OutputPage(data: Data(html.utf8), interactive: true, actions: actions, host: host)
        defer { page.stop() }
        XCTAssertFalse(page.web.configuration.websiteDataStore.isPersistent)
        page.onError = { message in
            XCTFail(message)
            done.fulfill()
        }
        await fulfillment(of: [done], timeout: 10)
    }
}
