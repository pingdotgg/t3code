internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridContextMenuView: HybridContextMenuViewSpec {
  typealias AllowedChildrenType = any View

  let view = ContextMenuHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var items: [MenuItem] = [] {
    didSet { view.items = items }
  }

  var menuTitle: String = "" {
    didSet { view.menuTitle = menuTitle }
  }

  var resetKey: String = "" {
    didSet { if resetKey != oldValue { view.dismissMenu() } }
  }

  func setItemProvider(provider: (any Callback<(), [MenuItem]>)?) throws {
    view.itemProvider = provider
  }

  func setOnSelect(listener: (any Callback<(String), Void>)?) throws {
    view.onSelect = listener
  }
}

/// Long press opens a context menu that lifts this view itself, like @react-native-menu/menu's
/// `shouldOpenOnLongPress`. The menu is built when it opens, from the items at that moment.
final class ContextMenuHostView: UIView, UIContextMenuInteractionDelegate {
  var items: [MenuItem] = [] {
    didSet { if items.isEmpty { interaction?.dismissMenu() } }
  }
  var menuTitle = ""
  var itemProvider: (any Callback<(), [MenuItem]>)?
  var onSelect: (any Callback<(String), Void>)?
  private var interaction: UIContextMenuInteraction?

  override init(frame: CGRect) {
    super.init(frame: frame)
    let interaction = UIContextMenuInteraction(delegate: self)
    addInteraction(interaction)
    self.interaction = interaction
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func dismissMenu() {
    interaction?.dismissMenu()
  }

  func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint
  ) -> UIContextMenuConfiguration? {
    let items = (try? itemProvider?.callSync(())) ?? self.items
    guard !items.isEmpty else { return nil }
    return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
      guard let self else { return nil }
      return UIMenu(
        title: self.menuTitle,
        children: menuElements(items) { [weak self] id in self?.onSelect?.callAndForget(id) })
    }
  }

  func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    configuration: UIContextMenuConfiguration,
    highlightPreviewForItemWithIdentifier identifier: any NSCopying
  ) -> UITargetedPreview? {
    targetedPreview()
  }

  func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    configuration: UIContextMenuConfiguration,
    dismissalPreviewForItemWithIdentifier identifier: any NSCopying
  ) -> UITargetedPreview? {
    targetedPreview()
  }

  private func targetedPreview() -> UITargetedPreview? {
    guard window != nil else { return nil }
    let parameters = UIPreviewParameters()
    parameters.visiblePath = UIBezierPath(roundedRect: bounds, cornerRadius: 16)
    return UITargetedPreview(view: self, parameters: parameters)
  }
}

/// UIKit menu elements for `items`: an item that others name as `parent` becomes a submenu.
func menuElements(
  _ items: [MenuItem], parent: String = "", select: @escaping (String) -> Void
) -> [UIMenuElement] {
  let parents = Set(items.map(\.parent))
  return items.filter { $0.parent == parent && $0.id != parent }.map { item in
    let image = item.systemImage.isEmpty ? nil : UIImage(systemName: item.systemImage)
    let subtitle = item.subtitle.isEmpty ? nil : item.subtitle
    if !item.id.isEmpty, parents.contains(item.id) {
      return UIMenu(
        title: item.title, subtitle: subtitle, image: image,
        children: menuElements(items, parent: item.id, select: select))
    }
    var attributes: UIMenuElement.Attributes = []
    if item.destructive { attributes.insert(.destructive) }
    if item.disabled { attributes.insert(.disabled) }
    if item.keepsMenuOpen == true { attributes.insert(.keepsMenuPresented) }
    return UIAction(
      title: item.title, subtitle: subtitle, image: image, attributes: attributes,
      state: item.on ? .on : .off
    ) { action in
      // A menu kept open shows the toggle at once; the next open reads it from the items.
      if item.keepsMenuOpen == true { action.state = action.state == .on ? .off : .on }
      select(item.id)
    }
  }
}
