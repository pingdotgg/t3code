internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridActivityIndicatorView: HybridActivityIndicatorViewSpec {
  typealias AllowedChildrenType = Never

  let view = ActivityIndicatorHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []
}

/// A medium UIActivityIndicatorView centered in its frame, like apps/mobile's AppActivityIndicator.
/// It animates only while in a window, so an offscreen one costs nothing. A frame smaller than the
/// spinner scales it down, like apps/mobile's `scale: 0.65` for 12pt chips.
final class ActivityIndicatorHostView: UIView {
  private let spinner = UIActivityIndicatorView(style: .medium)

  override init(frame: CGRect) {
    super.init(frame: frame)
    spinner.color = .secondaryLabel
    spinner.hidesWhenStopped = false
    spinner.translatesAutoresizingMaskIntoConstraints = false
    addSubview(spinner)
    NSLayoutConstraint.activate([
      spinner.centerXAnchor.constraint(equalTo: centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let natural = spinner.intrinsicContentSize
    let side = min(bounds.width, bounds.height)
    let scale = natural.width > 0 && side > 0 ? min(1, side / natural.width) : 1
    spinner.transform = CGAffineTransform(scaleX: scale, y: scale)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      spinner.stopAnimating()
    } else {
      spinner.startAnimating()
    }
  }
}
