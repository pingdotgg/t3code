import UIKit

@MainActor
final class MCPAppHost {
    private let app: MCPApp
    private let rpc: RPCClient
    private let canOperate: Bool
    private let conversation: OutputConversation?
    let network: OutputNetwork
    private let actions: OutputActions
    private var requests: [JSON: Task<Void, Never>] = [:]
    private var definition: Task<Void, Never>?
    private var context: JSON
    private var initialized = false
    private var ready = false
    var post: ((JSON) -> Void)?
    var close: (() -> Void)?
    weak var inlineOutput: InlineOutput?

    var canSuspend: Bool { ready && requests.isEmpty && network.origins.isEmpty }

    init(
        app: MCPApp, rpc: RPCClient, canOperate: Bool, conversation: OutputConversation?,
        network: OutputNetwork, actions: OutputActions
    ) {
        self.app = app
        self.rpc = rpc
        self.canOperate = canOperate
        self.conversation = conversation
        self.network = network
        self.actions = actions
        context = [
            "theme": "dark", "styles": ["variables": Self.styles], "platform": "mobile",
            "displayMode": "fullscreen", "availableDisplayModes": ["fullscreen"],
            "locale": .string(Locale.current.identifier(.bcp47)), "timeZone": .string(TimeZone.current.identifier),
            "userAgent": .string("t3-code/" + Self.version), "deviceCapabilities": ["touch": true, "hover": false],
            "safeAreaInsets": ["top": 0, "right": 0, "bottom": 0, "left": 0],
        ]
    }

    func loadToolInfo() {
        definition = Task { [weak self, app, rpc] in
            var request = app.target
            request["name"] = .string(app.tool)
            guard let info = try? await rpc.call("mcpApps.toolInfo", request), info["tool"].object != nil,
                !Task.isCancelled
            else { return }
            self?.update("toolInfo", ["tool": info["tool"]])
        }
    }

    private static let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
    private static let styles: JSON = [
        "--color-background-primary": "#000", "--color-background-secondary": "#111",
        "--color-background-tertiary": "#191919", "--color-background-inverse": "#fff",
        "--color-background-info": "#3b82f6", "--color-background-danger": "#301214",
        "--color-background-warning": "#312108", "--color-text-primary": "#fff",
        "--color-text-secondary": "#aaa", "--color-text-tertiary": "#999", "--color-text-inverse": "#000",
        "--color-text-info": "#60a5fa", "--color-text-danger": "#ff6467",
        "--color-text-success": "#34d399", "--color-text-warning": "#ffb900",
        "--color-border-primary": "#333", "--color-border-secondary": "#222",
        "--color-border-danger": "#fb414a", "--color-ring-primary": "#346bf1",
        "--font-sans": "-apple-system, system-ui, sans-serif", "--font-mono": "Menlo, monospace",
        "--border-radius-md": "0.625rem",
    ]

    private var capabilities: JSON {
        var value: JSON = [
            "openLinks": [:], "serverResources": [:], "downloadFile": [:], "logging": [:],
            "sandbox": ["csp": network.declaration],
        ]
        if canOperate {
            value["serverTools"] = [:]
            if conversation != nil { value["updateModelContext"] = ["text": [:], "structuredContent": [:]] }
            if conversation?.send != nil { value["message"] = ["text": [:]] }
        }
        return value
    }

    func setInline(_ inline: Bool) {
        guard inlineOutput != nil else { return }
        update("availableDisplayModes", ["inline", "fullscreen"])
        update("displayMode", inline ? "inline" : "fullscreen")
    }

    func resize(_ size: CGSize) {
        guard size.width > 0, size.height > 0 else { return }
        let bounds: JSON = context["displayMode"] == "inline"
            ? ["width": .number(size.width), "maxHeight": .number(InlineOutput.maximum)]
            : ["width": .number(size.width), "height": .number(size.height)]
        update("containerDimensions", bounds)
    }

    private func update(_ key: String, _ value: JSON) {
        guard context[key] != value else { return }
        context[key] = value
        if ready { notify("ui/notifications/host-context-changed", .object([key: value])) }
    }

    private func notify(_ method: String, _ params: JSON) {
        post?(["jsonrpc": "2.0", "method": .string(method), "params": params])
    }

    func sendContext() {
        notify("ui/notifications/host-context-changed", context)
    }

    private func reply(_ id: JSON, _ result: JSON) {
        post?(["jsonrpc": "2.0", "id": id, "result": result])
    }

    private func fail(_ id: JSON, _ code: Int, _ message: String) {
        post?(["jsonrpc": "2.0", "id": id, "error": ["code": .number(Double(code)), "message": .string(message)]])
    }

    func stop() {
        if ready { post?(["jsonrpc": "2.0", "id": "close", "method": "ui/resource-teardown", "params": [:]]) }
        post = nil
        close = nil
        definition?.cancel()
        requests.values.forEach { $0.cancel() }
        requests.removeAll()
    }

    func receive(_ message: JSON) {
        guard post != nil, message["jsonrpc"] == "2.0", let method = message["method"].string else { return }
        let id = message["id"]
        if id == .null {
            if method == "ui/notifications/request-teardown" { close?() }
            if ready, method == "ui/notifications/size-changed", let height = message["params"]["height"].double {
                inlineOutput?.resize(to: height)
            }
            if method == "ui/notifications/initialized", initialized, !ready {
                ready = true
                notify("ui/notifications/tool-input", ["arguments": app.input])
                if let result = app.result { notify("ui/notifications/tool-result", result) }
                sendContext()
            }
            return
        }
        guard id.string != nil || id.double?.isFinite == true else { return }
        switch method {
        case "ui/initialize":
            initialized = true
            reply(
                id,
                [
                    "protocolVersion": "2026-01-26", "hostInfo": ["name": "t3-code", "version": .string(Self.version)],
                    "hostCapabilities": capabilities, "hostContext": context,
                ])
        case "ping": reply(id, [:])
        case "ui/request-display-mode":
            // Only the native expand button can put a document over the conversation.
            if ready, message["params"]["mode"] == "inline", inlineOutput?.collapse() == true {
                reply(id, ["mode": "inline"])
            } else {
                reply(id, ["mode": context["displayMode"]])
            }
        case "tools/call", "resources/read", "ui/open-link", "ui/message", "ui/update-model-context",
            "ui/download-file":
            guard ready, requests.count < 16, requests[id] == nil else {
                fail(id, -32000, String(localized: "The app cannot make that request now."))
                return
            }
            requests[id] = Task {
                defer { requests[id] = nil }
                do {
                    let value = try await perform(method, message["params"])
                    if !Task.isCancelled { reply(id, value) }
                } catch is InvalidParameters {
                    fail(id, -32602, String(localized: "Invalid app request."))
                } catch {
                    // Transport errors can contain private host details.
                    if method == "ui/download-file" {
                        reply(id, ["isError": true])
                    } else {
                        fail(id, -32000, String(localized: "The request was declined or failed."))
                    }
                }
            }
        default: fail(id, -32601, String(localized: "Unsupported app request."))
        }
    }

    private struct InvalidParameters: Error {}

    private func read(_ uri: String) async throws -> JSON {
        try Task.checkCancellation()
        var request = app.target
        request["uri"] = .string(uri)
        let value = try await rpc.call("mcpApps.readResource", request)
        return ["contents": value["contents"]]
    }

    private func perform(_ method: String, _ params: JSON) async throws -> JSON {
        try Task.checkCancellation()
        let server = app.server
        switch method {
        case "tools/call":
            let args: JSON = params["arguments"] == .null ? [:] : params["arguments"]
            guard canOperate, let name = params["name"].string, !name.isEmpty, args.object != nil else {
                throw InvalidParameters()
            }
            var request = app.target
            request["name"] = .string(name)
            let info = try await rpc.call("mcpApps.toolInfo", request)
            guard info["callable"] == true else { throw InvalidParameters() }
            // A server's read-only hint is advisory. Show the exact call before running it.
            try await actions.confirm(String(localized: "Allow \(server) to run \(name)?"), detail: try describe(args))
            request["arguments"] = args
            return MCPApp.normalize(try await rpc.call("mcpApps.callTool", request))
        case "resources/read":
            guard let uri = params["uri"].string, !uri.isEmpty else { throw InvalidParameters() }
            try await actions.confirm(String(localized: "Read a resource from \(server)?"), detail: uri)
            return try await read(uri)
        case "ui/open-link":
            guard let value = params["url"].string, let url = MCPApp.link(value) else { throw InvalidParameters() }
            try await actions.open(url)
        case "ui/message":
            guard canOperate, let send = conversation?.send, let text = MCPApp.message(params) else {
                throw InvalidParameters()
            }
            try await actions.confirm(
                String(localized: "Send this message from \(server)?"), detail: text,
                action: String(localized: "Send"))
            try await send(text)
        case "ui/update-model-context":
            guard canOperate, let conversation,
                let context = MCPApp.context(params, conversationID: conversation.threadID)
            else { throw InvalidParameters() }
            var request = app.target
            request["conversationThreadId"] = context["conversationThreadId"]
            var changes = [String: JSON]()
            for key in ["content", "structuredContent"] where context[key] != .null {
                request[key] = context[key]
                changes[key] = context[key]
            }
            let detail =
                changes.isEmpty ? String(localized: "Clear the app’s context.") : try describe(.object(changes))
            try await actions.confirm(String(localized: "Change what \(server) shares with the agent?"), detail: detail)
            _ = try await rpc.call("mcpApps.updateModelContext", request)
        case "ui/download-file":
            guard let blocks = params["contents"].array, (1...16).contains(blocks.count) else {
                throw InvalidParameters()
            }
            let files = blocks.compactMap(MCPApp.Download.init)
            guard files.count == blocks.count else { throw InvalidParameters() }
            let names = files.map { file in file.name + (file.uri.map { " (\($0))" } ?? "") }
            try await actions.confirm(
                String(localized: "Save files from \(server)?"), detail: names.joined(separator: "\n"),
                action: String(localized: "Save"))
            var remaining = 25 * 1024 * 1024
            var data: [(String, Data)] = []
            for file in files {
                var bytes = file.bytes
                if let uri = file.uri { bytes = MCPApp.Download.data(try await read(uri)["contents"][0]) }
                guard let bytes, bytes.count <= remaining else { throw InvalidParameters() }
                remaining -= bytes.count
                data.append((file.name, bytes))
            }
            try await actions.save(data)
        default: throw InvalidParameters()
        }
        return [:]
    }

    private func describe(_ value: JSON) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return String(decoding: try encoder.encode(value), as: UTF8.self)
    }
}
