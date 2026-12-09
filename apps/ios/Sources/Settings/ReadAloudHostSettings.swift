import UIKit

final class ReadAloudHostSettings: SettingsList {
    private typealias Model = ReadAloudHost.Catalog.Model
    private let host: ReadAloudHost
    private var models: [Model] = []
    private var choice: ReadAloudHost.Voice?
    private var loading: Task<Void, Never>?
    private var failed = false
    private var preview: ReadAloud?

    init(host: ReadAloudHost, name: String) {
        self.host = host
        choice = ReadAloudPreferences.host(in: host.environment)
        super.init(style: .insetGrouped)
        title = name
    }

    required init?(coder: NSCoder) { nil }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        load()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        loading?.cancel()
        preview?.stop()
    }

    private func load() {
        loading?.cancel()
        failed = false
        loading = Task { [weak self, host] in
            let result = try? await host.loadCatalog()
            guard let self, !Task.isCancelled else { return }
            loading = nil
            failed = result == nil
            models = result?.installed ?? []
            if choice == nil, let model = models.first, let voice = model.voices.first {
                choice = model.selection(voice, at: host.environment.baseURL)
            }
            rebuild()
        }
        rebuild()
    }

    private var enabled: Bool { ReadAloudPreferences.host(in: host.environment) != nil }

    private func select(_ model: Model, voice: String) {
        guard host.available, ReadAloudPreferences.enabled else { return }
        preview?.stop()
        let selected = model.selection(voice, at: host.environment.baseURL)
        choice = selected
        if enabled { ReadAloudPreferences.save(selected, for: host.environment) }
        rebuild()
    }

    private func rebuild() {
        let model = models.first { $0.id == choice?.model }
        let voice = choice?.voice ?? ""
        let valid = model?.voices.contains(voice) == true && loading == nil && !failed
        var rows: [Row] = []
        if enabled || valid {
            rows.append(Row(String(localized: "Use this machine’s voice"), accessory: .toggle(enabled, { [weak self] use in
                guard let self else { return }
                if use {
                    guard let choice, valid, host.available, ReadAloudPreferences.enabled else { load(); return }
                    ReadAloudPreferences.save(choice, for: host.environment)
                } else {
                    ReadAloudPreferences.removeHost(for: host.environment.id)
                }
                rebuild()
            })))
        }
        if loading != nil {
            rows.append(Row(String(localized: "Loading…")))
        } else if failed || models.isEmpty {
            let title = failed ? String(localized: "Voice unavailable") : String(localized: "No voices installed")
            let detail = failed ? nil : String(localized: "Install a local voice in T3 Code on this machine.")
            rows.append(Row(title, detail: detail))
            rows.append(Row(String(localized: "Retry"), color: .systemBlue) { [weak self] in self?.load() })
        } else {
            let unavailable = String(localized: "Voice unavailable")
            let modelMenu = UIMenu(children: models.map { entry in
                UIAction(title: entry.name, state: model?.id == entry.id ? .on : .off) { [weak self] _ in
                    if let first = entry.voices.first { self?.select(entry, voice: first) }
                }
            })
            rows.append(Row(String(localized: "Model"), detail: model?.description,
                            accessory: .menu(model?.name ?? unavailable, modelMenu)))
            if let model {
                let menu = UIMenu(children: model.voices.map { id in
                    UIAction(title: model.name(of: id), state: voice == id ? .on : .off) { [weak self] _ in
                        self?.select(model, voice: id)
                    }
                })
                rows.append(Row(String(localized: "Voice"), accessory: .menu(valid ? model.name(of: voice) : unavailable, menu)))
            }
            if valid {
                rows.append(Row(preview == nil ? String(localized: "Play preview") : String(localized: "Stop preview"),
                                symbol: preview == nil ? "play.fill" : "stop.fill", color: .systemBlue) { [weak self] in
                    self?.togglePreview()
                })
            }
        }
        let footer = String(localized: "To read a reply from this machine, T3 sends the text back to it.")
        sections = [Section(nil, rows, footer: footer)]
    }

    private func togglePreview() {
        if let preview { preview.stop(); return }
        guard let choice, ReadAloudPreferences.enabled else { return }
        let sample = String(localized: "This is T3 Code. Your agent’s response is ready to read aloud.")
        let player = ReadAloud(preview: sample, host: host, voice: choice)
        preview = player
        player.onStop = { [weak self] in
            self?.preview = nil
            self?.rebuild()
        }
        player.onStateChange = { [weak self, weak player] in
            guard let self, let player, player.voiceUnavailable else { return }
            player.stop()
            if viewIfLoaded?.window != nil { failure(String(localized: "Voice unavailable")) }
        }
        player.play()
        rebuild()
    }
}
