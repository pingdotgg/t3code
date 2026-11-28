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
  var onFilterSelected: (any Callback<(String), Void>)?
  var onActionSelected: (any Callback<(String), Void>)?
  var leadingTitle: String? { didSet { apply() } }
  var leadingTitleBrand = false { didSet { apply() } }
  var titleMenu: [NavigationFilter] = [] { didSet { apply() } }
  var leadingSubtitle: String? { didSet { apply() } }
  var railCompose = false { didSet { apply() } }
  var onTitleMenuSelected: (any Callback<(String), Void>)?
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
      apply()
    }
  }

  /// The navigation item this view last configured, so it can take its items back out when the
  /// screen swaps it for another (e.g. the forge tab switching between PRs and issues).
  private weak var configuredItem: UINavigationItem?

  private func removeItems() {
    guard let item = configuredItem else { return }
    let mine: [UIBarButtonItem] =
      actionButtons + [filterButton, composeButton].compactMap { $0 }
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

  /// UIKit's own title: a tab root's large title sits inline at the leading edge, like
  /// apps/mobile's; a pushed screen gets the standard title with a subtitle line (iOS 26). The
  /// title menu is UIKit's title menu, chevron included.
  private func applyTitle(_ item: UINavigationItem) {
    guard let leadingTitle else {
      item.largeTitleDisplayMode = .never
      item.titleMenuProvider = nil
      return
    }
    item.title = leadingTitle
    if #available(iOS 26.0, *) {
      item.subtitle = leadingSubtitle
      item.attributedTitle = leadingTitleBrand ? brandTitle(leadingTitle) : nil
    }
    item.largeTitleDisplayMode = leadingSubtitle == nil ? .inline : .never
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

  /// The T3 Code wordmark: the first word heavy, the rest medium and secondary.
  private func brandTitle(_ title: String) -> AttributedString? {
    guard let space = title.firstIndex(of: " ") else { return nil }
    // The size of the other tab roots' large titles.
    let size = UIFont.preferredFont(forTextStyle: .largeTitle).pointSize
    var first = AttributedString(String(title[..<space]))
    first.uiKit.font = UIFont.systemFont(ofSize: size, weight: .heavy)
    var rest = AttributedString(String(title[space...]))
    rest.uiKit.font = UIFont.systemFont(ofSize: size, weight: .medium)
    rest.uiKit.foregroundColor = .secondaryLabel
    return first + rest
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
