import PencilKit
import UIKit
import UniformTypeIdentifiers

/// Native PencilKit markup editor for annotating images and sending them back to chat or the clipboard.
final class T3ImageMarkupViewController: UIViewController, PKCanvasViewDelegate, PKToolPickerObserver {
  private enum ShapeMode: Equatable {
    case none
    case arrow
    case rectangle
  }

  private let originalImage: UIImage
  private let originalTitle: String
  private let canAttachToChat: Bool
  private let onSendToChat: (URL, String) -> Void
  private let onCancel: () -> Void

  private let stageView = UIView()
  private let imageView = UIImageView()
  private let canvasView = PKCanvasView()
  private let shapeOverlayView = UIView()
  private let shapePreviewLayer = CAShapeLayer()
  private let toolPicker = PKToolPicker()

  private let quickBar = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterialDark))
  private let undoButton = UIButton(type: .system)
  private let redoButton = UIButton(type: .system)
  private let arrowButton = UIButton(type: .system)
  private let rectangleButton = UIButton(type: .system)
  private let toastLabel = UILabel()

  private lazy var copyBarItem = UIBarButtonItem(
    title: "Copy",
    image: UIImage(systemName: "doc.on.doc"),
    primaryAction: UIAction { [weak self] _ in self?.copyAnnotatedImage() }
  )
  private lazy var sendBarItem: UIBarButtonItem = {
    let item = UIBarButtonItem(
      title: "Send to Chat",
      style: .done,
      target: self,
      action: #selector(handleSendToChat)
    )
    item.tintColor = .systemBlue
    return item
  }()
  private lazy var shapePanGesture = UIPanGestureRecognizer(
    target: self,
    action: #selector(handleShapePan(_:))
  )

  private var baseCanvasSize = CGSize.zero
  private var lastStageBounds = CGSize.zero
  private var shapeMode: ShapeMode = .none
  private var shapeStartInCanvas: CGPoint?
  private var lastSelectedInkColor: UIColor = .systemRed
  private var lastSelectedInkWidth: CGFloat = 6
  private var exporting = false
  private var undoObservers: [NSObjectProtocol] = []
  private var toastHideWork: DispatchWorkItem?
  private var copyResetWork: DispatchWorkItem?

  /// Full pixel dimensions of the original image with orientation baked in.
  private var originalPixelSize: CGSize {
    CGSize(
      width: max(1, (originalImage.size.width * originalImage.scale).rounded()),
      height: max(1, (originalImage.size.height * originalImage.scale).rounded())
    )
  }

  init(
    image: UIImage,
    title: String,
    canAttachToChat: Bool,
    onSendToChat: @escaping (URL, String) -> Void,
    onCancel: @escaping () -> Void
  ) {
    self.originalImage = Self.normalizedOrientation(image)
    self.originalTitle = title
    self.canAttachToChat = canAttachToChat
    self.onSendToChat = onSendToChat
    self.onCancel = onCancel
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }

  deinit {
    for observer in undoObservers {
      NotificationCenter.default.removeObserver(observer)
    }
    toastHideWork?.cancel()
    copyResetWork?.cancel()
  }

  override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

  override func viewDidLoad() {
    super.viewDidLoad()
    overrideUserInterfaceStyle = .dark
    view.backgroundColor = .black

    configureNavigation()
    configureStage()
    configureQuickBar()
    configureToast()
    configureToolPicker()
    updateUndoRedoButtons()
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    toolPicker.setVisible(true, forFirstResponder: canvasView)
    canvasView.becomeFirstResponder()
    observeUndoManager()
    updateUndoRedoButtons()
    view.setNeedsLayout()
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    toolPicker.setVisible(false, forFirstResponder: canvasView)
    canvasView.resignFirstResponder()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    layoutChromeAndStage()
  }

  // MARK: Setup

  private func configureNavigation() {
    navigationItem.leftBarButtonItem = UIBarButtonItem(
      systemItem: .cancel,
      primaryAction: UIAction { [weak self] _ in self?.handleCancel() }
    )
    if canAttachToChat {
      copyBarItem.accessibilityLabel = "Copy"
      navigationItem.rightBarButtonItems = [sendBarItem, copyBarItem]
    } else {
      let copyTextButton = UIBarButtonItem(
        title: "Copy",
        style: .done,
        target: self,
        action: #selector(handleCopyOnly)
      )
      copyTextButton.tintColor = .systemBlue
      copyBarItem = copyTextButton
      navigationItem.rightBarButtonItem = copyBarItem
    }
  }

  private func configureStage() {
    stageView.clipsToBounds = true
    stageView.backgroundColor = .black
    view.addSubview(stageView)

    imageView.image = originalImage
    imageView.contentMode = .scaleToFill
    imageView.isUserInteractionEnabled = false
    stageView.addSubview(imageView)

    canvasView.delegate = self
    canvasView.backgroundColor = .clear
    canvasView.isOpaque = false
    // Keep canvas in light trait collection so PencilKit does not invert black/white ink colors over light images.
    canvasView.overrideUserInterfaceStyle = .light
    canvasView.drawingPolicy = .anyInput
    canvasView.contentInsetAdjustmentBehavior = .never
    canvasView.showsHorizontalScrollIndicator = false
    canvasView.showsVerticalScrollIndicator = false
    canvasView.bouncesZoom = true
    canvasView.tool = PKInkingTool(.pen, color: lastSelectedInkColor, width: lastSelectedInkWidth)
    stageView.addSubview(canvasView)

    shapeOverlayView.backgroundColor = .clear
    shapeOverlayView.isUserInteractionEnabled = false
    shapeOverlayView.clipsToBounds = true
    shapePreviewLayer.fillColor = UIColor.clear.cgColor
    shapePreviewLayer.lineCap = .round
    shapePreviewLayer.lineJoin = .round
    shapeOverlayView.layer.addSublayer(shapePreviewLayer)
    shapePanGesture.maximumNumberOfTouches = 1
    shapeOverlayView.addGestureRecognizer(shapePanGesture)
    stageView.addSubview(shapeOverlayView)
  }

  private func configureQuickBar() {
    quickBar.clipsToBounds = true
    quickBar.layer.cornerRadius = 20
    quickBar.layer.borderWidth = 0.5
    quickBar.layer.borderColor = UIColor(white: 1, alpha: 0.16).cgColor

    let symbolConfig = UIImage.SymbolConfiguration(pointSize: 16, weight: .medium)
    configureQuickButton(
      undoButton,
      symbol: "arrow.uturn.backward",
      label: "Undo",
      config: symbolConfig,
      action: UIAction { [weak self] _ in
        self?.canvasView.undoManager?.undo()
        self?.updateUndoRedoButtons()
      }
    )
    configureQuickButton(
      redoButton,
      symbol: "arrow.uturn.forward",
      label: "Redo",
      config: symbolConfig,
      action: UIAction { [weak self] _ in
        self?.canvasView.undoManager?.redo()
        self?.updateUndoRedoButtons()
      }
    )
    configureQuickButton(
      arrowButton,
      symbol: "arrow.up.right",
      label: "Draw Arrow",
      config: symbolConfig,
      action: UIAction { [weak self] _ in self?.toggleShapeMode(.arrow) }
    )
    configureQuickButton(
      rectangleButton,
      symbol: "rectangle",
      label: "Draw Rectangle",
      config: symbolConfig,
      action: UIAction { [weak self] _ in self?.toggleShapeMode(.rectangle) }
    )

    let separator = UIView()
    separator.backgroundColor = UIColor(white: 1, alpha: 0.22)
    separator.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      separator.widthAnchor.constraint(equalToConstant: 1),
      separator.heightAnchor.constraint(equalToConstant: 18),
    ])

    let stack = UIStackView(arrangedSubviews: [undoButton, redoButton, separator, arrowButton, rectangleButton])
    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = 4
    stack.translatesAutoresizingMaskIntoConstraints = false
    quickBar.contentView.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: quickBar.contentView.leadingAnchor, constant: 8),
      stack.trailingAnchor.constraint(equalTo: quickBar.contentView.trailingAnchor, constant: -8),
      stack.topAnchor.constraint(equalTo: quickBar.contentView.topAnchor, constant: 4),
      stack.bottomAnchor.constraint(equalTo: quickBar.contentView.bottomAnchor, constant: -4),
    ])

    view.addSubview(quickBar)
  }

  private func configureQuickButton(
    _ button: UIButton,
    symbol: String,
    label: String,
    config: UIImage.SymbolConfiguration,
    action: UIAction
  ) {
    var configuration = UIButton.Configuration.plain()
    configuration.image = UIImage(systemName: symbol, withConfiguration: config)
    configuration.baseForegroundColor = .white
    configuration.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 10, bottom: 6, trailing: 10)
    configuration.cornerStyle = .capsule
    button.configuration = configuration
    button.accessibilityLabel = label
    button.addAction(action, for: .touchUpInside)
  }

  private func configureToast() {
    toastLabel.font = .preferredFont(forTextStyle: .subheadline)
    toastLabel.textColor = .white
    toastLabel.backgroundColor = UIColor(white: 0.14, alpha: 0.92)
    toastLabel.textAlignment = .center
    toastLabel.layer.cornerRadius = 16
    toastLabel.clipsToBounds = true
    toastLabel.alpha = 0
    toastLabel.isUserInteractionEnabled = false
    view.addSubview(toastLabel)
  }

  private func configureToolPicker() {
    toolPicker.overrideUserInterfaceStyle = .dark
    toolPicker.colorUserInterfaceStyle = .light
    toolPicker.showsDrawingPolicyControls = true
    toolPicker.addObserver(canvasView)
    toolPicker.addObserver(self)
    if let penItem = toolPicker.toolItems.first(where: { item in
      guard let inking = item as? PKToolPickerInkingItem else { return false }
      return inking.inkingTool.inkType == .pen
    }) {
      toolPicker.selectedToolItem = penItem
    }
    syncInkAttributesFromToolPicker()
  }

  private func observeUndoManager() {
    for observer in undoObservers {
      NotificationCenter.default.removeObserver(observer)
    }
    undoObservers.removeAll()
    guard let undoManager = canvasView.undoManager else { return }
    let names: [Notification.Name] = [
      .NSUndoManagerDidUndoChange,
      .NSUndoManagerDidRedoChange,
      .NSUndoManagerDidCloseUndoGroup,
    ]
    for name in names {
      let token = NotificationCenter.default.addObserver(
        forName: name,
        object: undoManager,
        queue: .main
      ) { [weak self] _ in
        self?.updateUndoRedoButtons()
      }
      undoObservers.append(token)
    }
  }

  // MARK: Layout & Zoom Sync

  private func layoutChromeAndStage() {
    let safe = view.safeAreaInsets
    let barSize = quickBar.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    let barY = safe.top + 8
    quickBar.frame = CGRect(
      x: (view.bounds.width - barSize.width) / 2,
      y: barY,
      width: barSize.width,
      height: max(40, barSize.height)
    )

    let obscured = toolPicker.frameObscured(in: view)
    let bottomObstruction: CGFloat
    if !obscured.isNull, obscured.height > 0 {
      bottomObstruction = max(safe.bottom, view.bounds.height - obscured.minY)
    } else {
      bottomObstruction = safe.bottom + 76
    }

    let stageTop = quickBar.frame.maxY + 10
    let stageHeight = max(120, view.bounds.height - stageTop - bottomObstruction - 8)
    let stageFrame = CGRect(x: 0, y: stageTop, width: view.bounds.width, height: stageHeight)
    stageView.frame = stageFrame
    canvasView.frame = stageView.bounds
    shapeOverlayView.frame = stageView.bounds

    let pixelSize = originalPixelSize
    guard stageFrame.width > 1, stageFrame.height > 1, pixelSize.width > 0, pixelSize.height > 0 else { return }

    // Freeze logical canvas coordinates once established so strokes stay aligned across rotations and tool picker changes.
    if baseCanvasSize == .zero {
      let fit = min(stageFrame.width / pixelSize.width, stageFrame.height / pixelSize.height)
      baseCanvasSize = CGSize(width: pixelSize.width * fit, height: pixelSize.height * fit)
      canvasView.contentSize = baseCanvasSize
    }

    if lastStageBounds != stageFrame.size {
      let wasAtMin = lastStageBounds == .zero || abs(canvasView.zoomScale - canvasView.minimumZoomScale) < 0.02
      lastStageBounds = stageFrame.size
      let fitScale = min(stageFrame.width / baseCanvasSize.width, stageFrame.height / baseCanvasSize.height)
      canvasView.minimumZoomScale = fitScale
      canvasView.maximumZoomScale = max(fitScale * 4, 4)
      if wasAtMin || canvasView.zoomScale < fitScale {
        canvasView.zoomScale = fitScale
      }
      updateCanvasInsets()
      if wasAtMin {
        canvasView.contentOffset = CGPoint(x: -canvasView.contentInset.left, y: -canvasView.contentInset.top)
      }
    }

    syncImageToCanvas()
  }

  private func updateCanvasInsets() {
    let scaledWidth = baseCanvasSize.width * canvasView.zoomScale
    let scaledHeight = baseCanvasSize.height * canvasView.zoomScale
    let insetX = max(0, (canvasView.bounds.width - scaledWidth) / 2)
    let insetY = max(0, (canvasView.bounds.height - scaledHeight) / 2)
    canvasView.contentInset = UIEdgeInsets(top: insetY, left: insetX, bottom: insetY, right: insetX)
  }

  private func syncImageToCanvas() {
    guard baseCanvasSize.width > 0, baseCanvasSize.height > 0 else { return }
    let scale = canvasView.zoomScale
    imageView.frame = CGRect(
      x: -canvasView.contentOffset.x,
      y: -canvasView.contentOffset.y,
      width: baseCanvasSize.width * scale,
      height: baseCanvasSize.height * scale
    )
  }

  // MARK: PKCanvasViewDelegate & PKToolPickerObserver

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard scrollView === canvasView else { return }
    syncImageToCanvas()
  }

  func scrollViewDidZoom(_ scrollView: UIScrollView) {
    guard scrollView === canvasView else { return }
    updateCanvasInsets()
    syncImageToCanvas()
  }

  func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
    updateUndoRedoButtons()
  }

  func toolPickerSelectedToolItemDidChange(_ toolPicker: PKToolPicker) {
    syncInkAttributesFromToolPicker()
    if shapeMode != .none {
      setShapeMode(.none)
    }
  }

  func toolPickerFramesObscuredDidChange(_ toolPicker: PKToolPicker) {
    view.setNeedsLayout()
    UIView.animate(withDuration: 0.2) {
      self.view.layoutIfNeeded()
    }
  }

  private func syncInkAttributesFromToolPicker() {
    if let inkingItem = toolPicker.selectedToolItem as? PKToolPickerInkingItem {
      let inkingTool = inkingItem.inkingTool
      lastSelectedInkColor = inkingTool.color.withAlphaComponent(1)
      lastSelectedInkWidth = max(3, min(inkingTool.width, 16))
    }
  }

  private func updateUndoRedoButtons() {
    let canUndo = canvasView.undoManager?.canUndo ?? false
    let canRedo = canvasView.undoManager?.canRedo ?? false
    undoButton.isEnabled = canUndo
    redoButton.isEnabled = canRedo
    undoButton.alpha = canUndo ? 1 : 0.4
    redoButton.alpha = canRedo ? 1 : 0.4
  }

  // MARK: Arrow & Rectangle Shape Tools (committed as native PKStrokes)

  private func toggleShapeMode(_ mode: ShapeMode) {
    setShapeMode(shapeMode == mode ? .none : mode)
  }

  private func setShapeMode(_ mode: ShapeMode) {
    shapeMode = mode
    let active = mode != .none
    canvasView.isDrawingEnabled = !active
    shapeOverlayView.isUserInteractionEnabled = active
    shapePreviewLayer.path = nil
    shapeStartInCanvas = nil
    updateShapeButtonStyle(arrowButton, selected: mode == .arrow)
    updateShapeButtonStyle(rectangleButton, selected: mode == .rectangle)
  }

  private func updateShapeButtonStyle(_ button: UIButton, selected: Bool) {
    var config = button.configuration ?? UIButton.Configuration.plain()
    config.baseForegroundColor = selected ? .black : .white
    config.background.backgroundColor = selected ? .white : .clear
    button.configuration = config
    button.isSelected = selected
  }

  private func canvasPoint(from stagePoint: CGPoint) -> CGPoint {
    let scale = max(canvasView.zoomScale, 0.001)
    let raw = CGPoint(
      x: (stagePoint.x + canvasView.contentOffset.x) / scale,
      y: (stagePoint.y + canvasView.contentOffset.y) / scale
    )
    return CGPoint(
      x: min(max(0, raw.x), baseCanvasSize.width),
      y: min(max(0, raw.y), baseCanvasSize.height)
    )
  }

  private func stagePoint(from canvasPoint: CGPoint) -> CGPoint {
    let scale = canvasView.zoomScale
    return CGPoint(
      x: canvasPoint.x * scale - canvasView.contentOffset.x,
      y: canvasPoint.y * scale - canvasView.contentOffset.y
    )
  }

  @objc private func handleShapePan(_ gesture: UIPanGestureRecognizer) {
    guard shapeMode != .none, baseCanvasSize.width > 0 else { return }
    let locationInStage = gesture.location(in: shapeOverlayView)
    let point = canvasPoint(from: locationInStage)
    let strokeWidth = max(3, lastSelectedInkWidth)

    switch gesture.state {
    case .began:
      shapeStartInCanvas = point
      shapePreviewLayer.strokeColor = lastSelectedInkColor.cgColor
      shapePreviewLayer.lineWidth = strokeWidth * canvasView.zoomScale
    case .changed:
      guard let start = shapeStartInCanvas else { return }
      shapePreviewLayer.path = previewPath(from: start, to: point, mode: shapeMode).cgPath
    case .ended:
      defer {
        shapePreviewLayer.path = nil
        shapeStartInCanvas = nil
      }
      guard let start = shapeStartInCanvas else { return }
      let distance = hypot(point.x - start.x, point.y - start.y)
      guard distance >= 8 else { return }
      let strokes = makeShapeStrokes(
        from: start,
        to: point,
        mode: shapeMode,
        color: lastSelectedInkColor,
        width: strokeWidth
      )
      commitStrokes(strokes, actionName: shapeMode == .arrow ? "Draw Arrow" : "Draw Rectangle")
    case .cancelled, .failed:
      shapePreviewLayer.path = nil
      shapeStartInCanvas = nil
    default:
      break
    }
  }

  private func previewPath(from start: CGPoint, to end: CGPoint, mode: ShapeMode) -> UIBezierPath {
    let path = UIBezierPath()
    switch mode {
    case .arrow:
      let s = stagePoint(from: start)
      let e = stagePoint(from: end)
      path.move(to: s)
      path.addLine(to: e)
      let (leftWing, rightWing) = arrowHeadPoints(from: start, to: end, strokeWidth: lastSelectedInkWidth)
      path.move(to: stagePoint(from: leftWing))
      path.addLine(to: e)
      path.addLine(to: stagePoint(from: rightWing))
    case .rectangle:
      let s = stagePoint(from: start)
      let e = stagePoint(from: end)
      let rect = CGRect(
        x: min(s.x, e.x),
        y: min(s.y, e.y),
        width: abs(e.x - s.x),
        height: abs(e.y - s.y)
      )
      path.append(UIBezierPath(rect: rect))
    case .none:
      break
    }
    return path
  }

  private func arrowHeadPoints(from start: CGPoint, to end: CGPoint, strokeWidth: CGFloat) -> (CGPoint, CGPoint) {
    let dx = end.x - start.x
    let dy = end.y - start.y
    let length = max(hypot(dx, dy), 1)
    let headLength = min(max(strokeWidth * 3.2, 16), length * 0.42)
    let angle = atan2(dy, dx)
    let spread: CGFloat = .pi / 6
    let left = CGPoint(
      x: end.x - headLength * cos(angle - spread),
      y: end.y - headLength * sin(angle - spread)
    )
    let right = CGPoint(
      x: end.x - headLength * cos(angle + spread),
      y: end.y - headLength * sin(angle + spread)
    )
    return (left, right)
  }

  private func makeShapeStrokes(
    from start: CGPoint,
    to end: CGPoint,
    mode: ShapeMode,
    color: UIColor,
    width: CGFloat
  ) -> [PKStroke] {
    let ink = PKInk(.monoline, color: color)
    let now = Date()
    switch mode {
    case .arrow:
      let (leftWing, rightWing) = arrowHeadPoints(from: start, to: end, strokeWidth: width)
      let shaft = makeLineStroke(ink: ink, points: [start, end], width: width, date: now)
      let head = makeLineStroke(ink: ink, points: [leftWing, end, rightWing], width: width, date: now)
      return [shaft, head]
    case .rectangle:
      let p1 = CGPoint(x: min(start.x, end.x), y: min(start.y, end.y))
      let p2 = CGPoint(x: max(start.x, end.x), y: min(start.y, end.y))
      let p3 = CGPoint(x: max(start.x, end.x), y: max(start.y, end.y))
      let p4 = CGPoint(x: min(start.x, end.x), y: max(start.y, end.y))
      return [
        makeLineStroke(ink: ink, points: [p1, p2], width: width, date: now),
        makeLineStroke(ink: ink, points: [p2, p3], width: width, date: now),
        makeLineStroke(ink: ink, points: [p3, p4], width: width, date: now),
        makeLineStroke(ink: ink, points: [p4, p1], width: width, date: now),
      ]
    case .none:
      return []
    }
  }

  /// Subdivides straight segments so PencilKit's B-spline interpolation stays crisp at corners and endpoints.
  private func makeLineStroke(ink: PKInk, points: [CGPoint], width: CGFloat, date: Date) -> PKStroke {
    var controlPoints: [PKStrokePoint] = []
    var timeOffset: TimeInterval = 0
    let size = CGSize(width: width, height: width)

    for index in 0..<(points.count - 1) {
      let from = points[index]
      let to = points[index + 1]
      let distance = hypot(to.x - from.x, to.y - from.y)
      let steps = max(2, Int((distance / 6).rounded(.up)))
      let startStep = index == 0 ? 0 : 1
      for step in startStep...steps {
        let t = CGFloat(step) / CGFloat(steps)
        let location = CGPoint(
          x: from.x + (to.x - from.x) * t,
          y: from.y + (to.y - from.y) * t
        )
        controlPoints.append(
          PKStrokePoint(
            location: location,
            timeOffset: timeOffset,
            size: size,
            opacity: 1,
            force: 1,
            azimuth: 0,
            altitude: .pi / 2
          )
        )
        timeOffset += 0.005
      }
      // Duplicate corner point so B-spline corners stay sharp.
      if index < points.count - 2 {
        controlPoints.append(
          PKStrokePoint(
            location: to,
            timeOffset: timeOffset,
            size: size,
            opacity: 1,
            force: 1,
            azimuth: 0,
            altitude: .pi / 2
          )
        )
        timeOffset += 0.005
      }
    }

    let strokePath = PKStrokePath(controlPoints: controlPoints, creationDate: date)
    return PKStroke(ink: ink, path: strokePath)
  }

  private func commitStrokes(_ strokes: [PKStroke], actionName: String) {
    guard !strokes.isEmpty else { return }
    let previousDrawing = canvasView.drawing
    let updatedDrawing = PKDrawing(strokes: previousDrawing.strokes + strokes)
    setDrawingWithUndo(updatedDrawing, previous: previousDrawing, actionName: actionName)
  }

  private func setDrawingWithUndo(_ next: PKDrawing, previous: PKDrawing, actionName: String) {
    canvasView.drawing = next
    canvasView.undoManager?.registerUndo(withTarget: self) { target in
      target.setDrawingWithUndo(previous, previous: next, actionName: actionName)
    }
    canvasView.undoManager?.setActionName(actionName)
    updateUndoRedoButtons()
  }

  // MARK: Actions (Cancel, Copy, Send to Chat)

  private func handleCancel() {
    guard !exporting else { return }
    if canvasView.drawing.strokes.isEmpty {
      onCancel()
      return
    }
    let alert = UIAlertController(
      title: "Discard Markup?",
      message: "Your annotations on this image will be lost.",
      preferredStyle: .alert
    )
    alert.addAction(UIAlertAction(title: "Keep Editing", style: .cancel))
    alert.addAction(UIAlertAction(title: "Discard", style: .destructive) { [weak self] _ in
      self?.onCancel()
    })
    present(alert, animated: true)
  }

  @objc private func handleCopyOnly() {
    copyAnnotatedImage()
  }

  private func copyAnnotatedImage() {
    guard !exporting else { return }
    setExporting(true)
    let image = originalImage
    let pixelSize = originalPixelSize
    let drawing = canvasView.drawing
    let canvasSize = baseCanvasSize

    Task { @MainActor [weak self] in
      let rendered = await Task.detached(priority: .userInitiated) {
        Self.renderAnnotatedImage(
          original: image,
          pixelSize: pixelSize,
          drawing: drawing,
          canvasSize: canvasSize
        )
      }.value
      guard let self else { return }
      self.setExporting(false)
      UIPasteboard.general.image = rendered
      UINotificationFeedbackGenerator().notificationOccurred(.success)
      UIAccessibility.post(notification: .announcement, argument: "Copied to clipboard")
      self.showToast("Copied to clipboard")
      if self.canAttachToChat {
        self.copyBarItem.image = UIImage(systemName: "checkmark")
        self.copyResetWork?.cancel()
        let reset = DispatchWorkItem { [weak self] in
          self?.copyBarItem.image = UIImage(systemName: "doc.on.doc")
        }
        self.copyResetWork = reset
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: reset)
      }
    }
  }

  @objc private func handleSendToChat() {
    guard !exporting else { return }
    setExporting(true)
    let image = originalImage
    let pixelSize = originalPixelSize
    let drawing = canvasView.drawing
    let canvasSize = baseCanvasSize
    let title = originalTitle

    Task { @MainActor [weak self] in
      let result: Result<(URL, String), Error> = await Task.detached(priority: .userInitiated) {
        let rendered = Self.renderAnnotatedImage(
          original: image,
          pixelSize: pixelSize,
          drawing: drawing,
          canvasSize: canvasSize
        )
        return Self.writeAnnotatedFile(rendered, originalTitle: title)
      }.value
      guard let self else { return }
      self.setExporting(false)
      switch result {
      case .success(let (fileURL, fileName)):
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        self.onSendToChat(fileURL, fileName)
      case .failure(let error):
        let alert = UIAlertController(
          title: "Could not export image",
          message: error.localizedDescription,
          preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        self.present(alert, animated: true)
      }
    }
  }

  private func setExporting(_ busy: Bool) {
    exporting = busy
    copyBarItem.isEnabled = !busy
    sendBarItem.isEnabled = !busy
  }

  private func showToast(_ message: String) {
    toastHideWork?.cancel()
    toastLabel.text = "  \(message)  "
    let size = toastLabel.sizeThatFits(CGSize(width: view.bounds.width - 48, height: 40))
    let width = min(view.bounds.width - 48, size.width + 20)
    toastLabel.frame = CGRect(
      x: (view.bounds.width - width) / 2,
      y: quickBar.frame.maxY + 14,
      width: width,
      height: 34
    )
    UIView.animate(withDuration: 0.18) { self.toastLabel.alpha = 1 }
    let work = DispatchWorkItem { [weak self] in
      UIView.animate(withDuration: 0.25) { self?.toastLabel.alpha = 0 }
    }
    toastHideWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
  }

  // MARK: Compositing & File Export

  /// Bakes EXIF orientation into upright pixel coordinates while preserving full resolution.
  private static func normalizedOrientation(_ image: UIImage) -> UIImage {
    guard image.imageOrientation != .up else { return image }
    let pixelSize = CGSize(
      width: max(1, (image.size.width * image.scale).rounded()),
      height: max(1, (image.size.height * image.scale).rounded())
    )
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    return UIGraphicsImageRenderer(size: pixelSize, format: format).image { _ in
      image.draw(in: CGRect(origin: .zero, size: pixelSize))
    }
  }

  nonisolated private static func renderAnnotatedImage(
    original: UIImage,
    pixelSize: CGSize,
    drawing: PKDrawing,
    canvasSize: CGSize
  ) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    return UIGraphicsImageRenderer(size: pixelSize, format: format).image { _ in
      original.draw(in: CGRect(origin: .zero, size: pixelSize))
      guard !drawing.strokes.isEmpty, canvasSize.width > 0, canvasSize.height > 0 else { return }
      let renderScale = max(pixelSize.width / canvasSize.width, pixelSize.height / canvasSize.height)
      var strokeImage: UIImage?
      UITraitCollection(userInterfaceStyle: .light).performAsCurrent {
        strokeImage = drawing.image(from: CGRect(origin: .zero, size: canvasSize), scale: renderScale)
      }
      strokeImage?.draw(in: CGRect(origin: .zero, size: pixelSize))
    }
  }

  nonisolated private static func writeAnnotatedFile(_ image: UIImage, originalTitle: String) -> Result<(URL, String), Error> {
    do {
      let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("t3-markup-\(UUID().uuidString)")
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

      let rawStem = (URL(fileURLWithPath: originalTitle).lastPathComponent as NSString).deletingPathExtension
      let cleanedStem = String(rawStem.prefix(50))
        .components(separatedBy: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_ ")).inverted)
        .joined(separator: "_")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let baseName = cleanedStem.isEmpty ? "image" : cleanedStem

      let maxPngBytes = 9 * 1024 * 1024
      let data: Data
      let fileExtension: String
      if let png = image.pngData(), png.count <= maxPngBytes {
        data = png
        fileExtension = "png"
      } else if let jpeg = image.jpegData(compressionQuality: 0.92) {
        data = jpeg
        fileExtension = "jpg"
      } else if let png = image.pngData() {
        data = png
        fileExtension = "png"
      } else {
        throw NSError(
          domain: "T3ImageMarkup",
          code: 1,
          userInfo: [NSLocalizedDescriptionKey: "Unable to encode annotated image."]
        )
      }

      let fileName = "\(baseName)-annotated.\(fileExtension)"
      let fileURL = directory.appendingPathComponent(fileName)
      try data.write(to: fileURL, options: .atomic)
      return .success((fileURL, fileName))
    } catch {
      return .failure(error)
    }
  }
}

/// Dark navigation host for the native PencilKit markup editor.
final class T3ImageMarkupNavigation: UINavigationController {
  init(markup: T3ImageMarkupViewController) {
    super.init(rootViewController: markup)
    modalPresentationStyle = .fullScreen
    modalPresentationCapturesStatusBarAppearance = true
    overrideUserInterfaceStyle = .dark
    let bar = UINavigationBarAppearance()
    bar.configureWithOpaqueBackground()
    bar.backgroundColor = UIColor(white: 0.08, alpha: 0.96)
    navigationBar.standardAppearance = bar
    navigationBar.scrollEdgeAppearance = bar
    navigationBar.compactAppearance = bar
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }

  override var childForStatusBarStyle: UIViewController? { topViewController }
}
