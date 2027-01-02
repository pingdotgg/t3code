internal import NitroModules
internal import NitroUIRenderer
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

  var opensOnLongPress: Bool = false {
    didSet { view.showsMenuAsPrimaryAction = !opensOnLongPress }
  }

  var disabled: Bool = false {
    didSet { view.isEnabled = !disabled }
  }

  func setItemProvider(provider: (any Callback<(), [NavigationFilter]>)?) throws {
    view.itemProvider = provider
  }

  func setOnSelect(listener: (any Callback<(String), Void>)?) throws {
    view.onSelect = listener
  }

  func setOnPress(listener: (any Callback<(), Void>)?) throws {
    view.onPress = listener
  }
}

final class MenuButtonView: UIButton {
  var items: [NavigationFilter] = []
  var itemProvider: (any Callback<(), [NavigationFilter]>)?
  var onSelect: (any Callback<(String), Void>)?
  var onPress: (any Callback<(), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    showsMenuAsPrimaryAction = true
    menu = UIMenu(children: [
      UIDeferredMenuElement.uncached { [weak self] completion in
        completion(self?.makeMenuSections() ?? [])
      }
    ])
    addAction(UIAction { [weak self] _ in self?.onPress?.callAndForget() }, for: .primaryActionTriggered)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// A menu over a whole row belongs to the value at the row's end.
  override func menuAttachmentPoint(for configuration: UIContextMenuConfiguration) -> CGPoint {
    guard showsMenuAsPrimaryAction, let window, bounds.width > window.bounds.width / 2 else {
      return super.menuAttachmentPoint(for: configuration)
    }
    let leftToRight = effectiveUserInterfaceLayoutDirection == .leftToRight
    return CGPoint(x: leftToRight ? bounds.maxX - 18 : 18, y: bounds.maxY)
  }

  private func makeMenuSections() -> [UIMenuElement] {
    let items = (try? itemProvider?.callSync(())) ?? self.items
    var groups: [String] = []
    for item in items where !groups.contains(item.group) { groups.append(item.group) }
    return groups.map { group in
      UIMenu(
        title: groups.count > 1 ? group : "", options: .displayInline,
        children: items.filter { $0.group == group }.map { item in
          let action = UIAction(
            title: item.title, subtitle: item.subtitle,
            image: item.systemImage.flatMap { UIImage(systemName: $0) },
            state: item.on ? .on : .off
          ) { [weak self] action in
            // A menu kept open shows the toggle at once; the next open reads it from `items`.
            if item.keepsMenuOpen == true { action.state = action.state == .on ? .off : .on }
            self?.onSelect?.callAndForget(item.id)
          }
          if item.destructive == true { action.attributes.insert(.destructive) }
          if item.disabled == true { action.attributes.insert(.disabled) }
          if item.keepsMenuOpen == true { action.attributes.insert(.keepsMenuPresented) }
          return action
        })
    }
  }
}
