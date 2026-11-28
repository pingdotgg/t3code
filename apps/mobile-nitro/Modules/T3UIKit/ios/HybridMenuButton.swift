internal import NitroModules
internal import ReactNitroRenderer
internal import UIKit

final class HybridMenuButton: HybridMenuButtonSpec {
  typealias AllowedChildrenType = Never

  let view = MenuButtonView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var items: [NavigationFilter] = [] {
    didSet { view.items = items }
  }

  var accessibilityTitle: String = "" {
    didSet { view.accessibilityLabel = accessibilityTitle }
  }

  func setOnSelect(listener: (any Callback<(String), Void>)?) throws {
    view.onSelect = listener
  }
}

final class MenuButtonView: UIButton {
  var items: [NavigationFilter] = [] { didSet { menu = makeMenu() } }
  var onSelect: (any Callback<(String), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    showsMenuAsPrimaryAction = true
    menu = makeMenu()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func makeMenu() -> UIMenu {
    var groups: [String] = []
    for item in items where !groups.contains(item.group) { groups.append(item.group) }
    let sections = groups.map { group in
      UIMenu(
        title: groups.count > 1 ? group : "", options: .displayInline,
        children: items.filter { $0.group == group }.map { item in
          UIAction(title: item.title, state: item.on ? .on : .off) { [weak self] _ in
            self?.onSelect?.callAndForget(item.id)
          }
        })
    }
    return UIMenu(children: sections)
  }
}
