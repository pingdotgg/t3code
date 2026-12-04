import Foundation
import UniformTypeIdentifiers

extension SharedInbox.Draft {
    // A provider offers alternate representations of one item. Copy temporary URLs
    // inside the callback, before the provider is free to remove them.
    func add(_ provider: NSItemProvider, completion: @escaping @Sendable (Result<Void, Error>) -> Void) -> Progress? {
        let name = provider.suggestedName
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        let fileURL = types.contains(.fileURL)
        let image = types.first { $0.conforms(to: .image) }
        let data = image ?? types.first { $0.conforms(to: .data) && !$0.conforms(to: .url) }

        if fileURL && data == nil {
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, error in
                completion(Result {
                    let url = item as? URL ?? (item as? Data).flatMap { URL(dataRepresentation: $0, relativeTo: nil) }
                    guard let url else { throw error ?? SharedInbox.Problem.unavailable }
                    try self.add(file: url, name: name)
                })
            }
            return nil
        }
        if !fileURL, types.contains(where: { $0.conforms(to: .url) }) {
            return provider.loadObject(ofClass: NSURL.self) { value, error in
                completion(Result {
                    guard let url = value as? URL else { throw error ?? SharedInbox.Problem.unavailable }
                    if url.isFileURL { try self.add(file: url, name: name) }
                    else { try self.add(text: url.absoluteString) }
                })
            }
        }

        let namedFile = !((name ?? "") as NSString).pathExtension.isEmpty
        let text = types.first { [.text, .plainText, .utf8PlainText, .utf16PlainText, .utf16ExternalPlainText].contains($0) }
        let inline = !fileURL && !namedFile && image == nil ? text : nil
        let type = inline ?? data
        guard let identifier = type?.identifier ?? provider.registeredTypeIdentifiers.first else {
            completion(.failure(SharedInbox.Problem.unavailable))
            return nil
        }
        // Older senders vend NSString or NSAttributedString under a generic text type.
        if let type = inline, type == .plainText || type == .text {
            provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, error in
                completion(Result {
                    switch item {
                    case let string as String: try self.add(text: string)
                    case let string as NSAttributedString: try self.add(text: string.string)
                    case let data as Data: try self.addText(data, type: type)
                    case let url as URL: try self.addTextFile(url, type: type)
                    default: throw error ?? SharedInbox.Problem.unavailable
                    }
                })
            }
            return nil
        }
        return provider.loadFileRepresentation(forTypeIdentifier: identifier) { url, error in
            completion(Result {
                guard let url else { throw error ?? SharedInbox.Problem.unavailable }
                if let inline { try self.addTextFile(url, type: inline) }
                else { try self.add(file: url, name: name, type: type) }
            })
        }
    }
}
