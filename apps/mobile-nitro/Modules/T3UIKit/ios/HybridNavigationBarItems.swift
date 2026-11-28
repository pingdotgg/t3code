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
  private var searchController: UISearchController?
  private var filterButton: UIBarButtonItem?
  private var actionButtons: [UIBarButtonItem] = []

  override init(frame: CGRect) {
    super.init(frame: frame)
    isHidden = true
    isUserInteractionEnabled = false
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    apply()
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
