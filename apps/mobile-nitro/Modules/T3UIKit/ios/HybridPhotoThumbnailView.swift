internal import NitroModules
internal import NitroUIRenderer
internal import Photos
internal import UIKit

final class HybridPhotoThumbnailView: HybridPhotoThumbnailViewSpec {
  typealias AllowedChildrenType = Never

  let view = NitroPhotoThumbnailHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var photoId: String = "" {
    didSet { view.photoId = photoId }
  }
}

final class NitroPhotoThumbnailHostView: UIView {
  private let imageView = UIImageView()
  private var request: PHImageRequestID?
  private var loaded: (id: String, pixels: CGFloat)?

  var photoId = "" {
    didSet {
      if photoId != oldValue { reload() }
    }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    imageView.clipsToBounds = true
    imageView.contentMode = .scaleAspectFill
    addSubview(imageView)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    imageView.frame = bounds
    load()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil { load() } else { reload() }
  }

  private func reload() {
    if let request { T3NitroPhotoLibrary.shared.cancelThumbnail(request) }
    request = nil
    loaded = nil
    imageView.image = nil
    load()
  }

  private func load() {
    guard let window, !photoId.isEmpty, bounds.width > 0 else { return }
    let scale = window.windowScene?.screen.scale ?? traitCollection.displayScale
    let pixels = (max(bounds.width, bounds.height) * max(1, scale)).rounded(.up)
    guard loaded?.id != photoId || loaded?.pixels != pixels else { return }
    if let request { T3NitroPhotoLibrary.shared.cancelThumbnail(request) }
    let id = photoId
    loaded = (id, pixels)
    request = T3NitroPhotoLibrary.shared.thumbnail(id, pixels: pixels) { [weak self] image in
      guard let self, self.photoId == id, self.window != nil else { return }
      self.imageView.image = image
    }
  }
}
