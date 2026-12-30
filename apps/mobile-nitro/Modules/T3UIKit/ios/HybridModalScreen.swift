internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

/// A route nitro-ui-navigation would push, presented instead as a sheet or full-screen modal.
/// Its own view is an empty placeholder in the presenting tree; its children go in the presented
/// controller, which UIKit sizes, so the screen's layout must match `viewController`'s size.
final class HybridModalScreen: HybridModalScreenSpec {
  typealias AllowedChildrenType = any View

  let view = UIView()
  let layoutNode = LayoutNode()
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []
  let viewController: any HybridViewControllerSpec
  private let container: ModalScreenController

  var parentReference: (any HybridViewSpec)? {
    didSet {
      if parentReference == nil {
        try? dismiss()
      } else if oldValue == nil {
        container.wantsPresented = true
        DispatchQueue.main.async { [container] in container.presentWhenIdle() }
      }
    }
  }

  var presentation = "formSheet" {
    didSet { container.presentation = presentation }
  }

  var detents: [Double] = [] {
    didSet {
      guard detents != oldValue else { return }
      container.detentFractions = detents
      needsSheetUpdate = true
    }
  }

  /// Only Android sheets shrink to their content.
  var fitsContent = false

  private var needsSheetUpdate = false

  override init() throws {
    let content = try HybridViewController()
    viewController = content
    container = ModalScreenController(content: content.viewController)
    try super.init()
    view.isHidden = true
    view.isUserInteractionEnabled = false
  }

  func setOnDismiss(listener: (any Callback<(), Void>)?) throws {
    container.onDismiss = listener
  }

  func dismiss() throws {
    container.dismissShowingSnapshot()
  }

  func afterUpdate() throws {
    // Each navigator commit updates this host; the group's root may have been replaced since.
    if container.presentingViewController != nil {
      DispatchQueue.main.async { [container] in container.installCloseButton() }
    }
    // Before it presents, presentWhenIdle reads the props; reading the sheet controller sooner
    // would make UIKit build it for the default presentation style.
    guard needsSheetUpdate, container.presentingViewController != nil else { return }
    needsSheetUpdate = false
    container.sheetPresentationController?.animateChanges { [container] in container.updateSheet() }
  }

  func setFrame(frame: Frame) throws {
    // UIKit sizes the presented controller; the placeholder stays empty.
  }

  func appendChild(child: any HybridViewSpec) throws {
    viewController.viewController.view.addSubview(child.view)
    child.parentReference = self
  }

  func insertBefore(child: any HybridViewSpec, beforeChild: any HybridViewSpec) throws {
    if child === beforeChild { return }
    viewController.viewController.view.insertSubview(child.view, belowSubview: beforeChild.view)
    child.parentReference = self
  }

  func removeChild(child: any HybridViewSpec) throws {
    child.view.removeFromSuperview()
    child.parentReference = nil
  }
}

/// The controller UIKit presents, holding the Nitro content controller as its child.
/// Whether a sheet, picker, alert or share sheet is on top. A route's own screen is not one: its
/// route decides which shortcuts it takes. Nor is an active search bar, which UIKit also presents.
@MainActor
func isScreenCoveredByPresentation() -> Bool {
  guard let top = topViewController(), top.presentingViewController != nil else { return false }
  return !(top is ModalScreenController) && !(top is UISearchController)
}

private final class ModalScreenController: UIViewController, UIAdaptivePresentationControllerDelegate {
  private let content: UIViewController
  var presentation = "formSheet"
  var detentFractions: [Double] = []
  var onDismiss: (any Callback<(), Void>)?
  /// False once JS dismisses it, so a presentation still waiting for the presenter never runs.
  var wantsPresented = false

  init(content: UIViewController) {
    self.content = content
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    addChild(content)
    content.view.frame = view.bounds
    content.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(content.view)
    content.didMove(toParent: self)
  }

  /// Presents over the window's top controller once no transition is running there.
  func presentWhenIdle() {
    guard wantsPresented, presentingViewController == nil else { return }
    guard let presenter = Self.topViewController() else { return }
    if let coordinator = presenter.transitionCoordinator {
      coordinator.animate(alongsideTransition: nil) { [weak self] _ in
        DispatchQueue.main.async { self?.presentWhenIdle() }
      }
      return
    }
    switch presentation {
    case "fullScreenModal": modalPresentationStyle = .fullScreen
    case "pageSheet": modalPresentationStyle = .pageSheet
    default: modalPresentationStyle = .formSheet
    }
    presentationController?.delegate = self
    updateSheet()
    installCloseButton()
    presenter.present(self, animated: true)
  }

  func updateSheet() {
    guard modalPresentationStyle != .fullScreen, let sheet = sheetPresentationController else { return }
    let detents = detentFractions.map { fraction -> UISheetPresentationController.Detent in
      if fraction >= 1 { return .large() }
      return .custom(identifier: UISheetPresentationController.Detent.Identifier("t3.\(fraction)")) {
        context in context.maximumDetentValue * CGFloat(fraction)
      }
    }
    sheet.detents = detents.isEmpty ? [.large()] : detents
    sheet.prefersGrabberVisible = true
  }

  /// apps/mobile's sheets and modals close from their header; the root screen gets that button
  /// unless it set its own leading item. Inspector sheets (`inspectorSheet`) supply their own
  /// trailing close button via NavigationBar, matching apps/mobile's WorkspaceInspectorSheet.
  func installCloseButton() {
    guard presentation != "inspectorSheet" else { return }
    guard let navigation = Self.firstNavigationController(in: content) else { return }
    if let coordinator = navigation.transitionCoordinator {
      coordinator.animate(alongsideTransition: nil) { [weak self] _ in
        DispatchQueue.main.async { self?.installCloseButton() }
      }
      return
    }
    guard let root = navigation.viewControllers.first, root !== closeButtonRoot,
      root.navigationItem.leftBarButtonItem == nil
    else { return }
    closeButtonRoot = root
    if #available(iOS 26.0, *) {
      let close = UIBarButtonItem(
        image: UIImage(systemName: "xmark"),
        primaryAction: UIAction { [weak self] _ in self?.onDismiss?.callAndForget(()) })
      close.accessibilityLabel = "Close"
      close.sharesBackground = false
      root.navigationItem.leftBarButtonItem = close
      // apps/mobile's form sheets default to standard centered titles unless they host search.
      if root.navigationItem.searchController == nil {
        root.navigationItem.style = .navigator
      }
    } else {
      root.navigationItem.leftBarButtonItem = UIBarButtonItem(
        systemItem: .close,
        primaryAction: UIAction { [weak self] _ in self?.onDismiss?.callAndForget(()) })
    }
  }

  private weak var closeButtonRoot: UIViewController?

  /// UIKit drives the sheet from its content scroll view: pulling a list scrolled to its top
  /// lowers the sheet a detent. A custom container doesn't forward it, so this finds the visible
  /// screen's list, as react-native-screens' sheets get it for free.
  override func contentScrollView(for edge: NSDirectionalRectEdge) -> UIScrollView? {
    guard let top = Self.firstNavigationController(in: content)?.topViewController else {
      return super.contentScrollView(for: edge)
    }
    if let registered = top.contentScrollView(for: edge) { return registered }
    return Self.firstVerticalScrollView(in: top.view)
  }

  #if canImport(UIKit, _version: 9127.0.85)
  /// apps/mobile's sheets prefer horizontal bars (sheetPrefersHorizontalBars): on the iPhone Duo
  /// they span the rail instead of insetting their content beside it. Full-screen modals keep it.
  @available(iOS 27.1, *)
  override var preferredVerticalBarBehavior: UIVerticalBarBehavior {
    modalPresentationStyle == .fullScreen ? .automatic : .disabled
  }

  @available(iOS 27.1, *)
  override var childForPreferredVerticalBarBehavior: UIViewController? { nil }
  #endif

  /// React unmounts the content right after this, so a snapshot stands in while it slides away.
  func dismissShowingSnapshot() {
    let wasRequested = wantsPresented
    wantsPresented = false
    guard wasRequested, let presenting = presentingViewController, !isBeingDismissed else { return }
    if let snapshot = view.snapshotView(afterScreenUpdates: false) {
      snapshot.frame = view.bounds
      view.addSubview(snapshot)
    }
    // Dismissing a lower modal takes this one with it.
    guard !presenting.isBeingDismissed else { return }
    if let coordinator = transitionCoordinator {
      coordinator.animate(alongsideTransition: nil) { [weak self] _ in
        DispatchQueue.main.async { self?.finishDismissal() }
      }
      return
    }
    presenting.dismiss(animated: true)
  }

  private func finishDismissal() {
    guard let presenting = presentingViewController, !isBeingDismissed,
      !presenting.isBeingDismissed
    else { return }
    presenting.dismiss(animated: true)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    wantsPresented = false
    onDismiss?.callAndForget(())
  }

  private static func firstNavigationController(in controller: UIViewController) -> UINavigationController? {
    for child in controller.children {
      if let navigation = child as? UINavigationController { return navigation }
      if let nested = firstNavigationController(in: child) { return nested }
    }
    return nil
  }

  private static func firstVerticalScrollView(in view: UIView) -> UIScrollView? {
    var queue: [UIView] = [view]
    while !queue.isEmpty {
      let next = queue.removeFirst()
      if next !== view && (next.isHidden || next.alpha < 0.01) { continue }
      if let scrollView = next as? UIScrollView, !(scrollView is UITextView), !scrollView.isHidden,
        scrollView.bounds.height > scrollView.bounds.width * 0.5
      {
        return scrollView
      }
      queue.append(contentsOf: next.subviews)
    }
    return nil
  }

  private static func topViewController() -> UIViewController? {
    let window = UIApplication.shared.connectedScenes
      .compactMap { ($0 as? UIWindowScene)?.keyWindow }
      .first
    var top = window?.rootViewController
    while let presented = top?.presentedViewController, !presented.isBeingDismissed {
      top = presented
    }
    return top
  }
}
