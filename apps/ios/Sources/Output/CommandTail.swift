import Foundation
import GhosttyVt

// The host sends a replayable 64-row screen and then raw terminal chunks.
// No PTY callbacks are installed. Output can never write back to a shell.
private final class CommandScreen {
    private let terminal: GhosttyTerminal
    private let formatter: GhosttyFormatter

    init?() {
        var terminal: GhosttyTerminal?
        guard ghostty_terminal_new(nil, &terminal, 256, 64) == GHOSTTY_SUCCESS, let terminal else { return nil }
        var formatter: GhosttyFormatter?
        guard ghostty_formatter_terminal_new(nil, &formatter, terminal) == GHOSTTY_SUCCESS, let formatter else {
            ghostty_terminal_free(terminal)
            return nil
        }
        self.terminal = terminal
        self.formatter = formatter
        var newlines = GhosttyTerminalModeConfig(mode: ghostty_mode_new(20, true), value: true)
        var clusters = GhosttyTerminalModeConfig(mode: ghostty_mode_new(2027, false), value: true)
        var bytes = 4 * 1024 * 1024
        var unwrap = true
        ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_MODE_DEFAULT, &newlines)
        ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_MODE_DEFAULT, &clusters)
        ghostty_terminal_set(terminal, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &bytes)
        ghostty_formatter_set(formatter, GHOSTTY_FORMATTER_OPT_UNWRAP, &unwrap)
    }

    deinit {
        ghostty_formatter_free(formatter)
        ghostty_terminal_free(terminal)
    }

    func append(_ chunk: String, replacing: Bool) {
        if replacing { ghostty_terminal_reset(terminal) }
        var text = chunk
        text.withUTF8 { bytes in
            ghostty_terminal_vt_write(terminal, bytes.baseAddress, bytes.count)
        }
    }

    func contents() -> String? {
        var bytes: UnsafeMutablePointer<UInt8>?
        var count = 0
        guard ghostty_formatter_format_alloc(formatter, nil, &bytes, &count) == GHOSTTY_SUCCESS else { return nil }
        guard let bytes else { return "" }
        defer { ghostty_free(nil, bytes, count) }
        return String(decoding: UnsafeBufferPointer(start: bytes, count: count), as: UTF8.self)
    }
}

struct CommandTail: Sendable, Equatable {
    let text: String
    let truncated: Bool

    // Bound repeated text layout independently of both the terminal history
    // and the full saved result. Keep the last line even during a redraw.
    private init(_ source: String, truncated: Bool, running: Bool) {
        // Some commands finish without a stored result. Keep the host's
        // entire final screen for Find and Copy, including earlier lines.
        if !running {
            self.text = source
            self.truncated = truncated
            return
        }
        var start = source.endIndex
        var rows = 0
        var bytes = 0
        while start > source.startIndex {
            let previous = source.index(before: start)
            let ch = source[previous]
            bytes += ch.utf8.count
            if ch.isNewline { rows += 1 }
            if rows >= 256 || bytes > 16_384 { break }
            start = previous
        }
        text = String(source[start...])
        self.truncated = truncated || start != source.startIndex
    }

    @concurrent static func follow(_ stream: AsyncThrowingStream<JSON, Error>,
                                   update: @MainActor @Sendable (Self) -> Void) async throws -> Self {
        guard let screen = CommandScreen() else { throw WorkspaceReadError.invalidSnapshot }
        var last: Self?
        var final: Self?
        for try await frame in stream {
            try Task.checkCancellation()
            guard final == nil, let value = frame["text"].string, let running = frame["running"].bool,
                  let truncated = frame["truncated"].bool,
                  frame["kind"] == "replace" || (frame["kind"] == "append" && last != nil)
            else { throw WorkspaceReadError.invalidSnapshot }
            screen.append(value, replacing: frame["kind"] == "replace")
            guard let contents = screen.contents() else { throw WorkspaceReadError.invalidSnapshot }
            let tail = Self(contents, truncated: truncated, running: running)
            // Read through the end of the stream so the RPC client acknowledges
            // the final chunk instead of interrupting a completed subscription.
            if !running { final = tail }
            else if tail != last {
                last = tail
                await update(tail)
            }
        }
        guard let final else { throw WorkspaceReadError.invalidSnapshot }
        return final
    }
}
