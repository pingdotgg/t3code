internal import CoreGraphics
internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridImageGalleryView: HybridImageGalleryViewSpec {
  typealias AllowedChildrenType = Never

  let view = ImageGalleryHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var urls: [String] = []
  var initialIndex: Double = 0

  private var appliedURLs: [String] = []
  private var appliedInitialIndex = -1

  func afterUpdate() throws {
    let targetIndex = max(0, Int(initialIndex))
    if urls != appliedURLs || targetIndex != appliedInitialIndex {
      appliedURLs = urls
      appliedInitialIndex = targetIndex
      view.configure(urls: urls, initialIndex: targetIndex)
    }
  }

  func setOnPageChange(listener: (any Callback<(Double), Void>)?) throws {
    view.onPageChange = listener
  }
}

final class ImageGalleryHostView: UIView, UIScrollViewDelegate {
  private let pager = UIScrollView()
  private var pages: [ZoomableImagePage] = []
  private var currentPage = 0
  private var pendingInitialPage: Int?

  var onPageChange: (any Callback<(Double), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    pager.isPagingEnabled = true
    pager.showsHorizontalScrollIndicator = false
    pager.showsVerticalScrollIndicator = false
    pager.bounces = true
    pager.delegate = self
    addSubview(pager)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(urls: [String], initialIndex: Int) {
    for page in pages {
      page.cancelLoad()
      page.removeFromSuperview()
    }
    pages = urls.map { url in
      let page = ZoomableImagePage()
      page.load(urlString: url)
      pager.addSubview(page)
      return page
    }
    let clamped = urls.isEmpty ? 0 : max(0, min(urls.count - 1, initialIndex))
    currentPage = clamped
    pendingInitialPage = clamped
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let width = bounds.width
    let height = bounds.height
    guard width > 0, height > 0 else { return }

    pager.frame = bounds
    pager.contentSize = CGSize(width: width * CGFloat(max(1, pages.count)), height: height)
    for (index, page) in pages.enumerated() {
      page.frame = CGRect(x: CGFloat(index) * width, y: 0, width: width, height: height)
    }
    let pageToApply = pendingInitialPage ?? currentPage
    pendingInitialPage = nil
    let targetOffset = CGPoint(x: CGFloat(pageToApply) * width, y: 0)
    if abs(pager.contentOffset.x - targetOffset.x) > 0.5 {
      pager.setContentOffset(targetOffset, animated: false)
    }
  }

  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
    reportCurrentPage()
  }

  func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
    reportCurrentPage()
  }

  private func reportCurrentPage() {
    let width = bounds.width
    guard width > 0, !pages.isEmpty else { return }
    let next = max(0, min(pages.count - 1, Int(round(pager.contentOffset.x / width))))
    if next != currentPage {
      pages[currentPage].resetZoom()
      currentPage = next
      onPageChange?.callAndForget(Double(next))
    }
  }
}

private final class ZoomableImagePage: UIScrollView, UIScrollViewDelegate {
  private static let cache: NSCache<NSString, UIImage> = {
    let c = NSCache<NSString, UIImage>()
    c.countLimit = 24
    return c
  }()

  private let imageView = UIImageView()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private var task: URLSessionDataTask?

  override init(frame: CGRect) {
    super.init(frame: frame)
    delegate = self
    minimumZoomScale = 1.0
    maximumZoomScale = 5.0
    showsHorizontalScrollIndicator = false
    showsVerticalScrollIndicator = false
    bouncesZoom = true
    contentInsetAdjustmentBehavior = .never

    imageView.contentMode = .scaleAspectFit
    imageView.clipsToBounds = true
    addSubview(imageView)

    spinner.hidesWhenStopped = true
    addSubview(spinner)

    let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
    doubleTap.numberOfTapsRequired = 2
    addGestureRecognizer(doubleTap)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    task?.cancel()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if zoomScale <= 1.001 {
      imageView.frame = bounds
      contentSize = bounds.size
    }
    spinner.center = CGPoint(x: bounds.midX, y: bounds.midY)
  }

  func viewForZooming(in scrollView: UIScrollView) -> UIView? {
    imageView
  }

  func scrollViewDidZoom(_ scrollView: UIScrollView) {
    let offsetX = max((bounds.width - contentSize.width) * 0.5, 0)
    let offsetY = max((bounds.height - contentSize.height) * 0.5, 0)
    imageView.center = CGPoint(
      x: contentSize.width * 0.5 + offsetX,
      y: contentSize.height * 0.5 + offsetY
    )
  }

  func resetZoom() {
    if zoomScale > 1.0 {
      setZoomScale(1.0, animated: false)
    }
  }

  func cancelLoad() {
    task?.cancel()
    task = nil
  }

  func load(urlString: String) {
    cancelLoad()
    imageView.image = nil
    resetZoom()

    guard !urlString.isEmpty else { return }
    if let cached = Self.cache.object(forKey: urlString as NSString) {
      imageView.image = cached
      return
    }
    guard let url = URL(string: urlString) else { return }

    if url.isFileURL || url.scheme == "data" {
      spinner.startAnimating()
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        let image = (try? Data(contentsOf: url)).flatMap(UIImage.init(data:))
        DispatchQueue.main.async {
          guard let self else { return }
          self.spinner.stopAnimating()
          if let image {
            Self.cache.setObject(image, forKey: urlString as NSString)
            self.imageView.image = image
          }
        }
      }
      return
    }

    spinner.startAnimating()
    let dataTask = URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
      let image = data.flatMap(UIImage.init(data:))
      DispatchQueue.main.async {
        guard let self else { return }
        self.spinner.stopAnimating()
        if let image {
          Self.cache.setObject(image, forKey: urlString as NSString)
          self.imageView.image = image
        }
      }
    }
    task = dataTask
    dataTask.resume()
  }

  @objc private func handleDoubleTap(_ recognizer: UITapGestureRecognizer) {
    if zoomScale > 1.01 {
      setZoomScale(1.0, animated: true)
      return
    }
    let point = recognizer.location(in: imageView)
    let targetScale: CGFloat = 2.5
    let width = bounds.width / targetScale
    let height = bounds.height / targetScale
    let rect = CGRect(x: point.x - width * 0.5, y: point.y - height * 0.5, width: width, height: height)
    zoom(to: rect, animated: true)
  }
}
