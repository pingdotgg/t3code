internal import Foundation
internal import NitroModules
internal import Photos
internal import UIKit
internal import UniformTypeIdentifiers
internal import os

extension HybridT3UIKit {
  func attachmentPhotoAccess() throws -> String {
    T3NitroPhotoLibrary.access()
  }

  func requestPhotoLibraryAccess() throws -> any Promise<String> {
    .async { await T3NitroPhotoLibrary.requestAccess() }
  }

  func presentLimitedLibraryPicker() throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        guard let presenter = topViewController() else { return }
        PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: presenter)
      }
    }
  }

  func recentPhotos(limit: Double, includeVideos: Bool) throws -> any Promise<[RecentPhotoAsset]> {
    let capped = max(1, Int(limit))
    return .async {
      T3NitroPhotoLibrary.shared.recents(limit: capped, includeVideos: includeVideos)
    }
  }

  func setOnPhotoLibraryChange(listener: (any Callback<(), Void>)?) throws {
    if let listener {
      T3NitroPhotoLibrary.shared.observe { listener.callAndForget(()) }
    } else {
      T3NitroPhotoLibrary.shared.observe(nil)
    }
  }

  func exportPhotoAssets(
    ids: [String],
    options: AttachmentPickerOptions
  ) throws -> any Promise<AttachmentPickResult> {
    .async {
      let picks = T3NitroPhotoLibrary.shared.pendingPicks(
        for: ids,
        maxVideoBytes: options.maxVideoBytes
      )
      return await AttachmentPicker.copy(picks, options: options, fromDocuments: false)
    }
  }

  func startAttachmentCamera(
    position: String,
    onState: any Callback<(AttachmentCameraState), Void>
  ) throws {
    T3NitroAttachmentCamera.shared.observe { state in
      onState.callAndForget(state)
    }
    T3NitroAttachmentCamera.shared.start(position == "front" ? .front : .back)
  }

  func stopAttachmentCamera() throws {
    T3NitroAttachmentCamera.shared.observe(nil)
    T3NitroAttachmentCamera.shared.stop()
  }

  func captureAttachmentPhoto(
    options: AttachmentPickerOptions
  ) throws -> any Promise<AttachmentPickResult> {
    .async {
      let data = try await T3NitroAttachmentCamera.shared.takePhotoData()
      let name = "photo-\(Int(Date().timeIntervalSince1970 * 1000)).jpg"
      let pick = PendingPick(name: name) { destination in
        try data.write(to: destination)
      }
      return await AttachmentPicker.copy([pick], options: options, fromDocuments: false)
    }
  }

  func isDocumentScannerSupported() throws -> Bool {
    T3NitroDocumentScanner.shared.isSupportedSync()
  }

  func scanDocument(options: AttachmentPickerOptions) throws -> any Promise<AttachmentPickResult> {
    .async {
      guard let scannedURL = try await T3NitroDocumentScanner.shared.scanToPDF() else {
        return AttachmentPickResult(attachments: [], failedNames: [])
      }
      let name = scannedURL.lastPathComponent
      let pick = PendingPick(name: name, isDocument: true) { destination in
        defer { try? FileManager.default.removeItem(at: scannedURL) }
        try FileManager.default.moveItem(at: scannedURL, to: destination)
      }
      return await AttachmentPicker.copy([pick], options: options, fromDocuments: true)
    }
  }
}

final class T3NitroPhotoLibrary: NSObject, PHPhotoLibraryChangeObserver, @unchecked Sendable {
  static let shared = T3NitroPhotoLibrary()

  private struct State: @unchecked Sendable {
    var recents: PHFetchResult<PHAsset>?
    var assets: [String: PHAsset] = [:]
    var onChange: (@Sendable () -> Void)?
  }

  private let state = OSAllocatedUnfairLock(uncheckedState: State())
  private let images = PHImageManager.default()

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

  func recents(limit: Int, includeVideos: Bool) -> [RecentPhotoAsset] {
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

    var photos: [RecentPhotoAsset] = []
    var assets: [String: PHAsset] = [:]
    photos.reserveCapacity(result.count)
    result.enumerateObjects { asset, _, _ in
      assets[asset.localIdentifier] = asset
      let isVideo = asset.mediaType == .video
      photos.append(
        RecentPhotoAsset(
          id: asset.localIdentifier,
          createdAt: asset.creationDate.map { $0.timeIntervalSince1970 * 1000 } ?? 0,
          isScreenshot: !isVideo && asset.mediaSubtypes.contains(.photoScreenshot),
          mediaType: isVideo ? "video" : "photo",
          duration: isVideo ? asset.duration : 0
        )
      )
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

  func asset(_ id: String) -> PHAsset? {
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

  private static func reportedFileSize(of resource: PHAssetResource) -> Int64? {
    let selector = Selector(("fileSize"))
    guard resource.responds(to: selector) else { return nil }
    return (resource.value(forKey: "fileSize") as? NSNumber)?.int64Value
  }

  private static func videoFilename(_ rawName: String, preferredExtension: String?) -> String {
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

  func pendingPicks(for ids: [String], maxVideoBytes: Double = 0) -> [PendingPick] {
    ids.map { id in
      let found = asset(id)
      if let found, found.mediaType == .video {
        let resources = PHAssetResource.assetResources(for: found)
        let videoResource =
          resources.first(where: { $0.type == .fullSizeVideo }) ??
          resources.first(where: { $0.type == .video })
        let utType = videoResource.flatMap { UTType($0.uniformTypeIdentifier) }
        let name = Self.videoFilename(
          videoResource?.originalFilename ?? "",
          preferredExtension: utType?.preferredFilenameExtension
        )
        let mimeType =
          utType?.preferredMIMEType ??
          UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ??
          "video/mp4"
        return PendingPick(name: name) { destination in
          let currentResources = PHAssetResource.assetResources(for: found)
          guard
            let resource =
              currentResources.first(where: { $0.type == .fullSizeVideo }) ??
              currentResources.first(where: { $0.type == .video })
          else {
            throw RuntimeError("Photos did not hand over this video.")
          }
          if maxVideoBytes > 0,
            let reportedSize = Self.reportedFileSize(of: resource),
            Double(reportedSize) > maxVideoBytes {
            throw OversizedPickError(
              name: name,
              mimeType: mimeType,
              sizeBytes: reportedSize,
              kind: "video"
            )
          }
          let options = PHAssetResourceRequestOptions()
          options.isNetworkAccessAllowed = true
          try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            PHAssetResourceManager.default().writeData(
              for: resource,
              toFile: destination,
              options: options
            ) { error in
              if let error {
                continuation.resume(throwing: error)
              } else {
                continuation.resume()
              }
            }
          }
        }
      }

      let name = found.flatMap {
        PHAssetResource.assetResources(for: $0).first { $0.type == .photo }?.originalFilename
      } ?? "photo.jpg"
      return PendingPick(name: name) { [images] destination in
        guard let found else { throw RuntimeError("This photo is no longer in your library.") }
        let options = PHImageRequestOptions()
        options.version = .current
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = true
        let data: Data = try await withCheckedThrowingContinuation { continuation in
          images.requestImageDataAndOrientation(for: found, options: options) { data, _, _, info in
            if let data {
              continuation.resume(returning: data)
            } else {
              let error = info?[PHImageErrorKey] as? any Error
              continuation.resume(
                throwing: error ?? RuntimeError("Photos did not hand over this photo."))
            }
          }
        }
        try data.write(to: destination, options: .atomic)
      }
    }
  }
}
