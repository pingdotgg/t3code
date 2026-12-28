import Foundation
import Intents
import UIKit
import UniformTypeIdentifiers

private struct SharePayloadRecord: Codable, Sendable {
  let shareType: String
  let value: String
  let mimeType: String
  let originalName: String
  let sizeBytes: Double
}

private struct ShareTargetCatalog: Codable, Sendable {
  struct ThreadEntry: Codable, Sendable {
    let environmentId: String
    let threadId: String
    let title: String
    let projectTitle: String?
    let environmentLabel: String
  }

  struct ProjectEntry: Codable, Sendable {
    let environmentId: String
    let projectId: String
    let title: String
    let environmentLabel: String
  }

  var threads: [ThreadEntry] = []
  var projects: [ProjectEntry] = []
}

private enum ShareTargetKind: Sendable {
  case newChat
  case thread
  case project
}

private struct ShareTargetRow: Sendable {
  let targetId: String?
  let kind: ShareTargetKind
  let title: String
  let subtitle: String
  let seed: String
}

private enum ShareTargetIDCodec {
  // RFC 3986 unreserved characters so splitting canonical `t3:<kind>:<env>:<id>` on `:` is unambiguous
  // and matches JS `decodeURIComponent`.
  private static let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.~"))

  private static func encode(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
  }

  static func thread(environmentId: String, threadId: String) -> String {
    "t3:thread:\(encode(environmentId)):\(encode(threadId))"
  }

  static func project(environmentId: String, projectId: String) -> String {
    "t3:project:\(encode(environmentId)):\(encode(projectId))"
  }
}

final class ShareViewController: UIViewController {
  nonisolated private static let appGroupId = "group.com.t3tools.nitrotrial"
  private static let payloadsKey = "t3.incomingShare.payloads"
  private static let targetIdKey = "t3.incomingShare.targetId"
  private static let intentCatalogKey = "t3.intents.catalog"

  private var started = false
  private var finished = false
  private var activeBatchId: String?
  private var extractionTask: Task<[SharePayloadRecord], Never>?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !started else { return }
    started = true

    let inputItems = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
    let batchId = UUID().uuidString.lowercased()
    activeBatchId = batchId

    // 1-tap direct share when the user tapped a T3 Siri Suggestion bubble in the iOS share sheet.
    if let targetId = resolveIntentTargetId() {
      Task { @MainActor in
        let payloads = await Self.extractPayloads(from: inputItems, batchId: batchId)
        self.completeHandoff(payloads: payloads, targetId: targetId)
      }
      return
    }

    // 2-tap fallback picker when the user tapped the generic T3 Code icon and a catalog is cached.
    let catalog = Self.loadCatalog()
    if !catalog.threads.isEmpty || !catalog.projects.isEmpty {
      extractionTask = Task {
        await Self.extractPayloads(from: inputItems, batchId: batchId)
      }
      presentTargetPicker(catalog: catalog)
      return
    }

    // Empty catalog or Personal Team build without App Group: keep today's silent pass-through.
    Task { @MainActor in
      let payloads = await Self.extractPayloads(from: inputItems, batchId: batchId)
      self.completeHandoff(payloads: payloads, targetId: nil)
    }
  }

  private func resolveIntentTargetId() -> String? {
    guard let sendIntent = extensionContext?.intent as? INSendMessageIntent else { return nil }
    let raw = sendIntent.conversationIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines)
    return (raw?.isEmpty == false) ? raw : nil
  }

  @MainActor
  private func presentTargetPicker(catalog: ShareTargetCatalog) {
    let picker = ShareTargetPickerViewController(
      catalog: catalog,
      onSelect: { [weak self] targetId in
        self?.handlePickerSelection(targetId: targetId)
      },
      onCancel: { [weak self] in
        self?.handlePickerCancel()
      }
    )
    let nav = UINavigationController(rootViewController: picker)
    addChild(nav)
    nav.view.frame = view.bounds
    nav.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(nav.view)
    nav.didMove(toParent: self)
  }

  @MainActor
  private func handlePickerSelection(targetId: String?) {
    guard !finished else { return }
    let task = extractionTask
    Task { @MainActor in
      let payloads = await (task?.value ?? [])
      self.completeHandoff(payloads: payloads, targetId: targetId)
    }
  }

  @MainActor
  private func handlePickerCancel() {
    guard !finished else { return }
    finished = true
    extractionTask?.cancel()
    if let batchId = activeBatchId {
      Self.removeBatchDirectory(batchId: batchId)
    }
    extensionContext?.cancelRequest(
      withError: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
    )
  }

  @MainActor
  private func completeHandoff(payloads: [SharePayloadRecord], targetId: String?) {
    guard !finished else { return }
    finished = true

    if !payloads.isEmpty,
      let defaults = UserDefaults(suiteName: Self.appGroupId),
      let encoded = try? JSONEncoder().encode(payloads),
      let json = String(data: encoded, encoding: .utf8)
    {
      if let cleanTarget = targetId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !cleanTarget.isEmpty
      {
        defaults.set(cleanTarget, forKey: Self.targetIdKey)
      } else {
        defaults.removeObject(forKey: Self.targetIdKey)
      }
      defaults.set(json, forKey: Self.payloadsKey)
      defaults.synchronize()
      openHostApp()
    } else if let batchId = activeBatchId {
      Self.removeBatchDirectory(batchId: batchId)
    }

    extensionContext?.completeRequest(returningItems: nil)
  }

  @MainActor
  private func openHostApp() {
    let rawScheme = (Bundle.main.object(forInfoDictionaryKey: "APP_URL_SCHEME") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let scheme = (rawScheme?.isEmpty == false) ? rawScheme! : "t3nitro"
    guard let url = URL(string: "\(scheme)://incoming-share") else { return }

    // Extension-safe host app launch via responder chain selector lookup (APPLICATION_EXTENSION_API_ONLY = YES).
    let openSelector = NSSelectorFromString("openURL:options:completionHandler:")
    let legacySelector = NSSelectorFromString("openURL:")
    var responder: UIResponder? = self
    while let current = responder {
      if current.responds(to: openSelector),
        let method = class_getMethodImplementation(type(of: current), openSelector)
      {
        typealias OpenFn = @convention(c) (AnyObject, Selector, NSURL, NSDictionary, AnyObject?) -> Void
        let fn = unsafeBitCast(method, to: OpenFn.self)
        fn(current, openSelector, url as NSURL, NSDictionary(), nil)
        return
      } else if current.responds(to: legacySelector) {
        _ = current.perform(legacySelector, with: url)
        return
      }
      responder = current.next
    }
    extensionContext?.open(url, completionHandler: nil)
  }

  private static func loadCatalog() -> ShareTargetCatalog {
    guard
      let raw = UserDefaults(suiteName: appGroupId)?.string(forKey: intentCatalogKey),
      let data = raw.data(using: .utf8),
      let catalog = try? JSONDecoder().decode(ShareTargetCatalog.self, from: data)
    else { return ShareTargetCatalog() }
    return catalog
  }

  private static func extractPayloads(
    from inputItems: [NSExtensionItem],
    batchId: String
  ) async -> [SharePayloadRecord] {
    var payloads: [SharePayloadRecord] = []
    for item in inputItems {
      if Task.isCancelled { return [] }
      let providers = item.attachments ?? []
      if providers.isEmpty,
        let text = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines),
        !text.isEmpty
      {
        payloads.append(
          SharePayloadRecord(
            shareType: "text",
            value: text,
            mimeType: "text/plain",
            originalName: "",
            sizeBytes: -1
          )
        )
        continue
      }
      for (index, provider) in providers.enumerated() {
        if Task.isCancelled { return [] }
        if let record = await Self.extractPayload(from: provider, batchId: batchId, index: index) {
          payloads.append(record)
        }
      }
    }
    return payloads
  }

  private static func extractPayload(
    from provider: NSItemProvider,
    batchId: String,
    index: Int
  ) async -> SharePayloadRecord? {
    // 1. Images
    if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
      let typeId = firstConformingType(in: provider, to: .image) ?? UTType.image.identifier
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: typeId,
        shareType: "image",
        batchId: batchId,
        index: index
      )
    }

    // 2. Movies / Videos
    if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
      let typeId = firstConformingType(in: provider, to: .movie) ?? UTType.movie.identifier
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: typeId,
        shareType: "video",
        batchId: batchId,
        index: index
      )
    }

    // 3. Audio
    if provider.hasItemConformingToTypeIdentifier(UTType.audio.identifier) {
      let typeId = firstConformingType(in: provider, to: .audio) ?? UTType.audio.identifier
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: typeId,
        shareType: "audio",
        batchId: batchId,
        index: index
      )
    }

    // 4. File URLs (PDFs, documents, archives, etc.)
    if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: UTType.fileURL.identifier,
        shareType: "file",
        batchId: batchId,
        index: index
      )
    }

    // 5. Web URLs
    if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
      if let url = await loadURL(from: provider, typeIdentifier: UTType.url.identifier) {
        if url.isFileURL {
          return copyExistingFile(
            url: url,
            shareType: shareTypeFor(url: url),
            batchId: batchId,
            index: index,
            suggestedName: provider.suggestedName
          )
        }
        return SharePayloadRecord(
          shareType: "url",
          value: url.absoluteString,
          mimeType: "text/uri-list",
          originalName: "",
          sizeBytes: -1
        )
      }
    }

    // 6. Plain text
    if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
      if let text = await loadText(from: provider) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
          return SharePayloadRecord(
            shareType: "text",
            value: trimmed,
            mimeType: "text/plain",
            originalName: "",
            sizeBytes: -1
          )
        }
      }
    }

    // 7. Generic data/item fallback
    if let fallbackType = provider.registeredTypeIdentifiers.first {
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: fallbackType,
        shareType: "file",
        batchId: batchId,
        index: index
      )
    }

    return nil
  }

  private static func firstConformingType(in provider: NSItemProvider, to target: UTType) -> String? {
    provider.registeredTypeIdentifiers.first { id in
      guard let ut = UTType(id) else { return false }
      return ut.conforms(to: target)
    }
  }

  nonisolated private static func shareTypeFor(url: URL) -> String {
    guard let ut = UTType(filenameExtension: url.pathExtension) else { return "file" }
    if ut.conforms(to: .image) { return "image" }
    if ut.conforms(to: .movie) { return "video" }
    if ut.conforms(to: .audio) { return "audio" }
    return "file"
  }

  private static func loadURL(from provider: NSItemProvider, typeIdentifier: String) async -> URL? {
    nonisolated(unsafe) let itemProvider = provider
    return await withCheckedContinuation { continuation in
      itemProvider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
        if let url = item as? URL {
          continuation.resume(returning: url)
        } else if let str = item as? String, let url = URL(string: str) {
          continuation.resume(returning: url)
        } else if let data = item as? Data, let str = String(data: data, encoding: .utf8), let url = URL(string: str) {
          continuation.resume(returning: url)
        } else {
          continuation.resume(returning: nil)
        }
      }
    }
  }

  private static func loadText(from provider: NSItemProvider) async -> String? {
    nonisolated(unsafe) let itemProvider = provider
    return await withCheckedContinuation { continuation in
      itemProvider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
        if let str = item as? String {
          continuation.resume(returning: str)
        } else if let data = item as? Data, let str = String(data: data, encoding: .utf8) {
          continuation.resume(returning: str)
        } else if let url = item as? URL, url.isFileURL, let str = try? String(contentsOf: url, encoding: .utf8) {
          continuation.resume(returning: str)
        } else {
          continuation.resume(returning: nil)
        }
      }
    }
  }

  private static func copyFilePayload(
    provider: NSItemProvider,
    typeIdentifier: String,
    shareType: String,
    batchId: String,
    index: Int
  ) async -> SharePayloadRecord? {
    let suggestedName = provider.suggestedName
    nonisolated(unsafe) let itemProvider = provider
    return await withCheckedContinuation { continuation in
      itemProvider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, _ in
        if let url {
          let record = Self.copyExistingFile(
            url: url,
            shareType: shareType,
            batchId: batchId,
            index: index,
            suggestedName: suggestedName
          )
          continuation.resume(returning: record)
          return
        }
        // Fallback for in-memory UIImage or Data shares
        itemProvider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
          if let image = item as? UIImage, let png = image.pngData() {
            let record = Self.writeData(
              data: png,
              shareType: "image",
              mimeType: "image/png",
              fileName: suggestedName.map { $0.hasSuffix(".png") ? $0 : "\($0).png" } ?? "shared-image-\(index + 1).png",
              batchId: batchId,
              index: index
            )
            continuation.resume(returning: record)
          } else if let data = item as? Data {
            let ut = UTType(typeIdentifier)
            let ext = ut?.preferredFilenameExtension ?? (shareType == "image" ? "png" : "bin")
            let mime = ut?.preferredMIMEType ?? (shareType == "image" ? "image/png" : "application/octet-stream")
            let name = suggestedName.map { $0.hasSuffix(".\(ext)") ? $0 : "\($0).\(ext)" } ?? "shared-\(shareType)-\(index + 1).\(ext)"
            let record = Self.writeData(
              data: data,
              shareType: shareType,
              mimeType: mime,
              fileName: name,
              batchId: batchId,
              index: index
            )
            continuation.resume(returning: record)
          } else if let fileURL = item as? URL, fileURL.isFileURL {
            let record = Self.copyExistingFile(
              url: fileURL,
              shareType: shareType,
              batchId: batchId,
              index: index,
              suggestedName: suggestedName
            )
            continuation.resume(returning: record)
          } else {
            continuation.resume(returning: nil)
          }
        }
      }
    }
  }

  nonisolated private static func shareBatchDirectory(batchId: String) -> URL? {
    guard let container = FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: appGroupId
    ) else { return nil }
    let root = container.appendingPathComponent("incoming-share", isDirectory: true)
    pruneStaleBatches(in: root)
    let dir = root.appendingPathComponent(batchId, isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  nonisolated private static func removeBatchDirectory(batchId: String) {
    guard let container = FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: appGroupId
    ) else { return }
    let dir = container
      .appendingPathComponent("incoming-share", isDirectory: true)
      .appendingPathComponent(batchId, isDirectory: true)
    try? FileManager.default.removeItem(at: dir)
  }

  nonisolated private static func pruneStaleBatches(in root: URL) {
    let cutoff = Date().addingTimeInterval(-24 * 60 * 60)
    guard
      let entries = try? FileManager.default.contentsOfDirectory(
        at: root,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: .skipsHiddenFiles
      )
    else { return }
    for entry in entries {
      let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantFuture
      if modified < cutoff {
        try? FileManager.default.removeItem(at: entry)
      }
    }
  }

  nonisolated private static func sanitizedFileName(_ raw: String, fallback: String) -> String {
    let base = (raw as NSString).lastPathComponent
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: ":", with: "_")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return base.isEmpty ? fallback : base
  }

  nonisolated private static func copyExistingFile(
    url: URL,
    shareType: String,
    batchId: String,
    index: Int,
    suggestedName: String?
  ) -> SharePayloadRecord? {
    guard let dir = shareBatchDirectory(batchId: batchId) else { return nil }
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }

    let rawUrlName = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
    let originalName = sanitizedFileName(
      rawUrlName.isEmpty ? (suggestedName ?? "") : rawUrlName,
      fallback: "shared-\(shareType)-\(index + 1)"
    )
    let dest = dir.appendingPathComponent("\(index)-\(originalName)")
    try? FileManager.default.removeItem(at: dest)
    do {
      try FileManager.default.copyItem(at: url, to: dest)
    } catch {
      return nil
    }
    let ut = UTType(filenameExtension: dest.pathExtension)
    let mimeType = ut?.preferredMIMEType ?? (shareType == "image" ? "image/png" : "application/octet-stream")
    let size = (try? FileManager.default.attributesOfItem(atPath: dest.path)[.size] as? NSNumber)?.doubleValue ?? -1
    let resolvedType = shareType == "file" ? shareTypeFor(url: dest) : shareType
    return SharePayloadRecord(
      shareType: resolvedType,
      value: dest.absoluteString,
      mimeType: mimeType,
      originalName: originalName,
      sizeBytes: size
    )
  }

  nonisolated private static func writeData(
    data: Data,
    shareType: String,
    mimeType: String,
    fileName: String,
    batchId: String,
    index: Int
  ) -> SharePayloadRecord? {
    guard let dir = shareBatchDirectory(batchId: batchId) else { return nil }
    let cleanName = sanitizedFileName(fileName, fallback: "shared-\(shareType)-\(index + 1)")
    let dest = dir.appendingPathComponent("\(index)-\(cleanName)")
    do {
      try data.write(to: dest, options: .atomic)
    } catch {
      return nil
    }
    return SharePayloadRecord(
      shareType: shareType,
      value: dest.absoluteString,
      mimeType: mimeType,
      originalName: cleanName,
      sizeBytes: Double(data.count)
    )
  }
}

/// Lightweight target picker shown when the user taps the generic T3 Code share icon.
@MainActor
private final class ShareTargetPickerViewController: UITableViewController, UISearchResultsUpdating {
  private struct Section {
    let title: String?
    let rows: [ShareTargetRow]
  }

  private static let cellReuseId = "ShareTargetCell"
  private static let defaultVisibleThreads = 8
  private static let palette: [UIColor] = [
    UIColor(red: 0.20, green: 0.44, blue: 0.88, alpha: 1.0),
    UIColor(red: 0.48, green: 0.31, blue: 0.84, alpha: 1.0),
    UIColor(red: 0.12, green: 0.57, blue: 0.49, alpha: 1.0),
    UIColor(red: 0.82, green: 0.42, blue: 0.16, alpha: 1.0),
    UIColor(red: 0.76, green: 0.25, blue: 0.44, alpha: 1.0),
    UIColor(red: 0.19, green: 0.52, blue: 0.68, alpha: 1.0),
  ]

  private let allThreads: [ShareTargetRow]
  private let allProjects: [ShareTargetRow]
  private let onSelect: (String?) -> Void
  private let onCancel: () -> Void
  private let searchController = UISearchController(searchResultsController: nil)
  private var sections: [Section] = []
  private var didChoose = false

  init(
    catalog: ShareTargetCatalog,
    onSelect: @escaping (String?) -> Void,
    onCancel: @escaping () -> Void
  ) {
    self.allThreads = catalog.threads.map { thread in
      let subtitle = [thread.projectTitle, thread.environmentLabel]
        .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
        .joined(separator: " · ")
      let title = thread.title.trimmingCharacters(in: .whitespacesAndNewlines)
      return ShareTargetRow(
        targetId: ShareTargetIDCodec.thread(
          environmentId: thread.environmentId,
          threadId: thread.threadId
        ),
        kind: .thread,
        title: title.isEmpty ? "Thread" : title,
        subtitle: subtitle,
        seed: "\(thread.environmentId):\(thread.threadId)"
      )
    }
    self.allProjects = catalog.projects.map { project in
      let title = project.title.trimmingCharacters(in: .whitespacesAndNewlines)
      return ShareTargetRow(
        targetId: ShareTargetIDCodec.project(
          environmentId: project.environmentId,
          projectId: project.projectId
        ),
        kind: .project,
        title: title.isEmpty ? "Project" : title,
        subtitle: project.environmentLabel.trimmingCharacters(in: .whitespacesAndNewlines),
        seed: "\(project.environmentId):\(project.projectId)"
      )
    }
    self.onSelect = onSelect
    self.onCancel = onCancel
    super.init(style: .insetGrouped)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    title = NSLocalizedString("Send to T3 Code", comment: "Share extension picker title")
    navigationItem.leftBarButtonItem = UIBarButtonItem(
      barButtonSystemItem: .cancel,
      target: self,
      action: #selector(didTapCancel)
    )

    searchController.searchResultsUpdater = self
    searchController.obscuresBackgroundDuringPresentation = false
    searchController.searchBar.placeholder = NSLocalizedString(
      "Search threads and projects",
      comment: "Share extension search bar placeholder"
    )
    navigationItem.searchController = searchController
    navigationItem.hidesSearchBarWhenScrolling = false
    definesPresentationContext = true

    tableView.register(UITableViewCell.self, forCellReuseIdentifier: Self.cellReuseId)
    tableView.keyboardDismissMode = .onDrag
    rebuildSections(query: "")
  }

  @objc private func didTapCancel() {
    onCancel()
  }

  func updateSearchResults(for searchController: UISearchController) {
    rebuildSections(query: searchController.searchBar.text ?? "")
  }

  private func rebuildSections(query: String) {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    var next: [Section] = []

    if needle.isEmpty {
      next.append(
        Section(
          title: nil,
          rows: [
            ShareTargetRow(
              targetId: nil,
              kind: .newChat,
              title: NSLocalizedString("New chat", comment: "Start a new chat draft with shared content"),
              subtitle: NSLocalizedString("Open a new draft in T3 Code", comment: "Subtitle for untargeted share option"),
              seed: "new-chat"
            )
          ]
        )
      )
    }

    let matchingThreads: [ShareTargetRow]
    if needle.isEmpty {
      matchingThreads = Array(allThreads.prefix(Self.defaultVisibleThreads))
    } else {
      matchingThreads = allThreads.filter {
        $0.title.localizedCaseInsensitiveContains(needle)
          || $0.subtitle.localizedCaseInsensitiveContains(needle)
      }
    }
    if !matchingThreads.isEmpty {
      next.append(
        Section(
          title: NSLocalizedString("Recent threads", comment: "Share extension threads section"),
          rows: matchingThreads
        )
      )
    }

    let matchingProjects: [ShareTargetRow]
    if needle.isEmpty {
      matchingProjects = allProjects
    } else {
      matchingProjects = allProjects.filter {
        $0.title.localizedCaseInsensitiveContains(needle)
          || $0.subtitle.localizedCaseInsensitiveContains(needle)
      }
    }
    if !matchingProjects.isEmpty {
      next.append(
        Section(
          title: NSLocalizedString("Projects", comment: "Share extension projects section"),
          rows: matchingProjects
        )
      )
    }

    sections = next
    tableView.reloadData()
  }

  override func numberOfSections(in tableView: UITableView) -> Int {
    sections.count
  }

  override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
    sections[section].rows.count
  }

  override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
    sections[section].title
  }

  override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let cell = tableView.dequeueReusableCell(withIdentifier: Self.cellReuseId, for: indexPath)
    let row = sections[indexPath.section].rows[indexPath.row]
    var content = cell.defaultContentConfiguration()
    content.text = row.title
    content.textProperties.numberOfLines = 1
    content.secondaryText = row.subtitle.isEmpty ? nil : row.subtitle
    content.secondaryTextProperties.color = .secondaryLabel
    content.secondaryTextProperties.numberOfLines = 1
    content.image = Self.icon(for: row)
    content.imageProperties.maximumSize = CGSize(width: 32, height: 32)
    content.imageProperties.reservedLayoutSize = CGSize(width: 32, height: 32)
    cell.contentConfiguration = content
    cell.accessoryType = .disclosureIndicator
    return cell
  }

  override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    tableView.deselectRow(at: indexPath, animated: true)
    guard !didChoose else { return }
    didChoose = true
    tableView.isUserInteractionEnabled = false

    let spinner = UIActivityIndicatorView(style: .medium)
    spinner.startAnimating()
    navigationItem.rightBarButtonItem = UIBarButtonItem(customView: spinner)

    let row = sections[indexPath.section].rows[indexPath.row]
    onSelect(row.targetId)
  }

  private static func colorIndex(for seed: String) -> Int {
    var hash: UInt32 = 2_166_136_261
    for byte in seed.utf8 {
      hash ^= UInt32(byte)
      hash &*= 16_777_619
    }
    return Int(hash % UInt32(palette.count))
  }

  private static func monogram(for title: String) -> String {
    let separators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "-_/.:"))
    let words = title.components(separatedBy: separators).filter { !$0.isEmpty }
    if words.count >= 2, let a = words[0].first, let b = words[1].first {
      return "\(a)\(b)".uppercased()
    }
    if let first = words.first {
      return String(first.prefix(2)).uppercased()
    }
    return "T3"
  }

  private static func icon(for row: ShareTargetRow) -> UIImage? {
    let size = CGSize(width: 32, height: 32)
    let renderer = UIGraphicsImageRenderer(size: size)
    return renderer.image { _ in
      let rect = CGRect(origin: .zero, size: size)
      switch row.kind {
      case .newChat:
        UIColor.tintColor.setFill()
        UIBezierPath(ovalIn: rect).fill()
        if let symbol = UIImage(
          systemName: "square.and.pencil",
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
        )?.withTintColor(.white, renderingMode: .alwaysOriginal) {
          symbol.draw(
            at: CGPoint(
              x: (size.width - symbol.size.width) / 2,
              y: (size.height - symbol.size.height) / 2
            )
          )
        }
      case .project:
        palette[colorIndex(for: row.seed)].setFill()
        UIBezierPath(roundedRect: rect, cornerRadius: 8).fill()
        if let symbol = UIImage(
          systemName: "folder.fill",
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
        )?.withTintColor(.white, renderingMode: .alwaysOriginal) {
          symbol.draw(
            at: CGPoint(
              x: (size.width - symbol.size.width) / 2,
              y: (size.height - symbol.size.height) / 2
            )
          )
        }
      case .thread:
        palette[colorIndex(for: row.seed)].setFill()
        UIBezierPath(ovalIn: rect).fill()
        let label = monogram(for: row.title)
        let attrs: [NSAttributedString.Key: Any] = [
          .font: UIFont.systemFont(ofSize: label.count <= 1 ? 14 : 12, weight: .bold),
          .foregroundColor: UIColor.white,
        ]
        let textSize = (label as NSString).size(withAttributes: attrs)
        (label as NSString).draw(
          at: CGPoint(
            x: (size.width - textSize.width) / 2,
            y: (size.height - textSize.height) / 2
          ),
          withAttributes: attrs
        )
      }
    }
  }
}
