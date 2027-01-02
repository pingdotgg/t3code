import AVFoundation
import ExpoModulesCore
import Photos
import UIKit

public final class T3AttachmentPickerModule: Module {
  private let photos = T3PhotoLibrary.shared
  private let camera = T3CameraSession.shared
  private let scanner = T3DocumentScanner.shared

  public func definition() -> ModuleDefinition {
    Name("T3AttachmentPicker")

    Events("onLibraryChange", "onExportProgress", "onCameraState")

    OnCreate {
      self.scanner.warmSupportCheck()
    }

    OnStartObserving("onLibraryChange") {
      self.photos.observe { [weak self] in self?.sendEvent("onLibraryChange") }
    }
    OnStopObserving("onLibraryChange") {
      self.photos.observe(nil)
    }
    OnStartObserving("onCameraState") {
      self.camera.observe { [weak self] state in
        self?.sendEvent("onCameraState", state.toDictionary())
      }
    }
    OnStopObserving("onCameraState") {
      self.camera.observe(nil)
    }
    OnDestroy {
      self.photos.observe(nil)
      self.camera.observe(nil)
      self.camera.stop()
      self.scanner.cancelActiveScan()
    }

    AsyncFunction("getAccessAsync") { () -> [String: String] in
      ["photos": T3PhotoLibrary.access(), "camera": T3CameraSession.access()]
    }
    AsyncFunction("requestPhotosAccessAsync") { () async -> String in
      await T3PhotoLibrary.requestAccess()
    }
    AsyncFunction("requestCameraAccessAsync") { () async -> String in
      await T3CameraSession.requestAccess()
    }
    AsyncFunction("presentLimitedLibraryPickerAsync") {
      guard let presenter = self.appContext?.utilities?.currentViewController() else { return }
      PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: presenter)
    }.runOnQueue(.main)

    // System pickers report their files while still sliding away; wait so UIKit does not drop a sheet dismiss.
    AsyncFunction("whenSystemPickerClosedAsync") { () async in
      for _ in 0..<40 {
        guard await Self.isDismissing() else { return }
        try? await Task.sleep(for: .milliseconds(50))
      }
    }

    AsyncFunction("getRecentPhotosAsync") { (limit: Int, includeVideos: Bool?) -> [T3RecentPhotoRecord] in
      self.photos.recents(limit: limit, includeVideos: includeVideos ?? true)
    }
    AsyncFunction("exportPhotoAsync") { (id: String, request: String, maxVideoBytes: Double?) async throws -> T3ExportedImageRecord in
      try await self.photos.export(id, request: request, maxVideoBytes: maxVideoBytes) { [weak self] fraction in
        self?.sendEvent("onExportProgress", ["request": request, "fraction": fraction])
      }
    }
    Function("cancelExport") { (request: String) in
      self.photos.cancelExport(request)
    }

    Function("startCamera") { (position: String) in
      self.camera.start(position == "front" ? .front : .back)
    }
    Function("stopCamera") {
      self.camera.stop()
    }
    AsyncFunction("takePhotoAsync") { () async throws -> T3ExportedImageRecord in
      try await self.camera.takePhoto()
    }

    Function("isDocumentScannerSupported") { () -> Bool in
      self.scanner.isSupportedSync()
    }
    AsyncFunction("isDocumentScannerSupportedAsync") { () async -> Bool in
      await self.scanner.isSupported()
    }
    AsyncFunction("scanDocumentAsync") { (options: T3ScanDocumentOptions?) async throws -> T3ScannedDocumentResult in
      let appContext = self.appContext
      return try await self.scanner.scan(options: options) {
        appContext?.utilities?.currentViewController()
      }
    }

    View(T3CameraPreviewView.self) {
      ViewName("CameraPreview")
    }
    View(T3PhotoThumbnailView.self) {
      ViewName("PhotoThumbnail")
      Prop("photoId") { (view: T3PhotoThumbnailView, id: String) in
        view.photoId = id
      }
    }
    View(T3SheetDetentsView.self) {
      ViewName("SheetDetents")
      Prop("expanded") { (view: T3SheetDetentsView, expanded: Bool) in
        view.isExpanded = expanded
      }
    }
    View(T3PhotoGridDragView.self) {
      ViewName("PhotoGridDrag")
      Events("onDragSelect")
      Prop("dragEnabled") { (view: T3PhotoGridDragView, enabled: Bool) in
        view.dragEnabled = enabled
      }
      Prop("columns") { (view: T3PhotoGridDragView, columns: Int) in
        view.columns = columns
      }
      Prop("tileSize") { (view: T3PhotoGridDragView, tileSize: Double) in
        view.tileSize = tileSize
      }
      Prop("gap") { (view: T3PhotoGridDragView, gap: Double) in
        view.gap = gap
      }
      Prop("leadingCount") { (view: T3PhotoGridDragView, leadingCount: Int) in
        view.leadingCount = leadingCount
      }
      Prop("photoCount") { (view: T3PhotoGridDragView, photoCount: Int) in
        view.photoCount = photoCount
      }
      Prop("contentInsetLeft") { (view: T3PhotoGridDragView, inset: Double) in
        view.contentInsetLeft = inset
      }
      Prop("contentInsetTop") { (view: T3PhotoGridDragView, inset: Double) in
        view.contentInsetTop = inset
      }
      Prop("bottomAutoScrollInset") { (view: T3PhotoGridDragView, inset: Double) in
        view.bottomAutoScrollInset = inset
      }
    }
  }

  @MainActor
  private static func isDismissing() -> Bool {
    UIApplication.shared.connectedScenes
      .compactMap { ($0 as? UIWindowScene)?.keyWindow?.rootViewController }
      .contains { root in
        sequence(first: root, next: \.presentedViewController).contains(where: \.isBeingDismissed)
      }
  }
}
