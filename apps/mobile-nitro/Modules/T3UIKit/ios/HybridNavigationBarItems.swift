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

  func setOnActionSelected(listener: (any Callback<(String), Void>)?) throws {
    view.onActionSelected = listener
  }

  func setOnFilterSelected(listener: (any Callback<(String), Void>)?) throws {
    view.onFilterSelected = listener
  }
}

/// Zero-size; once in a window it configures the navigation item of the screen hosting it.
final class NavigationBarItemsView: UIView, UISearchResultsUpdating {
  private var dirty = true
  var searchPlaceholder: String? { didSet { if searchPlaceholder != oldValue { dirty = true } } }
  var filters: [NavigationFilter] = [] { didSet { dirty = true } }
  var onSearchTextChanged: (any Callback<(String), Void>)?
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
  var statusColor: UIColor? { didSet { if statusColor != oldValue { dirty = true } } }
  var statusIconColor: UIColor? { didSet { if statusIconColor != oldValue { dirty = true } } }
  var onStatusTitlePressed: (any Callback<(), Void>)?
  private var searchController: UISearchController?
  private var filterButton: UIBarButtonItem?
  private var actionButtons: [UIBarButtonItem] = []
  private var appliedActionKey: String?
  private var appliedHasMenu = false

  private var composeButton: UIBarButtonItem?
  private var splitDetailComposeButton: UIBarButtonItem?

  override init(frame: CGRect) {
    super.init(frame: frame)
    isHidden = true
    isUserInteractionEnabled = false
    NotificationCenter.default.addObserver(
      self, selector: #selector(railComposeChanged), name: RailCompose.changed, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(railComposeChanged), name: SplitDetailCompose.changed, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(railComposeChanged), name: ComposeTab.splitLayoutChanged, object: nil)
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  @objc private func railComposeChanged() {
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

  private func removeItems() {
    guard let item = configuredItem else { return }
    let mine: [UIBarButtonItem] =
      actionButtons
      + [filterButton, composeButton, splitDetailComposeButton].compactMap { $0 }
    item.rightBarButtonItems = item.rightBarButtonItems?.filter { button in
      !mine.contains { $0 === button }
    }
    item.leftBarButtonItems = item.leftBarButtonItems?.filter { button in
      !mine.contains { $0 === button }
    }
    if item.titleView is BrandTitleView || item.titleView is StatusTitleView {
      item.titleView = nil
    }
    if let searchController, item.searchController === searchController {
      item.searchController = nil
    }
    if #available(iOS 26.0, *), leadingSubtitle != nil {
      item.subtitle = nil
    }
    actionButtons = []
    appliedActionKey = nil
    appliedHasMenu = false
    filterButton = nil
    composeButton = nil
    splitDetailComposeButton = nil
    configuredItem = nil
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
    switch baseMinimization {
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
    if let existing = controller.contentScrollView(for: .top), existing.isDescendant(of: controller.view) {
      applyScrollEdgeEffects(to: existing)
      return
    }
    if let scrollView = Self.firstVerticalScrollView(in: controller.view) {
      controller.setContentScrollView(scrollView, for: .top)
      applyScrollEdgeEffects(to: scrollView)
      return
    }
    guard registerAttempts < 20 else { return }
    registerAttempts += 1
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
      self?.registerContentScrollView()
    }
  }

  private static func firstVerticalScrollView(in view: UIView) -> UIScrollView? {
    var queue: [UIView] = [view]
    while !queue.isEmpty {
      let next = queue.removeFirst()
      if let scrollView = next as? UIScrollView, !(scrollView is UITextView),
        scrollView.bounds.height > scrollView.bounds.width * 0.5
      {
        return scrollView
      }
      queue.append(contentsOf: next.subviews)
    }
    return nil
  }

  /// Matches apps/mobile's nativeHeaderScrollEdgeEffects: automatic top edge blur and hidden bottom
  /// edge effect. Never copies a static ancestor color onto scrollView.backgroundColor so live
  /// Light/Dark and custom theme switches recolor immediately without stale backgrounds.
  private func applyScrollEdgeEffects(to scrollView: UIScrollView) {
    if #available(iOS 26.0, *) {
      scrollView.topEdgeEffect.style = .automatic
      scrollView.bottomEdgeEffect.isHidden = true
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

    if let searchPlaceholder {
      let search = searchController ?? makeSearchController()
      search.searchBar.placeholder = searchPlaceholder
      if item.searchController !== search { item.searchController = search }
      item.hidesSearchBarWhenScrolling = false
      if #available(iOS 26.0, *) {
        item.searchBarPlacementAllowsToolbarIntegration = true
        // Matches apps/mobile's FilesBrowserHeader: inspector search uses automatic placement
        // so the top-right inspector-close button stays cleanly separated at the trailing edge.
        item.preferredSearchBarPlacement = inInspector ? .automatic : .integratedButton
      }
    } else if item.searchController === searchController {
      item.searchController = nil
    }

    applyTitle(item)
    applyBackground(item)
    applyMinimization(item, controller: controller)

    // Action buttons sit right of the filter button, in their given order.
    // Inline menu buttons are encoded via action id "__menu__:<menuId>" paired with menuItems
    // prefixed "__menu__:<menuId>:". Unprefixed menuItems render a trailing ellipsis menu.
    let unprefixedMenuItems = menuItems.filter { !$0.id.hasPrefix("__menu__:") }
    let hasOverflowMenu = !unprefixedMenuItems.isEmpty
    let actionKey = actions.map { "\($0.id)|\($0.title)|\($0.systemImage)" }.joined(separator: "\u{1F}")
    let buttonsChanged =
      appliedActionKey != actionKey || appliedHasMenu != hasOverflowMenu || itemChanged
    if buttonsChanged {
      appliedActionKey = actionKey
      appliedHasMenu = hasOverflowMenu
      let others = (item.rightBarButtonItems ?? []).filter { button in
        !actionButtons.contains { $0 === button }
      }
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
      item.rightBarButtonItems = actionButtons.reversed() + others
    } else if hasOverflowMenu, let menuButton = actionButtons.last {
      let nextLabel = menuTitle ?? "More"
      if menuButton.accessibilityLabel != nextLabel {
        menuButton.accessibilityLabel = nextLabel
      }
    }

    if filters.isEmpty {
      if let filterButton, item.rightBarButtonItems?.contains(filterButton) == true {
        item.rightBarButtonItems = item.rightBarButtonItems?.filter { $0 !== filterButton }
      }
    } else {
      let button =
        filterButton
        ?? UIBarButtonItem(
          image: UIImage(systemName: "line.3.horizontal.decrease"),
          menu: UIMenu(children: [
            UIDeferredMenuElement.uncached { [weak self] completion in
              completion(self?.filterMenuElements() ?? [])
            }
          ]))
      filterButton = button
      if item.rightBarButtonItems?.contains(button) != true {
        item.rightBarButtonItems = (item.rightBarButtonItems ?? []) + [button]
      }
    }
    applyCompose(item, controller: controller, columnInfo: columnInfo)
  }

  /// Duo rail: compose sits in the Chats list's right bar.
  /// iPad Split View: compose sits in the detail column's leading bar beside the sidebar toggle
  /// (matching apps/mobile's ThreadHeader + AppBar).
  private func applyCompose(
    _ item: UINavigationItem, controller: UIViewController,
    columnInfo: (split: UISplitViewController, column: SplitColumnKind)?
  ) {
    let withoutRight = (item.rightBarButtonItems ?? []).filter { $0 !== composeButton }
    if railCompose, let action = RailCompose.action {
      let button =
        composeButton
        ?? UIBarButtonItem(
          image: UIImage(systemName: action.systemImage),
          primaryAction: UIAction(title: action.title) { _ in RailCompose.action?.run() })
      button.accessibilityLabel = action.title
      if #available(iOS 26.0, *) { button.sharesBackground = false }
      composeButton = button
      item.rightBarButtonItems = [button] + withoutRight
    } else {
      if composeButton != nil { item.rightBarButtonItems = withoutRight }
      composeButton = nil
    }

    let wantsSplitDetailCompose =
      railCompose
      && RailCompose.action == nil
      && SplitDetailCompose.action != nil
      && columnInfo?.column == .secondary
      && columnInfo?.split.isCollapsed == false
      && controller.navigationController?.viewControllers.first === controller
    let withoutLeft = (item.leftBarButtonItems ?? []).filter { $0 !== splitDetailComposeButton }
    if wantsSplitDetailCompose, let action = SplitDetailCompose.action {
      let button =
        splitDetailComposeButton
        ?? UIBarButtonItem(
          image: UIImage(systemName: action.systemImage),
          primaryAction: UIAction(title: action.title) { _ in SplitDetailCompose.action?.run() })
      button.accessibilityLabel = action.title
      if #available(iOS 26.0, *) { button.sharesBackground = false }
      splitDetailComposeButton = button
      item.leftItemsSupplementBackButton = true
      // Place after the sidebar toggle item (if present) so the order is [Sidebar Toggle] [Compose].
      if item.leftBarButtonItems?.contains(button) != true {
        item.leftBarButtonItems = withoutLeft + [button]
      }
    } else {
      if splitDetailComposeButton != nil { item.leftBarButtonItems = withoutLeft }
      splitDetailComposeButton = nil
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
    if #available(iOS 26.0, *) { item.subtitle = leadingSubtitle }
    if leadingTitleBrand {
      if !(item.titleView is BrandTitleView) {
        item.titleView = BrandTitleView(accessibilityTitle: leadingTitle)
      }
    } else if item.titleView is BrandTitleView {
      item.titleView = nil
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
      labelColor: labelColor,
      iconColor: iconColor,
      onPress: { [weak self] in self?.onStatusTitlePressed?.callAndForget(()) }
    )
    if appearing {
      statusView.alpha = 0
      item.titleView = statusView
      UIView.animate(withDuration: 0.25) { statusView.alpha = 1 }
    }
  }

  private func makeSearchController() -> UISearchController {
    let search = UISearchController(searchResultsController: nil)
    search.obscuresBackgroundDuringPresentation = false
    search.hidesNavigationBarDuringPresentation = false
    search.searchBar.autocapitalizationType = .none
    search.searchResultsUpdater = self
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

  private func filterMenuElements() -> [UIMenuElement] {
    var groups: [String] = []
    for filter in filters where !groups.contains(filter.group) { groups.append(filter.group) }
    return groups.map { group in
      UIMenu(
        title: group, options: .displayInline,
        children: filters.filter { $0.group == group }.map { filter in
          UIAction(title: filter.title, state: filter.on ? .on : .off) { [weak self] _ in
            self?.onFilterSelected?.callAndForget(filter.id)
          }
        })
    }
  }

  func updateSearchResults(for searchController: UISearchController) {
    onSearchTextChanged?.callAndForget(searchController.searchBar.text ?? "")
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

/// apps/mobile's WorkspaceConnectionTitle: offline symbol or activity spinner + bold muted label,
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

    let symbolConfig = UIImage.SymbolConfiguration(pointSize: 15, weight: .regular)
    iconView.image = UIImage(systemName: "wifi.slash", withConfiguration: symbolConfig)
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
    label.setContentHuggingPriority(.required, for: .horizontal)
    label.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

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
      widthAnchor.constraint(lessThanOrEqualToConstant: 240),
    ])
    setContentHuggingPriority(.required, for: .horizontal)
    setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

    let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap))
    addGestureRecognizer(tap)
  }

  func configure(
    title: String, progress: Bool, labelColor: UIColor, iconColor: UIColor,
    onPress: @escaping () -> Void
  ) {
    self.onPress = onPress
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
    return CGSize(width: min(240, ceil(fitted.width)), height: max(32, ceil(fitted.height)))
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
}
