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
  private var leadingItem: UIBarButtonItem?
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
      actionButtons + [filterButton, leadingItem, composeButton].compactMap { $0 }
    item.rightBarButtonItems = item.rightBarButtonItems?.filter { button in
      !mine.contains { $0 === button }
    }
    item.leftBarButtonItems = item.leftBarButtonItems?.filter { button in
      !mine.contains { $0 === button }
    }
    if leadingItem != nil { item.titleView = nil }
    if let searchController, item.searchController === searchController {
      item.searchController = nil
    }
    actionButtons = []
    filterButton = nil
    leadingItem = nil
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
    item.largeTitleDisplayMode = .never
    controller.navigationController?.navigationBar.prefersLargeTitles = false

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

    applyLeadingTitle(item)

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

  private func applyLeadingTitle(_ item: UINavigationItem) {
    guard let leadingTitle else {
      if let leadingItem, item.leftBarButtonItems?.contains(leadingItem) == true {
        item.leftBarButtonItems = item.leftBarButtonItems?.filter { $0 !== leadingItem }
        item.titleView = nil
      }
      leadingItem = nil
      return
    }
    if let leadingSubtitle {
      setLeadingItem(item, titleStack(leadingTitle, subtitle: leadingSubtitle))
      return
    }
    let button = UIButton(type: .custom)
    button.setAttributedTitle(leadingTitleText(leadingTitle), for: .normal)
    button.contentHorizontalAlignment = .leading
    if !titleMenu.isEmpty {
      button.setImage(
        UIImage(
          systemName: "chevron.down",
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold))?
          .withTintColor(.secondaryLabel, renderingMode: .alwaysOriginal),
        for: .normal)
      button.semanticContentAttribute = .forceRightToLeft
      button.imageEdgeInsets = UIEdgeInsets(top: 0, left: 6, bottom: 0, right: -6)
      button.menu = UIMenu(
        children: titleMenu.map { choice in
          UIAction(title: choice.title, state: choice.on ? .on : .off) { [weak self] _ in
            self?.onTitleMenuSelected?.callAndForget(choice.id)
          }
        })
      button.showsMenuAsPrimaryAction = true
    } else {
      button.isUserInteractionEnabled = false
    }
    button.accessibilityLabel = leadingTitle
    button.accessibilityTraits = .header
    button.sizeToFit()
    setLeadingItem(item, button)
  }

  private func setLeadingItem(_ item: UINavigationItem, _ view: UIView) {
    let barItem = UIBarButtonItem(customView: view)
    if #available(iOS 26.0, *) { barItem.hidesSharedBackground = true }
    let others = (item.leftBarButtonItems ?? []).filter { $0 !== leadingItem }
    leadingItem = barItem
    item.leftBarButtonItems = others + [barItem]
    item.leftItemsSupplementBackButton = true
    // Keeps `title` for back buttons and the tab bar while hiding the centred copy.
    item.titleView = UIView(frame: .zero)
  }

  /// A pushed screen's two-line title, like apps/mobile's thread header.
  private func titleStack(_ title: String, subtitle: String) -> UIView {
    let titleLabel = UILabel()
    titleLabel.text = title
    titleLabel.font = .systemFont(ofSize: 17, weight: .semibold)
    titleLabel.lineBreakMode = .byTruncatingTail
    let subtitleLabel = UILabel()
    subtitleLabel.text = subtitle
    subtitleLabel.font = .systemFont(ofSize: 12)
    subtitleLabel.textColor = .secondaryLabel
    subtitleLabel.lineBreakMode = .byTruncatingTail
    let stack = UIStackView(arrangedSubviews: [titleLabel, subtitleLabel])
    stack.axis = .vertical
    stack.alignment = .leading
    stack.spacing = 0
    stack.isAccessibilityElement = true
    stack.accessibilityLabel = "\(title), \(subtitle)"
    stack.accessibilityTraits = .header
    // Leaves room for the back button and two trailing buttons.
    let width = min(
      max(titleLabel.intrinsicContentSize.width, subtitleLabel.intrinsicContentSize.width),
      (window?.bounds.width ?? 390) - 190)
    stack.frame = CGRect(x: 0, y: 0, width: width, height: 38)
    stack.widthAnchor.constraint(equalToConstant: width).isActive = true
    return stack
  }

  private func leadingTitleText(_ title: String) -> NSAttributedString {
    let size: CGFloat = 20
    guard leadingTitleBrand, let space = title.firstIndex(of: " ") else {
      return NSAttributedString(
        string: title,
        attributes: [.font: UIFont.systemFont(ofSize: size, weight: .semibold), .foregroundColor: UIColor.label])
    }
    let text = NSMutableAttributedString(
      string: String(title[..<space]),
      attributes: [.font: UIFont.systemFont(ofSize: size, weight: .heavy), .foregroundColor: UIColor.label])
    text.append(
      NSAttributedString(
        string: String(title[space...]),
        attributes: [
          .font: UIFont.systemFont(ofSize: size, weight: .medium), .foregroundColor: UIColor.secondaryLabel,
        ]))
    return text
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
