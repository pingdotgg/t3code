import ExpoModulesCore
import ImageIO
import Photos
import PhotosUI
import UniformTypeIdentifiers
import os

struct T3RecentPhotoRecord: Record {
  @Field var id: String = ""
  @Field var createdAt: Double?
  @Field var isScreenshot: Bool = false
  @Field var mediaType: String = "photo"
  @Field var duration: Double?
}

struct T3ExportedImageRecord: Record {
  @Field var uri: String = ""
  @Field var name: String = ""
  @Field var type: String = ""
  @Field var size: Int = 0
  @Field var width: Int = 0
  @Field var height: Int = 0
  @Field var mediaType: String = "photo"
  @Field var duration: Double?
}

struct T3AttachmentPickerError: LocalizedError {
  let errorDescription: String?

  init(_ message: String) {
    errorDescription = message
  }
}

struct T3AttachmentTooLargeError: LocalizedError {
  let name: String
  let sizeBytes: Int64

  var errorDescription: String? {
    "T3_ATTACHMENT_TOO_LARGE:\(sizeBytes):\(name)"
  }
}

final class T3PhotoLibrary: NSObject, PHPhotoLibraryChangeObserver, @unchecked Sendable {
  static let shared = T3PhotoLibrary()

  private static let jpegQuality = 0.8
  private static let staleAfter: TimeInterval = 24 * 60 * 60

  private struct State: @unchecked Sendable {
    var recents: PHFetchResult<PHAsset>?
    var assets: [String: PHAsset] = [:]
    var onChange: (@Sendable () -> Void)?
    var exports: [String: @Sendable () -> Void] = [:]
  }

  private let state = OSAllocatedUnfairLock(uncheckedState: State())
  private let images = PHImageManager.default()
  // Decode/convert one high-megapixel HEIC at a time to bound peak memory.
  private let encoder = DispatchQueue(label: "com.t3tools.attachment-picker.encode", qos: .userInitiated)

  static func access() -> String {
    guard Bundle.main.object(forInfoDictionaryKey: "NSPhotoLibraryUsageDescription") != nil else {
      return "unavailable"
    }
    return name(of: PHPhotoLibrary.authorizationStatus(for: .readWrite))
  }

  static func requestAccess() async -> String {
    guard access() == "undetermined" else { return access() }
    return name(of: await PHPhotoLibrary.requestAuthorization(for: .readWrite))
  }

  private static func name(of status: PHAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "all"
    case .limited: return "limited"
    case .notDetermined: return "undetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    @unknown default: return "denied"
    }
  }

  func recents(limit: Int, includeVideos: Bool = true) -> [T3RecentPhotoRecord] {
    let options = PHFetchOptions()
    options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
    options.fetchLimit = max(1, limit)
    let result: PHFetchResult<PHAsset>
    if includeVideos {
      options.predicate = NSPredicate(
        format: "mediaType == %d || mediaType == %d",
        PHAssetMediaType.image.rawValue,
        PHAssetMediaType.video.rawValue
      )
      result = PHAsset.fetchAssets(with: options)
    } else {
      result = PHAsset.fetchAssets(with: .image, options: options)
    }

    var photos: [T3RecentPhotoRecord] = []
    var assets: [String: PHAsset] = [:]
    photos.reserveCapacity(result.count)
    result.enumerateObjects { asset, _, _ in
      assets[asset.localIdentifier] = asset
      let photo = T3RecentPhotoRecord()
      photo.id = asset.localIdentifier
      photo.createdAt = asset.creationDate.map { $0.timeIntervalSince1970 * 1000 }
      let isVideo = asset.mediaType == .video
      photo.isScreenshot = !isVideo && asset.mediaSubtypes.contains(.photoScreenshot)
      photo.mediaType = isVideo ? "video" : "photo"
      photo.duration = isVideo ? asset.duration : nil
      photos.append(photo)
    }
    let fetched = assets
    state.withLockUnchecked {
      $0.recents = result
      $0.assets = fetched
    }
    return photos
  }

  func observe(_ onChange: (@Sendable () -> Void)?) {
    let wasObserving = state.withLockUnchecked { state in
      defer { state.onChange = onChange }
      return state.onChange != nil
    }
    if onChange != nil, !wasObserving {
      PHPhotoLibrary.shared().register(self)
    } else if onChange == nil, wasObserving {
      PHPhotoLibrary.shared().unregisterChangeObserver(self)
    }
  }

  func photoLibraryDidChange(_ change: PHChange) {
    let notify = state.withLockUnchecked { state -> (@Sendable () -> Void)? in
      guard let recents = state.recents, let details = change.changeDetails(for: recents) else {
        return nil
      }
      state.recents = details.fetchResultAfterChanges
      return state.onChange
    }
    notify?()
  }

  private func asset(_ id: String) -> PHAsset? {
    state.withLockUnchecked { $0.assets[id] }
      ?? PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject
  }

  @MainActor
  func thumbnail(
    _ id: String,
    pixels: CGFloat,
    deliver: @escaping @MainActor (UIImage) -> Void
  ) -> PHImageRequestID? {
    guard let asset = asset(id) else { return nil }
    let options = PHImageRequestOptions()
    options.deliveryMode = .opportunistic
    options.resizeMode = .fast
    options.isNetworkAccessAllowed = true
    return images.requestImage(
      for: asset,
      targetSize: CGSize(width: pixels, height: pixels),
      contentMode: .aspectFill,
      options: options
    ) { image, _ in
      guard let image else { return }
      if Thread.isMainThread {
        MainActor.assumeIsolated { deliver(image) }
      } else {
        DispatchQueue.main.async { deliver(image) }
      }
    }
  }

  func cancelThumbnail(_ request: PHImageRequestID) {
    images.cancelImageRequest(request)
  }

  func export(
    _ id: String,
    request: String,
    maxVideoBytes: Double? = nil,
    onDownload: @escaping @Sendable (Double) -> Void
  ) async throws -> T3ExportedImageRecord {
    guard let asset = asset(id) else {
      throw T3AttachmentPickerError("This item is no longer in your library.")
    }
    if asset.mediaType == .video {
      return try await exportVideo(
        asset,
        request: request,
        maxVideoBytes: maxVideoBytes,
        onDownload: onDownload
      )
    }
    let (data, type) = try await original(of: asset, request: request, onDownload: onDownload)
    let name = PHAssetResource.assetResources(for: asset).first { $0.type == .photo }?.originalFilename
    return try await withCheckedThrowingContinuation { continuation in
      encoder.async {
        continuation.resume(with: Result {
          try autoreleasepool { try Self.write(data, type: type, name: name ?? "photo") }
        })
      }
    }
  }

  private struct VideoExportStreamState: @unchecked Sendable {
    var fileHandle: FileHandle?
    var bytesWritten: Int64 = 0
    var requestID: PHAssetResourceDataRequestID?
    var needsCancel = false
    var cancelled = false
    var writeError: (any Error)?
    var finished = false

    mutating func append(
      _ chunk: Data,
      safeName: String,
      maxVideoBytes: Double?
    ) -> (error: any Error, requestID: PHAssetResourceDataRequestID?)? {
      guard !finished, !cancelled, writeError == nil, let handle = fileHandle else {
        return nil
      }
      let (nextBytes, overflow) = bytesWritten.addingReportingOverflow(Int64(chunk.count))
      if let maxVideoBytes, maxVideoBytes > 0, overflow || Double(nextBytes) > maxVideoBytes {
        let err = T3AttachmentTooLargeError(
          name: safeName,
          sizeBytes: overflow ? Int64.max : nextBytes
        )
        writeError = err
        needsCancel = true
        return (err, requestID)
      }
      do {
        try autoreleasepool {
          try handle.write(contentsOf: chunk)
        }
        bytesWritten = nextBytes
        return nil
      } catch {
        writeError = error
        needsCancel = true
        return (error, requestID)
      }
    }

    mutating func complete(with result: Result<Void, any Error>) -> Result<Void, any Error>? {
      guard !finished else { return nil }
      finished = true
      var closeError: (any Error)?
      if let handle = fileHandle {
        fileHandle = nil
        do {
          try handle.close()
        } catch {
          closeError = error
        }
      }
      if let writeError { return .failure(writeError) }
      if cancelled { return .failure(CancellationError()) }
      if case .failure = result { return result }
      if let closeError { return .failure(closeError) }
      return result
    }
  }

  private struct VideoExportDestination {
    let directory: URL
    let fileURL: URL
    let fileHandle: FileHandle
    let safeName: String
  }

  private static func createVideoExportFile(
    safeName: String
  ) throws -> VideoExportDestination {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("t3-attachment-picker", isDirectory: true)
    Self.removeStaleFolders(in: root)
    let directory = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let destinationURL = directory.appendingPathComponent(safeName)

    guard FileManager.default.createFile(atPath: destinationURL.path, contents: nil) else {
      try? FileManager.default.removeItem(at: directory)
      throw T3AttachmentPickerError("This video could not be read.")
    }
    do {
      let fileHandle = try FileHandle(forWritingTo: destinationURL)
      return VideoExportDestination(
        directory: directory,
        fileURL: destinationURL,
        fileHandle: fileHandle,
        safeName: safeName
      )
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
  }

  private func streamVideoResource(
    _ resource: PHAssetResource,
    to destination: VideoExportDestination,
    request: String,
    maxVideoBytes: Double?,
    onDownload: @escaping @Sendable (Double) -> Void
  ) async throws {
    let options = PHAssetResourceRequestOptions()
    options.isNetworkAccessAllowed = true
    options.progressHandler = { progress in onDownload(progress) }
    let safeName = destination.safeName

    defer { state.withLockUnchecked { _ = $0.exports.removeValue(forKey: request) } }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
      let stream = OSAllocatedUnfairLock(
        uncheckedState: VideoExportStreamState(fileHandle: destination.fileHandle)
      )
      let manager = PHAssetResourceManager.default()

      let finish: @Sendable (Result<Void, any Error>) -> Void = { result in
        if let resolved = stream.withLockUnchecked({ $0.complete(with: result) }) {
          continuation.resume(with: resolved)
        }
      }

      let dataRequestID = manager.requestData(
        for: resource,
        options: options,
        dataReceivedHandler: { chunk in
          let abort = stream.withLockUnchecked {
            $0.append(chunk, safeName: safeName, maxVideoBytes: maxVideoBytes)
          }
          if let abort {
            if let requestID = abort.requestID {
              manager.cancelDataRequest(requestID)
            }
            finish(.failure(abort.error))
          }
        },
        completionHandler: { error in
          finish(error.map(Result.failure) ?? .success(()))
        }
      )

      let postStart = stream.withLockUnchecked { s -> (shouldCancel: Bool, alreadyFinished: Bool) in
        s.requestID = dataRequestID
        return (s.needsCancel || s.cancelled, s.finished)
      }
      if postStart.shouldCancel {
        manager.cancelDataRequest(dataRequestID)
      }
      if !postStart.alreadyFinished {
        let cancel: @Sendable () -> Void = {
          stream.withLockUnchecked { s in
            s.cancelled = true
            s.needsCancel = true
          }
          manager.cancelDataRequest(dataRequestID)
          finish(.failure(CancellationError()))
        }
        state.withLockUnchecked { $0.exports[request] = cancel }
      }
    }
  }

  private func exportVideo(
    _ asset: PHAsset,
    request: String,
    maxVideoBytes: Double?,
    onDownload: @escaping @Sendable (Double) -> Void
  ) async throws -> T3ExportedImageRecord {
    let resources = PHAssetResource.assetResources(for: asset)
    guard
      let resource =
        resources.first(where: { $0.type == .fullSizeVideo }) ??
        resources.first(where: { $0.type == .video })
    else {
      throw T3AttachmentPickerError("Photos did not hand over this video.")
    }
    let utType = UTType(resource.uniformTypeIdentifier)
    let safeName = Self.sanitizedVideoFilename(
      resource.originalFilename,
      preferredExtension: utType?.preferredFilenameExtension
    )
    if let maxVideoBytes, maxVideoBytes > 0,
      let reportedSize = Self.reportedFileSize(of: resource),
      Double(reportedSize) > maxVideoBytes {
      throw T3AttachmentTooLargeError(name: safeName, sizeBytes: reportedSize)
    }

    let destination = try Self.createVideoExportFile(safeName: safeName)
    let directory = destination.directory
    let destinationURL = destination.fileURL
    do {
      try await streamVideoResource(
        resource,
        to: destination,
        request: request,
        maxVideoBytes: maxVideoBytes,
        onDownload: onDownload
      )
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }

    let attributes = try FileManager.default.attributesOfItem(atPath: destinationURL.path)
    let actualSize = (attributes[.size] as? NSNumber)?.int64Value ?? 0
    if actualSize <= 0 {
      try? FileManager.default.removeItem(at: directory)
      throw T3AttachmentPickerError("This video could not be read.")
    }
    if let maxVideoBytes, maxVideoBytes > 0, Double(actualSize) > maxVideoBytes {
      try? FileManager.default.removeItem(at: directory)
      throw T3AttachmentTooLargeError(name: safeName, sizeBytes: actualSize)
    }

    let mimeType =
      utType?.preferredMIMEType ??
      UTType(filenameExtension: destinationURL.pathExtension)?.preferredMIMEType ??
      "video/mp4"
    let record = T3ExportedImageRecord()
    record.uri = destinationURL.absoluteString
    record.name = safeName
    record.type = mimeType
    record.size = Int(clamping: actualSize)
    record.width = asset.pixelWidth
    record.height = asset.pixelHeight
    record.mediaType = "video"
    record.duration = asset.duration
    return record
  }

  private static func reportedFileSize(of resource: PHAssetResource) -> Int64? {
    let selector = Selector(("fileSize"))
    guard resource.responds(to: selector) else { return nil }
    return (resource.value(forKey: "fileSize") as? NSNumber)?.int64Value
  }

  private static func sanitizedVideoFilename(
    _ rawName: String,
    preferredExtension: String?
  ) -> String {
    let trimmed = (rawName.trimmingCharacters(in: .whitespacesAndNewlines) as NSString)
      .lastPathComponent
    let cleaned = trimmed
      .replacingOccurrences(of: "/", with: "-")
      .replacingOccurrences(of: "\\", with: "-")
      .replacingOccurrences(of: "\r", with: " ")
      .replacingOccurrences(of: "\n", with: " ")
      .replacingOccurrences(of: "\0", with: "")
    let fallbackExt = preferredExtension.flatMap { $0.isEmpty ? nil : $0 } ?? "mp4"
    if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
      return "video.\(fallbackExt)"
    }
    let ext = (cleaned as NSString).pathExtension
    return ext.isEmpty ? "\(cleaned).\(fallbackExt)" : cleaned
  }

  func cancelExport(_ request: String) {
    state.withLockUnchecked { $0.exports.removeValue(forKey: request) }?()
  }

  private func original(
    of asset: PHAsset,
    request: String,
    onDownload: @escaping @Sendable (Double) -> Void
  ) async throws -> (Data, UTType?) {
    let options = PHImageRequestOptions()
    options.version = .current
    options.deliveryMode = .highQualityFormat
    options.isNetworkAccessAllowed = true
    options.progressHandler = { progress, _, _, _ in onDownload(progress) }

    defer { state.withLockUnchecked { _ = $0.exports.removeValue(forKey: request) } }
    return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, UTType?), any Error>) in
      let answered = OSAllocatedUnfairLock(initialState: false)
      let answer: @Sendable (Result<(Data, UTType?), any Error>) -> Void = { result in
        let first = answered.withLock { done in
          defer { done = true }
          return !done
        }
        if first { continuation.resume(with: result) }
      }
      let requestId = images.requestImageDataAndOrientation(for: asset, options: options) { data, type, _, info in
        if let data {
          answer(.success((data, type.flatMap { UTType($0) })))
        } else {
          let error = info?[PHImageErrorKey] as? any Error
          answer(.failure(error ?? T3AttachmentPickerError("Photos did not hand over this photo.")))
        }
      }
      let cancel: @Sendable () -> Void = { [images] in
        images.cancelImageRequest(requestId)
        answer(.failure(CancellationError()))
      }
      state.withLockUnchecked { $0.exports[request] = cancel }
    }
  }

  private static let sentAsIs: [UTType] = [.jpeg, .png, .gif, .webP]

  static func write(_ data: Data, type: UTType?, name: String) throws -> T3ExportedImageRecord {
    let kept = type.flatMap { candidate in sentAsIs.first { candidate.conforms(to: $0) } }
    let output = kept == nil ? try jpeg(from: data) : data
    let outputType = kept ?? .jpeg

    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("t3-attachment-picker", isDirectory: true)
    removeStaleFolders(in: root)
    let directory = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let safeLeaf = (name.trimmingCharacters(in: .whitespacesAndNewlines) as NSString)
      .lastPathComponent
    let rawBase = (safeLeaf as NSString).deletingPathExtension
    let base = (rawBase.isEmpty || rawBase == "." || rawBase == "..") ? "photo" : rawBase
    let ext = outputType == .jpeg ? "jpg" : (outputType.preferredFilenameExtension ?? "jpg")
    let file = directory.appendingPathComponent("\(base).\(ext)")
    try output.write(to: file)

    let image = T3ExportedImageRecord()
    image.uri = file.absoluteString
    image.name = file.lastPathComponent
    image.type = outputType.preferredMIMEType ?? "image/jpeg"
    image.size = output.count
    let (width, height) = pixelSize(of: output)
    image.width = width
    image.height = height
    return image
  }

  private static func pixelSize(of data: Data) -> (Int, Int) {
    guard
      let source = CGImageSourceCreateWithData(data as CFData, nil),
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int,
      let height = properties[kCGImagePropertyPixelHeight] as? Int
    else { return (0, 0) }
    let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
    return (5...8).contains(orientation) ? (height, width) : (width, height)
  }

  private static func jpeg(from data: Data) throws -> Data {
    let output = NSMutableData()
    guard
      let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0,
      let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil)
    else { throw T3AttachmentPickerError("This photo could not be read.") }
    let options = [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary
    CGImageDestinationAddImageFromSource(destination, source, 0, options)
    guard CGImageDestinationFinalize(destination) else {
      throw T3AttachmentPickerError("This photo could not be converted.")
    }
    return output as Data
  }

  private static func removeStaleFolders(in root: URL) {
    let manager = FileManager.default
    guard let folders = try? manager.contentsOfDirectory(
      at: root,
      includingPropertiesForKeys: [.contentModificationDateKey],
      options: [.skipsHiddenFiles]
    ) else { return }
    let cutoff = Date().addingTimeInterval(-staleAfter)
    for folder in folders {
      let modified =
        (try? folder.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
        ?? .distantFuture
      if modified < cutoff {
        try? manager.removeItem(at: folder)
      }
    }
  }
}
