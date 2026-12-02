import Foundation

public enum T3NativeStrings {
  private static let lock = NSLock()
  private static var bundle: Bundle? = .main
  private static var displayedLocale: String?
  public static let didChange = Notification.Name("T3NativeStringsDidChange")

  public static func setLocale(_ locale: String) {
    lock.lock()
    guard displayedLocale != locale else {
      lock.unlock()
      return
    }
    displayedLocale = locale
    // A language with no native catalog falls back to the English source key.
    bundle = Bundle.main.url(forResource: locale, withExtension: "lproj").flatMap(Bundle.init(url:))
    lock.unlock()
    DispatchQueue.main.async {
      NotificationCenter.default.post(name: didChange, object: nil)
    }
  }

  public static func text(_ key: String) -> String {
    lock.lock()
    let current = bundle
    lock.unlock()
    return current?.localizedString(forKey: key, value: key, table: nil) ?? key
  }
}
