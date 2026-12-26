import ExpoModulesCore
import UIKit

/// UIKit opens a title menu only from the title line, about 22 pt tall. This invisible view over the
/// navigation bar takes the touches around that line, on 44 pt including the subtitle, and opens the
/// same menu. It can't forward them: UIKit's title control drops touches far outside its bounds.
final class T3TitleMenuTapArea: UIView {
  static func install(in bar: UINavigationBar) {
    guard !bar.subviews.contains(where: { $0 is T3TitleMenuTapArea }) else { return }
    let area = T3TitleMenuTapArea(frame: bar.bounds)
    area.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    bar.addSubview(area)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard #available(iOS 17.4, *), let control = titleControl() else { return nil }
    let title = convert(control.bounds, from: control)
    var area = title
    if #available(iOS 26.0, *), let bar = superview as? UINavigationBar,
      let subtitle = Self.label(bar.topItem?.subtitle, in: bar) {
      area = area.union(convert(subtitle.bounds, from: subtitle))
    }
    area = area.insetBy(dx: 0, dy: min(0, (area.height - 44) / 2))
    return area.contains(point) && !title.contains(point) ? self : nil
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    if #available(iOS 17.4, *) { titleControl()?.performPrimaryAction() }
  }

  private func titleControl() -> UIControl? {
    guard let bar = superview as? UINavigationBar, let item = bar.topItem,
      item.titleMenuProvider != nil, let title = Self.label(item.title, in: bar)
    else { return nil }
    let control = sequence(first: title as UIView, next: \.superview)
      .lazy.compactMap { $0 as? UIControl }.first
    return control?.showsMenuAsPrimaryAction == true ? control : nil
  }

  private static func label(_ text: String?, in view: UIView) -> UILabel? {
    guard let text, !text.isEmpty, !view.isHidden, view.alpha > 0.01 else { return nil }
    if let label = view as? UILabel, label.text == text { return label }
    return view.subviews.lazy.compactMap { label(text, in: $0) }.first
  }
}

/// Rendered by a screen whose title has a menu; sets up the tap area in that screen's bar.
final class T3TitleMenuTapAreaInstaller: ExpoView {
  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil else { return }
    let controller = sequence(first: self as UIResponder, next: \.next)
      .lazy.compactMap { $0 as? UIViewController }.first
    guard let bar = controller?.navigationController?.navigationBar else { return }
    T3TitleMenuTapArea.install(in: bar)
  }
}
