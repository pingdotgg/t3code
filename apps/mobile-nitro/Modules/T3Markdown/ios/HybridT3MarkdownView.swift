internal import NitroLayout
internal import NitroModules
internal import NitroUIRenderer
internal import T3MarkdownCore
internal import UIKit

final class HybridT3MarkdownView: HybridT3MarkdownViewSpec {
  typealias AllowedChildrenType = Never

  let view = T3NitroMarkdownView(frame: .zero)
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []
  // LayoutNode's measuring initializer is internal to the renderer, so the node gets its callback here.
  private let measurer: Measurer
  private var layoutListener: (any Callback<(), Void>)?

  override init() throws {
    measurer = Measurer(view: view)
    try super.init()
    let context = Unmanaged.passUnretained(measurer).toOpaque()
    NLSetMeasureCallback(layoutNode.ref, context) { context, width, widthMode, height, heightMode in
      guard let context else { return NLSize(width: 0, height: 0) }
      let measurer = Unmanaged<Measurer>.fromOpaque(context).takeUnretainedValue()
      return measurer.measure(width: width, widthMode: widthMode, height: height, heightMode: heightMode)
    }
    view.onContentSizeInvalidated = { [weak self] in
      self?.handleContentSizeInvalidated()
    }
  }

  deinit {
    NLSetMeasureCallback(layoutNode.ref, nil, nil)
  }

  var markdown: String = "" {
    didSet {
      guard markdown != oldValue else { return }
      view.markdown = markdown
      NLMarkDirty(layoutNode.ref)
    }
  }

  var styleJson: String = "" {
    didSet {
      guard styleJson != oldValue else { return }
      view.applyStyleJSON(styleJson)
      NLMarkDirty(layoutNode.ref)
    }
  }

  var streaming: Bool = false {
    didSet {
      guard streaming != oldValue else { return }
      view.streaming = streaming
      NLMarkDirty(layoutNode.ref)
    }
  }

  var linksJson: String = "" {
    didSet {
      guard linksJson != oldValue else { return }
      view.applyLinksJSON(linksJson)
      NLMarkDirty(layoutNode.ref)
    }
  }

  var hugsContent: Bool = false {
    didSet {
      guard hugsContent != oldValue else { return }
      measurer.hugsContent = hugsContent
      NLMarkDirty(layoutNode.ref)
    }
  }

  var literalMath: Bool = false {
    didSet {
      guard literalMath != oldValue else { return }
      view.literalMath = literalMath
      NLMarkDirty(layoutNode.ref)
    }
  }

  var singleTildeStrikethrough: Bool = false {
    didSet {
      guard singleTildeStrikethrough != oldValue else { return }
      view.singleTildeStrikethrough = singleTildeStrikethrough
      NLMarkDirty(layoutNode.ref)
    }
  }

  var preserveSoftBreaks: Bool = false {
    didSet {
      guard preserveSoftBreaks != oldValue else { return }
      view.preserveSoftBreaks = preserveSoftBreaks
      NLMarkDirty(layoutNode.ref)
    }
  }

  var linkMenusJson: String = "" {
    didSet {
      guard linkMenusJson != oldValue else { return }
      view.applyLinkMenusJSON(linkMenusJson)
    }
  }

  var blockSlotsJson: String = "" {
    didSet {
      guard blockSlotsJson != oldValue else { return }
      view.applyBlockSlotsJSON(blockSlotsJson)
      NLMarkDirty(layoutNode.ref)
    }
  }

  func setOnLayoutInvalidated(listener: (any Callback<(), Void>)?) throws {
    layoutListener = listener
  }

  func setOnLinkPress(listener: (any Callback<(String), Void>)?) throws {
    view.onLinkPress = listener.map { listener in { url in listener.callAndForget(url) } }
  }

  func setOnLinkMenuAction(listener: (any Callback<(String, String), Void>)?) throws {
    view.onLinkMenuAction = listener.map { listener in { url, id in listener.callAndForget(url, id) } }
  }

  func citationText() throws -> String {
    view.citationText
  }

  func setOnCite(label: String, listener: (any Callback<(String, Double, Double), Void>)?) throws {
    view.citeLabel = label
    view.onCite = listener.map { listener in
      { text, start, end in listener.callAndForget(text, start, end) }
    }
  }

  func setOnImagePress(listener: (any Callback<(String), Void>)?) throws {
    view.onImagePress = listener.map { listener in { url in listener.callAndForget(url) } }
  }

  func setOnTaskListItemPress(listener: (any Callback<(Double, Bool, String), Void>)?) throws {
    view.onTaskListItemPress = listener.map { listener in
      { index, checked, text in listener.callAndForget(Double(index), checked, text) }
    }
  }

  func setOnBlockSlotsLayout(listener: (any Callback<(String), Void>)?) throws {
    view.onBlockSlotsLayout = listener.map { listener in
      { layoutJson in listener.callAndForget(layoutJson) }
    }
  }

  func prewarm(
    markdown: String,
    styleJson: String,
    linksJson: String,
    width: Double,
    singleTildeStrikethrough: Bool
  ) throws {
    T3NitroMarkdownView.prewarm(
      markdown: markdown,
      styleJSON: styleJson,
      linksJSON: linksJson,
      width: CGFloat(width),
      singleTildeStrikethrough: singleTildeStrikethrough,
      isIdle: { ListScrollActivity.phase == nil }
    )
  }

  // A prop change is laid out by the commit that set it; anything else schedules a native layout pass.
  private func handleContentSizeInvalidated() {
    invalidateLayout()
    guard let layoutListener else { return }
    layoutListener.callAndForget(())
  }

  private final class Measurer {
    weak var view: T3NitroMarkdownView?
    var hugsContent = false

    init(view: T3NitroMarkdownView) {
      self.view = view
    }

    func measure(width: Float, widthMode: NLConstraintMode, height: Float, heightMode: NLConstraintMode) -> NLSize {
      guard let view, widthMode != NLMeasureUndefined, width.isFinite else {
        return NLSize(width: 0, height: 0)
      }
      let size = view.measuredSize(forWidth: CGFloat(width))
      var measuredHeight = Float(size.height)
      if heightMode == NLMeasureExactly {
        measuredHeight = height
      } else if heightMode == NLMeasureAtMost {
        measuredHeight = min(measuredHeight, height)
      }
      let measuredWidth =
        hugsContent && widthMode == NLMeasureAtMost
        ? Float(view.contentWidth(forWidth: CGFloat(width)))
        : width
      return NLSize(width: measuredWidth, height: measuredHeight)
    }
  }
}
