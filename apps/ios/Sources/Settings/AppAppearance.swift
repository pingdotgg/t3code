import Synchronization
import UIKit

struct AppAppearance: UITraitDefinition, Equatable, Sendable {
    static let defaultValue: Self? = nil
    static let affectsColorAppearance = true
    static let didChange = Notification.Name("appAppearanceChanged")

    enum Mode: String, CaseIterable, Sendable {
        case system, light, dark

        var title: String {
            switch self {
            case .system: String(localized: "System")
            case .light: String(localized: "Light")
            case .dark: String(localized: "Dark")
            }
        }

        var style: UIUserInterfaceStyle {
            switch self {
            case .system: .unspecified
            case .light: .light
            case .dark: .dark
            }
        }
    }

    enum Palette: String, CaseIterable, Sendable {
        case code, chat, grove, ocean, ember, iris

        var title: String {
            switch self {
            case .code: "T3 Code"
            case .chat: "T3 Chat"
            case .grove: String(localized: "Grove")
            case .ocean: String(localized: "Ocean")
            case .ember: String(localized: "Ember")
            case .iris: String(localized: "Iris")
            }
        }

        // Based on mobileTheme.ts, with a black default and enough contrast for links in user messages.
        func colors(dark: Bool) -> Colors {
            switch (self, dark) {
            case (.code, false): Colors(0xfcfcfc, 0xf4f4f5, 0xefeff1, 0x1b4ed8)
            case (.code, true): Colors(0x000000, 0x1a1a1a, 0x1c1c1c, 0x0a84ff)
            case (.chat, false): Colors(0xfdf7fd, 0xf3e6f5, 0xf7def2, 0xaa1e5d)
            case (.chat, true): Colors(0x1f1a24, 0x29232d, 0x2b2431, 0xd07ea4)
            case (.grove, false): Colors(0xf3f7f4, 0xe6f0ea, 0xcce1d7, 0x7f580e)
            case (.grove, true): Colors(0x1b2821, 0x253e31, 0x2d513e, 0xe3b34e)
            case (.ocean, false): Colors(0xf5f7f8, 0xe8eff4, 0xd0dfeb, 0x0a6b70)
            case (.ocean, true): Colors(0x17212b, 0x233544, 0x335169, 0x5bd0d6)
            case (.ember, false): Colors(0xf9f7f5, 0xf4ede9, 0xebdad1, 0xae3434)
            case (.ember, true): Colors(0x291e1a, 0x432e23, 0x523829, 0xf78a7a)
            case (.iris, false): Colors(0xf8f7f9, 0xf0edf6, 0xe0d9ee, 0xa82c87)
            case (.iris, true): Colors(0x1d1929, 0x2d2643, 0x4b3d72, 0xf099d8)
            }
        }
    }

    struct Colors {
        let background, panel, bubble, accent: Int

        init(_ background: Int, _ panel: Int, _ bubble: Int, _ accent: Int) {
            self.background = background
            self.panel = panel
            self.bubble = bubble
            self.accent = accent
        }
    }

    var mode: Mode = .dark
    var light: Palette = .code
    var dark: Palette = .code

    func isDark(in traits: UITraitCollection) -> Bool {
        (mode == .system ? traits.userInterfaceStyle : mode.style) == .dark
    }

    // UIKit also resolves dynamic colors before a view inherits the window's
    // traits. Keep those lookups out of UserDefaults, including off the main thread.
    private static let saved = Mutex<Self>(readSettings())
    static var current: Self { saved.withLock { $0 } }

    private static func readSettings() -> Self {
        let defaults = UserDefaults.standard
        return Self(
            mode: defaults.string(forKey: "appearance.mode").flatMap(Mode.init(rawValue:)) ?? .dark,
            light: defaults.string(forKey: "appearance.light").flatMap(Palette.init(rawValue:)) ?? .code,
            dark: defaults.string(forKey: "appearance.dark").flatMap(Palette.init(rawValue:)) ?? .code)
    }

    @MainActor static func update(_ change: (inout Self) -> Void) {
        var appearance = current
        change(&appearance)
        saved.withLock { $0 = appearance }
        let defaults = UserDefaults.standard
        defaults.set(appearance.mode.rawValue, forKey: "appearance.mode")
        defaults.set(appearance.light.rawValue, forKey: "appearance.light")
        defaults.set(appearance.dark.rawValue, forKey: "appearance.dark")
        for scene in UIApplication.shared.connectedScenes {
            if let window = (scene.delegate as? SceneDelegate)?.window { appearance.apply(to: window) }
        }
        NotificationCenter.default.post(name: didChange, object: nil)
    }

    @MainActor func apply(to window: UIWindow) {
        window.traitOverrides[Self.self] = self
        window.overrideUserInterfaceStyle = mode.style
        window.tintColor = .appAccent
    }
}

extension UIColor {
    convenience init(rgb: Int) {
        self.init(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                  blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }

    static func ink(light: Int, dark: Int) -> UIColor {
        let day = UIColor(rgb: light), night = UIColor(rgb: dark)
        return UIColor { ($0[AppAppearance.self] ?? .current).isDark(in: $0) ? night : day }
    }

    static let additionInk = ink(light: 0x075526, dark: 0x77e29a)
    static let deletionInk = ink(light: 0x8c192d, dark: 0xff9fa2)
    static let warningInk = ink(light: 0x804609, dark: 0xffab40)

    private static func paletteColor(_ role: KeyPath<AppAppearance.Colors, Int>) -> UIColor {
        UIColor { traits in
            // A pane built offscreen hasn't inherited its window yet. Resolving with the
            // system colors here animates a white background into a dark workspace.
            let theme = traits[AppAppearance.self] ?? .current
            let dark = theme.isDark(in: traits)
            let palette = dark ? theme.dark : theme.light
            return UIColor(rgb: palette.colors(dark: dark)[keyPath: role])
        }
    }

    static let appBackground = paletteColor(\.background)
    static let appPanel = paletteColor(\.panel)
    static let appText = ink(light: 0x000000, dark: 0xffffff)
    static let appBubble = paletteColor(\.bubble)
    static let appAccent = paletteColor(\.accent)
}
