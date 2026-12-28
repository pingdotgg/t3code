internal import NitroModules
internal import UIKit

/// Shows the system's color picker and reports what is picked as `#rrggbb`.
@MainActor
final class ColorPickerPresenter: NSObject, UIColorPickerViewControllerDelegate,
  UIAdaptivePresentationControllerDelegate
{
  /// UIKit keeps its delegates weakly.
  private static var current: ColorPickerPresenter?

  private let onChange: any Callback<(String), Void>
  private let onClose: any Callback<(), Void>

  private init(onChange: any Callback<(String), Void>, onClose: any Callback<(), Void>) {
    self.onChange = onChange
    self.onClose = onClose
  }

  static func present(
    title: String, color: UIColor?, onChange: any Callback<(String), Void>,
    onClose: any Callback<(), Void>
  ) {
    guard current == nil, let presenter = topViewController() else {
      onClose.callAndForget()
      return
    }
    let delegate = ColorPickerPresenter(onChange: onChange, onClose: onClose)
    current = delegate
    let picker = ColorPickerController()
    picker.title = title
    picker.supportsAlpha = false
    if let color { picker.selectedColor = color }
    picker.delegate = delegate
    // As tall as SwiftUI's ColorPicker, so what is being colored stays visible above it.
    // Closed, iPhone Duo is hardly taller than that and its wider grid needs the full height.
    picker.sheetPresentationController?.detents = [
      .custom { $0.maximumDetentValue < 620 ? nil : 570 }, .large(),
    ]
    presenter.present(picker, animated: true)
    picker.presentationController?.delegate = delegate
  }

  func colorPickerViewController(
    _ viewController: UIColorPickerViewController, didSelect color: UIColor, continuously: Bool
  ) {
    if let hex = Self.hex(color) { onChange.callAndForget(hex) }
  }

  func colorPickerViewControllerDidFinish(_ viewController: UIColorPickerViewController) {
    // Reported before the picker is gone: an alert shown now would disappear along with it.
    DispatchQueue.main.async {
      guard let transition = viewController.transitionCoordinator else { return self.finish() }
      transition.animate(alongsideTransition: nil) { _ in self.finish() }
    }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish()
  }

  /// The close button and a swipe can each report it, and either one alone.
  private func finish() {
    guard Self.current === self else { return }
    Self.current = nil
    onClose.callAndForget()
  }

  /// The picker's grays and wide colors come in color spaces of their own.
  private static func hex(_ color: UIColor) -> String? {
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
      let components = color.cgColor.converted(
        to: space, intent: .relativeColorimetric, options: nil)?.components, components.count >= 3
    else { return nil }
    let channels = components.prefix(3).map { Int((min(1, max(0, $0)) * 255).rounded()) }
    return "#" + channels.map { String(format: "%02x", $0) }.joined()
  }
}

/// On iPhone Duo the status bar moves above it, as it does for the app's own sheets.
private final class ColorPickerController: UIColorPickerViewController {
  #if canImport(UIKit, _version: 9127.0.85)
  @available(iOS 27.1, *)
  override var preferredVerticalBarBehavior: UIVerticalBarBehavior { .disabled }

  @available(iOS 27.1, *)
  override var childForPreferredVerticalBarBehavior: UIViewController? { nil }
  #endif
}
