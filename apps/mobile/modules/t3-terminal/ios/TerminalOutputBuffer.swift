import Foundation

// Keep only replay history for intentional surface recreation (font/theme changes).
final class TerminalOutputBuffer {
  private var storage = Data()
  private var retainedStart = 0
  // A reset is 512 KiB of output plus the commands that restore its input modes.
  private let limit = 516 * 1024

  var data: Data { storage.subdata(in: retainedStart..<storage.count) }

  func write(_ incoming: Data, reset: Bool) {
    if reset || incoming.count >= limit {
      storage = incoming.subdata(in: max(0, incoming.count - limit)..<incoming.count)
      retainedStart = 0
    } else {
      storage.append(incoming)
      retainedStart = max(retainedStart, storage.count - limit)
    }
    while retainedStart < storage.count && storage[retainedStart] & 0xC0 == 0x80 {
      retainedStart += 1
    }
    // Compact once per history window, rather than copying it on every append.
    if retainedStart >= limit {
      storage = storage.subdata(in: retainedStart..<storage.count)
      retainedStart = 0
    }
  }
}
