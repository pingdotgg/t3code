import Foundation
import UniformTypeIdentifiers

struct BrowserUpload {
    enum Failure: LocalizedError {
        case tooLarge, tooMany, unreadable, expired
        var errorDescription: String? {
            switch self {
            case .tooLarge: String(localized: "Choose files totaling less than 100 MB.")
            case .tooMany: String(localized: "Choose up to 20 files.")
            case .unreadable: String(localized: "Could not read a selected file.")
            case .expired: String(localized: "The page closed its file picker. Choose the files again.")
            }
        }
    }

    let file: URL
    let contentType: String

    // Stream into a temporary multipart body so a large document never occupies its size in RAM.
    init(urls: [URL]) throws {
        guard urls.count <= 20 else { throw Failure.tooMany }
        let boundary = UUID().uuidString
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        guard FileManager.default.createFile(atPath: file.path, contents: nil) else { throw Failure.unreadable }
        do {
            let output = try FileHandle(forWritingTo: file)
            defer { try? output.close() }
            func write(_ line: String) throws { try output.write(contentsOf: Data(line.utf8)) }
            var remaining = 100 * 1024 * 1024
            for url in urls {
                try Task.checkCancellation()
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                let properties = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentTypeKey])
                guard properties.isRegularFile == true else { throw Failure.unreadable }
                guard (properties.fileSize ?? 0) <= remaining else { throw Failure.tooLarge }
                let name = url.lastPathComponent
                    .replacingOccurrences(of: "\r", with: "%0D").replacingOccurrences(of: "\n", with: "%0A")
                    .replacingOccurrences(of: "\"", with: "%22").replacingOccurrences(of: "\\", with: "%5C")
                let mime = properties.contentType?.preferredMIMEType ?? "application/octet-stream"
                try write("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(name)\"\r\n")
                try write("Content-Type: \(mime)\r\n\r\n")
                let input = try FileHandle(forReadingFrom: url)
                defer { try? input.close() }
                while let data = try input.read(upToCount: 128 * 1024), !data.isEmpty {
                    try Task.checkCancellation()
                    remaining -= data.count
                    guard remaining >= 0 else { throw Failure.tooLarge }
                    try output.write(contentsOf: data)
                }
                try write("\r\n")
            }
            // An empty form dismisses the host's file picker.
            try write("--\(boundary)--\r\n")
        } catch {
            try? FileManager.default.removeItem(at: file)
            throw error
        }
        self.file = file
        contentType = "multipart/form-data; boundary=\(boundary)"
    }

    static func send(_ urls: [URL], destination: URL, session: URLSession) async throws {
        let form = try BrowserUpload(urls: urls)
        defer { try? FileManager.default.removeItem(at: form.file) }
        try Task.checkCancellation()
        var request = URLRequest(url: destination)
        request.httpMethod = "POST"
        request.setValue(form.contentType, forHTTPHeaderField: "Content-Type")
        let (_, response) = try await session.upload(for: request, fromFile: form.file)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if http.statusCode == 409 { throw Failure.expired }
        guard (200..<300).contains(http.statusCode) else { throw URLError(.badServerResponse) }
    }
}
