import Foundation

// WireProjection normalizes provider envelopes before sending dynamic tool rows.
struct RichToolOutput {
    let text: String
    let attachments: [JSON]

    init?(_ row: JSON) {
        guard row["type"] == "dynamic_tool", let name = row["toolName"].string else { return nil }
        let output = row["output"]
        if row["status"] == "completed", output["isError"].bool != true {
            let html = output["htmlRender"]
            if let id = Self.name(html["attachmentId"]), let title = html["title"].string,
                html["height"].double?.isFinite == true, Self.matches(name, "html_render")
            {
                let trimmed = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
                text = ""
                var file = Self.document(id, title: trimmed.isEmpty ? "HTML" : trimmed)
                file["htmlRender"] = true
                attachments = [file]
                return
            }
            if let message = output["sentMessage"].string, message.utf16.count <= 4000,
                !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, Self.matches(name, "send_to_user")
            {
                text = message
                attachments = []
                return
            }
        }

        let app = output["t3McpApp"]
        guard let id = Self.name(app["attachmentId"]), let server = Self.name(app["server"]),
            let tool = Self.name(app["tool"]), let uri = app["resourceUri"].string,
            uri.hasPrefix("ui://"), uri.utf16.count <= 4096,
            name == "\(server).\(tool)" || name == Self.claudeName(server: server, tool: tool)
        else { return nil }
        var file = Self.document(id, title: "\(server) · \(tool)")
        file["resultItem"] = row["id"]
        file["resultThread"] = row["threadId"]
        file["resultServer"] = .string(server)
        file["resultTool"] = .string(tool)
        file["resultURI"] = .string(uri)
        text = row["status"] == "failed" ? String(localized: "Tool failed") : ""
        attachments = [file]
    }

    private static func name(_ value: JSON) -> String? {
        guard let string = value.string, string.utf16.count <= 256,
            !string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return string
    }

    private static func document(_ id: String, title: String) -> JSON {
        ["type": "file", "id": .string(id), "name": .string(title), "mimeType": "text/html"]
    }

    private static func matches(_ name: String, _ tool: String) -> Bool {
        if name == "execute" || name == tool { return true }
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"(?i)\s+completed?$"#, with: "", options: .regularExpression)
        if label == tool { return true }
        guard label.hasSuffix(tool) else { return false }
        let prefix = label.dropLast(tool.count).lowercased()
        if prefix.hasPrefix("t3-code-"), prefix.hasSuffix("_") { return true }
        return prefix.wholeMatch(
            of:
                #/(?:mcp__t3(?:-code(?:-direct)?|_code(?:_direct)?|code)__|(?:mcp[-_]{1,2})?t3[-_ ]?code(?:[-_]direct)?(?:__|[-_.:/ ]|\s*·\s*))/#
        ) != nil
    }

    private static func claudeName(server: String, tool: String) -> String {
        func part(_ value: String) -> String {
            value.replacingOccurrences(of: #"[^a-zA-Z0-9_-]"#, with: "_", options: .regularExpression)
        }
        var host = part(server)
        if server.hasPrefix("claude.ai ") {
            host = host.split(separator: "_").joined(separator: "_")
        }
        return "mcp__\(host)__\(part(tool))"
    }

    @concurrent static func resultText(_ output: JSON) async -> String {
        let result = output["result"]
        let blocks = result["content"].array ?? result.array ?? []
        var parts = blocks.compactMap { block -> String? in
            switch block["type"].string {
            case "text": return block["text"].string
            case "resource": return block["resource"]["text"].string
            case "image": return String(localized: "[Image]")
            default: return nil
            }
        }
        let data = result["structuredContent"]
        if data != .null {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            if let json = try? encoder.encode(data) { parts.append(String(decoding: json, as: UTF8.self)) }
        }
        if parts.isEmpty, let plain = result.string { return plain }
        return parts.joined(separator: "\n\n")
    }
}
