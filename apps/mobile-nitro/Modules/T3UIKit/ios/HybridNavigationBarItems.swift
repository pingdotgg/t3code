internal import NitroModules
internal import ReactNitroRenderer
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
  var searchPlaceholder: String? { didSet { apply() } }
  var filters: [NavigationFilter] = [] { didSet { apply() } }
  var onSearchTextChanged: (any Callback<(String), Void>)?
  var actions: [NavigationAction] = [] { didSet { apply() } }
  var menuItems: [NavigationMenuItem] = [] { didSet { apply() } }
  var menuTitle: String? { didSet { apply() } }
  var onFilterSelected: (any Callback<(String), Void>)?
  var onActionSelected: (any Callback<(String), Void>)?
  var leadingTitle: String? { didSet { apply() } }
  var leadingTitleBrand = false { didSet { apply() } }
  var titleMenu: [NavigationFilter] = [] { didSet { apply() } }
  var leadingSubtitle: String? { didSet { apply() } }
  var railCompose = false { didSet { apply() } }
  var materialBackground = false { didSet { apply() } }
  var minimization = "automatic" { didSet { apply() } }
  var onTitleMenuSelected: (any Callback<(String), Void>)?
  var statusTitle: String? { didSet { apply() } }
  var statusProgress = false { didSet { apply() } }
  var statusColor: UIColor? { didSet { apply() } }
  var statusIconColor: UIColor? { didSet { apply() } }
  var onStatusTitlePressed: (any Callback<(), Void>)?
  private var statusButton: UIBarButtonItem?
  private var searchController: UISearchController?
  private var filterButton: UIBarButtonItem?
  private var actionButtons: [UIBarButtonItem] = []

  private var composeButton: UIBarButtonItem?

  override init(frame: CGRect) {
    super.init(frame: frame)
    isHidden = true
    isUserInteractionEnabled = false
    NotificationCenter.default.addObserver(
      self, selector: #selector(railComposeChanged), name: RailCompose.changed, object: nil)
  }

  @objc private func railComposeChanged() { apply() }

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
      actionButtons + [filterButton, composeButton, statusButton].compactMap { $0 }
    item.rightBarButtonItems = item.rightBarButtonItems?.filter { button in
      !mine.contains { $0 === button }
    }
    item.leftBarButtonItems = item.leftBarButtonItems?.filter { button in
      !mine.contains { $0 === button }
    }
    if let searchController, item.searchController === searchController {
      item.searchController = nil
    }
    actionButtons = []
    filterButton = nil
    composeButton = nil
    statusButton = nil
    configuredItem = nil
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

  /// UIKit minimizes the bar against the controller's content scroll view, so the screen's main
  /// list is registered first; Nitro's screens never set one.
  private func applyMinimization(_ item: UINavigationItem, controller: UIViewController) {
    #if canImport(UIKit, _version: 9127.0.85)
    guard #available(iOS 27.0, *) else { return }
    registerContentScrollView()
    var configuration = item.navigationBarMinimization
    switch minimization {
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
      return
    }
    if let scrollView = Self.firstVerticalScrollView(in: controller.view) {
      controller.setContentScrollView(scrollView, for: .top)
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

  private func apply() {
    guard window != nil, let controller = hostViewController() else { return }
    let item = controller.navigationItem
    configuredItem = item

    if let searchPlaceholder {
      let search = searchController ?? makeSearchController()
      search.searchBar.placeholder = searchPlaceholder
      if item.searchController !== search { item.searchController = search }
      item.hidesSearchBarWhenScrolling = false
      if #available(iOS 26.0, *) {
        item.searchBarPlacementAllowsToolbarIntegration = true
        item.preferredSearchBarPlacement = .integratedButton
      }
    } else if item.searchController === searchController {
      item.searchController = nil
    }

    applyTitle(item)
    applyBackground(item)
    applyMinimization(item, controller: controller)

    // Action buttons sit right of the filter button, in their given order.
    let others = (item.rightBarButtonItems ?? []).filter { button in
      !actionButtons.contains { $0 === button }
    }
    actionButtons = actions.map { action in
      let button = UIBarButtonItem(
        image: UIImage(systemName: action.systemImage),
        primaryAction: UIAction(title: action.title) { [weak self] _ in
          self?.onActionSelected?.callAndForget(action.id)
        })
      button.accessibilityLabel = action.title
      return button
    }
    if !menuItems.isEmpty {
      let button = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: moreMenu())
      button.accessibilityLabel = menuTitle ?? "More"
      actionButtons.append(button)
    }
    item.rightBarButtonItems = actionButtons.reversed() + others

    if filters.isEmpty {
      if let filterButton, item.rightBarButtonItems?.contains(filterButton) == true {
        item.rightBarButtonItems = item.rightBarButtonItems?.filter { $0 !== filterButton }
      }
    } else {
      let button =
        filterButton
        ?? UIBarButtonItem(image: UIImage(systemName: "line.3.horizontal.decrease"), menu: nil)
      button.menu = filterMenu()
      filterButton = button
      if item.rightBarButtonItems?.contains(button) != true {
        item.rightBarButtonItems = (item.rightBarButtonItems ?? []) + [button]
      }
    }
    applyCompose(item, controller: controller)
  }

  /// apps/mobile's folded Duo: compose sits in the Chats list's bar, on its own glass.
  private func applyCompose(_ item: UINavigationItem, controller: UIViewController) {
    let without = (item.rightBarButtonItems ?? []).filter { $0 !== composeButton }
    guard railCompose, let action = RailCompose.action else {
      if composeButton != nil { item.rightBarButtonItems = without }
      composeButton = nil
      return
    }
    let button =
      composeButton
      ?? UIBarButtonItem(
        image: UIImage(systemName: action.systemImage),
        primaryAction: UIAction(title: action.title) { _ in RailCompose.action?.run() })
    button.accessibilityLabel = action.title
    if #available(iOS 26.0, *) { button.sharesBackground = false }
    composeButton = button
    // The first right item is the outermost, so compose leads the rail.
    item.rightBarButtonItems = [button] + without
  }

  /// UIKit's own title, leading in the editor style like apps/mobile's headers, with the pushed
  /// screen's subtitle (iOS 26) and UIKit's title menu. The brand title is apps/mobile's
  /// CompactBrandTitle: the T3 wordmark, "Code" and the stage badge.
  private func applyTitle(_ item: UINavigationItem) {
    item.largeTitleDisplayMode = .never
    applyStatus(item)
    if statusTitle != nil { return }
    guard let leadingTitle else {
      item.titleMenuProvider = nil
      if item.titleView is BrandTitleView { item.titleView = nil }
      return
    }
    item.title = leadingTitle
    if #available(iOS 26.0, *) { item.subtitle = leadingSubtitle }
    if leadingTitleBrand {
      if !(item.titleView is BrandTitleView) { item.titleView = BrandTitleView(accessibilityTitle: leadingTitle) }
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

  private var hidesTitle = false
  private var hiddenTitle: String?

  /// apps/mobile's WorkspaceConnectionTitle. It is a leftBarButtonItem with a custom view, because
  /// on iOS 26 the inline title can't hold a spinner and bar items are the slot that stays
  /// leading-aligned; `hidesSharedBackground` drops the glass capsule so it reads as a title.
  private func applyStatus(_ item: UINavigationItem) {
    guard let statusTitle else {
      guard let statusButton else { return }
      item.leftBarButtonItems = item.leftBarButtonItems?.filter { $0 !== statusButton }
      self.statusButton = nil
      if hidesTitle {
        item.title = hiddenTitle
        hidesTitle = false
        hiddenTitle = nil
      }
      return
    }
    if !hidesTitle {
      hiddenTitle = item.title
      hidesTitle = true
    }
    item.title = ""
    if item.titleView is BrandTitleView { item.titleView = nil }
    if #available(iOS 26.0, *) {
      item.subtitle = nil
      item.attributedTitle = nil
    }
    item.largeTitleDisplayMode = .never
    item.titleMenuProvider = nil

    let appearing = statusButton == nil
    let barButton = statusButton ?? makeStatusButton()
    statusButton = barButton
    guard let button = barButton.customView as? UIButton else { return }
    let labelColor = statusColor ?? .secondaryLabel
    let iconColor = statusIconColor ?? labelColor
    var configuration = UIButton.Configuration.plain()
    configuration.contentInsets = .zero
    configuration.imagePadding = 8
    configuration.image = UIImage(
      systemName: "wifi.slash", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15))
    configuration.showsActivityIndicator = statusProgress
    configuration.imageColorTransformer = UIConfigurationColorTransformer { _ in iconColor }
    configuration.activityIndicatorColorTransformer = UIConfigurationColorTransformer { _ in iconColor }
    var title = AttributedString(statusTitle)
    title.uiKit.font = UIFont.systemFont(ofSize: 16, weight: .bold)
    title.uiKit.foregroundColor = labelColor
    configuration.attributedTitle = title
    configuration.titleLineBreakMode = .byTruncatingTail
    button.configuration = configuration
    button.accessibilityLabel = statusTitle

    if item.leftBarButtonItems?.contains(barButton) != true {
      item.leftItemsSupplementBackButton = true
      item.leftBarButtonItems = [barButton] + (item.leftBarButtonItems ?? [])
    }
    if appearing {
      button.alpha = 0
      UIView.animate(withDuration: 0.25) { button.alpha = 1 }
    }
  }

  private func makeStatusButton() -> UIBarButtonItem {
    let button = UIButton(configuration: .plain())
    button.accessibilityHint = "Opens environment settings"
    button.titleLabel?.numberOfLines = 1
    button.widthAnchor.constraint(lessThanOrEqualToConstant: 260).isActive = true
    button.addAction(
      UIAction { [weak self] _ in self?.onStatusTitlePressed?.callAndForget(()) },
      for: .primaryActionTriggered)
    let item = UIBarButtonItem(customView: button)
    if #available(iOS 26.0, *) { item.hidesSharedBackground = true }
    return item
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

  private func moreMenu() -> UIMenu {
    UIMenu(
      title: menuTitle ?? "",
      children: menuItems.map { entry in
        var attributes: UIMenuElement.Attributes = []
        if entry.destructive { attributes.insert(.destructive) }
        if entry.disabled { attributes.insert(.disabled) }
        let action = UIAction(
          title: entry.title, subtitle: entry.subtitle,
          image: UIImage(systemName: entry.systemImage), attributes: attributes,
          state: entry.on ? .on : .off
        ) { [weak self] _ in
          self?.onActionSelected?.callAndForget(entry.id)
        }
        return action
      })
  }

  private func filterMenu() -> UIMenu {
    var groups: [String] = []
    for filter in filters where !groups.contains(filter.group) { groups.append(filter.group) }
    let sections = groups.map { group in
      UIMenu(
        title: group, options: .displayInline,
        children: filters.filter { $0.group == group }.map { filter in
          UIAction(title: filter.title, state: filter.on ? .on : .off) { [weak self] _ in
            self?.onFilterSelected?.callAndForget(filter.id)
          }
        })
    }
    return UIMenu(children: sections)
  }

  func updateSearchResults(for searchController: UISearchController) {
    onSearchTextChanged?.callAndForget(searchController.searchBar.text ?? "")
  }
}

/// apps/mobile's CompactBrandTitle: the T3 wordmark (15 pt tall), "Code" in 21 pt medium, and the
/// build's stage badge.
private final class BrandTitleView: UIStackView {
  init(accessibilityTitle: String) {
    super.init(frame: .zero)
    axis = .horizontal
    alignment = .center
    spacing = 6
    isAccessibilityElement = true
    accessibilityLabel = accessibilityTitle
    accessibilityTraits = .header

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

    let badge = UILabel()
    badge.attributedText = NSAttributedString(
      string: Self.stageLabel.uppercased(),
      attributes: [
        .font: UIFont.systemFont(ofSize: 9, weight: .bold),
        .foregroundColor: UIColor.secondaryLabel,
        .kern: 0.9,
      ])
    let pill = UIView()
    pill.backgroundColor = .tertiarySystemFill
    pill.layer.cornerCurve = .continuous
    badge.translatesAutoresizingMaskIntoConstraints = false
    pill.addSubview(badge)
    NSLayoutConstraint.activate([
      badge.leadingAnchor.constraint(equalTo: pill.leadingAnchor, constant: 6),
      badge.trailingAnchor.constraint(equalTo: pill.trailingAnchor, constant: -6),
      badge.topAnchor.constraint(equalTo: pill.topAnchor, constant: 2),
      badge.bottomAnchor.constraint(equalTo: pill.bottomAnchor, constant: -2),
    ])
    pill.layer.cornerRadius = 8

    addArrangedSubview(mark)
    addArrangedSubview(suffix)
    addArrangedSubview(pill)
  }

  required init(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  /// apps/mobile's resolveMobileStageLabel: "Dev" for development builds.
  private static var stageLabel: String {
    #if DEBUG
    return "Dev"
    #else
    return "Beta"
    #endif
  }
}
