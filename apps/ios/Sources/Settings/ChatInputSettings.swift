import UIKit

final class ChatInputSettingsViewController: SettingsList {
    init() {
        super.init(style: .insetGrouped)
        title = String(localized: "Chat input")
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        NotificationCenter.default.addObserver(self, selector: #selector(render), name: ChatInputPreferences.didChange, object: nil)
        render()
    }

    @objc private func render() {
        let followUps = ComposerFollowUp.allCases.map { choice in
            let detail = choice == .steer
                ? String(localized: "Send to the running agent. If steering is unavailable, the message waits.")
                : String(localized: "Wait until the current turn finishes.")
            return Row(choice.title, detail: detail, symbol: choice.symbol) {
                ChatInputPreferences.current.followUp = choice
            }
        }
        let keys = ComposerReturnKey.allCases.map { choice in
            let send = choice == .send
            return Row(send ? String(localized: "Send message") : String(localized: "Insert new line"),
                       detail: send ? String(localized: "Shift-Return inserts a new line.")
                                    : String(localized: "Command-Return sends the message.")) {
                ChatInputPreferences.current.returnKey = choice
            }
        }
        let shortcut = ChatInputPreferences.current.returnKey == .send
            ? String(localized: "Command-Return uses the other delivery option for one message.")
            : String(localized: "Shift-Command-Return uses the other delivery option for one message.")
        sections = [
            Section(String(localized: "While the agent is running"), followUps,
                    footer: String(localized: "Touch and hold Send to choose how to deliver one message.")),
            Section(String(localized: "Return on a hardware keyboard"), keys, footer: shortcut),
            Section(String(localized: "Feedback"), [
                Row(String(localized: "Streaming haptics"), detail: String(localized: "Vibrate while replies stream in."),
                    accessory: .toggle(ChatInputPreferences.current.streamingHaptics, { enabled in
                        ChatInputPreferences.current.streamingHaptics = enabled
                    })),
            ]),
        ]
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = super.tableView(tableView, cellForRowAt: indexPath)
        guard indexPath.section < 2 else { return cell }
        let settings = ChatInputPreferences.current
        let selected = indexPath.section == 0
            ? ComposerFollowUp.allCases[indexPath.row] == settings.followUp
            : ComposerReturnKey.allCases[indexPath.row] == settings.returnKey
        cell.accessoryType = selected ? .checkmark : .none
        if selected { cell.accessibilityTraits.insert(.selected) }
        return cell
    }
}
