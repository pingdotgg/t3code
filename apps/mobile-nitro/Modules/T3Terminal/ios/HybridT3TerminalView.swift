internal import NitroModules
internal import NitroUIRenderer
internal import T3TerminalCore
internal import UIKit

/// The Nitro face of apps/mobile's terminal surface (`T3TerminalCore.TerminalSurfaceView`). Props
/// forward to its properties, events to JS callbacks.
final class HybridT3TerminalView: HybridT3TerminalViewSpec {
  typealias AllowedChildrenType = Never

  let view = TerminalSurfaceView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var terminalKey: String = "" { didSet { view.terminalKey = terminalKey } }
  var fontSize: Double = 10 { didSet { view.fontSize = CGFloat(fontSize) } }
  var fontFamily: String = "ui-monospace" { didSet { view.fontFamily = fontFamily } }
  var focusRequest: Double = 0 { didSet { view.focusRequest = focusRequest } }
  var readOnly: Bool = false { didSet { view.readOnly = readOnly } }
  var autoFocus: Bool = true { didSet { view.autoFocus = autoFocus } }
  var appearanceScheme: String = "dark" { didSet { view.appearanceScheme = appearanceScheme } }
  var themeConfig: String = "" { didSet { view.themeConfig = themeConfig } }
  var terminalBackground: String = "#24292e" {
    didSet { view.backgroundColorHex = terminalBackground }
  }
  var sharedCols: Double = 0 { didSet { applySharedGrid() } }
  var sharedRows: Double = 0 { didSet { applySharedGrid() } }
  var captureRequest: Double = 0 { didSet { view.captureRequest = captureRequest } }
  var accessoryJson: String = "" { didSet { view.accessoryJson = accessoryJson } }

  private func applySharedGrid() {
    let cols = Int(sharedCols)
    let rows = Int(sharedRows)
    view.sharedGrid = cols > 0 && rows > 0 ? [cols, rows] : []
  }

  func writeOutput(data: String, reset: Bool) throws {
    view.writeOutput(data, reset: reset)
  }

  func setReplayProvider(provider: (any Callback<(), String?>)?) throws {
    view.replayProvider = provider.map { callback in { try? callback.callSync(()) } }
  }

  func resetInput() throws {
    view.resetInputField()
  }

  func dismissKeyboard() throws {
    view.dismissKeyboard()
  }

  func setOnInput(listener: (any Callback<(String), Void>)?) throws {
    view.onInput = listener.map { listener in { data in listener.callAndForget(data) } }
  }

  func setOnPaste(listener: (any Callback<(String), Void>)?) throws {
    view.onPaste = listener.map { listener in { text in listener.callAndForget(text) } }
  }

  func setOnResize(listener: (any Callback<(Double, Double), Void>)?) throws {
    view.onResize = listener.map { listener in
      { cols, rows in listener.callAndForget((Double(cols), Double(rows))) }
    }
  }

  func setOnCapture(listener: (any Callback<(String), Void>)?) throws {
    view.onCapture = listener.map { listener in { text in listener.callAndForget(text) } }
  }

  func setOnAccessoryAction(listener: (any Callback<(String), Void>)?) throws {
    view.onAccessoryAction = listener.map { listener in { key in listener.callAndForget(key) } }
  }
}
