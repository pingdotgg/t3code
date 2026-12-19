internal import AVFoundation
internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import Photos
internal import UIKit
internal import UniformTypeIdentifiers

final class HybridT3UIKit: HybridT3UIKitSpec {
  /// Every sheet that is up, bottom first. Only this keeps a controller alive: UIKit holds its
  /// close action and delegate weakly, so a sheet dropped from here stops reporting its dismissal.
  @MainActor private static var sheets: [SheetController] = []

  func dismiss() throws {
    DispatchQueue.main.async {
      UIApplication.shared.sendAction(
        #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
  }

  func presentSheet(
    content: any HybridViewControllerSpec, title: String, searchPlaceholder: String,
    onSearchTextChanged: any Callback<(String), Void>, onDismiss: any Callback<(), Void>,
    onConfirm: (any Callback<(), Void>)?
  ) throws {
    guard let hybrid = content as? HybridViewController else {
      throw RuntimeError("presentSheet needs a nitro-ui-renderer ViewController")
    }
    DispatchQueue.main.async { MainActor.assumeIsolated {
      let sheet = SheetController(
        root: hybrid.viewController, title: title, searchPlaceholder: searchPlaceholder,
        onSearchTextChanged: onSearchTextChanged, onDismiss: onDismiss, onConfirm: onConfirm
      ) { closed in
        // Closing a sheet takes the ones above it along, and UIKit reports only the one asked.
        guard let index = Self.sheets.firstIndex(where: { $0 === closed }) else { return }
        let gone = Self.sheets[index...].reversed()
        Self.sheets.removeSubrange(index...)
        for sheet in gone { sheet.reportDismissed() }
      }
      Self.sheets.append(sheet)
      sheet.present()
    } }
  }

  func dismissSheet() throws {
    DispatchQueue.main.async { MainActor.assumeIsolated { Self.sheets.last?.dismiss() } }
  }

  func installComposeTab(
    title: String, systemImage: String, selectedSystemImages: [String],
    onPress: any Callback<(), Void>
  ) throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        ComposeTab.install(
          title: title, systemImage: systemImage, selectedSystemImages: selectedSystemImages,
          onPress: onPress, attempts: 30)
        HitchMonitor.shared.startIfEnabled()
      }
    }
  }

  /// Set from JS so the app's chosen language, not the system's, labels these buttons.
  nonisolated(unsafe) static var cancelTitle = "Cancel"
  nonisolated(unsafe) static var okTitle = "OK"

  func setAlertButtonTitles(cancel: String, ok: String) throws {
    Self.cancelTitle = cancel
    Self.okTitle = ok
  }

  func setComposeTabHidden(hidden: Bool) throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated { ComposeTab.setPushed(hidden) }
    }
  }

  func setComposeFabShown(shown: Bool) throws {}

  // The navigation chrome is Android's. iOS takes only the text input colors from the config:
  // Nitro UI's TextInput has no color props, and a search field's caret is the system tint.
  // The RN app tints search with its navigation tint, so that caret has its own color.
  func setAndroidNavigationStyle(style: String) throws {
    guard let json = try? JSONSerialization.jsonObject(with: Data(style.utf8)) as? [String: Any]
    else { return }
    func color(_ key: String) -> UIColor? { (json[key] as? String).flatMap(cssColor) }
    guard let text = color("inputText"), let placeholder = color("inputPlaceholder"),
      let cursor = color("inputCursor")
    else { return }
    let searchCursor = color("searchCursor") ?? cursor
    let prominentAction = color("prominentAction")
    DispatchQueue.main.async {
      TextInputTheme.colors = TextInputColors(text: text, placeholder: placeholder, cursor: cursor)
      SearchFieldTint.color = searchCursor
      SheetController.confirmTint = prominentAction
    }
  }

  func chromePosture() throws -> String {
    MainActor.assumeIsolated { ComposeTab.currentPosture() }
  }

  func setOnChromePostureChanged(listener: (any Callback<(String), Void>)?) throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        ComposeTab.setPostureListener(listener)
      }
    }
  }

  func chooseOption(title: String, options: [ChoiceOption]) throws -> any Promise<Double> {
    return .async { @MainActor in
      guard let presenter = topViewController() else { return -1 }
      return await withCheckedContinuation { (continuation: CheckedContinuation<Double, Never>) in
        let alert = UIAlertController(title: title, message: nil, preferredStyle: .actionSheet)
        for (index, option) in options.enumerated() {
          let action = UIAlertAction(title: option.title, style: .default) { _ in
            continuation.resume(returning: Double(index))
          }
          action.setValue(option.selected, forKey: "checked")
          alert.addAction(action)
        }
        alert.addAction(UIAlertAction(title: Self.cancelTitle, style: .cancel) { _ in
          continuation.resume(returning: -1)
        })
        if let popover = alert.popoverPresentationController {
          popover.sourceView = presenter.view
          popover.sourceRect = CGRect(
            x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
          popover.permittedArrowDirections = []
        }
        presenter.present(alert, animated: true)
      }
    }
  }

  func cameraPermission() throws -> String {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    default: return "undetermined"
    }
  }

  func requestCameraPermission() throws -> any Promise<Bool> {
    return .async {
      if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
        return await AVCaptureDevice.requestAccess(for: .video)
      }
      return AVCaptureDevice.authorizationStatus(for: .video) == .authorized
    }
  }

  func alert(title: String, message: String, buttons: [AlertButton]) throws -> any Promise<Double> {
    return .async { @MainActor in
      guard let presenter = topViewController() else { return -1 }
      return await withCheckedContinuation { (continuation: CheckedContinuation<Double, Never>) in
        let alert = UIAlertController(
          title: title, message: message.isEmpty ? nil : message, preferredStyle: .alert)
        let actions = buttons.isEmpty ? [AlertButton(title: Self.okTitle, style: "default")] : buttons
        for (index, button) in actions.enumerated() {
          let style: UIAlertAction.Style =
            button.style == "cancel" ? .cancel : button.style == "destructive" ? .destructive : .default
          alert.addAction(
            UIAlertAction(title: button.title, style: style) { _ in
              continuation.resume(returning: Double(index))
            })
        }
        presenter.present(alert, animated: true)
      }
    }
  }

  func confirm(title: String, message: String, actionTitle: String, destructive: Bool) throws
    -> any Promise<Bool>
  {
    return .async { @MainActor in
      guard let presenter = topViewController() else { return false }
      return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
        let alert = UIAlertController(
          title: title, message: message.isEmpty ? nil : message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: actionTitle.isEmpty ? Self.okTitle : Self.cancelTitle, style: .cancel) { _ in
          continuation.resume(returning: false)
        })
        if !actionTitle.isEmpty {
          alert.addAction(
            UIAlertAction(title: actionTitle, style: destructive ? .destructive : .default) { _ in
              continuation.resume(returning: true)
            })
        }
        presenter.present(alert, animated: true)
      }
    }
  }

  func shareURL(url: String) throws {
    DispatchQueue.main.async {
      guard let target = URL(string: url), let presenter = topViewController() else { return }
      let share = UIActivityViewController(activityItems: [target], applicationActivities: nil)
      // iPad and the iPhone Duo's wide layout present it as a popover.
      share.popoverPresentationController?.sourceView = presenter.view
      share.popoverPresentationController?.sourceRect = CGRect(
        x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
      share.popoverPresentationController?.permittedArrowDirections = []
      presenter.present(share, animated: true)
    }
  }

  func shareFile(base64: String, fileName: String) throws -> any Promise<Bool> {
    return .async { @MainActor in
      guard let bytes = Data(base64Encoded: base64), let presenter = topViewController() else {
        return false
      }
      let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
      let name = (fileName as NSString).lastPathComponent
      let file = directory.appendingPathComponent(name.isEmpty ? "file" : name)
      do {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try bytes.write(to: file)
      } catch {
        return false
      }
      return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
        let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = presenter.view
        share.popoverPresentationController?.sourceRect = CGRect(
          x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
        share.popoverPresentationController?.permittedArrowDirections = []
        share.completionWithItemsHandler = { _, completed, _, _ in
          try? FileManager.default.removeItem(at: directory)
          continuation.resume(returning: completed)
        }
        presenter.present(share, animated: true)
      }
    }
  }

  private static var mediaCacheDirectory: URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("t3code-media", isDirectory: true)
  }

  private static func mediaCacheFile(_ fileUrl: String) -> URL? {
    guard let file = URL(string: fileUrl), file.isFileURL else { return nil }
    let root = mediaCacheDirectory.standardizedFileURL.path
    guard file.standardizedFileURL.path.hasPrefix(root + "/") else { return nil }
    return file
  }

  func downloadToCache(url: String, fileName: String, maxBytes: Double) throws -> any Promise<String> {
    return .async {
      guard let target = URL(string: url) else {
        throw RuntimeError("Invalid file URL.")
      }
      let files = FileManager.default
      let root = Self.mediaCacheDirectory
      try files.createDirectory(at: root, withIntermediateDirectories: true)
      let expired = Date().addingTimeInterval(-24 * 60 * 60)
      let kept =
        (try? files.contentsOfDirectory(
          at: root, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
      for entry in kept {
        let modified = try? entry.resourceValues(forKeys: [.contentModificationDateKey])
          .contentModificationDate
        if let modified, modified < expired {
          try? files.removeItem(at: entry)
        }
      }
      let directory = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
      let name = (fileName as NSString).lastPathComponent
      let file = directory.appendingPathComponent(name.isEmpty ? "media" : name)
      try files.createDirectory(at: directory, withIntermediateDirectories: true)
      do {
        let limit = Int64(maxBytes)
        if limit <= 0 {
          let (downloaded, response) = try await URLSession.shared.download(from: target)
          if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            try? files.removeItem(at: downloaded)
            throw RuntimeError("Could not download the file (\(http.statusCode)).")
          }
          try files.moveItem(at: downloaded, to: file)
          return file.absoluteString
        }
        // Streamed, so a body over the limit stops at its headers or as soon as it passes the limit.
        let (stream, response) = try await URLSession.shared.bytes(from: target)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
          stream.task.cancel()
          throw RuntimeError("Could not download the file (\(http.statusCode)).")
        }
        if response.expectedContentLength > limit {
          stream.task.cancel()
          try? files.removeItem(at: directory)
          return ""
        }
        guard files.createFile(atPath: file.path, contents: nil) else {
          throw RuntimeError("Could not write the file.")
        }
        let handle = try FileHandle(forWritingTo: file)
        defer { try? handle.close() }
        var buffer = Data()
        buffer.reserveCapacity(64 * 1024)
        var total: Int64 = 0
        for try await byte in stream {
          buffer.append(byte)
          if buffer.count >= 64 * 1024 {
            total += Int64(buffer.count)
            if total > limit {
              stream.task.cancel()
              try? files.removeItem(at: directory)
              return ""
            }
            try handle.write(contentsOf: buffer)
            buffer.removeAll(keepingCapacity: true)
          }
        }
        total += Int64(buffer.count)
        if total > limit {
          try? files.removeItem(at: directory)
          return ""
        }
        try handle.write(contentsOf: buffer)
        return file.absoluteString
      } catch {
        // A partial file must never be handed out as a complete copy.
        try? files.removeItem(at: directory)
        throw error
      }
    }
  }

  func cachedFileSize(fileUrl: String) throws -> Double {
    guard let file = Self.mediaCacheFile(fileUrl),
      let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize
    else { return -1 }
    return Double(size)
  }

  func shareCachedFile(fileUrl: String, fileName: String) throws -> any Promise<Bool> {
    let _ = fileName
    return .async { @MainActor in
      guard let file = Self.mediaCacheFile(fileUrl),
        FileManager.default.fileExists(atPath: file.path),
        let presenter = topViewController()
      else {
        return false
      }
      return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
        let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = presenter.view
        share.popoverPresentationController?.sourceRect = CGRect(
          x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
        share.popoverPresentationController?.permittedArrowDirections = []
        share.completionWithItemsHandler = { _, completed, _, _ in
          continuation.resume(returning: completed)
        }
        presenter.present(share, animated: true)
      }
    }
  }

  func saveToMediaLibrary(url: String, mimeType: String, name: String, toastMessage: String) throws
    -> any Promise<Void>
  {
    let _ = toastMessage
    return .async {
      guard let target = URL(string: url) else {
        throw RuntimeError("Invalid media URL.")
      }
      let baseMime =
        mimeType.split(separator: ";", maxSplits: 1).first?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() ?? ""
      let isVideo = baseMime.hasPrefix("video/")
      let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
      guard status == .authorized || status == .limited else {
        throw RuntimeError("Allow Photos access in Settings to save media.")
      }

      let localURL: URL
      var cleanupURL: URL?
      if target.isFileURL {
        localURL = target
      } else {
        let (downloaded, response) = try await URLSession.shared.download(from: target)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
          try? FileManager.default.removeItem(at: downloaded)
          throw RuntimeError("Could not download media (\(http.statusCode)).")
        }
        let ext =
          UTType(mimeType: baseMime)?.preferredFilenameExtension
          ?? (name as NSString).pathExtension
        let staged = FileManager.default.temporaryDirectory.appendingPathComponent(
          ext.isEmpty ? UUID().uuidString : "\(UUID().uuidString).\(ext)")
        try? FileManager.default.removeItem(at: staged)
        try FileManager.default.moveItem(at: downloaded, to: staged)
        localURL = staged
        cleanupURL = staged
      }
      defer {
        if let cleanupURL {
          try? FileManager.default.removeItem(at: cleanupURL)
        }
      }

      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        PHPhotoLibrary.shared().performChanges({
          let options = PHAssetResourceCreationOptions()
          options.uniformTypeIdentifier = UTType(mimeType: baseMime)?.identifier
          options.originalFilename = name
          PHAssetCreationRequest.forAsset().addResource(
            with: isVideo ? .video : .photo, fileURL: localURL, options: options)
        }, completionHandler: { saved, error in
          if saved {
            continuation.resume()
          } else {
            continuation.resume(
              throwing: error
                ?? RuntimeError(
                  isVideo
                    ? "Photos could not save this video."
                    : "Photos could not save this image."))
          }
        })
      }
    }
  }

  func prompt(
    title: String, message: String, placeholder: String, initialValue: String, confirmTitle: String
  ) throws -> any Promise<String?> {
    return .async { @MainActor in
      guard let presenter = topViewController() else { return nil }
      return await withCheckedContinuation { (continuation: CheckedContinuation<String?, Never>) in
        let alert = UIAlertController(
          title: title, message: message.isEmpty ? nil : message, preferredStyle: .alert)
        alert.addTextField { field in
          field.text = initialValue
          field.placeholder = placeholder.isEmpty ? nil : placeholder
          field.clearButtonMode = .whileEditing
        }
        alert.addAction(UIAlertAction(title: Self.cancelTitle, style: .cancel) { _ in
          continuation.resume(returning: nil)
        })
        let confirm = UIAlertAction(title: confirmTitle, style: .default) { [weak alert] _ in
          continuation.resume(returning: alert?.textFields?.first?.text ?? "")
        }
        alert.addAction(confirm)
        alert.preferredAction = confirm
        presenter.present(alert, animated: true)
      }
    }
  }

  func promptSecrets(
    title: String, message: String, fields: [SecretPromptField], confirmTitle: String
  ) throws -> any Promise<[String]?> {
    return .async { @MainActor in
      guard let presenter = topViewController() else { return nil }
      return await withCheckedContinuation { (continuation: CheckedContinuation<[String]?, Never>) in
        let alert = UIAlertController(
          title: title, message: message.isEmpty ? nil : message, preferredStyle: .alert)
        // Emptied before the alert leaves, so iOS never offers to save a masked value as a password.
        let take = { [weak alert] () -> [String] in
          let textFields = alert?.textFields ?? []
          let values = textFields.map { $0.text ?? "" }
          textFields.forEach { $0.text = "" }
          return values
        }
        let confirm = UIAlertAction(title: confirmTitle, style: .default) { _ in
          continuation.resume(returning: take())
        }
        confirm.isEnabled = false
        let validate = UIAction { [weak alert, weak confirm] _ in
          confirm?.isEnabled =
            alert?.textFields?.allSatisfy {
              !($0.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            } ?? false
        }
        for field in fields {
          alert.addTextField { textField in
            textField.placeholder = field.placeholder
            textField.accessibilityLabel = field.label
            textField.isSecureTextEntry = field.secure
            textField.autocorrectionType = .no
            textField.autocapitalizationType = .none
            textField.spellCheckingType = .no
            textField.smartQuotesType = .no
            textField.smartDashesType = .no
            textField.smartInsertDeleteType = .no
            textField.textContentType = UITextContentType(rawValue: "")
            textField.addAction(validate, for: .editingChanged)
            guard field.secure else { return }
            let reveal = UIButton(type: .system)
            reveal.setImage(UIImage(systemName: "eye"), for: .normal)
            reveal.tintColor = .secondaryLabel
            reveal.accessibilityLabel = "Show"
            reveal.addAction(
              UIAction { [weak textField, weak reveal] _ in
                guard let textField else { return }
                textField.isSecureTextEntry.toggle()
                let masked = textField.isSecureTextEntry
                reveal?.setImage(UIImage(systemName: masked ? "eye" : "eye.slash"), for: .normal)
                reveal?.accessibilityLabel = masked ? "Show" : "Hide"
              }, for: .primaryActionTriggered)
            textField.rightView = reveal
            textField.rightViewMode = .always
          }
        }
        alert.addAction(UIAlertAction(title: Self.cancelTitle, style: .cancel) { _ in
          _ = take()
          continuation.resume(returning: nil)
        })
        alert.addAction(confirm)
        alert.preferredAction = confirm
        presenter.present(alert, animated: true)
      }
    }
  }

  func pickDate(title: String, confirmTitle: String, initialIso: String, minimumIso: String) throws
    -> any Promise<String?>
  {
    return .async { @MainActor in
      guard let presenter = topViewController() else { return nil }
      return await withCheckedContinuation { (continuation: CheckedContinuation<String?, Never>) in
        let picker = DatePickerController(
          title: title, confirmTitle: confirmTitle, initial: parseIsoDate(initialIso) ?? Date(),
          minimum: parseIsoDate(minimumIso)
        ) { date in
          continuation.resume(returning: date.map { isoFormatter.string(from: $0) })
        }
        let navigation = UINavigationController(rootViewController: picker)
        navigation.presentationController?.delegate = picker
        if let sheet = navigation.sheetPresentationController {
          sheet.detents = [.medium(), .large()]
          sheet.prefersGrabberVisible = true
        }
        presenter.present(navigation, animated: true)
      }
    }
  }

  func showToast(
    message: String, actionTitle: String, inSidebar: Bool, onAction: any Callback<(), Void>,
    onDismiss: any Callback<(), Void>
  ) throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        guard let top = topViewController(), let screen = top.view else { return }
        let sidebar = inSidebar ? ToastView.sidebarScreenView(over: top) : nil
        ToastView.show(
          in: sidebar ?? screen, clearingBottomSearch: sidebar != nil, message: message,
          actionTitle: actionTitle, onAction: onAction, onDismiss: onDismiss)
      }
    }
  }

  func hideToast() throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated { ToastView.hide() }
    }
  }

  func isHitchRecording() throws -> Bool {
    MainActor.assumeIsolated { HitchMonitor.shared.isEnabled }
  }

  func setHitchRecording(enabled: Bool) throws {
    MainActor.assumeIsolated { HitchMonitor.shared.setEnabled(enabled) }
  }

  func hitchReport() throws -> String {
    MainActor.assumeIsolated { HitchMonitor.shared.report() }
  }

  func clearHitches() throws {
    MainActor.assumeIsolated { HitchMonitor.shared.clear() }
  }

  func impactHaptic() throws {
    DispatchQueue.main.async {
      UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }
  }

  func preloadSymbols(symbols: [SymbolPreload]) throws {
    MainActor.assumeIsolated { HybridSymbolIconView.preload(symbols) }
  }

  func rasterizeSvg(svg: String, pixelSize: Double) throws -> any Promise<ArrayBuffer> {
    return .async {
      try ArrayBuffer.copy(data: try SvgRasterizer.png(Data(svg.utf8), pixelSize: pixelSize))
    }
  }
  func setFocusedTextSelection(start: Double, end: Double) throws {
    DispatchQueue.main.async {
      guard let input = focusedTextInput() else { return }
      let length = input.offset(from: input.beginningOfDocument, to: input.endOfDocument)
      guard
        let from = input.position(
          from: input.beginningOfDocument, offset: min(max(0, Int(start)), length)),
        let to = input.position(
          from: input.beginningOfDocument, offset: min(max(0, Int(end)), length))
      else { return }
      input.selectedTextRange = input.textRange(from: from, to: to)
    }
  }

  func androidBottomChromeLine() throws -> Double { 0 }

  func isListScrolling() throws -> Bool {
    MainActor.assumeIsolated { ListScrollActivity.phase != nil }
  }

  func waitForScrollIdle() throws -> any Promise<Void> {
    return .async {
      await withCheckedContinuation { continuation in
        func checkIdle() {
          CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue) {
            MainActor.assumeIsolated {
              if ListScrollActivity.phase == nil {
                continuation.resume()
              } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(32)) {
                  checkIdle()
                }
              }
            }
          }
          CFRunLoopWakeUp(CFRunLoopGetMain())
        }
        checkIdle()
      }
    }
  }

  func setHardwareKeyboardCommands(
    enabledCommands: [String], onCommand: (any Callback<(String), Void>)?
  ) throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        T3HardwareKeyboardManager.shared.configure(
          enabledCommands: enabledCommands, onCommand: onCommand)
      }
    }
  }

  func showVoicePill(
    phase: String,
    label: String,
    statusLabel: String,
    elapsedText: String,
    retryable: Bool,
    onCancel: any Callback<(), Void>,
    onStop: any Callback<(), Void>,
    onRetry: any Callback<(), Void>
  ) throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        let host = UIApplication.shared.connectedScenes
          .compactMap { ($0 as? UIWindowScene)?.keyWindow }
          .first
        guard let host else { return }
        VoicePillView.show(
          in: host,
          phase: phase,
          label: label,
          statusLabel: statusLabel,
          elapsedText: elapsedText,
          retryable: retryable,
          onCancel: onCancel,
          onStop: onStop,
          onRetry: onRetry)
      }
    }
  }

  func hideVoicePill() throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated { VoicePillView.hide() }
    }
  }
}

/// Tints search field carets with the theme, live ones included; UIKit's default is the system tint.
enum SearchFieldTint {
  private static let fields = NSHashTable<UISearchTextField>.weakObjects()

  nonisolated(unsafe) static var color: UIColor? {
    didSet {
      guard let color, color != oldValue else { return }
      for field in fields.allObjects { field.tintColor = color }
    }
  }

  static func track(_ searchBar: UISearchBar) {
    fields.add(searchBar.searchTextField)
    if let color { searchBar.searchTextField.tintColor = color }
  }
}

private func focusedTextInput() -> (UIView & UITextInput)? {
  func search(_ view: UIView) -> (UIView & UITextInput)? {
    if view.isFirstResponder, let input = view as? UIView & UITextInput { return input }
    for subview in view.subviews {
      if let found = search(subview) { return found }
    }
    return nil
  }
  for scene in UIApplication.shared.connectedScenes {
    for window in (scene as? UIWindowScene)?.windows ?? [] where window.isKeyWindow {
      if let found = search(window) { return found }
    }
  }
  return nil
}

private let isoFormatter: ISO8601DateFormatter = {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return formatter
}()

private func parseIsoDate(_ value: String) -> Date? {
  isoFormatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
}

/// An inline date and time picker with Cancel and a confirm button; reports once.
@MainActor
private final class DatePickerController: UIViewController,
  UIAdaptivePresentationControllerDelegate
{
  private let picker = UIDatePicker()
  private let confirmTitle: String
  private var onFinish: ((Date?) -> Void)?

  init(
    title: String, confirmTitle: String, initial: Date, minimum: Date?,
    onFinish: @escaping (Date?) -> Void
  ) {
    self.confirmTitle = confirmTitle
    self.onFinish = onFinish
    super.init(nibName: nil, bundle: nil)
    self.title = title
    picker.datePickerMode = .dateAndTime
    picker.preferredDatePickerStyle = .wheels
    picker.minimumDate = minimum
    picker.date = max(initial, minimum ?? initial)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    picker.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(picker)
    NSLayoutConstraint.activate([
      picker.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      picker.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
      picker.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
    ])
    navigationItem.leftBarButtonItem = UIBarButtonItem(
      systemItem: .cancel,
      primaryAction: UIAction { [weak self] _ in self?.finish(nil) })
    let done = UIBarButtonItem(
      title: confirmTitle, style: .done, target: self, action: #selector(confirm))
    done.tintColor = SheetController.confirmTint
    navigationItem.rightBarButtonItem = done
  }

  @objc private func confirm() { finish(picker.date) }

  private func finish(_ date: Date?) {
    guard let onFinish else { return }
    self.onFinish = nil
    dismiss(animated: true) { onFinish(date) }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    onFinish?(nil)
    onFinish = nil
  }
}

@MainActor
func topViewController() -> UIViewController? {
  let window = UIApplication.shared.connectedScenes
    .compactMap { ($0 as? UIWindowScene)?.keyWindow }
    .first
  var top = window?.rootViewController
  while let presented = top?.presentedViewController { top = presented }
  return top
}

/// The sheet's bars stay horizontal on the iPhone Duo, like `HybridModalScreen`'s sheets: with the
/// system's vertical rail the close and search buttons leave the sheet for the rail's column and
/// the content is inset beside it. As with react-native-screens' sheets, the screen under it keeps
/// its rail and only the status bar moves to the top.
private final class SheetNavigationController: UINavigationController {
  #if canImport(UIKit, _version: 9127.0.85)
  @available(iOS 27.1, *)
  override var preferredVerticalBarBehavior: UIVerticalBarBehavior { .disabled }

  @available(iOS 27.1, *)
  override var childForPreferredVerticalBarBehavior: UIViewController? { nil }
  #endif
}

/// A page sheet around a Nitro view controller with an optional title bar and search field.
@MainActor
private final class SheetController: NSObject, UISearchResultsUpdating,
  UIAdaptivePresentationControllerDelegate
{
  /// The theme's prominent action color, from `setAndroidNavigationStyle`; nil keeps the tint.
  nonisolated(unsafe) static var confirmTint: UIColor?

  private let root: UIViewController
  private let navigation: UINavigationController
  private let search = UISearchController(searchResultsController: nil)
  private let onSearchTextChanged: any Callback<(String), Void>
  private let onDismiss: any Callback<(), Void>
  private let onClosed: (SheetController) -> Void
  /// The searchable picker: a rail and a list that scroll on their own, over pinned options.
  private let hasIndependentLists: Bool

  init(
    root: UIViewController, title: String, searchPlaceholder: String,
    onSearchTextChanged: any Callback<(String), Void>, onDismiss: any Callback<(), Void>,
    onConfirm: (any Callback<(), Void>)?, onClosed: @escaping (SheetController) -> Void
  ) {
    self.root = root
    // A controller can sit in one navigation stack at a time; reopening reuses the content.
    root.navigationController?.setViewControllers([], animated: false)
    navigation = SheetNavigationController(rootViewController: root)
    self.onSearchTextChanged = onSearchTextChanged
    self.onDismiss = onDismiss
    self.onClosed = onClosed
    hasIndependentLists = !searchPlaceholder.isEmpty
    super.init()
    root.title = title
    navigation.setNavigationBarHidden(title.isEmpty, animated: false)
    if title.isEmpty {
      root.navigationItem.leftBarButtonItem = nil
    } else {
      root.navigationItem.leftBarButtonItem = UIBarButtonItem(
        systemItem: onConfirm == nil ? .close : .cancel,
        primaryAction: UIAction { [weak self] _ in self?.dismiss() })
    }
    root.navigationItem.rightBarButtonItem = onConfirm.map { onConfirm in
      let done = UIBarButtonItem(
        systemItem: .done,
        primaryAction: UIAction { [weak self] _ in
          onConfirm.callAndForget(())
          self?.dismiss()
        })
      // apps/mobile's prominent actions (Merge, a sheet's checkmark) take the theme's color.
      done.tintColor = Self.confirmTint
      return done
    }
    // A sheet without a placeholder (the thread's queue) has no search field.
    if searchPlaceholder.isEmpty {
      root.navigationItem.searchController = nil
    } else {
      let posture = ComposeTab.currentPosture()
      search.searchResultsUpdater = self
      search.obscuresBackgroundDuringPresentation = false
      search.searchBar.placeholder = searchPlaceholder
      SearchFieldTint.track(search.searchBar)
      root.navigationItem.searchController = search
      root.navigationItem.hidesSearchBarWhenScrolling = false
      if #available(iOS 26.0, *), posture != "pad", posture != "duo-folded" {
        root.navigationItem.preferredSearchBarPlacement = .integrated
        root.navigationItem.searchBarPlacementAllowsToolbarIntegration = true
        root.toolbarItems = [root.navigationItem.searchBarPlacementBarButtonItem]
        navigation.setToolbarHidden(false, animated: false)
        root.additionalSafeAreaInsets.top = title.isEmpty ? 12 : 0 // Clear the grabber.
      } else {
        root.toolbarItems = nil
        root.additionalSafeAreaInsets.top = 0
        navigation.setNavigationBarHidden(false, animated: false)
        if #available(iOS 26.0, *) {
          root.navigationItem.searchBarPlacementAllowsToolbarIntegration = false
          root.navigationItem.preferredSearchBarPlacement = .integrated
        } else {
          root.navigationItem.preferredSearchBarPlacement = .inline
        }
        search.hidesNavigationBarDuringPresentation = false
      }
    }
    navigation.modalPresentationStyle = .pageSheet
    if let sheet = navigation.sheetPresentationController {
      let initialDetent: UISheetPresentationController.Detent =
        hasIndependentLists
        // Tall enough for several models above the pinned options.
        ? .custom(identifier: .init("pickerMedium")) { context in
          min(max(context.maximumDetentValue * 0.8, 620), context.maximumDetentValue)
        }
        : .medium()
      sheet.detents = [initialDetent, .large()]
      sheet.prefersGrabberVisible = true
      // A drag in either picker list scrolls it at once; only the grabber and the bar resize.
      sheet.prefersScrollingExpandsWhenScrolledToEdge = !hasIndependentLists
    }
    navigation.presentationController?.delegate = self
  }

  func present() {
    topViewController()?.present(navigation, animated: true) { [weak self] in
      self?.bindPrimaryScrollView()
    }
    DispatchQueue.main.async { [weak self] in
      self?.bindPrimaryScrollView()
    }
  }

  /// When a sheet has a narrow side rail beside a main list, bind UIKit's sheet scroll handoff
  /// and navigation/search edge tracking to the main (widest) scroll view rather than the rail.
  private func bindPrimaryScrollView() {
    var scrollViews: [UIScrollView] = []
    func collect(_ view: UIView) {
      if let scrollView = view as? UIScrollView {
        scrollViews.append(scrollView)
      }
      for subview in view.subviews { collect(subview) }
    }
    collect(root.view)
    guard !scrollViews.isEmpty else { return }
    let hasMeasuredWidths = scrollViews.contains { $0.bounds.width > 0 }
    let primary =
      hasMeasuredWidths
      ? (scrollViews.max(by: { $0.bounds.width < $1.bounds.width }) ?? scrollViews[0])
      : (scrollViews.last ?? scrollViews[0])
    root.setContentScrollView(primary, for: .top)
    root.setContentScrollView(primary, for: .bottom)
    primary.alwaysBounceVertical = true
    primary.keyboardDismissMode = .onDrag
    for scrollView in scrollViews where scrollView !== primary {
      scrollView.showsVerticalScrollIndicator = false
      scrollView.keyboardDismissMode = .onDrag
    }
    // The picker fades both lists under the bar and the search field with one overlay of its
    // own. UIKit's edge effects stop at each list's bounds, which leaves a seam between them.
    if hasIndependentLists, #available(iOS 26.0, *) {
      for scrollView in scrollViews {
        scrollView.topEdgeEffect.isHidden = true
        scrollView.bottomEdgeEffect.isHidden = true
      }
    }
  }

  func dismiss() {
    // Asked of the presenter: a sheet with another on top would dismiss only that one.
    let presenter = navigation.presentingViewController ?? navigation
    presenter.dismiss(animated: true) { [self] in onClosed(self) }
  }

  func reportDismissed() {
    onDismiss.callAndForget(())
  }

  func updateSearchResults(for searchController: UISearchController) {
    onSearchTextChanged.callAndForget((searchController.searchBar.text ?? ""))
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    onClosed(self)
  }
}


/// apps/mobile's WorkspaceTabBar: a real UITabBar that reports the laid-out bounds of its tab
/// buttons so the floating compose button aligns to UIKit's actual Liquid Glass row.
@MainActor
private final class WorkspaceTabBar: UITabBar {
  var onContentLayout: ((CGRect) -> Void)?

  override func layoutSubviews() {
    super.layoutSubviews()
    let identified = tabButtons(in: self) { $0.accessibilityIdentifier?.hasPrefix("workspace-tab-") == true }
    let candidates = identified.isEmpty ? tabButtons(in: self) { _ in true } : identified
    // Pressing a tab adds a magnified copy of the row for the glass lens, without identifiers.
    let buttons = candidates.filter {
      let size = convert($0.bounds, from: $0).size
      return abs(size.width - $0.bounds.width) < 1 && abs(size.height - $0.bounds.height) < 1
    }
    let row = buttons.reduce(CGRect.null) { $0.union(convert($1.bounds, from: $1)) }
    if !row.isNull { onContentLayout?(row) }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    invalidateIntrinsicContentSize()
  }

  private func tabButtons(in view: UIView, matching match: (UIView) -> Bool) -> [UIView] {
    view.subviews.filter { !$0.isHidden }.flatMap { subview in
      if subview is UIControl, match(subview) { return [subview] }
      return tabButtons(in: subview, matching: match)
    }
  }
}

/// apps/mobile's T3SidebarTabBarView / WorkspaceTabDock: a real native UITabBar (genuine iOS 26
/// Liquid Glass chrome, lensing, and sizing) with a separate .glass() compose circle beside it
/// on phones and inside the sidebar on iPad Split View and the unfolded Duo in portrait.
@MainActor
final class ComposeTab: UIView, UITabBarDelegate {
  static let splitLayoutChanged = Notification.Name("T3SplitDisplayModeChanged")
  static let chromePostureChanged = Notification.Name("T3ChromePostureChanged")

  private static var current: ComposeTab?
  private static var postureListener: (any Callback<(String), Void>)?
  private static var lastPublishedPosture: String?
  private static let hostHeight: CGFloat = 128

  private weak var controller: UITabBarController?
  private var leadingConstraint: NSLayoutConstraint?
  private var trailingConstraint: NSLayoutConstraint?
  private var widthConstraint: NSLayoutConstraint?
  private var bottomConstraint: NSLayoutConstraint?
  private var lastTabRootBottomInset: CGFloat?
  private lazy var tabBarTrailing = tabBar.trailingAnchor.constraint(equalTo: trailingAnchor)
  private var appliedSidebarWidth: CGFloat?
  private var appliedShowsCompose: Bool?
  private var lastTabRowFrameInBar: CGRect = .null
  private let onPress: any Callback<(), Void>
  private let title: String
  private let systemImage: String
  private var selectedSystemImages: [String]
  private let tabBar = WorkspaceTabBar()
  private let composeButton = UIButton(type: .system)
  private var tabItems: [UITabBarItem] = []
  private var observation: NSKeyValueObservation?
  /// Tab icons that load asynchronously (bundled images) arrive after the items are built.
  private var imageObservations: [NSKeyValueObservation] = []

  static func setPostureListener(_ listener: (any Callback<(String), Void>)?) {
    postureListener = listener
    if let listener {
      let posture = currentPosture()
      lastPublishedPosture = posture
      listener.callAndForget(posture)
    }
  }

  static var isDuoDevice: Bool {
    UIDevice.current.userInterfaceIdiom != .pad && hasHinge
  }

  static func rootTraitCollection() -> UITraitCollection? {
    current?.controller?.traitCollection
      ?? current?.window?.rootViewController?.traitCollection
      ?? UIApplication.shared.connectedScenes
        .compactMap { ($0 as? UIWindowScene)?.keyWindow?.rootViewController?.traitCollection }
        .first
  }

  static func hasVerticalRail(for traits: UITraitCollection? = nil) -> Bool {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      // UIKit leaves verticalBarEdge unset in some child columns (e.g. inspector); prefer root traits.
      let resolved = rootTraitCollection() ?? traits
      if let resolved {
        switch resolved.verticalBarEdge {
        case .leading, .trailing: return true
        default: break
        }
      }
    }
    #endif
    return false
  }

  static func currentPosture() -> String {
    if UIDevice.current.userInterfaceIdiom == .pad { return "pad" }
    // Always read root window / tab controller traits: UISplitViewController overrides a sidebar
    // column's horizontalSizeClass to .compact even when the Duo inner display is regular-width.
    let resolved = rootTraitCollection()
    let rail = hasVerticalRail(for: resolved)
    if rail, !hasHinge { hasHinge = true }
    guard hasHinge else { return "phone" }
    if resolved?.horizontalSizeClass == .regular {
      return rail ? "duo-unfolded-landscape" : "duo-unfolded-portrait"
    }
    return "duo-folded"
  }

  private static func publishPostureIfNeeded() {
    let posture = currentPosture()
    guard lastPublishedPosture != posture else { return }
    lastPublishedPosture = posture
    postureListener?.callAndForget(posture)
    NotificationCenter.default.post(name: chromePostureChanged, object: nil)
  }

  private init(
    controller: UITabBarController, title: String, systemImage: String,
    selectedSystemImages: [String], onPress: any Callback<(), Void>
  ) {
    self.controller = controller
    self.onPress = onPress
    self.title = title
    self.systemImage = systemImage
    self.selectedSystemImages = selectedSystemImages
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false

    tabBar.itemPositioning = .fill
    // iPad's regular bar uses a compressed inline row even with fill positioning.
    // This floating sidebar control needs the same full-size items as a phone bar.
    if #available(iOS 17.0, *) {
      tabBar.traitOverrides.horizontalSizeClass = .compact
    }
    tabBar.tintColor = Self.primaryTintColor
    tabBar.delegate = self
    tabBar.translatesAutoresizingMaskIntoConstraints = false
    addSubview(tabBar)
    NSLayoutConstraint.activate([
      heightAnchor.constraint(equalToConstant: Self.hostHeight),
      tabBar.leadingAnchor.constraint(equalTo: leadingAnchor),
      tabBarTrailing,
      tabBar.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
    tabBar.onContentLayout = { [weak self] frame in
      guard let self else { return }
      self.lastTabRowFrameInBar = frame
      self.layoutCompose(alongside: frame)
      self.syncTabRootInsets()
    }

    composeButton.accessibilityLabel = title
    composeButton.addAction(
      UIAction { [weak self] _ in self?.onPress.callAndForget(()) }, for: .touchUpInside)
    composeButton.isHidden = true
    addSubview(composeButton)
    configureCompose()

    rebuildItems()
    observation = controller.observe(\.selectedViewController) { [weak self] _, _ in
      MainActor.assumeIsolated {
        self?.updateSelection()
        self?.applyPlacement()
        // Lazy tabs mount their navigation stack/split on the next tick after selection.
        DispatchQueue.main.async { self?.applyPlacement() }
      }
    }
    NotificationCenter.default.addObserver(
      self, selector: #selector(handleSplitLayoutChanged), name: Self.splitLayoutChanged, object: nil)
    if #available(iOS 17.0, *) {
      registerForTraitChanges([UITraitHorizontalSizeClass.self]) {
        (bar: ComposeTab, _: UITraitCollection) in bar.applyPlacement()
      }
    }
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
        (bar: ComposeTab, _: UITraitCollection) in bar.applyPlacement()
      }
      // UIKit sends hinge updates only on devices with a hinge, whatever their bars show.
      addInteraction(UIHingeInteraction { [weak self] _, update in
        guard let self, update.hinge != nil, !Self.hasHinge else { return }
        Self.hasHinge = true
        self.applyPlacement()
      })
    }
    #endif
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  @objc private func handleSplitLayoutChanged() {
    applyPlacement()
  }

  /// T3 Code's primary accent (#1b4ed8 light / #346bf1 dark), matching apps/mobile's tab bar tint.
  static let primaryTintColor = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x34 / 255.0, green: 0x6b / 255.0, blue: 0xf1 / 255.0, alpha: 1)
      : UIColor(red: 0x1b / 255.0, green: 0x4e / 255.0, blue: 0xd8 / 255.0, alpha: 1)
  }

  private func configureCompose() {
    var configuration: UIButton.Configuration
    if #available(iOS 26.0, *) {
      configuration = .glass()
    } else {
      configuration = .gray()
    }
    configuration.cornerStyle = .capsule
    configuration.baseForegroundColor = .label
    configuration.image = Self.tabIcon(UIImage(systemName: systemImage))
    composeButton.configuration = configuration
  }

  private func layoutCompose(alongside frame: CGRect) {
    guard !composeButton.isHidden, frame.height > 0 else { return }
    let row = convert(frame, from: tabBar)
    let size = row.height + 8
    composeButton.frame = CGRect(x: row.maxX + 16, y: row.midY - size / 2, width: size, height: size)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard isUserInteractionEnabled, !isHidden, alpha > 0.01 else { return nil }
    if !composeButton.isHidden,
      let target = composeButton.hitTest(convert(point, to: composeButton), with: event)
    {
      return target
    }
    return tabBar.hitTest(convert(point, to: tabBar), with: event)
  }

  /// The iPhone Duo's system vertical rail holds the tab bar in folded and unfolded-landscape
  /// postures. In unfolded portrait (`verticalBarEdge == .none`), there is no vertical rail, so
  /// the system tab bar is hidden and the floating sidebar tab picker takes over like apps/mobile.
  private static var hasHinge = false

  private var usesRail: Bool {
    let traits = controller?.traitCollection ?? traitCollection
    let rail = Self.hasVerticalRail(for: traits)
    if rail, !Self.hasHinge { Self.hasHinge = true }
    return rail
  }

  /// A screen pushed in the selected tab covers the floating bar; the rail's tab bar stays.
  private static var pushed = false

  static func setPushed(_ next: Bool) {
    let changed = pushed != next
    pushed = next
    current?.applyPlacement(animated: changed)
  }

  /// Called when a screen attaches to a window so lazily-mounted tab roots receive their inset.
  static func refreshTabRootInsets() {
    current?.applyPlacement()
  }

  private var appliedRail: Bool?

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      updateSelection()
      applyPlacement()
    }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    if window != nil { applyPlacement() }
  }

  /// Window bottom safe area (home indicator only, independent of tab bar insets).
  private func windowBottomInset(for controller: UITabBarController) -> CGFloat {
    controller.view.window?.safeAreaInsets.bottom ?? controller.view.safeAreaInsets.bottom
  }

  /// Extra bottom safe area needed above the window's bottom safe area so tab-root scroll views
  /// clear the floating UITabBar's top edge cleanly without double-counting the home indicator.
  private func extraTabRootBottomInset(for controller: UITabBarController) -> CGFloat {
    let windowBottom = windowBottomInset(for: controller)
    if !lastTabRowFrameInBar.isNull, tabBar.window != nil {
      let rowInController = tabBar.convert(lastTabRowFrameInBar, to: controller.view)
      let barTopFromBottom = controller.view.bounds.maxY - (rowInController.minY - 8)
      let inset = max(0, barTopFromBottom - windowBottom + 8)
      lastTabRootBottomInset = inset
      return inset
    }
    // The bar leaves the window with a hidden sidebar; keep the list's inset for its return.
    // Before the first UITabBar layout pass: apps/mobile's workspaceDockBottomClearance.
    return lastTabRootBottomInset ?? 64 + 8
  }

  /// Applies the floating bar's clearance ONLY to each tab's root list screen, never to pushed
  /// screens (like ThreadScreen) or a split view's secondary detail column.
  private func syncTabRootInsets() {
    guard let controller else { return }
    let extra = usesRail ? 0 : extraTabRootBottomInset(for: controller)
    for tabChild in controller.viewControllers ?? [] {
      if let split = Self.firstSplitViewController(in: tabChild) {
        let primary = split.viewController(for: .primary) as? UINavigationController
        let secondary = split.viewController(for: .secondary) as? UINavigationController
        let compact = split.viewController(for: .compact) as? UINavigationController
        let activeList = split.isCollapsed ? compact : primary
        for nav in [primary, secondary, compact].compactMap({ $0 }) {
          for (index, screen) in nav.viewControllers.enumerated() {
            let target: CGFloat = nav === activeList && index == 0 ? extra : 0
            if screen.additionalSafeAreaInsets.bottom != target {
              screen.additionalSafeAreaInsets.bottom = target
            }
          }
        }
        continue
      }
      guard let nav = Self.firstNavigationController(in: tabChild) else { continue }
      for (index, screen) in nav.viewControllers.enumerated() {
        let target: CGFloat = index == 0 ? extra : 0
        if screen.additionalSafeAreaInsets.bottom != target {
          screen.additionalSafeAreaInsets.bottom = target
        }
      }
    }
  }

  private static func firstSplitViewController(in controller: UIViewController) -> UISplitViewController? {
    if let split = controller as? UISplitViewController { return split }
    for child in controller.children {
      if let found = firstSplitViewController(in: child) { return found }
    }
    return nil
  }

  private static func firstNavigationController(in controller: UIViewController) -> UINavigationController? {
    if let nav = controller as? UINavigationController { return nav }
    for child in controller.children {
      if let found = firstNavigationController(in: child) { return found }
    }
    return nil
  }

  /// Sidebar geometry when this floating tab bar anchors inside a split view's sidebar column
  /// (iPad / Duo unfolded portrait), or `nil` on compact phones where it spans the full width.
  private func expandedSidebarPlacement(
    for controller: UITabBarController, posture: String
  ) -> (leading: CGFloat, width: CGFloat)? {
    guard controller.traitCollection.horizontalSizeClass == .regular,
      controller.view.bounds.width >= 640
    else { return nil }
    let isDuoPortrait = posture == "duo-unfolded-portrait"
    let maxReasonable = isDuoPortrait ? 440 : min(440, controller.view.bounds.width * 0.5)
    if let selected = controller.selectedViewController,
      let split = Self.firstSplitViewController(in: selected),
      !split.isCollapsed
    {
      let primaryWidth = split.primaryColumnWidth
      let fallbackWidth = split.viewController(for: .primary)?.view.bounds.width ?? 0
      let measured: CGFloat
      if primaryWidth.isFinite, primaryWidth >= 240, primaryWidth <= maxReasonable {
        measured = primaryWidth
      } else if fallbackWidth.isFinite, fallbackWidth >= 240, fallbackWidth <= maxReasonable {
        measured = fallbackWidth
      } else {
        measured = isDuoPortrait ? 350 : 336
      }
      return (leading: 0, width: max(280, min(maxReasonable, measured)))
    }
    // Full-width tabs like Usage keep the dock where the sidebar tabs have it.
    return (leading: 0, width: min(maxReasonable, isDuoPortrait ? 350 : 336))
  }

  /// Compose sits beside the tab bar wherever this bar draws: full width on phones, in the
  /// sidebar on iPad and the unfolded Duo in portrait. The Duo's rail postures place it elsewhere.
  private func wantsCompose(compact: Bool, posture: String) -> Bool {
    compact ? !Self.isDuoDevice : posture == "duo-unfolded-portrait" || posture == "pad"
  }

  /// The selected tab's sidebar column, which holds the bar on iPad and Duo unfolded portrait so
  /// it slides, dims and hides with the sidebar like apps/mobile's. Tabs without a sidebar
  /// (Usage) and compact layouts keep the bar on the tab bar controller's own view.
  private func sidebarColumnView(in controller: UITabBarController) -> UIView? {
    guard let selected = controller.selectedViewController,
      let split = Self.firstSplitViewController(in: selected),
      !split.isCollapsed
    else { return nil }
    return split.viewController(for: .primary)?.viewIfLoaded
  }

  private func attach(to host: UIView) {
    guard superview !== host else { return }
    // Moving re-enters applyPlacement (didMoveToWindow); it must not touch the old host's constraints.
    (leadingConstraint, trailingConstraint, widthConstraint, bottomConstraint) = (nil, nil, nil, nil)
    removeFromSuperview()
    host.addSubview(self)
    let leading = leadingAnchor.constraint(equalTo: host.leadingAnchor, constant: 8)
    let trailing = trailingAnchor.constraint(equalTo: host.trailingAnchor, constant: -12)
    let width = widthAnchor.constraint(equalToConstant: 336)
    let bottom = bottomAnchor.constraint(equalTo: host.bottomAnchor)
    leadingConstraint = leading
    trailingConstraint = trailing
    widthConstraint = width
    bottomConstraint = bottom
    NSLayoutConstraint.activate([leading, trailing, bottom])
  }

  private func isActiveSplitSidebarHidden(in controller: UITabBarController) -> Bool {
    guard let selected = controller.selectedViewController,
      let split = Self.firstSplitViewController(in: selected),
      !split.isCollapsed
    else { return false }
    return split.displayMode == .secondaryOnly
  }

  fileprivate func applyPlacement(animated: Bool = false) {
    guard let controller else { return }
    let rail = usesRail
    let posture = Self.currentPosture()
    Self.publishPostureIfNeeded()
    appliedRail = rail
    let sidebarPlacement = rail ? nil : expandedSidebarPlacement(for: controller, posture: posture)
    let column = sidebarPlacement == nil ? nil : sidebarColumnView(in: controller)
    attach(to: column ?? controller.view)
    // Inside the sidebar column the bar leaves with the sidebar; only the window-level bar fades.
    let hidden =
      rail || (column == nil && (Self.pushed || isActiveSplitSidebarHidden(in: controller)))
    if #available(iOS 18.0, *) {
      if controller.isTabBarHidden != !rail {
        controller.setTabBarHidden(!rail, animated: false)
      }
    } else {
      controller.tabBar.isHidden = !rail
    }
    if controller.additionalSafeAreaInsets.bottom != 0 {
      controller.additionalSafeAreaInsets.bottom = 0
    }

    let sidebarWidth = sidebarPlacement?.width
    let isCompact = sidebarWidth == nil
    let showsCompose = wantsCompose(compact: isCompact, posture: posture)
    appliedSidebarWidth = sidebarWidth
    appliedShowsCompose = showsCompose

    composeButton.isHidden = !showsCompose
    tabBarTrailing.constant = showsCompose ? (isCompact ? -64 : -74) : 0

    if let leadingConstraint, let trailingConstraint, let widthConstraint {
      if let sidebarPlacement {
        if trailingConstraint.isActive { trailingConstraint.isActive = false }
        if leadingConstraint.constant != sidebarPlacement.leading {
          leadingConstraint.constant = sidebarPlacement.leading
        }
        if widthConstraint.constant != sidebarPlacement.width {
          widthConstraint.constant = sidebarPlacement.width
        }
        if !widthConstraint.isActive { widthConstraint.isActive = true }
      } else {
        if widthConstraint.isActive { widthConstraint.isActive = false }
        if leadingConstraint.constant != 8 { leadingConstraint.constant = 8 }
        // Reserve compose's 64 pt slot when hidden so the floating UITabBar holds still across tabs.
        let trailingOffset: CGFloat = -(12 + (showsCompose ? 0 : 64))
        if trailingConstraint.constant != trailingOffset { trailingConstraint.constant = trailingOffset }
        if !trailingConstraint.isActive { trailingConstraint.isActive = true }
      }
    }
    tabBar.setNeedsLayout()
    if !lastTabRowFrameInBar.isNull {
      layoutCompose(alongside: lastTabRowFrameInBar)
    }

    syncTabRootInsets()
    isUserInteractionEnabled = !hidden
    let apply = { self.alpha = hidden ? 0 : 1 }
    if animated { UIView.animate(withDuration: 0.2, animations: apply) } else { apply() }
    #if DEBUG
    // Lets nitro-ui-dev's warning pill re-measure the bar (patches/nitro-ui-dev@0.4.0.patch).
    NotificationCenter.default.post(name: Notification.Name("NitroUIDevBottomChromeDidChange"), object: nil)
    #endif

    let action: WorkspaceComposeAction.Action = (
      title, systemImage, { [onPress] in onPress.callAndForget(()) }
    )
    let previous = WorkspaceComposeAction.action
    WorkspaceComposeAction.action = action
    if previous?.title != title || previous?.systemImage != systemImage {
      NotificationCenter.default.post(name: WorkspaceComposeAction.changed, object: nil)
    }
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  static func install(
    title: String, systemImage: String, selectedSystemImages: [String],
    onPress: any Callback<(), Void>, attempts: Int
  ) {
    guard let controller = findTabBarController(),
      let children = controller.viewControllers, !children.isEmpty
    else {
      // The tab bar controller attaches after the first commit; try again shortly.
      if attempts > 0 {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
          install(
            title: title, systemImage: systemImage, selectedSystemImages: selectedSystemImages,
            onPress: onPress, attempts: attempts - 1)
        }
      }
      return
    }
    if #available(iOS 26.0, *) { controller.tabBarMinimizeBehavior = .never }
    for (index, child) in children.enumerated() {
      let name = index < selectedSystemImages.count ? selectedSystemImages[index] : ""
      child.tabBarItem.selectedImage = name.isEmpty ? nil : UIImage(systemName: name)
    }
    if let existing = current, existing.controller === controller, existing.title == title {
      existing.selectedSystemImages = selectedSystemImages
      existing.rebuildItems()
      existing.applyPlacement()
      return
    }
    current?.removeFromSuperview()
    let bar = ComposeTab(
      controller: controller, title: title, systemImage: systemImage,
      selectedSystemImages: selectedSystemImages, onPress: onPress)
    current = bar
    // A sidebar column reports a compact width to the bar inside it, whatever the window's is.
    if #available(iOS 17.0, *) {
      controller.registerForTraitChanges([UITraitHorizontalSizeClass.self]) {
        [weak bar] (_: UITabBarController, _: UITraitCollection) in bar?.applyPlacement()
      }
    }
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      controller.registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
        [weak bar] (_: UITabBarController, _: UITraitCollection) in bar?.applyPlacement()
      }
    }
    #endif
    bar.applyPlacement()
  }

  private func rebuildItems() {
    let children = controller?.viewControllers ?? []
    imageObservations = children.map { child in
      child.tabBarItem.observe(\.image) { [weak self] _, _ in
        DispatchQueue.main.async { self?.rebuildItems() }
      }
    }
    tabItems = children.enumerated().map { index, child in
      let item = UITabBarItem(title: nil, image: Self.tabIcon(child.tabBarItem.image), tag: index)
      item.accessibilityLabel = child.tabBarItem.title
      item.accessibilityIdentifier = "workspace-tab-\(index)"
      if let selectedImage = child.tabBarItem.selectedImage {
        item.selectedImage = Self.tabIcon(selectedImage)
      }
      return item
    }
    tabBar.items = tabItems
    updateSelection()
  }

  private static var renderedTabIcons: [ObjectIdentifier: UIImage] = [:]

  /// Give symbols and bitmap assets the exact same 28x28 image box (24x24 content), matching
  /// apps/mobile's T3SidebarTabBarView.tabIcon.
  private static func tabIcon(_ image: UIImage?) -> UIImage? {
    guard let image, image.size.width > 0, image.size.height > 0 else { return nil }
    let key = ObjectIdentifier(image)
    if let cached = renderedTabIcons[key] { return cached }
    let canvas = CGSize(width: 28, height: 28)
    let scale = min(24 / image.size.width, 24 / image.size.height)
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    let rendered = UIGraphicsImageRenderer(size: canvas).image { _ in
      image.draw(in: CGRect(
        x: (canvas.width - size.width) / 2,
        y: (canvas.height - size.height) / 2,
        width: size.width,
        height: size.height))
    }.withRenderingMode(.alwaysTemplate)
    renderedTabIcons[key] = rendered
    return rendered
  }

  private func updateSelection() {
    guard let controller, !usesRail else { return }
    let selected = controller.selectedIndex
    guard tabItems.indices.contains(selected) else { return }
    let item = tabItems[selected]
    if tabBar.selectedItem !== item {
      tabBar.selectedItem = item
    }
  }

  func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
    guard let controller, let children = controller.viewControllers,
      children.indices.contains(item.tag)
    else { return }
    let child = children[item.tag]
    if controller.delegate?.tabBarController?(controller, shouldSelect: child) == false {
      updateSelection()
      return
    }
    controller.selectedIndex = item.tag
    controller.delegate?.tabBarController?(controller, didSelect: child)
    applyPlacement()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let rail = usesRail
    let posture = Self.currentPosture()
    Self.publishPostureIfNeeded()
    let expectedSidebar = rail ? nil : controller.flatMap { expandedSidebarPlacement(for: $0, posture: posture)?.width }
    let expectedCompose = !rail && wantsCompose(compact: expectedSidebar == nil, posture: posture)
    let expectedHost =
      controller.flatMap { expectedSidebar == nil ? nil : sidebarColumnView(in: $0) }
      ?? controller?.view
    if appliedRail != rail
      || superview !== expectedHost
      || appliedSidebarWidth != expectedSidebar
      || appliedShowsCompose != expectedCompose
    {
      applyPlacement()
    } else if !rail {
      syncTabRootInsets()
    }
    guard !rail else { return }
    if tabItems.count != (controller?.viewControllers?.count ?? 0) { rebuildItems() }
    updateSelection()
  }

  private static func findTabBarController() -> UITabBarController? {
    func search(_ controller: UIViewController?) -> UITabBarController? {
      guard let controller else { return nil }
      if let tabs = controller as? UITabBarController { return tabs }
      for child in controller.children {
        if let found = search(child) { return found }
      }
      return search(controller.presentedViewController)
    }
    for scene in UIApplication.shared.connectedScenes {
      for window in (scene as? UIWindowScene)?.windows ?? [] {
        if let found = search(window.rootViewController) { return found }
      }
    }
    return nil
  }
}

/// Shared compose action provided by TabsScreen; NavigationBarItemsView places it per device posture
/// (Duo folded list rail, Duo unfolded landscape sidebar toolbar or hidden-sidebar detail bar,
/// or iPad detail leading bar).
@MainActor
enum WorkspaceComposeAction {
  typealias Action = (title: String, systemImage: String, run: () -> Void)
  static let changed = Notification.Name("T3WorkspaceComposeActionChanged")
  static var action: Action?
}
