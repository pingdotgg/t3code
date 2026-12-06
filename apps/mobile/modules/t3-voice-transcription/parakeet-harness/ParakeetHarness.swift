// Checks ParakeetEngine on macOS against the same FluidAudio sources the iOS pod builds.
// Run through apps/mobile/scripts/parakeet-harness.mts, which builds this and owns the phases:
//
//   parakeet-harness rule                       device rule table (D5)
//   parakeet-harness offline <dir>              missing, damaged and unloadable files fail locally
//   parakeet-harness stop <dir>                 cancel deletes, interrupt keeps (registry stubbed)
//   parakeet-harness download <dir>             downloads and prepares the real model
//   parakeet-harness transcribe <dir> <audio> <expected words>
import AVFoundation
import Foundation

@main
struct ParakeetHarness {
  static func main() async {
    let arguments = Array(CommandLine.arguments.dropFirst())
    do {
      switch (arguments.first, arguments.count) {
      case ("rule", 1): rule()
      case ("offline", 2): try await offline(URL(fileURLWithPath: arguments[1]))
      case ("stop", 2): try await stop(URL(fileURLWithPath: arguments[1]))
      case ("download", 2): try await download(URL(fileURLWithPath: arguments[1]))
      case ("transcribe", 4):
        try await transcribe(
          URL(fileURLWithPath: arguments[1]), audio: URL(fileURLWithPath: arguments[2]),
          expected: arguments[3])
      default:
        fail("usage: rule | offline <dir> | stop <dir> | download <dir> | transcribe <dir> <audio> <words>")
      }
      print("ok \(arguments.first ?? "")")
    } catch {
      fail("unexpected error: \(error)")
    }
  }

  static func rule() {
    let gb: UInt64 = 1_073_741_824
    let cases: [(String, UInt64, ParakeetEngine.ComputePolicy)] = [
      ("iPhone14,5", 3_900_000_000, .neuralEngine),  // iPhone 13, A15, 4 GB reported as ~3.6 GiB
      ("iPhone13,2", 3_900_000_000, .cpuOnly),  // iPhone 12, A14, 4 GB
      ("iPhone12,1", 3_900_000_000, .cpuOnly),  // iPhone 11, A13, 4 GB
      ("iPad13,1", 3_900_000_000, .cpuOnly),  // iPad Air 4, A14, 4 GB
      ("iPhone11,8", 2_900_000_000, .unsupported),  // iPhone XR, 3 GB
      ("iPhone12,8", 2_900_000_000, .unsupported),  // iPhone SE 2, 3 GB
      ("iPad13,4", 8 * gb - 200_000_000, .neuralEngine),  // iPad Pro M1, 8 GB
      ("iPhone12,3", 6 * gb - 300_000_000, .neuralEngine),  // 6 GB on an older chip
      ("iPhone18,1", 12 * gb, .neuralEngine),
      ("Mac16,1", 16 * gb, .neuralEngine),
    ]
    for (machine, memory, expected) in cases {
      let policy = ParakeetEngine.computePolicy(machine: machine, memoryBytes: memory)
      check(policy == expected, "\(machine) with \(memory) bytes: expected \(expected), got \(policy)")
    }
  }

  /// Run with networking denied: nothing here may reach the network.
  static func offline(_ directory: URL) async throws {
    let empty = ParakeetEngine(policy: .neuralEngine, modelsDirectory: directory.appendingPathComponent("empty"))
    check(empty.snapshot.status == .notDownloaded, "empty cache should be not-downloaded")
    await expect(.notDownloaded) { try await empty.prepare() }
    await expect(.notDownloaded) { _ = try await empty.transcribe(directory) }

    // Files that exist but cannot load: only the load finds out, and the files are deleted.
    let damagedRoot = directory.appendingPathComponent("damaged")
    let damaged = ParakeetEngine(policy: .neuralEngine, modelsDirectory: damagedRoot)
    let repo = damaged.repoDirectory
    let fileManager = FileManager.default
    for bundle in ["Preprocessor", "Encoder", "Decoder", "JointDecisionv3"] {
      try fileManager.createDirectory(
        at: repo.appendingPathComponent("\(bundle).mlmodelc"), withIntermediateDirectories: true)
    }
    try Data("{\"0\":\"a\"}".utf8).write(to: repo.appendingPathComponent("parakeet_vocab.json"))
    fileManager.createFile(atPath: repo.appendingPathComponent(".mtalk-ready").path, contents: nil)
    let reopened = ParakeetEngine(policy: .neuralEngine, modelsDirectory: damagedRoot)
    check(reopened.snapshot.status == .ready, "a complete-looking cache should read as ready")
    await expect(.damaged) { try await reopened.prepare() }
    check(reopened.snapshot.status == .notDownloaded, "damaged files should leave not-downloaded")
    check(!fileManager.fileExists(atPath: repo.path), "damaged files should be deleted")

    // CoreML refusing a model it finds is not taken as corruption: the files and the marker stay,
    // the next dictation tries again, and Remove still deletes them.
    let unloadableRoot = directory.appendingPathComponent("unloadable")
    let unloadableRepo = ParakeetEngine(policy: .neuralEngine, modelsDirectory: unloadableRoot).repoDirectory
    for bundle in ["Preprocessor", "Encoder", "Decoder", "JointDecisionv3"] {
      try fileManager.createDirectory(
        at: unloadableRepo.appendingPathComponent("\(bundle).mlmodelc"), withIntermediateDirectories: true)
    }
    let vocabulary = Dictionary(uniqueKeysWithValues: (0..<8192).map { ("\($0)", "t\($0)") })
    try JSONSerialization.data(withJSONObject: vocabulary)
      .write(to: unloadableRepo.appendingPathComponent("parakeet_vocab.json"))
    let marker = unloadableRepo.appendingPathComponent(".mtalk-ready")
    fileManager.createFile(atPath: marker.path, contents: nil)
    let unloadable = ParakeetEngine(policy: .neuralEngine, modelsDirectory: unloadableRoot)
    check(unloadable.snapshot.status == .ready, "an unloadable cache should read as ready")
    await expect(.loadFailed) { try await unloadable.prepare() }
    await expect(.loadFailed) { _ = try await unloadable.transcribe(directory) }
    check(unloadable.snapshot.status == .ready, "a load failure should leave ready")
    check(fileManager.fileExists(atPath: marker.path), "a load failure should keep the files")
    await unloadable.remove()
    check(unloadable.snapshot.status == .notDownloaded, "remove should delete an unloadable cache")
    check(!fileManager.fileExists(atPath: unloadableRepo.path), "remove should delete the files")

    // A cache without its ready marker (killed while preparing) is incomplete, never used.
    try fileManager.createDirectory(at: repo, withIntermediateDirectories: true)
    let partial = ParakeetEngine(policy: .neuralEngine, modelsDirectory: damagedRoot)
    check(partial.snapshot.status == .incomplete, "an unmarked cache should be incomplete")
    await expect(.notDownloaded) { try await partial.prepare() }

    let unsupported = ParakeetEngine(policy: .unsupported, modelsDirectory: directory)
    check(unsupported.snapshot.status == .unsupported, "unsupported device status")
    await expect(.unsupportedDevice) { try await unsupported.download() }
  }

  /// The registry points at a local server that never answers, so the download stays in flight.
  static func stop(_ directory: URL) async throws {
    // Files an earlier attempt already fetched.
    func partial(_ name: String) throws -> URL {
      let root = directory.appendingPathComponent(name)
      let file = ParakeetEngine(policy: .neuralEngine, modelsDirectory: root).repoDirectory
        .appendingPathComponent("Encoder.mlmodelc/weight.bin.partial")
      try FileManager.default.createDirectory(
        at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: file.path, contents: Data(count: 1024))
      return root
    }
    let cancelled = ParakeetEngine(policy: .neuralEngine, modelsDirectory: try partial("cancel"))
    check(cancelled.snapshot.status == .incomplete, "partial files should read as incomplete")
    let first = Task { try await cancelled.download() }
    await waitFor(cancelled, .downloading)
    await cancelled.cancelDownload()
    await expect(.cancelled) { try await first.value }
    check(cancelled.snapshot.status == .notDownloaded, "cancel should leave not-downloaded")
    check(!FileManager.default.fileExists(atPath: cancelled.repoDirectory.path), "cancel should delete files")

    let interrupted = ParakeetEngine(policy: .neuralEngine, modelsDirectory: try partial("interrupt"))
    let second = Task { try await interrupted.download() }
    await waitFor(interrupted, .downloading)
    await interrupted.interruptDownload()
    await expect(.interrupted) { try await second.value }
    check(interrupted.snapshot.status == .incomplete, "interrupt should leave incomplete")
    let excluded = try interrupted.modelsDirectory.resourceValues(forKeys: [.isExcludedFromBackupKey])
    check(excluded.isExcludedFromBackup == true, "models should be excluded from backup")
    await interrupted.remove()
    check(interrupted.snapshot.status == .notDownloaded, "remove should leave not-downloaded")
  }

  static func download(_ directory: URL) async throws {
    let engine = ParakeetEngine(policy: .neuralEngine, modelsDirectory: directory)
    let start = Date()
    try await engine.download()
    check(engine.snapshot.status == .ready, "download should end ready")
    print("download+prepare took \(Int(Date().timeIntervalSince(start)))s")
  }

  static func transcribe(_ directory: URL, audio: URL, expected: String) async throws {
    let engine = ParakeetEngine(policy: .neuralEngine, modelsDirectory: directory)
    check(engine.snapshot.status == .ready, "model should be ready before transcribing")
    try await engine.prepare()
    let text = try await engine.transcribe(audio)
    print("transcript: \(text)")
    check(words(text) == words(expected), "transcript words differ from \"\(expected)\"")

    // Unloaded models load again on the next dictation (A22).
    await engine.unload()
    let again = try await engine.transcribe(audio)
    check(words(again) == words(expected), "transcript after unload differs")

    let short = FileManager.default.temporaryDirectory.appendingPathComponent("parakeet-short.wav")
    try writeSilence(to: short, seconds: 0.2)
    await expect(.noSpeech) { _ = try await engine.transcribe(short) }

    let cpu = ParakeetEngine(policy: .cpuOnly, modelsDirectory: directory)
    let cpuText = try await cpu.transcribe(audio)
    check(words(cpuText) == words(expected), "CPU-only transcript differs: \(cpuText)")
  }

  // MARK: Helpers

  static func words(_ text: String) -> [String] {
    text.lowercased().components(separatedBy: CharacterSet.letters.inverted).filter { !$0.isEmpty }
  }

  static func writeSilence(to url: URL, seconds: Double) throws {
    let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
    let frames = AVAudioFrameCount(16_000 * seconds)
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
    buffer.frameLength = frames
    let file = try AVAudioFile(forWriting: url, settings: format.settings)
    try file.write(from: buffer)
  }

  static func waitFor(_ engine: ParakeetEngine, _ status: ParakeetEngine.Status) async {
    for _ in 0..<500 where engine.snapshot.status != status {
      try? await Task.sleep(nanoseconds: 10_000_000)
    }
    check(engine.snapshot.status == status, "expected status \(status), got \(engine.snapshot.status)")
  }

  static func expect(_ failure: ParakeetEngine.Failure, _ operation: () async throws -> Void) async {
    do {
      try await operation()
      fail("expected \(failure), but it succeeded")
    } catch let error as ParakeetEngine.Failure {
      check(error == failure, "expected \(failure), got \(error)")
    } catch {
      fail("expected \(failure), got \(error)")
    }
  }

  static func check(_ condition: Bool, _ message: String) {
    if !condition { fail(message) }
  }

  static func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("FAIL: " + message + "\n").utf8))
    exit(1)
  }
}
