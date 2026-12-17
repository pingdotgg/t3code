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

  func setOnSelect(listener: (any Callback<(String), Void>)?) throws {
    view.onSelect = listener
  }

  func setOnPress(listener: (any Callback<(), Void>)?) throws {
    view.onPress = listener
  }

  func setOnDrag(listener: (any Callback<(GestureRecognizerState, Double, Double), Void>)?) throws {
    view.onDrag = listener
  }
}

final class MenuButtonView: UIButton, UIGestureRecognizerDelegate {
  var items: [NavigationFilter] = []
  var onSelect: (any Callback<(String), Void>)?
  var onPress: (any Callback<(), Void>)?
  private var dragOrigin = CGPoint.zero
  private var drag: UILongPressGestureRecognizer?
  var onDrag: (any Callback<(GestureRecognizerState, Double, Double), Void>)? {
    didSet {
      if onDrag != nil && drag == nil {
        let hold = UILongPressGestureRecognizer(target: self, action: #selector(dragged(_:)))
        hold.minimumPressDuration = 0.3
        hold.delaysTouchesBegan = true
        hold.delegate = self
        addGestureRecognizer(hold)
        drag = hold
      } else if onDrag == nil, let drag {
        if drag.state == .began || drag.state == .changed {
          oldValue?.callAndForget(GestureRecognizerState.cancelled, 0.0, 0.0)
        }
        removeGestureRecognizer(drag)
        self.drag = nil
      }
    }
  }

  // The button's primary menu can otherwise recognize the hold before the drag starts.
  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    gestureRecognizer === drag && otherGestureRecognizer.view === self
  }

  @objc private func dragged(_ hold: UILongPressGestureRecognizer) {
    let point = hold.location(in: nil)
    let state: GestureRecognizerState
    switch hold.state {
    case .began:
      dragOrigin = point
      state = .began
    case .changed: state = .changed
    case .ended: state = .ended
    default: state = .cancelled
    }
    onDrag?.callAndForget(state, Double(point.x - dragOrigin.x), Double(point.y - dragOrigin.y))
  }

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

  private func makeMenuSections() -> [UIMenuElement] {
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
