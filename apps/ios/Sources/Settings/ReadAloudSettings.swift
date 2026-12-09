import AVFAudio
import UIKit

@MainActor enum ReadAloudPreferences {
    static let changed = Notification.Name("readAloudChanged")
    static var enabled: Bool {
        get { UserDefaults.standard.bool(forKey: "readAloud.enabled") }
        set {
            UserDefaults.standard.set(newValue, forKey: "readAloud.enabled")
            if !newValue { ReadAloud.stopAll() }
            NotificationCenter.default.post(name: changed, object: nil)
        }
    }
    static var background: Bool {
        get { UserDefaults.standard.bool(forKey: "readAloud.background") }
        set {
            guard newValue != background else { return }
            UserDefaults.standard.set(newValue, forKey: "readAloud.background")
            ReadAloud.preferencesChanged()
        }
    }
    static var skipCode: Bool {
        get { !UserDefaults.standard.bool(forKey: "readAloud.includeCode") }
        set { UserDefaults.standard.set(!newValue, forKey: "readAloud.includeCode") }
    }

    static func host(in environment: SavedEnvironment) -> ReadAloudHost.Voice? {
        guard let data = UserDefaults.standard.data(forKey: "readAloud.host/" + environment.id),
              let choice = try? JSONDecoder().decode(ReadAloudHost.Voice.self, from: data),
              choice.origin == environment.baseURL else { return nil }
        return choice
    }

    static func save(_ choice: ReadAloudHost.Voice, for environment: SavedEnvironment) {
        guard choice.origin == environment.baseURL, let data = try? JSONEncoder().encode(choice) else { return }
        ReadAloud.stop(in: environment.id)
        UserDefaults.standard.set(data, forKey: "readAloud.host/" + environment.id)
    }

    static func removeHost(for id: String) {
        ReadAloud.stop(in: id)
        UserDefaults.standard.removeObject(forKey: "readAloud.host/" + id)
    }

    static var voice: String? {
        get { UserDefaults.standard.string(forKey: "readAloud.voice") }
        set {
            guard newValue != voice else { return }
            UserDefaults.standard.set(newValue, forKey: "readAloud.voice")
            ReadAloud.preferencesChanged()
        }
    }

    private static let speeds: [Float] = [0.75, 1, 1.25, 1.5]
    static var speed: Float {
        get {
            let value = UserDefaults.standard.float(forKey: "readAloud.speed")
            return speeds.contains(value) ? value : 1
        }
        set {
            guard newValue != speed else { return }
            UserDefaults.standard.set(newValue, forKey: "readAloud.speed")
            ReadAloud.preferencesChanged()
        }
    }

    static var speedLabel: String { speed.formatted() + "×" }

    static func speedMenu(_ change: @escaping () -> Void = {}) -> UIMenu {
        UIMenu(title: String(localized: "Playback speed"), children: speeds.map { option in
            UIAction(title: option.formatted() + "×", state: speed == option ? .on : .off) { _ in
                guard option != speed else { return }
                speed = option
                change()
            }
        })
    }
}

final class ReadAloudSettingsViewController: SettingsList {
    private typealias Preferences = ReadAloudPreferences
    private struct Voice {
        let id: String
        let name: String
        let language: String
        let preferred: Bool
        let novelty: Bool
    }
    private var voices: [Voice] = []
    private var preview: ReadAloud?
    private weak var workspace: WorkspaceController?

    init(workspace: WorkspaceController? = nil) {
        self.workspace = workspace
        super.init(style: .insetGrouped)
        title = String(localized: "Read aloud")
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        if Preferences.enabled { loadVoices() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        rebuild()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        preview?.stop()
    }

    private func loadVoices() {
        Task { [weak self] in
            let choices = await Task.detached(priority: .userInitiated) {
                let preferred = AVSpeechSynthesisVoice.currentLanguageCode()
                return AVSpeechSynthesisVoice.speechVoices().compactMap { voice -> Voice? in
                    guard !voice.voiceTraits.contains(.isPersonalVoice) else { return nil }
                    let language = Locale.current.localizedString(forIdentifier: voice.language) ?? voice.language
                    return Voice(id: voice.identifier, name: voice.name, language: language,
                                 preferred: voice.language == preferred, novelty: voice.voiceTraits.contains(.isNoveltyVoice))
                }
            }.value
            self?.voices = choices
            self?.rebuild()
        }
    }

    private func rebuild() {
        let enabled = Row(String(localized: "Read aloud"), accessory: .toggle(Preferences.enabled, { [weak self] value in
            Preferences.enabled = value
            self?.rebuild()
            if value { self?.loadVoices() }
        }))
        guard Preferences.enabled else {
            sections = [Section(nil, [enabled])]
            return
        }
        let selected = voices.first { $0.id == Preferences.voice }
        let voice = selected?.name ?? String(localized: "Default")
        let speed = Preferences.speedMenu { [weak self] in self?.rebuild() }
        let play = Row(preview == nil ? String(localized: "Play preview") : String(localized: "Stop preview"),
                       symbol: preview == nil ? "play.fill" : "stop.fill", color: .systemBlue) { [weak self] in
            self?.togglePreview()
        }
        var result = [Section(nil, [
            enabled,
            Row(String(localized: "Speed"), accessory: .menu(Preferences.speedLabel, speed)),
            Row(String(localized: "Skip code blocks"), accessory: .toggle(Preferences.skipCode, { [weak self] value in
                Preferences.skipCode = value
                self?.rebuild()
            })),
            Row(String(localized: "Play in background"), accessory: .toggle(Preferences.background, { [weak self] value in
                Preferences.background = value
                self?.rebuild()
            }))
        ]), Section(String(localized: "System voices"), [
            Row(String(localized: "Voice"), detail: selected?.language,
                accessory: .menu(voice, voices.isEmpty ? nil : voiceMenu(selected))),
            play
        ])]
        if let workspace {
            let machines = workspace.sessions?.machines ?? [workspace]
            let rows = machines.filter { $0.canWrite && $0.canReadAloud }.map { machine in
                let name = MachineInbox.name(machine.environment, among: machines.map(\.environment))
                let choice = Preferences.host(in: machine.environment)
                let detail = choice.map { $0.label ?? $0.voice } ?? String(localized: "System voices")
                return Row(name, detail: detail, accessory: .disclosure) { [weak self, weak machine] in
                    guard let machine else { return }
                    let page = ReadAloudHostSettings(host: ReadAloudHost(machine), name: name)
                    self?.navigationController?.pushViewController(page, animated: true)
                }
            }
            if !rows.isEmpty { result.append(Section(String(localized: "Voices on your machines"), rows)) }
        }
        sections = result
    }

    private func voiceMenu(_ selected: Voice?) -> UIMenu {
        func choice(_ voice: Voice?) -> UIAction {
            UIAction(title: voice?.name ?? String(localized: "Default"), state: voice?.id == selected?.id ? .on : .off) { [weak self] _ in
                Preferences.voice = voice?.id
                self?.rebuild()
            }
        }
        let groups = Dictionary(grouping: voices, by: \.language)
        let preferred = voices.first(where: \.preferred)?.language
        func rank(_ language: String) -> Int { language == selected?.language ? 0 : language == preferred ? 1 : 2 }
        let languages = groups.keys.sorted {
            rank($0) == rank($1) ? $0.localizedStandardCompare($1) == .orderedAscending : rank($0) < rank($1)
        }
        let menus = languages.map { language in
            let choices = (groups[language] ?? []).sorted {
                $0.novelty == $1.novelty ? $0.name.localizedStandardCompare($1.name) == .orderedAscending : !$0.novelty
            }
            return UIMenu(title: language, children: choices.map(choice))
        }
        return UIMenu(children: [choice(nil)] + menus)
    }

    private func togglePreview() {
        if let preview { preview.stop(); return }
        let sample = String(localized: "This is T3 Code. Your agent’s response is ready to read aloud.")
        let player = ReadAloud(SpokenText(NSAttributedString(string: sample), skipCode: true))
        preview = player
        player.onStop = { [weak self] in
            self?.preview = nil
            self?.rebuild()
        }
        player.play()
        rebuild()
    }
}
