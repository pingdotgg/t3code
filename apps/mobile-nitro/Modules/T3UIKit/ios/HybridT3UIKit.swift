internal import AVFoundation
internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridT3UIKit: HybridT3UIKitSpec {
  @MainActor private static var sheet: SheetController?

  func dismiss() throws {
    DispatchQueue.main.async {
      UIApplication.shared.sendAction(
        #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
  }

  func presentSheet(
    content: any HybridViewControllerSpec, title: String, searchPlaceholder: String,
    filters: [SheetFilter], onSearchTextChanged: any Callback<(String), Void>,
    onFilterChanged: any Callback<(String, Bool), Void>, onDismiss: any Callback<(), Void>
  ) throws {
    guard let hybrid = content as? HybridViewController else {
      throw RuntimeError("presentSheet needs a nitro-ui-renderer ViewController")
    }
    DispatchQueue.main.async { MainActor.assumeIsolated {
      let sheet = SheetController(
        root: hybrid.viewController, title: title, searchPlaceholder: searchPlaceholder,
        filters: filters, onSearchTextChanged: onSearchTextChanged,
        onFilterChanged: onFilterChanged, onDismiss: onDismiss)
      Self.sheet = sheet
      sheet.present()
    } }
  }

  func setSheetFilters(filters: [SheetFilter]) throws {
    DispatchQueue.main.async { MainActor.assumeIsolated { Self.sheet?.setFilters(filters) } }
  }

  func dismissSheet() throws {
    DispatchQueue.main.async { MainActor.assumeIsolated { Self.sheet?.dismiss() } }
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

  func setAndroidNavigationStyle(style: String) throws {
    // Android-only preference; no-op on iOS.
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

  func prompt(title: String, initialValue: String, confirmTitle: String) throws
    -> any Promise<String?>
  {
    return .async { @MainActor in
      guard let presenter = topViewController() else { return nil }
      return await withCheckedContinuation { (continuation: CheckedContinuation<String?, Never>) in
        let alert = UIAlertController(title: title, message: nil, preferredStyle: .alert)
        alert.addTextField { field in
          field.text = initialValue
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
    message: String, actionTitle: String, onAction: any Callback<(), Void>,
    onDismiss: any Callback<(), Void>
  ) throws {
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        guard let host = topViewController()?.view else { return }
        ToastView.show(
          in: host, message: message, actionTitle: actionTitle, onAction: onAction,
          onDismiss: onDismiss)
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
    picker.preferredDatePickerStyle = .inline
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
    navigationItem.rightBarButtonItem = UIBarButtonItem(
      title: confirmTitle, style: .done, target: self, action: #selector(confirm))
  }

  @objc private func confirm() { finish(picker.date) }

  private func finish(_ date: Date?) {
    onFinish?(date)
    onFinish = nil
    dismiss(animated: true)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    onFinish?(nil)
    onFinish = nil
  }
}

@MainActor
private func topViewController() -> UIViewController? {
  let window = UIApplication.shared.connectedScenes
    .compactMap { ($0 as? UIWindowScene)?.keyWindow }
    .first
  var top = window?.rootViewController
  while let presented = top?.presentedViewController { top = presented }
  return top
}

/// A page sheet around a Nitro view controller: system close button, search field and filter menu
/// in the navigation bar (iOS 26 moves them into its toolbars), medium and large detents.
@MainActor
private final class SheetController: NSObject, UISearchResultsUpdating,
  UIAdaptivePresentationControllerDelegate
{
  private let root: UIViewController
  private let navigation: UINavigationController
  private let search = UISearchController(searchResultsController: nil)
  private let filterButton = UIBarButtonItem()
  private var filters: [SheetFilter]
  private let onSearchTextChanged: any Callback<(String), Void>
  private let onFilterChanged: any Callback<(String, Bool), Void>
  private let onDismiss: any Callback<(), Void>

  init(
    root: UIViewController, title: String, searchPlaceholder: String, filters: [SheetFilter],
    onSearchTextChanged: any Callback<(String), Void>,
    onFilterChanged: any Callback<(String, Bool), Void>, onDismiss: any Callback<(), Void>
  ) {
    self.root = root
    // A controller can sit in one navigation stack at a time; reopening reuses the content.
    root.navigationController?.setViewControllers([], animated: false)
    navigation = UINavigationController(rootViewController: root)
    self.filters = filters
    self.onSearchTextChanged = onSearchTextChanged
    self.onFilterChanged = onFilterChanged
    self.onDismiss = onDismiss
    super.init()
    root.title = title
    root.navigationItem.leftBarButtonItem = UIBarButtonItem(
      systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.dismiss() })
    // A sheet without a placeholder or filters (the thread's queue) has no search or filter menu.
    if filters.isEmpty {
      root.navigationItem.rightBarButtonItem = nil
    } else {
      filterButton.image = UIImage(systemName: "line.3.horizontal.decrease")
      root.navigationItem.rightBarButtonItem = filterButton
    }
    if searchPlaceholder.isEmpty {
      root.navigationItem.searchController = nil
    } else {
      search.searchResultsUpdater = self
      search.obscuresBackgroundDuringPresentation = false
      search.searchBar.placeholder = searchPlaceholder
      root.navigationItem.searchController = search
      root.navigationItem.hidesSearchBarWhenScrolling = false
    }
    navigation.modalPresentationStyle = .pageSheet
    if let sheet = navigation.sheetPresentationController {
      let initialDetent: UISheetPresentationController.Detent =
        searchPlaceholder.isEmpty
        ? .medium()
        : .custom(identifier: .init("pickerMedium")) { context in
          min(max(context.maximumDetentValue * 0.64, 490), context.maximumDetentValue)
        }
      sheet.detents = [initialDetent, .large()]
      sheet.prefersGrabberVisible = true
      sheet.prefersScrollingExpandsWhenScrolledToEdge = true
    }
    navigation.presentationController?.delegate = self
    setFilters(filters)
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
  }

  func dismiss() {
    navigation.dismiss(animated: true) { [onDismiss] in onDismiss.callAndForget(()) }
  }

  func setFilters(_ next: [SheetFilter]) {
    filters = next
    filterButton.image = UIImage(
      systemName: next.contains(where: \.on)
        ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
    filterButton.menu = UIMenu(children: next.map { filter in
      UIAction(title: filter.title, state: filter.on ? .on : .off) { [weak self] _ in
        self?.onFilterChanged.callAndForget((filter.id, !filter.on))
      }
    })
  }

  func updateSearchResults(for searchController: UISearchController) {
    onSearchTextChanged.callAndForget((searchController.searchBar.text ?? ""))
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    onDismiss.callAndForget(())
  }
}


/// apps/mobile's phone tab bar: a glass capsule of icon tabs with a separate glass compose
/// circle beside it. It stands in for nitro-ui-navigation's UITabBar, which is hidden;
/// selection goes through the tab bar controller and its delegate, so JS sees it as usual.
@MainActor
final class ComposeTab: UIView {
  private static var current: ComposeTab?
  private static let height: CGFloat = 62

  private weak var controller: UITabBarController?
  private var leadingConstraint: NSLayoutConstraint?
  private var trailingConstraint: NSLayoutConstraint?
  private var widthConstraint: NSLayoutConstraint?
  private var bottomConstraint: NSLayoutConstraint?
  private var appliedSidebarWidth: CGFloat?
  private let onPress: any Callback<(), Void>
  private let title: String
  private let systemImage: String
  private let capsule = UIVisualEffectView()
  private let selection = UIView()
  private let stack = UIStackView()
  private var buttons: [UIButton] = []
  private var observation: NSKeyValueObservation?
  /// Tab icons that load asynchronously (bundled images) arrive after the buttons are built.
  private var imageObservations: [NSKeyValueObservation] = []

  private init(controller: UITabBarController, title: String, systemImage: String,
               onPress: any Callback<(), Void>) {
    self.controller = controller
    self.onPress = onPress
    self.title = title
    self.systemImage = systemImage
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false

    if #available(iOS 26.0, *) { capsule.effect = UIGlassEffect() }
    else { capsule.effect = UIBlurEffect(style: .systemChromeMaterial) }
    if #available(iOS 26.0, *) { capsule.cornerConfiguration = .capsule() }
    else { capsule.layer.cornerRadius = Self.height / 2; capsule.clipsToBounds = true }
    capsule.translatesAutoresizingMaskIntoConstraints = false
    addSubview(capsule)

    selection.backgroundColor = .tertiarySystemFill
    selection.layer.cornerCurve = .continuous
    capsule.contentView.addSubview(selection)

    stack.axis = .horizontal
    stack.distribution = .fillEqually
    stack.translatesAutoresizingMaskIntoConstraints = false
    capsule.contentView.addSubview(stack)

    let compose = UIVisualEffectView()
    if #available(iOS 26.0, *) {
      let glass = UIGlassEffect()
      glass.isInteractive = true
      compose.effect = glass
    } else {
      compose.effect = UIBlurEffect(style: .systemChromeMaterial)
    }
    if #available(iOS 26.0, *) { compose.cornerConfiguration = .capsule() }
    else { compose.layer.cornerRadius = Self.height / 2; compose.clipsToBounds = true }
    compose.translatesAutoresizingMaskIntoConstraints = false
    addSubview(compose)
    let composeButton = UIButton(type: .system)
    composeButton.setImage(
      UIImage(systemName: systemImage,
              withConfiguration: UIImage.SymbolConfiguration(pointSize: 21, weight: .medium)),
      for: .normal)
    composeButton.tintColor = .label
    composeButton.accessibilityLabel = title
    composeButton.translatesAutoresizingMaskIntoConstraints = false
    composeButton.addAction(UIAction { [weak self] _ in
      self?.onPress.callAndForget(())
    }, for: .primaryActionTriggered)
    compose.contentView.addSubview(composeButton)

    let height = Self.height
    NSLayoutConstraint.activate([
      heightAnchor.constraint(equalToConstant: height),
      compose.trailingAnchor.constraint(equalTo: trailingAnchor),
      compose.topAnchor.constraint(equalTo: topAnchor),
      compose.widthAnchor.constraint(equalToConstant: height),
      compose.heightAnchor.constraint(equalToConstant: height),
      composeButton.leadingAnchor.constraint(equalTo: compose.contentView.leadingAnchor),
      composeButton.trailingAnchor.constraint(equalTo: compose.contentView.trailingAnchor),
      composeButton.topAnchor.constraint(equalTo: compose.contentView.topAnchor),
      composeButton.bottomAnchor.constraint(equalTo: compose.contentView.bottomAnchor),
      capsule.trailingAnchor.constraint(equalTo: compose.leadingAnchor, constant: -12),
      capsule.leadingAnchor.constraint(equalTo: leadingAnchor),
      capsule.topAnchor.constraint(equalTo: topAnchor),
      capsule.heightAnchor.constraint(equalToConstant: height),
      stack.leadingAnchor.constraint(equalTo: capsule.contentView.leadingAnchor, constant: 4),
      stack.trailingAnchor.constraint(equalTo: capsule.contentView.trailingAnchor, constant: -4),
      stack.topAnchor.constraint(equalTo: capsule.contentView.topAnchor, constant: 4),
      stack.bottomAnchor.constraint(equalTo: capsule.contentView.bottomAnchor, constant: -4),
    ])
    rebuildButtons()
    observation = controller.observe(\.selectedViewController) { [weak self] _, _ in
      MainActor.assumeIsolated {
        self?.updateSelection(animated: true)
        self?.applyPlacement()
        // Lazy tabs mount their navigation stack/split on the next tick after selection.
        DispatchQueue.main.async { self?.applyPlacement() }
      }
    }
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

  /// The iPhone Duo's system rail holds the tab bar, like apps/mobile's: the floating capsule steps
  /// aside, and compose moves into the bar of a screen that asks for it (UIKit lifts it into the rail).
  /// Whether this device has a hinge (the iPhone Duo), which always holds its tabs in the rail.
  /// The vertical bar edge alone can't decide it: hiding the tab bar leaves no bar on that edge,
  /// so a launch that read "no rail" kept the tabs hidden until the next fold.
  private static var hasHinge = false

  private var usesRail: Bool {
    if Self.hasHinge { return true }
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      // The tab bar controller's traits settle before this overlay's, which can still be the
      // window's launch traits when placement first runs.
      switch (controller?.traitCollection ?? traitCollection).verticalBarEdge {
      case .leading, .trailing: return true
      default: return false
      }
    }
    #endif
    return false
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
    if window != nil { applyPlacement() }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    if window != nil { applyPlacement() }
  }

  /// Window bottom safe area (home indicator only, independent of tab bar insets).
  private func windowBottomInset(for controller: UITabBarController) -> CGFloat {
    controller.view.window?.safeAreaInsets.bottom ?? controller.view.safeAreaInsets.bottom
  }

  /// Distance from the screen's bottom edge to the floating capsule's bottom edge.
  private func barBottomOffset(windowBottom: CGFloat) -> CGFloat {
    windowBottom > 0 ? max(12, windowBottom - 13) : 12
  }

  /// Extra bottom safe area needed above the window's bottom safe area so tab-root scroll views
  /// clear the floating capsule's top edge without double-counting the home indicator.
  private func extraTabRootBottomInset(for controller: UITabBarController) -> CGFloat {
    let windowBottom = windowBottomInset(for: controller)
    let barTop = barBottomOffset(windowBottom: windowBottom) + Self.height
    return max(0, barTop - windowBottom)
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

  /// Sidebar width when this floating tab bar should anchor inside a split view's sidebar column
  /// (iPad / regular width), or `nil` on compact phones where it spans the full width.
  private func expandedSidebarWidth(for controller: UITabBarController) -> CGFloat? {
    guard controller.traitCollection.horizontalSizeClass == .regular,
      controller.view.bounds.width >= 640
    else { return nil }
    let maxReasonable = min(440, controller.view.bounds.width * 0.5)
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
        measured = 336
      }
      return max(280, min(maxReasonable, measured))
    }
    // Keep the floating dock anchored at bottom-left on regular widths even before a lazy tab's
    // split view finishes its first layout pass or on full-width tabs like Usage.
    return min(maxReasonable, 336)
  }

  fileprivate func applyPlacement(animated: Bool = false) {
    guard let controller else { return }
    let rail = usesRail
    appliedRail = rail
    let hidden = rail || Self.pushed
    // On iOS 18+, setTabBarHidden removes UIKit's native tab-bar safe-area reservation from child
    // view controllers; tabBar.isHidden alone leaves that inset active and double-insets screens.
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
    if let leadingConstraint, let trailingConstraint, let widthConstraint {
      let sidebarWidth = rail ? nil : expandedSidebarWidth(for: controller)
      appliedSidebarWidth = sidebarWidth
      if let sidebarWidth {
        let targetWidth = max(248, sidebarWidth - 32)
        if trailingConstraint.isActive { trailingConstraint.isActive = false }
        if leadingConstraint.constant != 16 { leadingConstraint.constant = 16 }
        if widthConstraint.constant != targetWidth { widthConstraint.constant = targetWidth }
        if !widthConstraint.isActive { widthConstraint.isActive = true }
      } else {
        if widthConstraint.isActive { widthConstraint.isActive = false }
        if leadingConstraint.constant != 28 { leadingConstraint.constant = 28 }
        if !trailingConstraint.isActive { trailingConstraint.isActive = true }
      }
    }
    let windowBottom = windowBottomInset(for: controller)
    let bottomOffset = barBottomOffset(windowBottom: windowBottom)
    if bottomConstraint?.constant != -bottomOffset {
      bottomConstraint?.constant = -bottomOffset
    }
    syncTabRootInsets()
    isUserInteractionEnabled = !hidden
    let apply = { self.alpha = hidden ? 0 : 1 }
    if animated { UIView.animate(withDuration: 0.2, animations: apply) } else { apply() }
    let next: RailCompose.Action? = rail ? (title, systemImage, { [onPress] in onPress.callAndForget(()) }) : nil
    if (RailCompose.action == nil) != (next == nil) {
      RailCompose.action = next
      NotificationCenter.default.post(name: RailCompose.changed, object: nil)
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
    // apps/mobile pins its tabs open; with the screens' lists registered for header minimization,
    // iOS would otherwise collapse the Duo's rail into a side handle on scroll.
    if #available(iOS 26.0, *) { controller.tabBarMinimizeBehavior = .never }
    // The Duo rail's system tab bar reads selectedImage; the capsule swaps it in updateSelection.
    for (index, child) in children.enumerated() {
      let name = index < selectedSystemImages.count ? selectedSystemImages[index] : ""
      child.tabBarItem.selectedImage = name.isEmpty ? nil : UIImage(systemName: name)
    }
    // A language switch installs again with the translated title, which rebuilds the button;
    // tab customization calls install again with the new order, so refresh buttons in place.
    if let existing = current, existing.controller === controller, existing.title == title {
      existing.rebuildButtons()
      existing.applyPlacement()
      return
    }
    current?.removeFromSuperview()
    let bar = ComposeTab(
      controller: controller, title: title, systemImage: systemImage, onPress: onPress)
    current = bar
    controller.view.addSubview(bar)
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      controller.registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
        [weak bar] (_: UITabBarController, _: UITraitCollection) in bar?.applyPlacement()
      }
    }
    #endif
    let initialOffset = bar.barBottomOffset(windowBottom: bar.windowBottomInset(for: controller))
    let leading = bar.leadingAnchor.constraint(
      equalTo: controller.view.safeAreaLayoutGuide.leadingAnchor, constant: 28)
    let trailing = bar.trailingAnchor.constraint(
      equalTo: controller.view.safeAreaLayoutGuide.trailingAnchor, constant: -16)
    let width = bar.widthAnchor.constraint(equalToConstant: 288)
    let bottom = bar.bottomAnchor.constraint(
      equalTo: controller.view.bottomAnchor, constant: -initialOffset)
    bar.leadingConstraint = leading
    bar.trailingConstraint = trailing
    bar.widthConstraint = width
    bar.bottomConstraint = bottom
    NSLayoutConstraint.activate([leading, trailing, bottom])
    bar.applyPlacement()
  }

  private func rebuildButtons() {
    buttons.forEach { $0.removeFromSuperview() }
    imageObservations = (controller?.viewControllers ?? []).map { child in
      child.tabBarItem.observe(\.image) { [weak self] _, _ in
        DispatchQueue.main.async { self?.rebuildButtons() }
      }
    }
    buttons = (controller?.viewControllers ?? []).enumerated().map { index, child in
      let button = UIButton(type: .system)
      button.setImage(Self.tabIcon(child.tabBarItem.image), for: .normal)
      button.accessibilityLabel = child.tabBarItem.title
      button.addAction(UIAction { [weak self] _ in self?.select(index) }, for: .primaryActionTriggered)
      stack.addArrangedSubview(button)
      return button
    }
    updateSelection(animated: false)
  }

  private static var renderedTabIcons: [ObjectIdentifier: UIImage] = [:]

  /// SF Symbols at the bar's weight; bundled images (apps/mobile's pull-request glyph) as 24 pt
  /// templates, the size apps/mobile's tab bar draws them.
  private static func tabIcon(_ image: UIImage?) -> UIImage? {
    guard let image else { return nil }
    if image.isSymbolImage {
      return image.applyingSymbolConfiguration(
        UIImage.SymbolConfiguration(pointSize: 19, weight: .medium))
    }
    let key = ObjectIdentifier(image)
    if let cached = renderedTabIcons[key] { return cached }
    let size = CGSize(width: 24, height: 24)
    let rendered = UIGraphicsImageRenderer(size: size).image { _ in
      image.draw(in: CGRect(origin: .zero, size: size))
    }.withRenderingMode(.alwaysTemplate)
    renderedTabIcons[key] = rendered
    return rendered
  }

  private func select(_ index: Int) {
    guard let controller, let children = controller.viewControllers,
      children.indices.contains(index)
    else { return }
    let child = children[index]
    if controller.delegate?.tabBarController?(controller, shouldSelect: child) == false { return }
    controller.selectedIndex = index
    controller.delegate?.tabBarController?(controller, didSelect: child)
    updateSelection(animated: true)
  }

  private func updateSelection(animated: Bool) {
    guard let controller, !usesRail else { return }
    let selected = controller.selectedIndex
    let children = controller.viewControllers ?? []
    for (index, button) in buttons.enumerated() {
      if children.indices.contains(index) {
        let item = children[index].tabBarItem
        let image = index == selected ? (item?.selectedImage ?? item?.image) : item?.image
        button.setImage(Self.tabIcon(image), for: .normal)
      }
      button.tintColor = index == selected ? .tintColor : .label
      button.accessibilityTraits = index == selected ? [.button, .selected] : .button
    }
    layoutIfNeeded()
    guard buttons.indices.contains(selected) else { return }
    let frame = buttons[selected].convert(buttons[selected].bounds, to: capsule.contentView)
    let apply = {
      self.selection.frame = frame
      self.selection.layer.cornerRadius = frame.height / 2
    }
    if animated { UIView.animate(withDuration: 0.25, animations: apply) } else { apply() }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let rail = usesRail
    // A launch-time read of the rail, split sidebar width, or window safe area can be stale; layout catches all three.
    let expectedOffset = controller.map { -barBottomOffset(windowBottom: windowBottomInset(for: $0)) }
    let expectedSidebar = rail ? nil : controller.flatMap { expandedSidebarWidth(for: $0) }
    if appliedRail != rail
      || appliedSidebarWidth != expectedSidebar
      || (!rail && expectedOffset != nil && bottomConstraint?.constant != expectedOffset)
    {
      applyPlacement()
    } else if !rail {
      syncTabRootInsets()
    }
    // On iPhone Duo, the system rail owns the tabs while this floating capsule stays hidden.
    guard !rail else { return }
    if buttons.count != (controller?.viewControllers?.count ?? 0) { rebuildButtons() }
    updateSelection(animated: false)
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

/// Compose for the tab roots' navigation bars while the Duo's rail holds the tab bar.
@MainActor
enum RailCompose {
  typealias Action = (title: String, systemImage: String, run: () -> Void)
  static let changed = Notification.Name("T3RailComposeChanged")
  static var action: Action?
}
