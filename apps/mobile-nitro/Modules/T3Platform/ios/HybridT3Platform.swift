internal import CoreMotion
internal import CoreText
internal import CryptoKit
internal import Foundation
internal import Network
internal import NitroModules
internal import os
internal import Security
internal import StoreKit
internal import UIKit
internal import UserNotifications

final class HybridT3Platform: HybridT3PlatformSpec {
  private static let launchLog = OSLog(subsystem: "com.t3tools.nitrotrial", category: .pointsOfInterest)

  func markStartupPhase(phase: String) throws {
    os_signpost(.event, log: Self.launchLog, name: "Startup phase", "%{public}@", phase)
  }

  func markLiveThreadShellSubmitted() throws {
    os_signpost(.event, log: Self.launchLog, name: "Live thread shell submitted")
  }

  func takePrefetchedGetSync(url: String) throws -> PrefetchedHttpResponse? {
    T3StartupPrefetch.shared.takeIfReady(url: url)
  }

  func takePrefetchedGet(url: String) throws -> any Promise<PrefetchedHttpResponse?> {
    return .async {
      await T3StartupPrefetch.shared.take(url: url)
    }
  }

  func getAppState() throws -> String { DeviceSignals.shared.appState }

  func getLastBackgroundDurationMs() throws -> Double? {
    DeviceSignals.shared.lastBackgroundDurationMs
  }

  func setAppStateListener(listener: (any Callback<(String), Void>)?) throws {
    DeviceSignals.shared.appStateListener = listener
  }

  func getNetworkPath() throws -> NetworkPath { DeviceSignals.shared.networkPath }

  func setNetworkPathListener(listener: (any Callback<(NetworkPath), Void>)?) throws {
    DeviceSignals.shared.networkPathListener = listener
  }

  private static let keychainService = "com.t3tools.nitrotrial.secure-store"

  func randomBytes(length: Double) throws -> ArrayBuffer {
    var bytes = Data(count: Int(length))
    let status = bytes.withUnsafeMutableBytes { pointer in
      SecRandomCopyBytes(kSecRandomDefault, Int(length), pointer.baseAddress!)
    }
    guard status == errSecSuccess else {
      throw RuntimeError("SecRandomCopyBytes failed with status \(status)")
    }
    return try ArrayBuffer.copy(data: bytes)
  }

  func digest(algorithm: String, data: ArrayBuffer) throws -> ArrayBuffer {
    let input = data.toData(copyIfNeeded: false)
    let output: Data
    switch algorithm {
    case "MD5": output = Data(Insecure.MD5.hash(data: input))
    case "SHA-1": output = Data(Insecure.SHA1.hash(data: input))
    case "SHA-256": output = Data(SHA256.hash(data: input))
    case "SHA-384": output = Data(SHA384.hash(data: input))
    case "SHA-512": output = Data(SHA512.hash(data: input))
    default: throw RuntimeError("Unsupported digest algorithm \(algorithm)")
    }
    return try ArrayBuffer.copy(data: output)
  }

  func getSecureItem(key: String) throws -> String? {
    let cached = T3StartupPrefetch.shared.cachedSecureItem(for: key)
    if cached.hit { return cached.value }
    var query = Self.query(key)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: AnyObject?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else {
      throw RuntimeError("Keychain read failed with status \(status)")
    }
    return String(decoding: data, as: UTF8.self)
  }

  func setSecureItem(key: String, value: String) throws {
    T3StartupPrefetch.shared.invalidateSecureItem(for: key)
    let data = Data(value.utf8)
    let update = [kSecValueData as String: data] as CFDictionary
    var status = SecItemUpdate(Self.query(key) as CFDictionary, update)
    if status == errSecItemNotFound {
      var insert = Self.query(key)
      insert[kSecValueData as String] = data
      insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      status = SecItemAdd(insert as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      throw RuntimeError("Keychain write failed with status \(status)")
    }
  }

  func removeSecureItem(key: String) throws {
    T3StartupPrefetch.shared.invalidateSecureItem(for: key)
    let status = SecItemDelete(Self.query(key) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw RuntimeError("Keychain delete failed with status \(status)")
    }
  }

  func generateDpopKey() throws -> ArrayBuffer {
    let key = P256.Signing.PrivateKey()
    return try ArrayBuffer.copy(data: key.rawRepresentation + key.publicKey.x963Representation)
  }

  func dpopKeyMatches(privateKey: ArrayBuffer, publicKey: ArrayBuffer) throws -> Bool {
    let key = try P256.Signing.PrivateKey(rawRepresentation: privateKey.toData(copyIfNeeded: true))
    return key.publicKey.x963Representation == publicKey.toData(copyIfNeeded: true)
  }

  func signDpop(privateKey: ArrayBuffer, signingInput: ArrayBuffer) throws -> ArrayBuffer {
    let key = try P256.Signing.PrivateKey(rawRepresentation: privateKey.toData(copyIfNeeded: true))
    let signature = try key.signature(for: signingInput.toData(copyIfNeeded: true))
    return try ArrayBuffer.copy(data: signature.rawRepresentation)
  }

  func readCacheFile(path: String) throws -> any Promise<String?> {
    return .async {
      let url = try Self.cacheURL(path)
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      let data = try Data(contentsOf: url)
      // LZFSE data starts with "bvx". A damaged compressed copy counts as missing; damaged plain
      // text is an error, because it can hold drafts.
      let packed = data.starts(with: "bvx".utf8)
      let unpacked = packed ? try? (data as NSData).decompressed(using: .lzfse) as Data : nil
      let text = String(bytes: unpacked ?? data, encoding: .utf8)
      if text == nil, !packed { throw RuntimeError("Invalid text in \(path)") }
      return text
    }
  }

  func readCacheFileSync(path: String) throws -> String? {
    try? String(contentsOf: try Self.cacheURL(path), encoding: .utf8)
  }

  func writeCacheFile(path: String, contents: String) throws -> any Promise<Void> {
    return .async { try Self.writeCacheData(path, Data(contents.utf8)) }
  }

  func writeCompressedCacheFile(path: String, contents: String) throws -> any Promise<Void> {
    return .async {
      try Self.writeCacheData(path, (Data(contents.utf8) as NSData).compressed(using: .lzfse) as Data)
    }
  }

  func writeCacheFileBytes(path: String, contents: ArrayBuffer) throws -> any Promise<Void> {
    let data = contents.toData(copyIfNeeded: true)
    return .async { try Self.writeCacheData(path, data) }
  }

  private static func writeCacheData(_ path: String, _ data: Data) throws {
    let url = try Self.cacheURL(path)
    try FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try data.write(to: url, options: .atomic)
  }

  func readDocumentFile(name: String) throws -> any Promise<String?> {
    return .async {
      let url = try Self.documentURL(name)
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      return try String(contentsOf: url, encoding: .utf8)
    }
  }

  func writeDocumentFile(name: String, contents: String) throws -> any Promise<Void> {
    return .async { try Data(contents.utf8).write(to: try Self.documentURL(name), options: .atomic) }
  }

  private static func documentURL(_ name: String) throws -> URL {
    guard !name.isEmpty, !name.contains("/"), name != ".", name != ".." else {
      throw RuntimeError("Invalid document name \(name)")
    }
    return try FileManager.default
      .url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      .appendingPathComponent(name)
  }

  func keepCacheFiles(paths: [String]) throws -> any Promise<Void> {
    return .async {
      var failure: (any Error)?
      for path in paths {
        // One file that cannot be copied does not hold up the rest.
        do { try Self.keepCacheFile(path) } catch { failure = error }
      }
      if let failure { throw failure }
    }
  }

  private static func keepCacheFile(_ path: String) throws {
    guard let kept = try keptURL(path) else { throw RuntimeError("Cannot keep \(path)") }
    let cached = try cachedURL(path)
    let files = FileManager.default
    keptFilesLock.lock()
    defer { keptFilesLock.unlock() }
    guard !files.fileExists(atPath: kept.path), files.fileExists(atPath: cached.path) else { return }
    try files.createDirectory(
      at: kept.deletingLastPathComponent(), withIntermediateDirectories: true)
    // Copied inside the cache, then renamed into place, so a kill during the copy leaves nothing in
    // Documents.
    let partial = cached.appendingPathExtension("partial")
    try? files.removeItem(at: partial)
    do {
      try files.copyItem(at: cached, to: partial)
      try files.moveItem(at: partial, to: kept)
    } catch {
      try? files.removeItem(at: partial)
      throw error
    }
  }

  func readCacheFileBytes(path: String) throws -> any Promise<ArrayBuffer> {
    return .async {
      try ArrayBuffer.copy(data: Data(contentsOf: try Self.cacheURL(path), options: .mappedIfSafe))
    }
  }

  func copyCacheFile(path: String, destination: String) throws -> any Promise<String> {
    return .async {
      let copy = try Self.cacheURL(destination)
      try FileManager.default.createDirectory(
        at: copy.deletingLastPathComponent(), withIntermediateDirectories: true)
      try FileManager.default.copyItem(at: Self.cacheURL(path), to: copy)
      return copy.absoluteString
    }
  }

  func uploadCacheFile(
    id: String, url: String, path: String, contentType: String,
    onProgress: any Callback<(Double), Void>
  ) throws -> any Promise<Double> {
    let file = try Self.cacheURL(path)
    guard let target = URL(string: url) else { throw RuntimeError("Invalid upload URL") }
    var request = URLRequest(url: target)
    request.httpMethod = "POST"
    request.setValue(contentType, forHTTPHeaderField: "Content-Type")
    // Streams the file from disk, so a large video never passes through JS.
    let task = Task { () throws -> Double in
      let (_, response) = try await URLSession.shared.upload(
        for: request, fromFile: file, delegate: UploadProgress(onProgress))
      return Double((response as? HTTPURLResponse)?.statusCode ?? 0)
    }
    Uploads.shared.set(id, task)
    return .async {
      defer { Uploads.shared.finish(id, task) }
      return try await task.value
    }
  }

  func cancelUpload(id: String) throws {
    Uploads.shared.cancel(id)
  }

  func cacheFilesSize(path: String) throws -> any Promise<Double> {
    return .async {
      let url = try Self.cacheURL(path)
      let keys: Set<URLResourceKey> = [.totalFileAllocatedSizeKey, .isRegularFileKey]
      guard let files = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.totalFileAllocatedSizeKey, .isRegularFileKey]) else {
        let values = try? url.resourceValues(forKeys: keys)
        return Double(values?.totalFileAllocatedSize ?? 0)
      }
      var total = 0
      for case let file as URL in files {
        let values = try? file.resourceValues(forKeys: keys)
        if values?.isRegularFile == true { total += values?.totalFileAllocatedSize ?? 0 }
      }
      return Double(total)
    }
  }

  func appVersion() throws -> String {
    let info = Bundle.main.infoDictionary
    let version = info?["CFBundleShortVersionString"] as? String ?? "0.0.0"
    guard let build = info?["CFBundleVersion"] as? String else { return version }
    return "\(version) (\(build))"
  }

  func removeCacheFiles(path: String) throws -> any Promise<Void> {
    return .async { try Self.removeCachedAndKept(path) }
  }

  private static func removeCachedAndKept(_ path: String) throws {
    let urls = [try cachedURL(path), try keptURL(path)].compactMap { $0 }
    keptFilesLock.lock()
    defer { keptFilesLock.unlock() }
    for url in urls where FileManager.default.fileExists(atPath: url.path) {
      try FileManager.default.removeItem(at: url)
    }
  }

  func openURL(url: String) throws -> any Promise<Bool> {
    return .async { @MainActor in
      guard let target = URL(string: url), UIApplication.shared.canOpenURL(target) else { return false }
      return await UIApplication.shared.open(target)
    }
  }

  func openAppSettings() throws {
    DispatchQueue.main.async {
      guard let target = URL(string: UIApplication.openSettingsURLString) else { return }
      UIApplication.shared.open(target)
    }
  }

  func requestReview() throws -> any Promise<Void> {
    return .async { @MainActor in
      // TestFlight shows the sheet but cannot submit a rating from it.
      guard Bundle.main.appStoreReceiptURL?.lastPathComponent != "sandboxReceipt",
        let scene = UIApplication.shared.connectedScenes
          .compactMap({ $0 as? UIWindowScene })
          .first(where: { $0.activationState == .foregroundActive })
      else { return }
      AppStore.requestReview(in: scene)
    }
  }

  func readPlayStoreUpdate() throws -> any Promise<Double?> {
    return .async { nil }
  }

  func numericDatePattern() throws -> any Promise<String?> {
    return .async {
      // Locale.current carries a Date Format picked in Settings, but its language is the app
      // bundle's (en_PL on a Polish phone), so an untouched setting is read in the phone's own first
      // language instead.
      guard Calendar.current.identifier == .gregorian else { return nil }
      func shortPattern(_ locale: Locale) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = locale
        formatter.dateStyle = .short
        return formatter.dateFormat
      }
      let current = shortPattern(Locale.current)
      let picked = UserDefaults.standard.dictionary(forKey: "AppleICUDateFormatStrings")?["1"] != nil
      if picked || current != shortPattern(Locale(identifier: Locale.current.identifier)) {
        return current
      }
      guard let language = Locale.preferredLanguages.first else { return current }
      return shortPattern(Locale(identifier: language))
    }
  }

  func pastedText() throws -> any Promise<String?> {
    return .async { @MainActor in UIPasteboard.general.string }
  }

  func copyText(text: String) throws {
    DispatchQueue.main.async {
      UIPasteboard.general.string = text
      UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }
  }

  func getAppBuild() throws -> AppBuild {
    let info = Bundle.main.infoDictionary ?? [:]
    #if DEBUG
    let apsEnvironment = "sandbox"
    #else
    let apsEnvironment = "production"
    #endif
    return MainActor.assumeIsolated {
      AppBuild(
        bundleId: Bundle.main.bundleIdentifier ?? "",
        version: info["CFBundleShortVersionString"] as? String ?? "",
        systemVersion: UIDevice.current.systemVersion,
        deviceName: UIDevice.current.name,
        apsEnvironment: apsEnvironment)
    }
  }

  func setOpenURLListener(listener: (any Callback<(String), Void>)?) throws {
    T3AppEvents.shared.setOpenURLListener(listener)
  }

  func getNotificationPermission() throws -> any Promise<String> {
    return .async {
      Self.describe(await UNUserNotificationCenter.current().notificationSettings().authorizationStatus)
    }
  }

  func requestNotificationPermission() throws -> any Promise<String> {
    return .async {
      let center = UNUserNotificationCenter.current()
      if await center.notificationSettings().authorizationStatus == .notDetermined {
        _ = try? await center.requestAuthorization(options: [.alert, .badge, .sound])
      }
      return Self.describe(await center.notificationSettings().authorizationStatus)
    }
  }

  func registerForPushNotifications() throws -> any Promise<String> {
    return .async { try await T3AppEvents.shared.registerForPushNotifications() }
  }

  func setNotificationResponseListener(listener: (any Callback<(String), Void>)?) throws {
    T3AppEvents.shared.setNotificationResponseListener(listener)
  }

  func setForegroundSuppressedDeepLink(deepLink: String?) throws {
    T3AppEvents.shared.setForegroundSuppressedDeepLink(deepLink)
  }

  func setAccelerometerListener(
    listener: (any Callback<(Double, Double, Double, Double), Void>)?
  ) throws {
    AccelerometerSignal.shared.setListener(listener)
  }

  func isSystemColorsAvailable() throws -> Bool { false }

  func getSystemColorPalettesJson() throws -> String { "" }

  func deviceManufacturer() throws -> String { "Apple" }

  private static let registeredFontAssetsLock = NSLock()
  private static var registeredFontAssets = Set<String>()

  func registerFontAsset(assetName: String) throws -> Bool {
    guard !assetName.isEmpty else { return false }
    let alreadyRegistered = Self.registeredFontAssetsLock.withLock {
      Self.registeredFontAssets.contains(assetName)
    }
    if alreadyRegistered { return true }
    guard let asset = NSDataAsset(name: assetName),
      let provider = CGDataProvider(data: asset.data as CFData),
      let font = CGFont(provider)
    else { return false }
    var error: Unmanaged<CFError>?
    let registered = CTFontManagerRegisterGraphicsFont(font, &error)
    if registered {
      Self.registeredFontAssetsLock.withLock { _ = Self.registeredFontAssets.insert(assetName) }
      return true
    }
    // Already registered under the same PostScript name is still usable.
    if let cfError = error?.takeRetainedValue(),
      CFErrorGetCode(cfError) == CTFontManagerError.alreadyRegistered.rawValue
    {
      Self.registeredFontAssetsLock.withLock { _ = Self.registeredFontAssets.insert(assetName) }
      return true
    }
    return false
  }

  func setWidgetSnapshot(kind: String, json: String, expiryTimestampsMs: [Double]) throws {
    T3AppGroupStore.setWidgetSnapshot(
      kind: kind, json: json, expiryTimestampsMs: expiryTimestampsMs)
  }

  func hasInstalledWidget(kind: String) throws -> any Promise<Bool> {
    return .async { await T3AppGroupStore.hasInstalledWidget(kind: kind) }
  }

  func areLiveActivitiesEnabled() throws -> Bool {
    T3LiveActivityManager.shared.areLiveActivitiesEnabled()
  }

  func startAgentLiveActivity(propsJson: String, staleDateMs: Double) throws
    -> any Promise<String?>
  {
    return .async {
      await T3LiveActivityManager.shared.start(propsJson: propsJson, staleDateMs: staleDateMs)
    }
  }

  func updateAgentLiveActivity(activityId: String, propsJson: String, staleDateMs: Double) throws
    -> any Promise<Void>
  {
    return .async {
      await T3LiveActivityManager.shared.update(
        activityId: activityId, propsJson: propsJson, staleDateMs: staleDateMs)
    }
  }

  func endAllAgentLiveActivities() throws -> any Promise<Void> {
    return .async {
      await T3LiveActivityManager.shared.endAll()
    }
  }

  func dismissEndedAgentLiveActivities() throws {
    T3LiveActivityManager.shared.dismissEnded()
  }

  func getActiveAgentLiveActivityIds() throws -> [String] {
    T3LiveActivityManager.shared.activeIds()
  }

  func getAgentLiveActivityPushToken(activityId: String) throws -> String? {
    T3LiveActivityManager.shared.pushToken(for: activityId)
  }

  func setLiveActivityPushTokenListener(
    listener: (any Callback<(String, String), Void>)?
  ) throws {
    T3LiveActivityManager.shared.setPushTokenListener(listener)
  }

  func configureAndroidAgentNotifications(
    deviceId: String, userId: String, scheme: String, ongoingEnabled: Bool
  ) throws {}

  func clearAndroidAgentNotifications() throws {}

  func openAndroidLiveUpdateSettings() throws -> Bool { false }

  func getIncomingSharePayloads() throws -> [IncomingSharePayload] {
    T3AppGroupStore.getIncomingSharePayloads()
  }

  func clearIncomingSharePayloads() throws {
    T3AppGroupStore.clearIncomingSharePayloads()
  }

  func setIncomingShareListener(listener: (any Callback<(), Void>)?) throws {
    T3AppEvents.shared.setIncomingShareListener(listener)
  }

  func removeFileAtUri(uri: String) throws -> any Promise<Void> {
    return .async {
      await T3AppGroupStore.removeFileAtUri(uri)
    }
  }

  func setAppShortcuts(items: [AppShortcutItem]) throws {
    T3AppShortcutsManager.setShortcuts(items)
  }

  func setAppShortcutListener(listener: (any Callback<(String), Void>)?) throws {
    T3AppEvents.shared.setAppShortcutListener(listener)
  }

  func setIntentCatalog(json: String) throws {
    T3AppEvents.shared.setIntentCatalog(json)
  }

  func setIntentListener(listener: (any Callback<(String), Void>)?) throws {
    T3AppEvents.shared.setIntentListener(listener)
  }

  func resolveIntent(id: String, replyJson: String) throws {
    T3AppEvents.shared.resolveIntent(id, replyJson)
  }

  func readHomeWidgetEdits() throws -> String {
    T3AppGroupStore.readHomeWidgetEdits()
  }

  func removeHomeWidgetEdits(keys: [String], revs: [Double]) throws {
    T3AppGroupStore.removeHomeWidgetEdits(keys, revs: revs)
  }

  func requestPinHomeWidget(key: String) throws -> Bool { false }

  private static func describe(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .authorized, .provisional, .ephemeral: return "granted"
    case .denied: return "denied"
    default: return "undetermined"
    }
  }

  /// Holds a removal until a running copy is done, so the copy cannot outlive the removed file.
  private static let keptFilesLock = NSLock()

  /// Where `keepCacheFiles` puts the attachment at `path`; nil for every other cache path.
  /// T3UIKit's CacheFilePreview resolves the same two locations.
  private static func keptURL(_ path: String) throws -> URL? {
    let components = path.split(separator: "/")
    guard components.count == 2, components[0] == "composer-attachments" else { return nil }
    return try documentURL(String(components[0])).appendingPathComponent(String(components[1]))
  }

  /// The kept copy of an attachment, or the cache file.
  private static func cacheURL(_ path: String) throws -> URL {
    let cached = try cachedURL(path)
    guard let kept = try keptURL(path), FileManager.default.fileExists(atPath: kept.path) else {
      return cached
    }
    return kept
  }

  /// Caches/t3code/<path>. The system may purge it, which only costs a refetch.
  private static func cachedURL(_ path: String) throws -> URL {
    let components = path.split(separator: "/")
    guard !components.isEmpty, !components.contains(where: { $0 == ".." || $0 == "." }) else {
      throw RuntimeError("Invalid cache path \(path)")
    }
    let base = try FileManager.default
      .url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      .appendingPathComponent("t3code", isDirectory: true)
    return components.reduce(base) { $0.appendingPathComponent(String($1)) }
  }

  private static func query(_ key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: key,
    ]
  }
}

/// Running uploads by caller id, so JS can abort one.
private final class Uploads: @unchecked Sendable {
  static let shared = Uploads()
  private let lock = NSLock()
  private var tasks: [String: Task<Double, Error>] = [:]

  func set(_ id: String, _ task: Task<Double, Error>) {
    lock.withLock { tasks[id] = task }
  }

  func finish(_ id: String, _ task: Task<Double, Error>) {
    lock.withLock { if tasks[id] == task { tasks[id] = nil } }
  }

  func cancel(_ id: String) {
    lock.withLock { tasks.removeValue(forKey: id) }?.cancel()
  }
}

private final class UploadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private let onProgress: any Callback<(Double), Void>

  init(_ onProgress: any Callback<(Double), Void>) { self.onProgress = onProgress }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64, totalBytesExpectedToSend: Int64
  ) {
    guard totalBytesExpectedToSend > 0 else { return }
    onProgress.callAndForget(Double(totalBytesSent) / Double(totalBytesExpectedToSend))
  }
}

/// App lifecycle and network path, observed once for the process; HybridT3Platform instances read it.
private final class DeviceSignals: @unchecked Sendable {
  static let shared = DeviceSignals()

  private let lock = NSLock()
  private var state = "active"
  private var backgroundedAtMs: Double?
  private var completedBackgroundDurationMs: Double?
  private var path = NetworkPath(status: "unknown", kind: "none")
  private var onAppState: (any Callback<(String), Void>)?
  private var onNetworkPath: (any Callback<(NetworkPath), Void>)?
  private let monitor = NWPathMonitor()

  private init() {
    if Thread.isMainThread {
      let initial = MainActor.assumeIsolated { Self.describe(UIApplication.shared.applicationState) }
      self.state = initial
      if initial == "background" {
        self.backgroundedAtMs = Date().timeIntervalSince1970 * 1_000
      }
    } else {
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          self.update(state: Self.describe(UIApplication.shared.applicationState))
        }
      }
    }
    let center = NotificationCenter.default
    let notifications: [(Notification.Name, String)] = [
      (UIApplication.didBecomeActiveNotification, "active"),
      (UIApplication.willResignActiveNotification, "inactive"),
      (UIApplication.didEnterBackgroundNotification, "background"),
      (UIScene.didActivateNotification, "active"),
      (UIScene.willDeactivateNotification, "inactive"),
      (UIScene.didEnterBackgroundNotification, "background"),
    ]
    for (name, value) in notifications {
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        self?.update(state: value)
      }
    }
    monitor.pathUpdateHandler = { [weak self] update in
      self?.update(path: Self.describe(update))
    }
    monitor.start(queue: DispatchQueue(label: "t3.platform.network-path"))
  }

  var appState: String { lock.withLock { state } }
  var lastBackgroundDurationMs: Double? { lock.withLock { completedBackgroundDurationMs } }
  var networkPath: NetworkPath { lock.withLock { path } }

  var appStateListener: (any Callback<(String), Void>)? {
    get { lock.withLock { onAppState } }
    set { lock.withLock { onAppState = newValue } }
  }

  var networkPathListener: (any Callback<(NetworkPath), Void>)? {
    get { lock.withLock { onNetworkPath } }
    set { lock.withLock { onNetworkPath = newValue } }
  }

  private func update(state next: String) {
    let nowMs = Date().timeIntervalSince1970 * 1_000
    let listener: (any Callback<(String), Void>)? = lock.withLock {
      guard state != next else { return nil }
      state = next
      if next == "background" {
        backgroundedAtMs = nowMs
        completedBackgroundDurationMs = nil
      } else if next == "active" {
        if let started = backgroundedAtMs {
          completedBackgroundDurationMs = max(0, nowMs - started)
          backgroundedAtMs = nil
        } else {
          completedBackgroundDurationMs = nil
        }
      }
      return onAppState
    }
    listener?.callAndForget(next)
  }

  private func update(path next: NetworkPath) {
    let listener: (any Callback<(NetworkPath), Void>)? = lock.withLock {
      guard path.status != next.status || path.kind != next.kind else { return nil }
      path = next
      return onNetworkPath
    }
    listener?.callAndForget(next)
  }

  private static func describe(_ state: UIApplication.State) -> String {
    switch state {
    case .active: return "active"
    case .background: return "background"
    default: return "inactive"
    }
  }

  private static func describe(_ path: NWPath) -> NetworkPath {
    guard path.status == .satisfied else { return NetworkPath(status: "offline", kind: "none") }
    let kind =
      path.usesInterfaceType(.wifi)
      ? "wifi"
      : path.usesInterfaceType(.cellular)
        ? "cellular" : path.usesInterfaceType(.wiredEthernet) ? "wired" : "other"
    return NetworkPath(status: "online", kind: kind)
  }
}

/// Lazy CoreMotion accelerometer stream: allocated and running only while a listener is attached.
private final class AccelerometerSignal: @unchecked Sendable {
  static let shared = AccelerometerSignal()
  private let lock = NSLock()
  private var manager: CMMotionManager?
  private var queue: OperationQueue?
  private var listener: (any Callback<(Double, Double, Double, Double), Void>)?

  func setListener(_ next: (any Callback<(Double, Double, Double, Double), Void>)?) {
    lock.lock()
    defer { lock.unlock() }
    listener = next
    guard let next else {
      manager?.stopAccelerometerUpdates()
      manager = nil
      queue = nil
      return
    }
    let motion = manager ?? CMMotionManager()
    guard motion.isAccelerometerAvailable else { return }
    manager = motion
    motion.accelerometerUpdateInterval = 0.05
    let opQueue = queue ?? {
      let q = OperationQueue()
      q.name = "t3.platform.accelerometer"
      q.maxConcurrentOperationCount = 1
      return q
    }()
    queue = opQueue
    motion.stopAccelerometerUpdates()
    motion.startAccelerometerUpdates(to: opQueue) { data, _ in
      guard let data else { return }
      next.callAndForget(
        data.acceleration.x, data.acceleration.y, data.acceleration.z, data.timestamp * 1_000)
    }
  }
}
