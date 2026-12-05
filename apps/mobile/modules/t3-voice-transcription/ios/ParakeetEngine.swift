// On-device Parakeet v3 through FluidAudio 0.15.8. Also built for macOS by parakeet-harness.
//
// FluidAudio's `AsrModels.load` and `AsrModels.download` are avoided on purpose: `load`
// downloads missing files and purges the cache when a load fails, and `download` compiles on
// the Neural Engine. Here the network is reached only inside `download()`, through
// `ModelHub.download`, and loading is `AsrModels.loadLocal`, which never downloads or deletes.
import CoreML
import FluidAudio
import Foundation

@available(iOS 17, macOS 14, *)
actor ParakeetEngine {
  enum Status: String, Sendable {
    case unsupported
    case notDownloaded = "not-downloaded"
    case incomplete
    case downloading
    case preparing
    case ready
  }

  enum ComputePolicy: String, Sendable {
    case neuralEngine = "neural-engine"
    case cpuOnly = "cpu"
    case unsupported
  }

  enum Failure: Error, Equatable {
    case unsupportedDevice
    case notDownloaded
    case damaged
    case loadFailed
    case insufficientStorage
    case downloadFailed
    case interrupted
    case cancelled
    case noSpeech
  }

  struct Snapshot: Sendable, Equatable {
    var status: Status
    var progress: Double?
  }

  static let approximateDownloadBytes: Int64 = 480_000_000
  /// FluidAudio rejects shorter audio with an English SDK error (0.3 s at 16 kHz).
  static let minimumSamples = 4_800
  private static let readyMarkerName = ".mtalk-ready"

  let policy: ComputePolicy
  let modelsDirectory: URL
  nonisolated var repoDirectory: URL {
    modelsDirectory.appendingPathComponent(Repo.parakeetV3.folderName, isDirectory: true)
  }

  private let published: Published
  private var downloadTask: Task<Void, Error>?
  private var stopReason: Failure?
  private var manager: AsrManager?
  private var locked = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  init(
    policy: ComputePolicy = ParakeetEngine.devicePolicy(),
    modelsDirectory: URL = AsrModels.defaultCacheDirectory(for: .v3).deletingLastPathComponent(),
    onChange: @escaping @Sendable (Snapshot) -> Void = { _ in }
  ) {
    ModelHub.offlineMode = true
    self.policy = policy
    self.modelsDirectory = modelsDirectory
    let repo = modelsDirectory.appendingPathComponent(Repo.parakeetV3.folderName, isDirectory: true)
    published = Published(
      Snapshot(status: Self.diskStatus(policy: policy, repoDirectory: repo)), onChange: onChange)
  }

  nonisolated var snapshot: Snapshot { published.value }

  // MARK: Download

  /// Downloads, then loads once ("preparing") before the model counts as ready.
  func download() async throws {
    if let downloadTask {
      // A second caller joins the running download and gets the same translated failure.
      do {
        return try await downloadTask.value
      } catch {
        throw stopReason ?? Self.downloadFailure(error)
      }
    }
    guard policy != .unsupported else { throw Failure.unsupportedDevice }
    if published.value.status == .ready { return }
    stopReason = nil
    let task = Task { try await self.performDownload() }
    downloadTask = task
    do {
      try await task.value
      downloadTask = nil
    } catch {
      downloadTask = nil
      let failure = stopReason ?? Self.downloadFailure(error)
      if failure == .cancelled || failure == .damaged { removeFiles() }
      publishDiskStatus()
      throw failure
    }
  }

  /// The user's Cancel: stops and deletes the partial files.
  func cancelDownload() async {
    await stopDownload(.cancelled)
  }

  /// The app left the foreground: stops, keeps the files so Resume continues from them.
  func interruptDownload() async {
    await stopDownload(.interrupted)
  }

  private func stopDownload(_ reason: Failure) async {
    guard let downloadTask else { return }
    stopReason = reason
    downloadTask.cancel()
    _ = try? await downloadTask.value
  }

  private func performDownload() async throws {
    publish(Snapshot(status: .downloading, progress: 0))
    let fileManager = FileManager.default
    try fileManager.createDirectory(at: modelsDirectory, withIntermediateDirectories: true)
    var models = modelsDirectory
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try models.setResourceValues(values)
    try requireStorage()

    ModelHub.offlineMode = false
    defer { ModelHub.offlineMode = true }
    try await ModelHub.download(
      .parakeetV3, to: modelsDirectory, variant: ParakeetEncoderPrecision.int8.rawValue
    ) { [published] progress in
      // FluidAudio weights a repo download as the first half of download-and-compile.
      published.progress(min(1, progress.fractionCompleted * 2))
    }
    let vocabulary = repoDirectory.appendingPathComponent(ModelNames.ASR.vocabularyFile)
    if !fileManager.fileExists(atPath: vocabulary.path) {
      let url = try ModelRegistry.resolveModel(
        Repo.parakeetV3.remotePath, ModelNames.ASR.vocabularyFile)
      let data = try await ModelHub.fetchFile(from: url, description: ModelNames.ASR.vocabularyFile)
      try data.write(to: vocabulary, options: .atomic)
    }
    ModelHub.offlineMode = true
    try Task.checkCancellation()

    publish(Snapshot(status: .preparing))
    try await withLock {
      do {
        try await self.loadIfNeeded()
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        throw Failure.damaged
      }
    }
    if Task.isCancelled {
      await unloadNow()
      throw CancellationError()
    }
    fileManager.createFile(atPath: repoDirectory.appendingPathComponent(Self.readyMarkerName).path, contents: nil)
    publish(Snapshot(status: .ready))
  }

  private func requireStorage() throws {
    let values = try modelsDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
    guard let available = values.volumeAvailableCapacityForImportantUsage else { return }
    let needed = Self.approximateDownloadBytes - Self.directorySize(repoDirectory) + 50_000_000
    if available < needed { throw Failure.insufficientStorage }
  }

  // MARK: Dictation

  /// Loads the model for a dictation that is about to record. Missing files fail here, before audio.
  func prepare() async throws {
    try requireReady()
    try await withLock { try await self.loadForDictation() }
  }

  func transcribe(_ file: URL) async throws -> String {
    try await withLock {
      try self.requireReady()
      try await self.loadForDictation()
      guard let manager = self.manager else { throw Failure.notDownloaded }
      let samples = try AudioConverter().resampleAudioFile(file)
      guard samples.count >= Self.minimumSamples else { throw Failure.noSpeech }
      var decoderState = try TdtDecoderState()
      let result: ASRResult
      do {
        result = try await manager.transcribe(samples, decoderState: &decoderState)
      } catch ASRError.invalidAudioData {
        throw Failure.noSpeech
      }
      return result.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
  }

  /// Frees memory once no transcription is running; the next dictation loads again.
  func unload() async {
    await withLock { await self.unloadNow() }
  }

  /// Stops a download, waits for a running transcription, then deletes the model.
  func remove() async {
    await stopDownload(.cancelled)
    await withLock {
      await self.unloadNow()
      self.removeFiles()
      self.publishDiskStatus()
    }
  }

  private func requireReady() throws {
    switch published.value.status {
    case .ready: return
    case .unsupported: throw Failure.unsupportedDevice
    default: throw Failure.notDownloaded
    }
  }

  /// Deletes the download only when a file is missing or the vocabulary is unusable. CoreML's
  /// load errors can't tell corrupt weights from memory pressure, so those keep the files and
  /// the next dictation loads again; Remove in Settings deletes a download that keeps failing.
  private func loadForDictation() async throws {
    do {
      try await loadIfNeeded()
    } catch AsrModelsError.modelNotFound, AsrModelsError.loadingFailed {
      await unloadNow()
      removeFiles()
      publishDiskStatus()
      throw Failure.damaged
    } catch {
      throw Failure.loadFailed
    }
  }

  private func loadIfNeeded() async throws {
    if manager != nil { return }
    let directory = repoDirectory
    let cpuOnly = policy == .cpuOnly
    // Compiling can take ~20 s on first load; keep it off the actor so state stays readable.
    let models = try await Task.detached(priority: .userInitiated) {
      var configuration: MLModelConfiguration?
      if cpuOnly {
        configuration = AsrModels.defaultConfiguration()
        configuration?.computeUnits = .cpuOnly
      }
      return try AsrModels.loadLocal(from: directory, version: .v3, configuration: configuration)
    }.value
    let manager = AsrManager(config: ASRConfig(parallelChunkConcurrency: 1))
    try await manager.loadModels(models)
    self.manager = manager
  }

  private func unloadNow() async {
    guard let manager else { return }
    self.manager = nil
    await manager.cleanup()
  }

  // MARK: Serialization

  /// One operation at a time: `cleanup()` during a transcription makes FluidAudio throw.
  private func withLock<T: Sendable>(_ operation: () async throws -> T) async rethrows -> T {
    while locked {
      await withCheckedContinuation { waiters.append($0) }
    }
    locked = true
    defer {
      locked = false
      if !waiters.isEmpty { waiters.removeFirst().resume() }
    }
    return try await operation()
  }

  // MARK: State

  private func publish(_ snapshot: Snapshot) {
    published.set(snapshot)
  }

  private func publishDiskStatus() {
    publish(Snapshot(status: Self.diskStatus(policy: policy, repoDirectory: repoDirectory)))
  }

  private func removeFiles() {
    try? FileManager.default.removeItem(at: repoDirectory)
  }

  static func diskStatus(policy: ComputePolicy, repoDirectory: URL) -> Status {
    if policy == .unsupported { return .unsupported }
    let fileManager = FileManager.default
    if fileManager.fileExists(atPath: repoDirectory.appendingPathComponent(readyMarkerName).path),
      AsrModels.modelsExist(at: repoDirectory, version: .v3)
    {
      return .ready
    }
    return fileManager.fileExists(atPath: repoDirectory.path) ? .incomplete : .notDownloaded
  }

  private static func directorySize(_ directory: URL) -> Int64 {
    guard
      let files = FileManager.default.enumerator(
        at: directory, includingPropertiesForKeys: [.fileSizeKey])
    else { return 0 }
    var total: Int64 = 0
    for case let file as URL in files {
      total += Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
    }
    return total
  }

  static func downloadFailure(_ error: Error) -> Failure {
    if let failure = error as? Failure { return failure }
    if error is CancellationError { return .cancelled }
    var current: Error? = error
    while let next = current {
      let nsError = next as NSError
      if (nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileWriteOutOfSpaceError)
        || (nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ENOSPC))
      {
        return .insufficientStorage
      }
      if case DownloadError.downloadFailed(_, let underlying) = next {
        current = underlying
      } else {
        current = nsError.userInfo[NSUnderlyingErrorKey] as? Error
      }
    }
    return .downloadFailed
  }

  // MARK: Device rule (D5)

  /// Neural Engine with 6 GB or more, or an A15 or newer chip with 4 GB; CPU on other 4 GB
  /// devices; not offered below 4 GB. Memory is the marketed size: iOS reports ~3.8 GB on 4 GB.
  static func computePolicy(machine: String, memoryBytes: UInt64) -> ComputePolicy {
    let gigabytes = Int((Double(memoryBytes) / 1_073_741_824).rounded(.up))
    if gigabytes < 4 { return .unsupported }
    if gigabytes >= 6 { return .neuralEngine }
    return isA15OrNewer(machine) ? .neuralEngine : .cpuOnly
  }

  /// `iPhone14,*` and `iPad14,*` are the first A15 generations; other machines are Apple silicon Macs.
  static func isA15OrNewer(_ machine: String) -> Bool {
    for family in ["iPhone", "iPad"] where machine.hasPrefix(family) {
      let major = machine.dropFirst(family.count).prefix { $0.isNumber }
      return (Int(major) ?? 0) >= 14
    }
    return true
  }

  static func devicePolicy() -> ComputePolicy {
    computePolicy(machine: machineIdentifier(), memoryBytes: ProcessInfo.processInfo.physicalMemory)
  }

  private static func machineIdentifier() -> String {
    if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] {
      return simulated
    }
    var system = utsname()
    uname(&system)
    return withUnsafeBytes(of: &system.machine) { bytes in
      String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
    }
  }
}

/// The latest snapshot, readable synchronously from any thread, with throttled progress.
@available(iOS 17, macOS 14, *)
private final class Published: @unchecked Sendable {
  private let lock = NSLock()
  private var current: ParakeetEngine.Snapshot
  private let onChange: @Sendable (ParakeetEngine.Snapshot) -> Void

  init(_ initial: ParakeetEngine.Snapshot, onChange: @escaping @Sendable (ParakeetEngine.Snapshot) -> Void) {
    current = initial
    self.onChange = onChange
  }

  var value: ParakeetEngine.Snapshot { lock.withLock { current } }

  func set(_ snapshot: ParakeetEngine.Snapshot) {
    let changed = lock.withLock {
      guard current != snapshot else { return false }
      current = snapshot
      return true
    }
    if changed { onChange(snapshot) }
  }

  func progress(_ fraction: Double) {
    let next: ParakeetEngine.Snapshot? = lock.withLock {
      guard current.status == .downloading else { return nil }
      let rounded = (fraction * 100).rounded(.down) / 100
      guard rounded > (current.progress ?? -1) else { return nil }
      current.progress = rounded
      return current
    }
    if let next { onChange(next) }
  }
}
