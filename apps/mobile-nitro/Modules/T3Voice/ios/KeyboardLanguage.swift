internal import Foundation
internal import UIKit

/// The language of the keyboard the user types with. The last one is saved, so dictation started
/// while no keyboard is open still has it.
@MainActor
enum KeyboardLanguage {
  private static let key = "t3.voice.keyboard-language"
  private static var observing = false
  fileprivate static weak var responder: UIResponder?

  static func startObserving() {
    guard !observing else { return }
    observing = true
    for name in [
      UIResponder.keyboardDidShowNotification,
      UITextInputMode.currentInputModeDidChangeNotification,
    ] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { _ = readOpenKeyboard() }
      }
    }
  }

  static func current() -> String? {
    readOpenKeyboard() ?? UserDefaults.standard.string(forKey: key)
  }

  private static func readOpenKeyboard() -> String? {
    responder = nil
    UIApplication.shared.sendAction(
      #selector(UIResponder.t3CaptureKeyboardResponder), to: nil, from: nil, for: nil)
    guard let language = responder?.textInputMode?.primaryLanguage,
      language != "emoji", language != "dictation"
    else { return nil }
    UserDefaults.standard.set(language, forKey: key)
    return language
  }
}

extension UIResponder {
  @objc fileprivate func t3CaptureKeyboardResponder() {
    KeyboardLanguage.responder = self
  }
}
