// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import Darwin
import Foundation

/// The host sends one JSON object per line over stdin.
///
///   {"type":"snapshot","lead":"working","count":2,"needsYou":0,"working":2,"done":1,"failed":0,
///    "rows":[{"threadId":"…","title":"…","project":"…","provider":"codex","state":"working"}]}
///   {"type":"labels","empty":"No active chats","openApp":"Open AK Code",…}
///   {"type":"icons","icons":{"codex":"<svg …>"}}
///   {"type":"chat","threadId":"…","title":"…","working":true,"canOperate":true,"items":[{"id":"…","kind":"assistant","text":"…"}],
///    "approval":{"requestId":"…","summary":"…","detail":"…"}}
///   {"type":"chat-open","threadId":"…"}
///   {"type":"chat-close"}
///   {"type":"clear"}
///   {"type":"quit"}
///
/// EOF means the host is gone: the island exits.
@available(macOS 13.0, *)
final class NotchIslandCommandListener {
    static let maximumLineBytes = 262_144

    private struct Envelope: Decodable {
        let type: String
    }

    /// Provider glyphs as SVG markup, sent once per helper by the host.
    private struct IconsCommand: Decodable {
        let icons: [String: String]
    }

    /// Opens one chat inside the island, as a right-click on its row does.
    private struct ChatOpenCommand: Decodable {
        let threadId: String
    }

    private let emitter: NDJSONEmitter
    private let controller: NotchIslandController
    private let decoder = JSONDecoder()
    private var buffer = Data()

    init(emitter: NDJSONEmitter, controller: NotchIslandController) {
        self.emitter = emitter
        self.controller = controller
    }

    func start() {
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let self else { return }
            if data.isEmpty {
                FileHandle.standardInput.readabilityHandler = nil
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { self.controller.stop() }
                    exit(EXIT_SUCCESS)
                }
                return
            }
            self.consume(data)
        }
        emitter.emitReady()
    }

    private func consume(_ data: Data) {
        buffer.append(data)
        while let newlineIndex = buffer.firstIndex(of: UInt8(ascii: "\n")) {
            let line = Data(buffer[buffer.startIndex ..< newlineIndex])
            buffer.removeSubrange(buffer.startIndex ... newlineIndex)
            guard line.count <= Self.maximumLineBytes else {
                invalid("Island command exceeds \(Self.maximumLineBytes) bytes.")
                continue
            }
            handle(line: line)
        }
        if buffer.count > Self.maximumLineBytes {
            buffer.removeAll(keepingCapacity: false)
            invalid("Island command exceeds \(Self.maximumLineBytes) bytes.")
        }
    }

    private func handle(line: Data) {
        guard line.contains(where: { !($0 == 0x20 || $0 == 0x09 || $0 == 0x0D) }) else { return }
        do {
            let envelope = try decoder.decode(Envelope.self, from: line)
            switch envelope.type {
            case "snapshot":
                let snapshot = try decoder.decode(NotchIslandSnapshot.self, from: line)
                onMain { $0.apply(snapshot: snapshot) }
            case "labels":
                let labels = try decoder.decode(NotchIslandLabels.self, from: line)
                onMain { $0.apply(labels: labels) }
            case "icons":
                let icons = try decoder.decode(IconsCommand.self, from: line).icons
                onMain { $0.apply(iconMarkup: icons) }
            case "clear":
                onMain {
                    $0.closeChat()
                    $0.apply(snapshot: .idle)
                }
            case "chat-close":
                onMain { $0.closeChat() }
            case "chat":
                let chat = try decoder.decode(NotchIslandChat.self, from: line)
                onMain { $0.apply(chat: chat) }
            case "chat-open":
                let threadId = try decoder.decode(ChatOpenCommand.self, from: line).threadId
                onMain { $0.open(chatThreadId: threadId) }
            case "quit":
                DispatchQueue.main.async {
                    MainActor.assumeIsolated { self.controller.stop() }
                    exit(EXIT_SUCCESS)
                }
            default:
                invalid("Unknown island command: \(envelope.type)")
            }
        } catch {
            invalid("Malformed island command.")
        }
    }

    private func onMain(_ body: @escaping @MainActor (NotchIslandController) -> Void) {
        DispatchQueue.main.async { [controller] in
            MainActor.assumeIsolated { body(controller) }
        }
    }

    private func invalid(_ message: String) {
        emitter.emit(["type": "error", "message": message])
    }
}
