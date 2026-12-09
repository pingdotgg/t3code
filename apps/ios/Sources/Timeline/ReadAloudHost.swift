import Foundation

@MainActor
final class ReadAloudHost {
    struct Voice: Codable, Equatable {
        let origin: URL
        let model: String
        let voice: String
        var modelName: String?
        var voiceName: String?

        var label: String? {
            guard let modelName, let voiceName else { return nil }
            return "\(modelName) · \(voiceName)"
        }
    }

    struct Catalog: Decodable {
        struct Install: Decodable { let state: String }
        struct Model: Decodable {
            let id: String
            let name: String
            let description: String?
            let voices: [String]
            let voiceNames: [String: String]?
            let install: Install?

            func name(of voice: String) -> String { voiceNames?[voice] ?? voice }

            func selection(_ voice: String, at origin: URL) -> Voice {
                Voice(origin: origin, model: id, voice: voice, modelName: name, voiceName: name(of: voice))
            }
        }

        let models: [Model]
        let error: String?
        let apiKeyProvider: String?
        let wordTimingModel: Install?

        var installed: [Model] {
            guard error == nil, apiKeyProvider == nil else { return [] }
            return models.filter { model in
                model.install?.state == "installed" && !model.id.isEmpty && model.id.utf16.count <= 160 &&
                    !model.voices.isEmpty && model.voices.allSatisfy { !$0.isEmpty && $0.utf16.count <= 160 }
            }
        }
    }

    struct Word: Decodable {
        let start: Int
        let end: Int
        let startSeconds: Double
    }

    struct Audio {
        let data: Data
        let timingToken: String?
    }

    private weak var workspace: WorkspaceController?
    let environment: SavedEnvironment
    private var catalog: Catalog?

    init(_ workspace: WorkspaceController) {
        self.workspace = workspace
        environment = workspace.environment
    }

    var available: Bool {
        guard let workspace, workspace.connected, workspace.canReadAloud, workspace.canWrite else { return false }
        if let sessions = workspace.sessions { return sessions.machine(environment.id) === workspace }
        return true
    }

    private func checkAccess() throws {
        try Task.checkCancellation()
        guard available else { throw EnvironmentAuthError.unauthorized }
    }

    private func request(_ path: String, body: Data? = nil) async throws -> Data {
        try checkAccess()
        var request = try await EnvironmentAuth.shared.request(for: environment.id, path: "/api/voice/synthesis/" + path,
                                                               method: body == nil ? "GET" : "POST")
        try checkAccess()
        // A renewed session can select a different route while Settings or a chat is still open.
        guard let url = request.url, try PairingLink.origin(url) == environment.baseURL else {
            throw EnvironmentAuthError.differentAddress
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        request.timeoutInterval = path == "local/stream" ? 130 : 30
        let data = try await Self.receive(request, audio: false)
        try checkAccess()
        return data
    }

    private nonisolated static func receive(_ request: URLRequest, audio: Bool) async throws -> Data {
        let (bytes, response) = try await URLSession.signedAssets.bytes(for: request)
        defer { bytes.task.cancel() }
        let limit = audio ? 8_388_608 : 1_048_576
        guard let http = response as? HTTPURLResponse, http.statusCode == 200, http.url == request.url,
              http.expectedContentLength <= limit, !audio || http.mimeType == "audio/mpeg" else {
            throw EnvironmentAuthError.invalidResponse
        }
        return try await withTaskCancellationHandler {
            var data = Data()
            for try await byte in bytes {
                guard data.count < limit else { throw EnvironmentAuthError.invalidResponse }
                data.append(byte)
            }
            try Task.checkCancellation()
            guard !data.isEmpty else { throw EnvironmentAuthError.invalidResponse }
            return data
        } onCancel: { [task = bytes.task] in task.cancel() }
    }

    func loadCatalog() async throws -> Catalog {
        let data = try await request("local/models")
        let value = try JSONDecoder().decode(Catalog.self, from: data)
        guard value.error == nil, value.apiKeyProvider == nil else { throw EnvironmentAuthError.invalidResponse }
        catalog = value
        return value
    }

    func audio(_ text: String, voice: Voice) async throws -> Audio {
        guard voice.origin == environment.baseURL else { throw EnvironmentAuthError.differentAddress }
        guard !text.isEmpty, text.utf16.count <= 32_000 else { throw EnvironmentAuthError.invalidResponse }
        if catalog == nil { _ = try await loadCatalog() }
        guard let catalog, catalog.installed.contains(where: { $0.id == voice.model && $0.voices.contains(voice.voice) }) else {
            throw EnvironmentAuthError.invalidResponse
        }
        // Generate at 1× so changing speed never resends text or applies the rate twice.
        let payload: JSON = ["text": .string(text), "model": .string(voice.model), "voice": .string(voice.voice),
                             "speed": 1, "language": "auto"]
        let started = try await request("local/stream", body: JSONEncoder().encode(payload))
        guard let token = try JSON(data: started)["token"].string, !token.isEmpty,
              var parts = URLComponents(url: environment.baseURL, resolvingAgainstBaseURL: false) else {
            throw EnvironmentAuthError.invalidResponse
        }
        // The token alone grants access. Never put the session headers on this request.
        parts.path = "/api/voice/synthesis/audio"
        parts.queryItems = [URLQueryItem(name: "token", value: token)]
        guard let url = parts.url else { throw EnvironmentAuthError.invalidResponse }
        let data = try await Self.receive(URLRequest(url: url), audio: true)
        try checkAccess()
        return Audio(data: data, timingToken: catalog.wordTimingModel?.state == "installed" ? token : nil)
    }

    func timings(_ token: String) async throws -> [Word] {
        struct Batch: Decodable {
            let words: [Word]
            let done: Bool
        }
        var words: [Word] = []
        for _ in 0..<8 {
            let body: JSON = ["token": .string(token), "after": .number(Double(words.count))]
            let data = try await request("timings", body: JSONEncoder().encode(body))
            let batch = try JSONDecoder().decode(Batch.self, from: data)
            guard words.count + batch.words.count <= 2400 else { throw EnvironmentAuthError.invalidResponse }
            words += batch.words
            if batch.done || batch.words.isEmpty { return words }
        }
        throw EnvironmentAuthError.invalidResponse
    }
}
