import Foundation

// A fork can display a tool from its parent. The chat owns the destination and send permissions.
struct OutputConversation {
    let threadID: String
    let send: (@MainActor (String) async throws -> Void)?
}

struct MCPApp {
    let target: JSON
    let server: String
    let tool: String
    let network: OutputNetwork
    let input: JSON
    let result: JSON?

    init?(attachment: JSON, item: JSON) {
        // Only hand a stored call to the document captured for that exact call.
        guard let file = RichToolOutput(item)?.attachments.first,
            ["id", "resultItem", "resultThread", "resultServer", "resultTool", "resultURI"].allSatisfy({
                file[$0].string != nil && file[$0] == attachment[$0]
            }),
            let server = file["resultServer"].string, let tool = file["resultTool"].string
        else { return nil }
        self.server = server
        self.tool = tool
        target = ["threadId": item["threadId"], "itemId": item["id"]]
        network = OutputNetwork(item["output"]["t3McpApp"]["csp"])
        input = item["input"].object == nil ? [:] : item["input"]
        let value = item["output"]["result"]
        result = value == .null ? nil : Self.normalize(value)
    }

    // The SDK rejects the whole result for one missing image or null optional field.
    // Only the originating app receives its own MCP metadata.
    static func normalize(_ result: JSON) -> JSON {
        let blocks = (result["content"].array ?? []).filter { block in
            switch block["type"].string {
            case "text": return block["text"].string != nil
            case "image", "audio": return block["data"].string != nil && block["mimeType"].string != nil
            case "resource_link": return block["uri"].string != nil && block["name"].string != nil
            case "resource":
                let resource = block["resource"]
                return resource["uri"].string != nil
                    && (resource["text"].string != nil || resource["blob"].string != nil)
            default: return false
            }
        }
        var output: JSON = ["content": .array(blocks)]
        for key in ["structuredContent", "_meta"] where result[key].object != nil { output[key] = result[key] }
        if result["isError"] == true { output["isError"] = true }
        return output
    }

    static func link(_ value: String) -> URL? {
        guard let url = URL(string: value, encodingInvalidCharacters: false),
            ["https", "http"].contains(url.scheme?.lowercased()), url.host()?.isEmpty == false,
            url.user == nil, url.password == nil, url.host() != "output.invalid"
        else { return nil }
        return url
    }

    static func message(_ params: JSON) -> String? {
        guard params["role"] == "user" else { return nil }
        let blocks = params["content"].array ?? [params["content"]]
        let texts = blocks.compactMap { $0["type"] == "text" ? $0["text"].string : nil }
        let text = texts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return texts.count == blocks.count && !text.isEmpty ? text : nil
    }

    static func context(_ params: JSON, conversationID: String) -> JSON? {
        guard params.object != nil else { return nil }
        var request: JSON = ["conversationThreadId": .string(conversationID)]
        if params.object?["content"] != nil {
            guard let blocks = params["content"].array,
                blocks.allSatisfy({ $0["type"] == "text" && $0["text"].string != nil })
            else { return nil }
            request["content"] = .array(blocks.map { ["type": "text", "text": $0["text"]] })
        }
        if params.object?["structuredContent"] != nil {
            guard params["structuredContent"].object != nil else { return nil }
            request["structuredContent"] = params["structuredContent"]
        }
        return request
    }

    struct Download {
        let name: String
        let uri: String?
        let bytes: Data?

        init?(_ block: JSON) {
            let resource: JSON
            switch block["type"] {
            case "resource":
                resource = block["resource"]
                guard let data = Self.data(resource) else { return nil }
                bytes = data
                uri = nil
            case "resource_link":
                resource = block
                guard let link = resource["uri"].string, !link.isEmpty else { return nil }
                uri = link
                bytes = nil
            default: return nil
            }
            let fallback = resource["uri"].string.flatMap { URL(string: $0)?.lastPathComponent } ?? ""
            let raw = resource["name"].string ?? fallback
            let safe = raw.replacingOccurrences(
                of: #"[\\/:*?\"<>|\p{Cc}\p{Cf}]"#, with: "-", options: .regularExpression
            )
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
            name = safe.isEmpty || safe.utf8.count > 240 ? "download" : safe
        }

        static func data(_ resource: JSON) -> Data? {
            if let text = resource["text"].string { return Data(text.utf8) }
            guard let blob = resource["blob"].string else { return nil }
            return Data(base64Encoded: blob)
        }
    }
}

struct OutputNetwork {
    private let resources: [String]
    private let connections: [String]

    init(_ csp: JSON = .null) {
        func origins(_ key: String) -> [String] {
            let values = (csp[key].array ?? []).compactMap(\.string).filter { value in
                value.utf8.count <= 256
                    && value.wholeMatch(
                        of: #/(?:https|wss):\/\/(?:\*\.)?[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*(?::[0-9]{1,5})?/#) != nil
            }
            return Array(values.prefix(32))
        }
        resources = origins("resourceDomains").filter { $0.hasPrefix("https://") }
        connections = origins("connectDomains")
    }

    var origins: [String] { Set(resources + connections).sorted() }

    var declaration: JSON {
        var value: JSON = [:]
        if !resources.isEmpty { value["resourceDomains"] = .array(resources.map(JSON.string)) }
        if !connections.isEmpty { value["connectDomains"] = .array(connections.map(JSON.string)) }
        return value
    }

    func policy(interactive: Bool, app: Bool) -> String {
        let assets = interactive ? resources.joined(separator: " ") : ""
        let connect = interactive && !connections.isEmpty ? connections.joined(separator: " ") : "'none'"
        return [
            interactive ? "sandbox allow-scripts allow-forms" : "sandbox",
            "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
            interactive ? "script-src 'unsafe-inline' \(assets)" : "script-src 'none'",
            "style-src 'unsafe-inline' \(assets)", "img-src data: blob: \(assets)", "font-src data: \(assets)",
            "media-src data: blob: \(assets)", "connect-src \(connect)",
            app ? "frame-src about:" : "frame-src 'none'",
        ].joined(separator: "; ")
    }
}
