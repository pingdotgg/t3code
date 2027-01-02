internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridNavigationBarItems: HybridNavigationBarItemsSpec {
  typealias AllowedChildrenType = Never

  let view = NavigationBarItemsView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var searchPlaceholder: String? {
    didSet { view.searchPlaceholder = searchPlaceholder }
  }

  var filters: [NavigationFilter] = [] {
    didSet { view.filters = filters }
  }

  var actions: [NavigationAction] = [] {
    didSet { view.actions = actions }
  }

  var menuItems: [NavigationMenuItem] = [] {
    didSet { view.menuItems = menuItems }
  }

  var menuTitle: String? {
    didSet { view.menuTitle = menuTitle }
  }

  var leadingTitle: String? {
    didSet { view.leadingTitle = leadingTitle }
  }

  var leadingTitleBrand: Bool = false {
    didSet { view.leadingTitleBrand = leadingTitleBrand }
  }

  var titleMenu: [NavigationFilter] = [] {
    didSet { view.titleMenu = titleMenu }
  }

  var leadingSubtitle: String? {
    didSet { view.leadingSubtitle = leadingSubtitle }
  }

  var railCompose: Bool = false {
    didSet { view.railCompose = railCompose }
  }

  var materialBackground: Bool = false {
    didSet { view.materialBackground = materialBackground }
  }

  var minimization: String = "automatic" {
    didSet { view.minimization = minimization }
  }

  var statusTitle: String? {
    didSet { view.statusTitle = statusTitle }
  }

  var statusProgress: Bool = false {
    didSet { view.statusProgress = statusProgress }
  }

  var statusSymbol: String = "" {
    didSet { view.statusSymbol = statusSymbol }
  }

  var statusColor: String = "" {
    didSet { view.statusColor = cssColor(statusColor) }
  }

  var statusIconColor: String = "" {
    didSet { view.statusIconColor = cssColor(statusIconColor) }
  }

  func afterUpdate() {
    view.applyIfNeeded()
  }

  func setOnStatusTitlePressed(listener: (any Callback<(), Void>)?) throws {
    view.onStatusTitlePressed = listener
  }

  func setOnTitleMenuSelected(listener: (any Callback<(String), Void>)?) throws {
    view.onTitleMenuSelected = listener
  }

  func setOnSearchTextChanged(listener: (any Callback<(String), Void>)?) throws {
    view.onSearchTextChanged = listener
  }

  func setOnSearchActiveChanged(listener: (any Callback<(Bool), Void>)?) throws {
    view.onSearchActiveChanged = listener
  }

  func setOnSearchSubmitted(listener: (any Callback<(String), Void>)?) throws {
    view.onSearchSubmitted = listener
  }

  func setSearchText(text: String) throws {
    view.setSearchText(text)
  }

  func setOnActionSelected(listener: (any Callback<(String), Void>)?) throws {
    view.onActionSelected = listener
  }

  func setOnFilterSelected(listener: (any Callback<(String), Void>)?) throws {
    view.onFilterSelected = listener
  }
}

/// Zero-size; once in a window it configures the navigation item of the screen hosting it.
final class NavigationBarItemsView: UIView, UISearchResultsUpdating, UISearchControllerDelegate,
  UISearchBarDelegate
{
  private var dirty = true
  var searchPlaceholder: String? { didSet { if searchPlaceholder != oldValue { dirty = true } } }
  var filters: [NavigationFilter] = [] { didSet { dirty = true } }
  var onSearchTextChanged: (any Callback<(String), Void>)?
  var onSearchActiveChanged: (any Callback<(Bool), Void>)?
  var onSearchSubmitted: (any Callback<(String), Void>)?
  var actions: [NavigationAction] = [] { didSet { dirty = true } }
  var menuItems: [NavigationMenuItem] = [] { didSet { dirty = true } }
  var menuTitle: String? { didSet { if menuTitle != oldValue { dirty = true } } }
  var onFilterSelected: (any Callback<(String), Void>)?
  var onActionSelected: (any Callback<(String), Void>)?
  var leadingTitle: String? { didSet { if leadingTitle != oldValue { dirty = true } } }
  var leadingTitleBrand = false { didSet { if leadingTitleBrand != oldValue { dirty = true } } }
  var titleMenu: [NavigationFilter] = [] { didSet { dirty = true } }
  var leadingSubtitle: String? { didSet { if leadingSubtitle != oldValue { dirty = true } } }
  var railCompose = false { didSet { if railCompose != oldValue { dirty = true } } }
  var materialBackground = false { didSet { if materialBackground != oldValue { dirty = true } } }
  var minimization = "automatic" { didSet { if minimization != oldValue { dirty = true } } }
  var onTitleMenuSelected: (any Callback<(String), Void>)?
  var statusTitle: String? { didSet { if statusTitle != oldValue { dirty = true } } }
  var statusProgress = false { didSet { if statusProgress != oldValue { dirty = true } } }
  var statusSymbol = "" { didSet { if statusSymbol != oldValue { dirty = true } } }
  var statusColor: UIColor? { didSet { if statusColor != oldValue { dirty = true } } }
  var statusIconColor: UIColor? { didSet { if statusIconColor != oldValue { dirty = true } } }
  var onStatusTitlePressed: (any Callback<(), Void>)?
  private var searchController: UISearchController?
  private weak var pendingDeferredSearch: UISearchController?
  private var filterButton: UIBarButtonItem?
  private var actionButtons: [UIBarButtonItem] = []
  private var appliedActionKey: String?
  private var appliedHasMenu = false
  private var appliedGroupedTrailing = false
  private var appliedBottomFilter = false
  private var ownsBottomSearchToolbar = false
  private var keyboardVisible = false
  private var keyboardDismissItems: [UIBarButtonItem] = []

  private var composeButton: UIBarButtonItem?
  private var toolbarComposeButton: UIBarButtonItem?

  override init(frame: CGRect) {
    super.init(frame: frame)
    isHidden = true
    isUserInteractionEnabled = false
    NotificationCenter.default.addObserver(
      self, selector: #selector(railComposeChanged), name: WorkspaceComposeAction.changed, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(railComposeChanged), name: ComposeTab.splitLayoutChanged, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(railComposeChanged), name: ComposeTab.chromePostureChanged, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(handleKeyboardFrameChange(_:)),
      name: UIResponder.keyboardWillShowNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(handleKeyboardFrameChange(_:)),
      name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(handleKeyboardWillHide),
      name: UIResponder.keyboardWillHideNotification, object: nil)
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
        (view: NavigationBarItemsView, _: UITraitCollection) in
        view.dirty = true
        view.applyIfNeeded()
      }
    }
    #endif
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  @objc private func railComposeChanged() {
    dirty = true
    applyIfNeeded()
  }

  @objc private func handleKeyboardFrameChange(_ notification: Notification) {
    guard let window,
      let endFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
    else { return }
    // Hardware keyboards on Simulator / iPad emit a tiny (<80 pt) shortcut bar; only show the
    // Duo rail keyboard-dismiss button when an actual software keyboard overlaps the window.
    let converted = window.convert(endFrame, from: nil)
    let overlap = max(0, window.bounds.maxY - converted.minY)
    let nextVisible = endFrame.height > 80 && overlap > 80
    guard nextVisible != keyboardVisible else { return }
    keyboardVisible = nextVisible
    dirty = true
    applyIfNeeded()
  }

  @objc private func handleKeyboardWillHide() {
    guard keyboardVisible else { return }
    keyboardVisible = false
    dirty = true
    applyIfNeeded()
  }

  func applyIfNeeded() {
    guard dirty else { return }
    dirty = false
    apply()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      removeItems()
    } else {
      ComposeTab.refreshTabRootInsets()
      apply()
      // The screen's list is often added after this view; register it once it exists.
      registerAttempts = 0
      DispatchQueue.main.async { [weak self] in self?.registerContentScrollView() }
    }
  }

  /// The navigation item this view last configured, so it can take its items back out when the
  /// screen swaps it for another (e.g. the forge tab switching between PRs and issues).
  private weak var configuredItem: UINavigationItem?
  private weak var configuredController: UIViewController?
  private var appliedSubtitle: String?
  private weak var appliedTitleView: UIView?
  private var appliedToolbarItems: [UIBarButtonItem]?

  private func removeItems() {
    if ownsBottomSearchToolbar, let controller = configuredController {
      let stillOwnsToolbar =
        appliedToolbarItems == nil || controller.toolbarItems == appliedToolbarItems
      if stillOwnsToolbar {
        controller.toolbarItems = nil
      }
      ownsBottomSearchToolbar = false
      appliedBottomFilter = false
      appliedToolbarItems = nil
      if stillOwnsToolbar, let nav = controller.navigationController,
        nav.topViewController?.toolbarItems?.isEmpty != false
      {
        nav.setToolbarHidden(true, animated: false)
      }
    }
    guard let item = configuredItem else {
      configuredController = nil
      return
    }
    let mine: [UIBarButtonItem] =
      actionButtons
      + keyboardDismissItems
      + [filterButton, composeButton].compactMap { $0 }
    item.rightBarButtonItems = item.rightBarButtonItems?.filter { button in
      !mine.contains { $0 === button }
    }
    item.leftBarButtonItems = item.leftBarButtonItems?.filter { button in
      !mine.contains { $0 === button }
    }
    if let appliedTitleView, item.titleView === appliedTitleView {
      item.titleView = nil
    }
    if let searchController, item.searchController === searchController {
      item.searchController = nil
    }
    pendingDeferredSearch = nil
    if #available(iOS 26.0, *), let appliedSubtitle, item.subtitle == appliedSubtitle {
      item.subtitle = nil
    }
    appliedSubtitle = nil
    appliedTitleView = nil
    actionButtons = []
    keyboardDismissItems = []
    appliedActionKey = nil
    appliedHasMenu = false
    appliedGroupedTrailing = false
    filterButton = nil
    composeButton = nil
    configuredItem = nil
    configuredController = nil
    dirty = true
  }

  private func hostViewController() -> UIViewController? {
    var responder: UIResponder? = self
    while let next = responder?.next {
      if let controller = next as? UIViewController { return controller }
      responder = next
    }
    return nil
  }

  private func applyBackground(_ item: UINavigationItem) {
    guard materialBackground else {
      if item.standardAppearance === materialAppearance { item.standardAppearance = nil }
      if item.scrollEdgeAppearance === materialAppearance { item.scrollEdgeAppearance = nil }
      if item.compactScrollEdgeAppearance === materialAppearance {
        item.compactScrollEdgeAppearance = nil
      }
      return
    }
    let appearance = materialAppearance ?? {
      let appearance = UINavigationBarAppearance()
      appearance.configureWithDefaultBackground()
      appearance.backgroundEffect = UIBlurEffect(style: .systemChromeMaterial)
      // Keep the app's bar title font (AppDelegate), which the appearance would otherwise reset.
      appearance.titleTextAttributes = UINavigationBar.appearance().titleTextAttributes ?? [:]
      return appearance
    }()
    materialAppearance = appearance
    item.standardAppearance = appearance
    item.scrollEdgeAppearance = appearance
    item.compactScrollEdgeAppearance = appearance
  }

  private var materialAppearance: UINavigationBarAppearance?

  private var baseMinimization: String {
    minimization.hasSuffix(":standard") ? String(minimization.dropLast(":standard".count)) : minimization
  }

  private var prefersStandardItemStyle: Bool {
    minimization.hasSuffix(":standard")
  }

  /// UIKit minimizes the bar and shapes iOS 26 scroll-edge blur against the controller's content
  /// scroll view, so the screen's main list is registered here; Nitro's screens never set one.
  private func applyMinimization(_ item: UINavigationItem, controller: UIViewController) {
    if #available(iOS 26.0, *) {
      registerContentScrollView()
    }
    #if canImport(UIKit, _version: 9127.0.85)
    guard #available(iOS 27.0, *) else { return }
    var configuration = item.navigationBarMinimization
    // Matches apps/mobile's V5StackHeader: Duo resolves `automatic` to minimize on scroll, so the
    // tall unfolded portrait display opts out while short folded/landscape poses keep opt-ins.
    let posture = ComposeTab.currentPosture()
    let effective = posture == "duo-unfolded-portrait" ? "never" : baseMinimization
    switch effective {
    case "never": configuration.minimizationBehavior = .never
    case "scrollUp": configuration.minimizationBehavior = .onScrollUp
    default: configuration.minimizationBehavior = .automatic
    }
    if item.navigationBarMinimization != configuration {
      item.navigationBarMinimization = configuration
    }
    #endif
  }

  private var registerAttempts = 0

  private func registerContentScrollView() {
    guard window != nil, let controller = hostViewController() else { return }
    if let existing = controller.contentScrollView(for: .top),
      existing.isDescendant(of: controller.view),
      Self.isVisibleInHierarchy(existing, upTo: controller.view)
    {
      controller.setContentScrollView(ownsBottomSearchToolbar ? existing : nil, for: .bottom)
      applyScrollEdgeEffects(to: existing)
      return
    }
    if let scrollView = Self.firstVerticalScrollView(in: controller.view) {
      controller.setContentScrollView(scrollView, for: .top)
      controller.setContentScrollView(ownsBottomSearchToolbar ? scrollView : nil, for: .bottom)
      applyScrollEdgeEffects(to: scrollView)
      return
    }
    guard registerAttempts < 20 else { return }
    registerAttempts += 1
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
      self?.registerContentScrollView()
    }
  }

  /// Checks that neither `view` nor any ancestor up to `root` is hidden (e.g. React `<Activity mode="hidden">`).
  private static func isVisibleInHierarchy(_ view: UIView, upTo root: UIView) -> Bool {
    var cursor: UIView? = view
    while let current = cursor {
      if current.isHidden || current.alpha < 0.01 { return false }
      if current === root { return true }
      cursor = current.superview
    }
    return false
  }

  private static func firstVerticalScrollView(in view: UIView) -> UIScrollView? {
    var queue: [UIView] = [view]
    while !queue.isEmpty {
      let next = queue.removeFirst()
      if next !== view && (next.isHidden || next.alpha < 0.01) { continue }
      if let scrollView = next as? UIScrollView, !(scrollView is UITextView),
        scrollView.bounds.height > scrollView.bounds.width * 0.5
      {
        return scrollView
      }
      queue.append(contentsOf: next.subviews)
    }
    return nil
  }

  /// Matches apps/mobile's nativeHeaderScrollEdgeEffects: soft top edge blur and hidden bottom
  /// edge effect on tabbed screens (kept automatic when a pushed screen hosts a bottom search bar).
  /// Never copies a static ancestor color onto scrollView.backgroundColor so live Light/Dark and
  /// custom theme switches recolor immediately without stale backgrounds.
  private func applyScrollEdgeEffects(to scrollView: UIScrollView) {
    if #available(iOS 26.0, *) {
      scrollView.topEdgeEffect.style = .soft
      if ownsBottomSearchToolbar {
        scrollView.bottomEdgeEffect.isHidden = false
        scrollView.bottomEdgeEffect.style = .automatic
      } else {
        scrollView.bottomEdgeEffect.isHidden = true
      }
      scrollView.leftEdgeEffect.isHidden = true
      scrollView.rightEdgeEffect.isHidden = true
    }
  }

  private enum SplitColumnKind {
    case primary, secondary, compact, inspector
  }

  private func splitColumn(for controller: UIViewController) -> (
    split: UISplitViewController, column: SplitColumnKind
  )? {
    guard let nav = controller.navigationController,
      let split = nav.splitViewController
    else { return nil }
    if #available(iOS 26.0, *), split.viewController(for: .inspector) === nav {
      return (split, .inspector)
    }
    if split.viewController(for: .secondary) === nav { return (split, .secondary) }
    if split.viewController(for: .primary) === nav { return (split, .primary) }
    if split.viewController(for: .compact) === nav { return (split, .compact) }
    return nil
  }

  /// A group narrows the list once its first choice, its "all", is off and another one is on.
  /// Settings also checks every environment while "all" is on.
  private var isFilterCustomized: Bool {
    Dictionary(grouping: filters, by: \.group).values.contains { group in
      group.first?.on == false && group.contains { $0.on }
    }
  }

  private static func isStandaloneAction(_ id: String) -> Bool {
    id == "inspector-close" || id == "maximize" || id == "host-pressure" || id == "devices"
      || id == "browser" || id.hasPrefix("__sep__:")
  }

  private func apply() {
    guard window != nil, let controller = hostViewController() else {
      dirty = true
      return
    }
    dirty = false
    let item = controller.navigationItem
    let itemChanged = configuredItem !== item
    configuredItem = item
    configuredController = controller

    if #available(iOS 26.0, *) {
      let desiredStyle: UINavigationItem.ItemStyle = prefersStandardItemStyle ? .navigator : .editor
      if item.style != desiredStyle {
        item.style = desiredStyle
        if let tv = item.titleView {
          item.titleView = nil
          item.titleView = tv
        }
      }
    }

    let columnInfo = splitColumn(for: controller)
    let inInspector = columnInfo?.column == .inspector
    let isPresentedModal =
      controller.presentingViewController != nil
      || controller.navigationController?.presentingViewController != nil
    let isRootOfColumn = controller.navigationController?.viewControllers.first === controller
    // A link can open a tab on one of its pages, and the tab's root is then pushed over that page
    // before the page is removed. Search given to the bottom toolbar meanwhile never returns to
    // the top bar, so a tab root waits for the transition before it takes its search.
    var searchPlaceholder = self.searchPlaceholder
    if railCompose, !isRootOfColumn, searchPlaceholder != nil, searchController == nil,
      let coordinator = controller.transitionCoordinator
    {
      searchPlaceholder = nil
      coordinator.animate(alongsideTransition: nil) { _ in
        // After the navigator has settled its stack.
        DispatchQueue.main.async { [weak self] in
          self?.dirty = true
          self?.applyIfNeeded()
        }
      }
    }
    let isWorkspaceTabRoot =
      isRootOfColumn && columnInfo?.column != .secondary && !inInspector && !isPresentedModal
    let posture = ComposeTab.currentPosture()
    let duoSidebarBottomSearch =
      posture == "duo-unfolded-landscape" && columnInfo?.column == .primary && !inInspector
    // Matches apps/mobile's AppBar (`duoBottomSearch`): on iPhone Duo, searchable inspector panes
    // (e.g. Thread Files in unfolded portrait, unfolded landscape, and compact sheet poses) host
    // search in the inspector's bottom Liquid Glass toolbar, whereas iPad keeps inspector search
    // in the top bar (`.automatic`).
    let duoInspectorBottomSearch = inInspector && ComposeTab.isDuoDevice
    // Matches apps/mobile's AppBar + useNativeMailSearchToolbar + V5StackHeader:
    // on standard iPhone (no vertical rail), pushed & modal screens hide the tab bar and host
    // search (plus their filter menu) in the native iOS 26 bottom Liquid Glass toolbar, while
    // workspace tab roots keep search as a top-right button because the tab bar occupies the bottom.
    // On folded iPhone Duo, UIKit keeps the vertical rail's workspace tabs visible on pushed
    // screens and draws them over toolbarItems, so Duo folded keeps pushed search in the bar while
    // modal sheets (no vertical rail) still get the bottom toolbar.
    let compactBottomSearch =
      !inInspector && !isWorkspaceTabRoot
      && (posture == "phone" || (isPresentedModal && ComposeTab.isDuoDevice))
    let usesBottomSearchToolbar =
      searchPlaceholder != nil
      && (duoSidebarBottomSearch || duoInspectorBottomSearch || compactBottomSearch)
    let filterInBottomToolbar =
      (compactBottomSearch || duoInspectorBottomSearch) && searchPlaceholder != nil
      && !filters.isEmpty

    if !filters.isEmpty, filterButton == nil {
      let button = UIBarButtonItem(
        image: UIImage(systemName: "line.3.horizontal.decrease"),
        menu: UIMenu(children: [
          UIDeferredMenuElement.uncached { [weak self] completion in
            completion(self?.filterMenuElements() ?? [])
          }
        ]))
      filterButton = button
    }
    filterButton?.image = UIImage(
      systemName: isFilterCustomized
        ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *), let filterButton {
      filterButton.axisBehavior = columnInfo?.column == .primary ? .horizontalOnly : .automatic
    }
    #endif

    if let searchPlaceholder {
      var search = searchController ?? makeSearchController()
      var deferSearchAttach = false
      item.hidesSearchBarWhenScrolling = false
      if #available(iOS 26.0, *) {
        let prevPlacement = item.preferredSearchBarPlacement
        let prevAllowsToolbar = item.searchBarPlacementAllowsToolbarIntegration
        let duoTopSearchButton =
          (posture == "duo-unfolded-portrait" && columnInfo?.column == .primary)
          || posture == "duo-folded"
          || ((posture == "duo-unfolded-landscape" || posture == "duo-unfolded-portrait")
            && columnInfo?.column == .secondary)
        if usesBottomSearchToolbar {
          item.searchBarPlacementAllowsToolbarIntegration = true
          item.preferredSearchBarPlacement = .integrated
        } else if inInspector {
          item.searchBarPlacementAllowsToolbarIntegration = true
          // Matches apps/mobile's ThreadFileNavigatorPane on iPad: inspector search uses automatic
          // placement below the header so the top-right inspector-close button stays separated.
          item.preferredSearchBarPlacement = .automatic
        } else if duoTopSearchButton || (posture == "phone" && isWorkspaceTabRoot) {
          // Matches apps/mobile's WorkspaceToolbar on iPhone, Duo unfolded portrait & Duo folded:
          // disable toolbar integration so the magnifying glass stays in the top bar.
          item.searchBarPlacementAllowsToolbarIntegration = false
          item.preferredSearchBarPlacement = .integratedButton
        } else {
          item.searchBarPlacementAllowsToolbarIntegration = true
          item.preferredSearchBarPlacement = .integratedButton
        }
        // UIKit caches toolbar-slot binding on UISearchController across fold/rotation placement
        // transitions; rebuild the search controller when leaving or entering .integrated mode.
        if item.searchController === search,
          prevPlacement != item.preferredSearchBarPlacement
            || prevAllowsToolbar != item.searchBarPlacementAllowsToolbarIntegration
        {
          let text = search.searchBar.text
          search = makeSearchController()
          search.searchBar.text = text
          item.searchController = nil
          if prevPlacement == .integrated && !usesBottomSearchToolbar {
            // Leaving the bottom toolbar: clear its search slot and attach on the next run-loop turn
            // so UIKit commits the nil removal before laying out the top search button.
            clearBottomSearchToolbar(for: controller)
            deferSearchAttach = true
          }
        }
      }
      search.searchBar.placeholder = searchPlaceholder
      if deferSearchAttach {
        pendingDeferredSearch = search
        let pendingSearch = search
        DispatchQueue.main.async { [weak self, weak item] in
          guard let self else { return }
          guard self.pendingDeferredSearch === pendingSearch else { return }
          self.pendingDeferredSearch = nil
          guard let item, self.window != nil,
            self.configuredItem === item, self.searchController === pendingSearch,
            self.searchPlaceholder != nil
          else { return }
          if item.searchController !== pendingSearch {
            item.searchController = pendingSearch
          }
        }
      } else if pendingDeferredSearch === search && !usesBottomSearchToolbar {
        // A deferred attach from an earlier pass is still pending; let it run after the nil removal.
      } else {
        pendingDeferredSearch = nil
        if item.searchController !== search { item.searchController = search }
      }
      if #available(iOS 26.0, *), usesBottomSearchToolbar {
        let searchSlot = item.searchBarPlacementBarButtonItem
        let desiredItems: [UIBarButtonItem]
        if filterInBottomToolbar, let filterButton {
          // Vertical rails keep fixed spaces at full length; only add 8 pt spacing on horizontal bars.
          desiredItems =
            !inInspector && ComposeTab.hasVerticalRail()
            ? [filterButton, searchSlot]
            : [filterButton, UIBarButtonItem.fixedSpace(8), searchSlot]
        } else if duoSidebarBottomSearch, let button = sidebarToolbarCompose() {
          desiredItems = [searchSlot, UIBarButtonItem.fixedSpace(0), button]
        } else {
          desiredItems = [searchSlot]
        }
        let needsUpdate =
          !ownsBottomSearchToolbar
          || appliedBottomFilter != filterInBottomToolbar
          || controller.toolbarItems?.contains(searchSlot) != true
          || desiredItems.count != controller.toolbarItems?.count
          || (filterInBottomToolbar && filterButton.map { controller.toolbarItems?.contains($0) != true } ?? false)
        if needsUpdate {
          controller.toolbarItems = desiredItems
          appliedToolbarItems = desiredItems
          appliedBottomFilter = filterInBottomToolbar
        }
        ownsBottomSearchToolbar = true
        syncToolbarVisibility(for: controller)
      } else {
        clearBottomSearchToolbar(for: controller)
      }
    } else {
      pendingDeferredSearch = nil
      if item.searchController === searchController {
        item.searchController = nil
      }
      // A sidebar list without search (Workflows) still carries compose in its bottom toolbar.
      if #available(iOS 26.0, *), duoSidebarBottomSearch, let button = sidebarToolbarCompose() {
        if !ownsBottomSearchToolbar || controller.toolbarItems?.last !== button
          || controller.toolbarItems?.count != 2
        {
          let items = [UIBarButtonItem.flexibleSpace(), button]
          controller.toolbarItems = items
          appliedToolbarItems = items
          appliedBottomFilter = false
        }
        ownsBottomSearchToolbar = true
        syncToolbarVisibility(for: controller)
      } else {
        clearBottomSearchToolbar(for: controller)
      }
    }

    applyTitle(item)
    if item.titleMenuProvider != nil, let bar = controller.navigationController?.navigationBar {
      TitleMenuTapArea.install(in: bar)
    }
    applyBackground(item)
    applyMinimization(item, controller: controller)

    // Action buttons sit right of the filter button, in their given order.
    // Inline menu buttons are encoded via action id "__menu__:<menuId>" paired with menuItems
    // prefixed "__menu__:<menuId>:". Unprefixed menuItems render a trailing ellipsis menu.
    // On iPhone Duo, UIKit's vertical rail never overflows and slides extra tools under the tabs,
    // so >1 trailing tools collapse into a single "More actions" menu (matching apps/mobile's AppBar).
    let unprefixedMenuItems = menuItems.filter { !$0.id.hasPrefix("__menu__:") }
    let hasOverflowMenu = !unprefixedMenuItems.isEmpty
    let totalTrailingTools = actions.count + (hasOverflowMenu ? 1 : 0)
    let groupTrailing =
      ComposeTab.isDuoDevice && !inInspector && !isPresentedModal && totalTrailingTools > 1
    let actionKey = actions.map { "\($0.id)|\($0.title)|\($0.systemImage)" }.joined(separator: "\u{1F}")
    let buttonsChanged =
      appliedActionKey != actionKey || appliedHasMenu != hasOverflowMenu
      || appliedGroupedTrailing != groupTrailing || itemChanged
    if buttonsChanged {
      appliedActionKey = actionKey
      appliedHasMenu = hasOverflowMenu
      appliedGroupedTrailing = groupTrailing
      let others = (item.rightBarButtonItems ?? []).filter { button in
        !actionButtons.contains { $0 === button }
      }
      if groupTrailing {
        let deferred = UIMenu(children: [
          UIDeferredMenuElement.uncached { [weak self] completion in
            completion(self?.groupedDuoMenuElements() ?? [])
          }
        ])
        let button = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: deferred)
        button.accessibilityLabel = "More actions"
        actionButtons = [button]
      } else {
        actionButtons = actions.map { action in
          let button: UIBarButtonItem
          if action.id.hasPrefix("__menu__:") {
            let menuKey = action.id
            let menuTitle = action.title
            let deferred = UIMenu(children: [
              UIDeferredMenuElement.uncached { [weak self] completion in
                completion(self?.encodedMenuElements(for: menuKey, title: menuTitle) ?? [])
              }
            ])
            button = UIBarButtonItem(image: UIImage(systemName: action.systemImage), menu: deferred)
          } else {
            button = UIBarButtonItem(
              image: UIImage(systemName: action.systemImage),
              primaryAction: UIAction(title: action.title) { [weak self] _ in
                self?.onActionSelected?.callAndForget(action.id)
              })
          }
          button.accessibilityLabel = action.title
          if #available(iOS 26.0, *), Self.isStandaloneAction(action.id) {
            button.sharesBackground = false
          }
          return button
        }
        if hasOverflowMenu {
          let deferred = UIMenu(children: [
            UIDeferredMenuElement.uncached { [weak self] completion in
              completion(self?.moreMenuElements() ?? [])
            }
          ])
          let button = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: deferred)
          button.accessibilityLabel = menuTitle ?? "More"
          actionButtons.append(button)
        }
      }
      item.rightBarButtonItems = actionButtons.reversed() + others
    } else if !groupTrailing, hasOverflowMenu, let menuButton = actionButtons.last {
      let nextLabel = menuTitle ?? "More"
      if menuButton.accessibilityLabel != nextLabel {
        menuButton.accessibilityLabel = nextLabel
      }
    }

    if filters.isEmpty || filterInBottomToolbar {
      if let filterButton, item.rightBarButtonItems?.contains(filterButton) == true {
        item.rightBarButtonItems = item.rightBarButtonItems?.filter { $0 !== filterButton }
      }
    } else if let button = filterButton {
      if item.rightBarButtonItems?.contains(button) != true {
        item.rightBarButtonItems = (item.rightBarButtonItems ?? []) + [button]
      }
    }
    applyCompose(
      item, controller: controller, columnInfo: columnInfo, posture: posture,
      inInspector: inInspector, isPresentedModal: isPresentedModal)
    applyKeyboardDismiss(
      item, controller: controller, columnInfo: columnInfo, inInspector: inInspector,
      isPresentedModal: isPresentedModal)
  }

  private func syncToolbarVisibility(for controller: UIViewController) {
    guard let nav = controller.navigationController else { return }
    let applyTop = { [weak nav] in
      guard let nav, let top = nav.topViewController else { return }
      let shouldHide = top.toolbarItems?.isEmpty != false
      if nav.isToolbarHidden != shouldHide {
        nav.setToolbarHidden(shouldHide, animated: false)
      }
    }
    if nav.topViewController === controller {
      applyTop()
    }
    if let coordinator = controller.transitionCoordinator {
      coordinator.animate(alongsideTransition: nil) { _ in applyTop() }
    }
  }

  private func clearBottomSearchToolbar(for controller: UIViewController) {
    if ownsBottomSearchToolbar {
      let stillOwnsToolbar =
        appliedToolbarItems == nil || controller.toolbarItems == appliedToolbarItems
      ownsBottomSearchToolbar = false
      appliedBottomFilter = false
      appliedToolbarItems = nil
      if stillOwnsToolbar {
        controller.toolbarItems = nil
      }
    }
    syncToolbarVisibility(for: controller)
  }

  /// Places compose in this screen's bar where no sidebar or floating tab bar carries it:
  /// - Duo folded: workspace tab roots' trailing bar (UIKit lifts it into the vertical rail); never on pushed screens.
  /// - Duo unfolded landscape: full-width tab roots' trailing bar (Usage), which have no sidebar.
  /// Split layouts keep compose in the sidebar (its tab bar or bottom toolbar), never in the detail column.
  private func applyCompose(
    _ item: UINavigationItem, controller: UIViewController,
    columnInfo: (split: UISplitViewController, column: SplitColumnKind)?,
    posture: String, inInspector: Bool, isPresentedModal: Bool
  ) {
    let isRootOfColumn = controller.navigationController?.viewControllers.first === controller
    let wantsTrailingCompose =
      railCompose
      && WorkspaceComposeAction.action != nil
      && !inInspector
      && !isPresentedModal
      && isRootOfColumn
      && (posture == "duo-folded" || (posture == "duo-unfolded-landscape" && columnInfo == nil))
    let withoutRight = (item.rightBarButtonItems ?? []).filter { $0 !== composeButton }
    if wantsTrailingCompose, let action = WorkspaceComposeAction.action {
      let button =
        composeButton
        ?? UIBarButtonItem(
          image: UIImage(systemName: action.systemImage),
          primaryAction: UIAction(title: action.title) { _ in WorkspaceComposeAction.action?.run() })
      button.accessibilityLabel = action.title
      if #available(iOS 26.0, *) { button.sharesBackground = false }
      composeButton = button
      // Matches apps/mobile's V5StackHeader: append compose after trailing actions so it sits
      // above More on vertical rails.
      item.rightBarButtonItems = withoutRight + [button]
    } else {
      if composeButton != nil { item.rightBarButtonItems = withoutRight }
      composeButton = nil
    }
  }

  /// The unfolded-landscape Duo sidebar's compose button, which sits in its bottom toolbar.
  @available(iOS 26.0, *)
  private func sidebarToolbarCompose() -> UIBarButtonItem? {
    guard railCompose, let action = WorkspaceComposeAction.action else { return nil }
    let button =
      toolbarComposeButton
      ?? UIBarButtonItem(
        image: UIImage(systemName: action.systemImage),
        primaryAction: UIAction(title: action.title) { _ in WorkspaceComposeAction.action?.run() })
    button.accessibilityLabel = action.title
    button.sharesBackground = false
    toolbarComposeButton = button
    return button
  }

  /// Matches apps/mobile's V5StackHeader: the Duo vertical bar has no keyboard accessory row, so
  /// it carries its own high-priority keyboard dismiss button while the keyboard is visible.
  private func applyKeyboardDismiss(
    _ item: UINavigationItem, controller: UIViewController,
    columnInfo: (split: UISplitViewController, column: SplitColumnKind)?,
    inInspector: Bool, isPresentedModal: Bool
  ) {
    let hasRail = ComposeTab.hasVerticalRail()
    let rootCompact = ComposeTab.rootTraitCollection()?.horizontalSizeClass == .compact
    let wantsDismiss =
      keyboardVisible && hasRail && !inInspector && !isPresentedModal
      && (columnInfo?.column != .primary || rootCompact)
    let withoutDismiss = (item.rightBarButtonItems ?? []).filter { button in
      !keyboardDismissItems.contains { $0 === button }
    }
    if wantsDismiss {
      if keyboardDismissItems.isEmpty {
        let dismiss = UIBarButtonItem(
          image: UIImage(systemName: "keyboard.chevron.compact.down"),
          primaryAction: UIAction(title: "Dismiss keyboard") { _ in
            UIApplication.shared.sendAction(
              #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
          })
        dismiss.accessibilityLabel = "Dismiss keyboard"
        if #available(iOS 26.0, *) { dismiss.sharesBackground = false }
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.0, *) { dismiss.visibilityPriority = .high }
        #endif
        keyboardDismissItems = [dismiss, UIBarButtonItem.flexibleSpace()]
      }
      // First, so it sits at the rail's far end and the screen's own buttons stay where they were.
      item.rightBarButtonItems = keyboardDismissItems + withoutDismiss
    } else if !keyboardDismissItems.isEmpty {
      item.rightBarButtonItems = withoutDismiss
      keyboardDismissItems = []
    }
  }

  /// UIKit's own title, leading in the editor style like apps/mobile's headers, with the pushed
  /// screen's subtitle (iOS 26) and UIKit's title menu. Both the brand wordmark (CompactBrandTitle)
  /// and offline/connecting status (WorkspaceConnectionTitle) occupy `item.titleView` so iOS 26
  /// never overflows a custom leftBarButtonItem into a trailing "More" button.
  private func applyTitle(_ item: UINavigationItem) {
    item.largeTitleDisplayMode = .never
    if let statusTitle {
      applyStatus(item, title: statusTitle)
      return
    }
    if item.titleView is StatusTitleView {
      item.titleView = nil
    }
    guard let leadingTitle else {
      item.titleMenuProvider = nil
      if item.titleView is BrandTitleView { item.titleView = nil }
      return
    }
    item.title = leadingTitle
    if #available(iOS 26.0, *) {
      item.subtitle = leadingSubtitle
      appliedSubtitle = leadingSubtitle
    }
    if leadingTitleBrand {
      if !(item.titleView is BrandTitleView) {
        let brand = BrandTitleView(accessibilityTitle: leadingTitle)
        item.titleView = brand
        appliedTitleView = brand
      } else {
        appliedTitleView = item.titleView
      }
    } else if item.titleView is BrandTitleView {
      item.titleView = nil
      appliedTitleView = nil
    }
    let choices = titleMenu
    item.titleMenuProvider =
      choices.isEmpty
      ? nil
      : { [weak self] _ in
        UIMenu(
          children: choices.map { choice in
            UIAction(title: choice.title, state: choice.on ? .on : .off) { _ in
              self?.onTitleMenuSelected?.callAndForget(choice.id)
            }
          })
      }
  }

  /// apps/mobile's WorkspaceConnectionTitle: rendered in `item.titleView` alongside the same
  /// AutoLayout + scroll-edge guide as BrandTitleView so it stays leading-aligned in `.editor` style.
  private func applyStatus(_ item: UINavigationItem, title: String) {
    item.title = ""
    if #available(iOS 26.0, *) {
      item.subtitle = nil
      item.attributedTitle = nil
    }
    item.titleMenuProvider = nil

    let appearing = !(item.titleView is StatusTitleView)
    let statusView = (item.titleView as? StatusTitleView) ?? StatusTitleView()
    let labelColor = statusColor ?? .secondaryLabel
    let iconColor = statusIconColor ?? labelColor
    statusView.configure(
      title: title,
      progress: statusProgress,
      symbol: statusSymbol.isEmpty ? "wifi.slash" : statusSymbol,
      labelColor: labelColor,
      iconColor: iconColor,
      onPress: { [weak self] in self?.onStatusTitlePressed?.callAndForget(()) }
    )
    if appearing {
      statusView.alpha = 0
      item.titleView = statusView
      appliedTitleView = statusView
      UIView.animate(withDuration: 0.25) { statusView.alpha = 1 }
    } else {
      appliedTitleView = statusView
    }
  }

  private func makeSearchController() -> UISearchController {
    let search = UISearchController(searchResultsController: nil)
    search.obscuresBackgroundDuringPresentation = false
    search.hidesNavigationBarDuringPresentation = false
    search.searchBar.autocapitalizationType = .none
    SearchFieldTint.track(search.searchBar)
    search.searchResultsUpdater = self
    search.delegate = self
    search.searchBar.delegate = self
    searchController = search
    return search
  }

  private func menuAction(for entry: NavigationMenuItem, emittedId: String) -> UIAction {
    var attributes: UIMenuElement.Attributes = []
    if entry.destructive { attributes.insert(.destructive) }
    if entry.disabled { attributes.insert(.disabled) }
    return UIAction(
      title: entry.title, subtitle: entry.subtitle,
      image: UIImage(systemName: entry.systemImage), attributes: attributes,
      state: entry.on ? .on : .off
    ) { [weak self] _ in
      self?.onActionSelected?.callAndForget(emittedId)
    }
  }

  private func encodedMenuElements(for menuKey: String, title: String) -> [UIMenuElement] {
    let prefix = "\(menuKey):"
    let matched = menuItems.filter { $0.id.hasPrefix(prefix) }
    let actions: [UIMenuElement] = matched.map { entry in
      let rawId = String(entry.id.dropFirst(prefix.count))
      return menuAction(for: entry, emittedId: rawId)
    }
    if !title.isEmpty {
      return [UIMenu(title: title, options: .displayInline, children: actions)]
    }
    return actions
  }

  private func moreMenuElements() -> [UIMenuElement] {
    let unprefixed = menuItems.filter { !$0.id.hasPrefix("__menu__:") }
    let actions: [UIMenuElement] = unprefixed.map { entry in
      menuAction(for: entry, emittedId: entry.id)
    }
    if let title = menuTitle, !title.isEmpty {
      return [UIMenu(title: title, options: .displayInline, children: actions)]
    }
    return actions
  }

  /// Combines all trailing actions, inline menus, and overflow menu items into one "More actions"
  /// menu on iPhone Duo so tools never overflow behind the vertical rail's workspace tabs.
  private func groupedDuoMenuElements() -> [UIMenuElement] {
    var elements: [UIMenuElement] = []
    for action in actions {
      if action.id.hasPrefix("__menu__:") {
        let children = encodedMenuElements(for: action.id, title: "")
        elements.append(
          UIMenu(
            title: action.title,
            image: UIImage(systemName: action.systemImage),
            children: children))
      } else {
        elements.append(
          UIAction(
            title: action.title,
            image: UIImage(systemName: action.systemImage)
          ) { [weak self] _ in
            self?.onActionSelected?.callAndForget(action.id)
          })
      }
    }
    let overflow = moreMenuElements()
    if !overflow.isEmpty {
      elements.append(contentsOf: overflow)
    }
    return elements
  }

  private func filterMenuElements() -> [UIMenuElement] {
    var groups: [String] = []
    for filter in filters where !groups.contains(filter.group) { groups.append(filter.group) }
    return groups.map { group in
      UIMenu(
        title: group, options: .displayInline,
        children: filters.filter { $0.group == group }.map { filter in
          UIAction(
            title: filter.title, image: filter.systemImage.flatMap { UIImage(systemName: $0) },
            state: filter.on ? .on : .off
          ) { [weak self] _ in
            self?.onFilterSelected?.callAndForget(filter.id)
          }
        })
    }
  }

  func updateSearchResults(for searchController: UISearchController) {
    onSearchTextChanged?.callAndForget(searchController.searchBar.text ?? "")
  }

  func searchBarSearchButtonClicked(_ searchBar: UISearchBar) {
    searchBar.resignFirstResponder()
    onSearchSubmitted?.callAndForget(searchBar.text ?? "")
  }

  func willPresentSearchController(_ searchController: UISearchController) {
    onSearchActiveChanged?.callAndForget(true)
  }

  func willDismissSearchController(_ searchController: UISearchController) {
    onSearchActiveChanged?.callAndForget(false)
  }

  func setSearchText(_ text: String) {
    guard let searchController else { return }
    searchController.searchBar.text = text
    onSearchTextChanged?.callAndForget(text)
  }
}

/// apps/mobile's CompactBrandTitle: the T3 wordmark (15 pt tall), "Code" in 21 pt medium, and the
/// build's stage badge, wrapped for iOS 26 UINavigationItem.titleView AutoLayout + scroll-edge fade.
private final class BrandTitleView: UIView {
  private let stack = UIStackView()

  init(accessibilityTitle: String) {
    super.init(frame: .zero)
    translatesAutoresizingMaskIntoConstraints = false
    isAccessibilityElement = true
    accessibilityLabel = accessibilityTitle
    accessibilityTraits = .header

    // Matches apps/mobile's RNSStackHeaderContentFactory: an empty native UILabel lets UIKit's
    // iOS 26 scroll-edge fade recognize a custom title view's geometry.
    if #available(iOS 26.0, *) {
      let scrollEdgeGuide = UILabel()
      scrollEdgeGuide.isAccessibilityElement = false
      scrollEdgeGuide.accessibilityElementsHidden = true
      scrollEdgeGuide.isUserInteractionEnabled = false
      scrollEdgeGuide.translatesAutoresizingMaskIntoConstraints = false
      addSubview(scrollEdgeGuide)
      NSLayoutConstraint.activate([
        scrollEdgeGuide.leadingAnchor.constraint(equalTo: leadingAnchor),
        scrollEdgeGuide.trailingAnchor.constraint(equalTo: trailingAnchor),
        scrollEdgeGuide.topAnchor.constraint(equalTo: topAnchor),
        scrollEdgeGuide.bottomAnchor.constraint(equalTo: bottomAnchor),
      ])
    }

    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = 6
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)

    let mark = UIImageView(image: UIImage(named: "T3Wordmark"))
    mark.tintColor = .label
    mark.contentMode = .scaleAspectFit
    mark.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      mark.heightAnchor.constraint(equalToConstant: 15),
      mark.widthAnchor.constraint(equalToConstant: 15 * 94.3941 / 56.96),
    ])

    let suffix = UILabel()
    suffix.attributedText = NSAttributedString(
      string: "Code",
      attributes: [
        .font: UIFont.systemFont(ofSize: 21, weight: .medium),
        .foregroundColor: UIColor.secondaryLabel,
        .kern: -0.5,
      ])
    suffix.setContentHuggingPriority(.required, for: .horizontal)
    suffix.setContentCompressionResistancePriority(.required, for: .horizontal)

    let badge = UILabel()
    badge.attributedText = NSAttributedString(
      string: Self.stageLabel.uppercased(),
      attributes: [
        .font: UIFont.systemFont(ofSize: 9, weight: .bold),
        .foregroundColor: UIColor.secondaryLabel,
        .kern: 0.9,
      ])
    badge.setContentHuggingPriority(.required, for: .horizontal)
    badge.setContentCompressionResistancePriority(.required, for: .horizontal)
    let pill = UIView()
    pill.backgroundColor = .tertiarySystemFill
    pill.layer.cornerCurve = .continuous
    pill.layer.cornerRadius = 8
    pill.translatesAutoresizingMaskIntoConstraints = false
    badge.translatesAutoresizingMaskIntoConstraints = false
    pill.addSubview(badge)
    NSLayoutConstraint.activate([
      badge.leadingAnchor.constraint(equalTo: pill.leadingAnchor, constant: 6),
      badge.trailingAnchor.constraint(equalTo: pill.trailingAnchor, constant: -6),
      badge.topAnchor.constraint(equalTo: pill.topAnchor, constant: 2),
      badge.bottomAnchor.constraint(equalTo: pill.bottomAnchor, constant: -2),
    ])

    stack.addArrangedSubview(mark)
    stack.addArrangedSubview(suffix)
    stack.addArrangedSubview(pill)

    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor),
      stack.centerYAnchor.constraint(equalTo: centerYAnchor),
      stack.topAnchor.constraint(greaterThanOrEqualTo: topAnchor),
      stack.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor),
      heightAnchor.constraint(greaterThanOrEqualToConstant: 32),
    ])
    setContentHuggingPriority(.required, for: .horizontal)
    setContentCompressionResistancePriority(.required, for: .horizontal)
  }

  override var intrinsicContentSize: CGSize {
    let fitted = stack.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    return CGSize(width: ceil(fitted.width), height: max(32, ceil(fitted.height)))
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  /// apps/mobile's resolveMobileStageLabel: "Dev" for development builds.
  private static var stageLabel: String {
    #if DEBUG
    return "Dev"
    #else
    return "Beta"
    #endif
  }
}

/// apps/mobile's WorkspaceConnectionTitle: a symbol or activity spinner + bold label,
/// tappable to open environment settings, hosted in `UINavigationItem.titleView`.
private final class StatusTitleView: UIView {
  private let stack = UIStackView()
  private let iconView = UIImageView()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let label = UILabel()
  private var onPress: (() -> Void)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    translatesAutoresizingMaskIntoConstraints = false
    isAccessibilityElement = true
    accessibilityHint = "Opens environment settings"
    accessibilityTraits = .button

    if #available(iOS 26.0, *) {
      let scrollEdgeGuide = UILabel()
      scrollEdgeGuide.isAccessibilityElement = false
      scrollEdgeGuide.accessibilityElementsHidden = true
      scrollEdgeGuide.isUserInteractionEnabled = false
      scrollEdgeGuide.translatesAutoresizingMaskIntoConstraints = false
      addSubview(scrollEdgeGuide)
      NSLayoutConstraint.activate([
        scrollEdgeGuide.leadingAnchor.constraint(equalTo: leadingAnchor),
        scrollEdgeGuide.trailingAnchor.constraint(equalTo: trailingAnchor),
        scrollEdgeGuide.topAnchor.constraint(equalTo: topAnchor),
        scrollEdgeGuide.bottomAnchor.constraint(equalTo: bottomAnchor),
      ])
    }

    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = 8
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)

    iconView.preferredSymbolConfiguration = UIImage.SymbolConfiguration(
      pointSize: 15, weight: .regular)
    iconView.contentMode = .scaleAspectFit
    iconView.setContentHuggingPriority(.required, for: .horizontal)
    iconView.setContentCompressionResistancePriority(.required, for: .horizontal)

    spinner.hidesWhenStopped = true
    spinner.transform = CGAffineTransform(scaleX: 0.85, y: 0.85)
    spinner.setContentHuggingPriority(.required, for: .horizontal)
    spinner.setContentCompressionResistancePriority(.required, for: .horizontal)

    label.font = UIFont.systemFont(ofSize: 16, weight: .bold)
    label.numberOfLines = 1
    label.lineBreakMode = .byTruncatingTail
    label.setContentHuggingPriority(.defaultHigh, for: .horizontal)
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    stack.addArrangedSubview(iconView)
    stack.addArrangedSubview(spinner)
    stack.addArrangedSubview(label)

    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor),
      stack.centerYAnchor.constraint(equalTo: centerYAnchor),
      stack.topAnchor.constraint(greaterThanOrEqualTo: topAnchor),
      stack.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor),
      heightAnchor.constraint(greaterThanOrEqualToConstant: 32),
    ])
    setContentHuggingPriority(.defaultHigh, for: .horizontal)
    setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap))
    addGestureRecognizer(tap)
  }

  func configure(
    title: String, progress: Bool, symbol: String, labelColor: UIColor, iconColor: UIColor,
    onPress: @escaping () -> Void
  ) {
    self.onPress = onPress
    iconView.image = UIImage(systemName: symbol)
    accessibilityLabel = title
    label.text = title
    label.textColor = labelColor
    iconView.tintColor = iconColor
    spinner.color = iconColor
    iconView.isHidden = progress
    if progress {
      spinner.isHidden = false
      spinner.startAnimating()
    } else {
      spinner.stopAnimating()
      spinner.isHidden = true
    }
    invalidateIntrinsicContentSize()
  }

  @objc private func handleTap() {
    onPress?()
  }

  override var intrinsicContentSize: CGSize {
    let fitted = stack.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    // 44pt where the bar has room, so the status is a full-size tap target; the label stays
    // centered, and the 32pt minimum above still holds in compact bars.
    return CGSize(width: ceil(fitted.width), height: max(44, ceil(fitted.height)))
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
}
