import ExpoModulesCore
import UIKit

/// Native UIPasteControl for pasting plain text without triggering iOS's paste-permission alert.
final class T3PasteButtonView: ExpoView {
  let onPaste = EventDispatcher()
  private var control: UIPasteControl

  var iconColor: UIColor = .label {
    didSet {
      guard iconColor != oldValue else { return }
      rebuildControl()
    }
  }

  var fillColor: UIColor = .secondarySystemFill {
    didSet {
      guard fillColor != oldValue else { return }
      rebuildControl()
    }
  }

  var isPasteEnabled = true {
    didSet {
      guard isPasteEnabled != oldValue else { return }
      control.isEnabled = isPasteEnabled
    }
  }

  var appearance = "light" {
    didSet {
      guard appearance != oldValue else { return }
      overrideUserInterfaceStyle = appearance == "dark" ? .dark : .light
    }
  }

  required init(appContext: AppContext? = nil) {
    control = Self.makeControl(iconColor: .label, fillColor: .secondarySystemFill)
    super.init(appContext: appContext)
    let configuration = UIPasteConfiguration(forAccepting: NSString.self)
    configuration.addTypeIdentifiers(forAccepting: NSURL.self)
    pasteConfiguration = configuration
    attachControl()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard control.frame != bounds else { return }
    UIView.performWithoutAnimation {
      control.frame = bounds
    }
  }

  override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool {
    isPasteEnabled && itemProviders.contains(where: Self.canLoadText)
  }

  override func paste(itemProviders: [NSItemProvider]) {
    guard isPasteEnabled else { return }
    let providers = itemProviders.filter(Self.canLoadText)
    guard !providers.isEmpty else { return }
    let group = DispatchGroup()
    let lock = NSLock()
    var values = [String?](repeating: nil, count: providers.count)

    for (index, provider) in providers.enumerated() {
      group.enter()
      let store = { (value: String?) in
        lock.lock()
        values[index] = value
        lock.unlock()
        group.leave()
      }
      if provider.canLoadObject(ofClass: NSString.self) {
        _ = provider.loadObject(ofClass: NSString.self) { object, _ in
          store(object as? String)
        }
      } else {
        _ = provider.loadObject(ofClass: NSURL.self) { object, _ in
          store((object as? URL)?.absoluteString)
        }
      }
    }

    group.notify(queue: .main) { [weak self] in
      guard let self, self.isPasteEnabled else { return }
      let text = values.compactMap { $0 }.joined()
      guard !text.isEmpty else { return }
      self.onPaste(["text": text])
    }
  }

  private func rebuildControl() {
    control.removeFromSuperview()
    control = Self.makeControl(iconColor: iconColor, fillColor: fillColor)
    attachControl()
  }

  private func attachControl() {
    control.target = self
    control.isEnabled = isPasteEnabled
    control.frame = bounds
    addSubview(control)
  }

  private static func makeControl(iconColor: UIColor, fillColor: UIColor) -> UIPasteControl {
    let configuration = UIPasteControl.Configuration()
    configuration.displayMode = .iconOnly
    configuration.cornerStyle = .capsule
    configuration.baseForegroundColor = iconColor
    configuration.baseBackgroundColor = fillColor
    return UIPasteControl(configuration: configuration)
  }

  private static func canLoadText(_ provider: NSItemProvider) -> Bool {
    provider.canLoadObject(ofClass: NSString.self) || provider.canLoadObject(ofClass: NSURL.self)
  }
}
