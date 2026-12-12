import Foundation

enum ComposerFollowUp: String, CaseIterable {
    case steer, queue

    var alternate: Self { self == .steer ? .queue : .steer }
    var title: String { self == .steer ? String(localized: "Steer now") : String(localized: "Queue next") }
    var symbol: String { self == .steer ? "arrow.turn.left.up" : "list.number" }
    var delivery: MessageDelivery { self == .steer ? .steer : .queue }
}

enum ComposerReturnKey: String, CaseIterable {
    case send, newline
}

struct ChatInputPreferences: Equatable {
    var followUp: ComposerFollowUp = .steer
    var returnKey: ComposerReturnKey = .send
    var streamingHaptics = false

    static let didChange = Notification.Name("chatInputPreferencesChanged")

    static var current: Self {
        get {
            let defaults = UserDefaults.standard
            return Self(
                followUp: defaults.string(forKey: "composer.followUp").flatMap(ComposerFollowUp.init) ?? .steer,
                returnKey: defaults.string(forKey: "composer.returnKey").flatMap(ComposerReturnKey.init) ?? .send,
                streamingHaptics: defaults.bool(forKey: "composer.streamingHaptics")
            )
        }
        set {
            UserDefaults.standard.set(newValue.followUp.rawValue, forKey: "composer.followUp")
            UserDefaults.standard.set(newValue.returnKey.rawValue, forKey: "composer.returnKey")
            UserDefaults.standard.set(newValue.streamingHaptics, forKey: "composer.streamingHaptics")
            NotificationCenter.default.post(name: didChange, object: nil)
        }
    }

    func action(running: Bool, supportsSteer: Bool, redirectingApproval: Bool,
                override: ComposerFollowUp? = nil) -> ComposerFollowUp? {
        guard running else { return nil }
        guard supportsSteer else { return .queue }
        return override ?? (redirectingApproval ? .steer : followUp)
    }
}
