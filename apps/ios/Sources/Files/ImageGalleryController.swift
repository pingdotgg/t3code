import UIKit

final class ImageGalleryController: UIViewController, UIScrollViewDelegate {
    private let items: [AttachmentPreview.Item]
    private let rpc: RPCClient
    private let environment: SavedEnvironment
    private var index: Int
    private let pager = UIScrollView()
    private lazy var dismissSwipe = UISwipeGestureRecognizer(target: self, action: #selector(close))
    private let gap: CGFloat = 16
    private var resizing = false
    private var pages: [Int: ImagePage] = [:]

    init(items: [AttachmentPreview.Item], index: Int, rpc: RPCClient, environment: SavedEnvironment) {
        self.items = items
        self.index = index
        self.rpc = rpc
        self.environment = environment
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var canBecomeFirstResponder: Bool { true }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        becomeFirstResponder()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if navigationController?.isBeingDismissed == true || isBeingDismissed {
            for page in pages.values { page.removeFromSuperview() }
            pages.removeAll()
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        view.clipsToBounds = true
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.close() })
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            systemItem: .action, primaryAction: UIAction { [weak self] _ in
                guard let self else { return }
                pages[index]?.asset?.share(from: self, anchor: navigationItem.rightBarButtonItem)
            })
        pager.isPagingEnabled = true
        pager.showsHorizontalScrollIndicator = false
        pager.contentInsetAdjustmentBehavior = .never
        pager.delegate = self
        view.addSubview(pager)
        dismissSwipe.direction = .down
        pager.addGestureRecognizer(dismissSwipe)
        showCurrentPage()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let size = CGSize(width: view.bounds.width + gap, height: view.bounds.height)
        guard size != pager.bounds.size else { return }
        // A resize changes the scroll offset. Keep the selected image while UIKit lays out the new viewport.
        resizing = true
        pager.frame = CGRect(origin: .zero, size: size)
        pager.contentSize = CGSize(width: size.width * CGFloat(items.count), height: size.height)
        pager.contentOffset = origin(index)
        for (number, page) in pages { page.frame = CGRect(origin: origin(number), size: view.bounds.size) }
        resizing = false
    }

    private func origin(_ number: Int) -> CGPoint {
        CGPoint(x: CGFloat(number) * pager.bounds.width, y: 0)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard !resizing, pager.bounds.width > 0 else { return }
        let next = Int((pager.contentOffset.x / pager.bounds.width).rounded())
        guard items.indices.contains(next), next != index else { return }
        index = next
        showCurrentPage()
    }

    private func showCurrentPage() {
        for (number, page) in pages where abs(number - index) > 1 {
            page.removeFromSuperview()
            pages[number] = nil
        }
        for number in [index, index - 1, index + 1] where items.indices.contains(number) && pages[number] == nil {
            let item = items[number]
            let page = ImagePage(
                name: item.name, placeholder: AttachmentPreview.placeholder(item.resource, rpc: rpc)
            ) { [rpc, environment] in
                try await AttachmentPreview.download(
                    item.resource, name: item.name, mime: item.mime, rpc: rpc, environment: environment)
            }
            page.frame = CGRect(origin: origin(number), size: view.bounds.size)
            page.onChange = { [weak self] in self?.updateControls() }
            page.onTap = { [weak self] in
                guard let navigation = self?.navigationController else { return }
                navigation.setNavigationBarHidden(!navigation.isNavigationBarHidden, animated: true)
            }
            pages[number] = page
            pager.addSubview(page)
        }
        for (number, page) in pages { page.isCurrent = number == index }
        let count = items.count > 1 ? String(localized: "\(index + 1) of \(items.count)") : nil
        if #available(iOS 26.0, *) {
            navigationItem.title = items[index].name
            navigationItem.subtitle = count
        } else {
            navigationItem.title = count ?? items[index].name
        }
        updateControls()
    }

    private func updateControls() {
        let page = pages[index]
        let canPage = page?.isZoomed != true
        if pager.panGestureRecognizer.isEnabled != canPage {
            pager.panGestureRecognizer.isEnabled = canPage
            dismissSwipe.isEnabled = canPage
        }
        let canShare = page?.asset != nil
        if navigationItem.rightBarButtonItem?.isEnabled != canShare {
            navigationItem.rightBarButtonItem?.isEnabled = canShare
        }
    }

    @objc private func close() { dismiss(animated: true) }

    override func accessibilityPerformEscape() -> Bool {
        close()
        return true
    }

    override var keyCommands: [UIKeyCommand]? {
        [
            UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(close)),
            UIKeyCommand(input: UIKeyCommand.inputLeftArrow, modifierFlags: [], action: #selector(previousPage)),
            UIKeyCommand(input: UIKeyCommand.inputRightArrow, modifierFlags: [], action: #selector(nextPage)),
        ]
    }

    @objc private func previousPage() { move(to: index - 1) }
    @objc private func nextPage() { move(to: index + 1) }

    private func move(to number: Int) {
        guard items.indices.contains(number) else { return }
        pager.setContentOffset(origin(number), animated: !UIAccessibility.isReduceMotionEnabled)
    }
}

private final class ImagePage: UIView, UIScrollViewDelegate {
    private let download: @Sendable () async throws -> LocalAsset
    private let scroll = UIScrollView()
    private let picture = UIImageView()
    private let status = UIContentUnavailableView(configuration: .loading())
    private var fittedSize = CGSize.zero
    private var request: Task<Void, Never>?
    private var animation: UIImage?
    private(set) var asset: LocalAsset?
    var onChange: (() -> Void)?
    var onTap: (() -> Void)?
    var isZoomed: Bool { scroll.zoomScale > 1.01 }
    var isCurrent = false {
        didSet {
            guard oldValue != isCurrent else { return }
            if !isCurrent { scroll.zoomScale = 1 }
            if let animation { picture.image = isCurrent ? animation : animation.images?.first }
        }
    }

    init(name: String, placeholder: UIImage?, download: @escaping @Sendable () async throws -> LocalAsset) {
        self.download = download
        super.init(frame: .zero)
        scroll.delegate = self
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.decelerationRate = .fast
        addSubview(scroll)
        picture.image = placeholder
        picture.contentMode = .scaleAspectFit
        picture.isAccessibilityElement = true
        picture.accessibilityLabel = name
        scroll.addSubview(picture)
        addSubview(status)
        let zoom = UITapGestureRecognizer(target: self, action: #selector(toggleZoom(_:)))
        zoom.numberOfTapsRequired = 2
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.require(toFail: zoom)
        scroll.addGestureRecognizer(zoom)
        tap.cancelsTouchesInView = false
        addGestureRecognizer(tap)
        load()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit { request?.cancel() }

    override func didMoveToSuperview() {
        super.didMoveToSuperview()
        if superview == nil { request?.cancel() }
    }

    private func load() {
        request?.cancel()
        status.configuration = UIContentUnavailableConfiguration.loading()
        status.isHidden = picture.image != nil
        picture.alpha = 1
        request = Task { [weak self, download] in
            do {
                let file = try await download()
                let image = try await AttachmentImageDecoder.shared.image(at: file.url)
                guard let self, !Task.isCancelled else { return }
                asset = file
                animation = image.images == nil ? nil : image
                picture.image = isCurrent ? image : (image.images?.first ?? image)
                status.isHidden = true
                setNeedsLayout()
                onChange?()
            } catch {
                guard let self, !Task.isCancelled else { return }
                picture.alpha = 0.25
                var failure = UIContentUnavailableConfiguration.empty()
                failure.image = UIImage(systemName: "exclamationmark.triangle")
                failure.text = String(localized: "Couldn’t load file")
                failure.secondaryText = error.localizedDescription
                failure.button.title = String(localized: "Try Again")
                failure.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.load() }
                status.configuration = failure
                status.isHidden = false
            }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds
        status.frame = bounds
        // Replacing a thumbnail with its original must preserve the user's zoom and position.
        guard bounds.size != fittedSize, !bounds.isEmpty, let size = picture.image?.size,
            size.width > 0, size.height > 0
        else { return }
        fittedSize = bounds.size
        scroll.zoomScale = 1
        let fit = min(bounds.width / size.width, bounds.height / size.height)
        picture.frame = CGRect(x: 0, y: 0, width: size.width * fit, height: size.height * fit)
        scroll.contentSize = picture.frame.size
        scroll.maximumZoomScale = 8
        centerImage()
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centerImage()
        onChange?()
    }

    private func centerImage() {
        picture.center = CGPoint(
            x: max(bounds.width, scroll.contentSize.width) / 2,
            y: max(bounds.height, scroll.contentSize.height) / 2)
    }

    @objc private func tapped() { onTap?() }

    @objc private func toggleZoom(_ tap: UITapGestureRecognizer) {
        guard picture.image != nil, !picture.bounds.isEmpty else { return }
        let animate = !UIAccessibility.isReduceMotionEnabled
        if isZoomed {
            scroll.setZoomScale(1, animated: animate)
        } else {
            let point = tap.location(in: picture)
            let fill = max(bounds.width / picture.bounds.width, bounds.height / picture.bounds.height)
            let scale = min(scroll.maximumZoomScale, fill > 1.2 ? fill : 2.5)
            let width = bounds.width / scale
            let height = bounds.height / scale
            let rect = CGRect(x: point.x - width / 2, y: point.y - height / 2, width: width, height: height)
            scroll.zoom(to: rect, animated: animate)
        }
    }
}
