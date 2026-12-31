internal import NitroModules
internal import UIKit

/// Shows the system's color picker and reports what is picked as `#rrggbb`.
@MainActor
final class ColorPickerPresenter: NSObject, UIColorPickerViewControllerDelegate,
  UIAdaptivePresentationControllerDelegate
{
  /// UIKit keeps its delegates weakly.
  private static var current: ColorPickerPresenter?

  private weak var picker: UIColorPickerViewController?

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
    // UIKit refuses a picker while another sheet moves, and never tells its delegate.
    if let current, current.picker?.presentingViewController == nil { current.finish() }
    guard current == nil, let presenter = topViewController() else {
      onClose.callAndForget()
      return
    }
    let delegate = ColorPickerPresenter(onChange: onChange, onClose: onClose)
    current = delegate
    let picker = UIColorPickerViewController()
    picker.title = title
    picker.supportsAlpha = false
    if let color { picker.selectedColor = color }
    picker.delegate = delegate
    delegate.picker = picker
    // UIColorWell's way: iPhones turn the popover into a sheet as tall as the picker's content.
    picker.modalPresentationStyle = .popover
    if let popover = picker.popoverPresentationController {
      popover.sourceView = presenter.view
      popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
      popover.permittedArrowDirections = []
    }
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
