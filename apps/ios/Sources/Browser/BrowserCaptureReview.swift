import UIKit

final class BrowserCaptureReview: UIViewController {
    private let attach: (String, ComposerAttachment) -> Void
    private let image = UIImageView()
    private let marks: BrowserMarks
    private let address = UILabel()
    private let clear = UIButton(type: .system)
    private let comment = UITextField()

    init(capture: BrowserCapture, attach: @escaping (String, ComposerAttachment) -> Void) {
        marks = BrowserMarks(capture: capture)
        self.attach = attach
        super.init(nibName: nil, bundle: nil)
        title = String(localized: "Add to message")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Add"), primaryAction: UIAction { [weak self] _ in
            self?.add()
        })
        image.image = UIImage(cgImage: marks.capture.image)
        image.contentMode = .scaleAspectFit
        image.isUserInteractionEnabled = true
        image.isAccessibilityElement = true
        image.accessibilityTraits = [.image, .allowsDirectInteraction]
        image.setContentHuggingPriority(.init(1), for: .vertical)
        image.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        image.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        marks.frame = image.bounds
        marks.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        marks.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tap)))
        let pan = UIPanGestureRecognizer(target: self, action: #selector(drag))
        pan.maximumNumberOfTouches = 1
        marks.addGestureRecognizer(pan)
        image.addSubview(marks)

        let hint = UILabel()
        hint.font = .preferredFont(forTextStyle: .footnote)
        hint.adjustsFontForContentSizeCategory = true
        hint.numberOfLines = 0
        hint.text = String(localized: "Tap to mark a point or drag to mark an area.")
        image.accessibilityHint = hint.text
        hint.isAccessibilityElement = false
        clear.setImage(UIImage(systemName: "eraser"), for: .normal)
        clear.accessibilityLabel = String(localized: "Remove mark")
        clear.addAction(UIAction { [weak self] _ in
            self?.marks.capture.mark = nil
            self?.updateDescription()
        }, for: .touchUpInside)
        address.font = .preferredFont(forTextStyle: .footnote)
        address.adjustsFontForContentSizeCategory = true
        address.textColor = .secondaryLabel
        address.numberOfLines = 2
        address.isAccessibilityElement = false
        let labels = UIStackView(arrangedSubviews: [hint, address])
        labels.axis = .vertical
        labels.spacing = 2
        let tools = UIStackView(arrangedSubviews: [labels, clear])
        comment.placeholder = String(localized: "Comment (optional)")
        comment.borderStyle = .roundedRect
        comment.returnKeyType = .done
        comment.addTarget(self, action: #selector(endEditing), for: .editingDidEndOnExit)
        let stack = UIStackView(arrangedSubviews: [image, tools, comment])
        stack.axis = .vertical
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        let bottom = stack.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -10)
        bottom.priority = .init(999)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 16),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -16),
            stack.topAnchor.constraint(equalTo: safe.topAnchor, constant: 8),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: safe.bottomAnchor, constant: -10),
            bottom,
            clear.widthAnchor.constraint(equalToConstant: 44),
            clear.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            comment.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
        updateDescription()
    }

    private func updateDescription() {
        address.text = marks.capture.context
        image.accessibilityLabel = address.text
        clear.isEnabled = marks.capture.mark != nil
    }

    @objc private func tap(_ gesture: UITapGestureRecognizer) {
        guard let point = marks.page?.point(gesture.location(in: marks)) else { return }
        marks.capture.mark = .point(point)
        updateDescription()
    }

    @objc private func drag(_ gesture: UIPanGestureRecognizer) {
        let location = gesture.location(in: marks)
        let delta = gesture.translation(in: marks)
        let start = CGPoint(x: location.x - delta.x, y: location.y - delta.y)
        if let rect = marks.page?.area(from: start, to: location) {
            marks.capture.mark = .area(rect)
        }
        if gesture.state == .ended || gesture.state == .cancelled { updateDescription() }
    }

    @objc private func endEditing() { comment.resignFirstResponder() }

    private func add() {
        let capture = marks.capture
        let note = comment.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let text = [capture.context, note].filter { !$0.isEmpty }.joined(separator: "\n")
        navigationItem.rightBarButtonItem?.isEnabled = false
        view.isUserInteractionEnabled = false
        performAction { [self] in
            defer {
                navigationItem.rightBarButtonItem?.isEnabled = true
                view.isUserInteractionEnabled = true
            }
            let file = try await Task.detached(priority: .userInitiated) {
                try BrowserCapture.attachment(capture.annotatedImage())
            }.value
            guard view.window != nil, !isBeingDismissed, navigationController?.isBeingDismissed != true else {
                file.remove()
                return
            }
            dismiss(animated: true) { [attach] in attach(text, file) }
        }
    }
}

// Only the outline changes while dragging. Flatten the full image once, when the user adds it.
private final class BrowserMarks: UIView {
    var capture: BrowserCapture { didSet { setNeedsDisplay() } }
    var page: BrowserPage? {
        BrowserPage(viewport: capture.viewport, bounds: bounds,
                    imageSize: CGSize(width: capture.image.width, height: capture.image.height))
    }

    init(capture: BrowserCapture) {
        self.capture = capture
        super.init(frame: .zero)
        isOpaque = false
        backgroundColor = .clear
        contentMode = .redraw
    }

    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext(), let page else { return }
        capture.drawMark(in: context, frame: page.frame)
    }
}
