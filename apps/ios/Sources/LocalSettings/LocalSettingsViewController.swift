import SafariServices
import UIKit

extension SavedEnvironment {
    var settingsOrigin: String? {
        try? PairingLink.origin(baseURL).absoluteString
    }

    var settingsRoute: String { isCloud ? "T3 Connect" : String(localized: "Direct") }
}

extension RPCClient.Status {
    var settingsLabel: String {
        switch self {
        case .connecting: String(localized: "Connecting…")
        case .connected: String(localized: "Connected")
        case .disconnected(_, .signIn): String(localized: "Check sign-in or pairing")
        case .disconnected, .closed: String(localized: "Disconnected")
        }
    }
}

final class LocalSettingsViewController: SettingsList {
    private weak var widgets: WorkspaceWidgets?
    private let saved: [SavedEnvironment]
    private let environment: SavedEnvironment?
    private let rpc: RPCClient?
    private var subscription: Task<Void, Never>?
    private var status: RPCClient.Status?
    private weak var diagnostics: DiagnosticsViewController?
    private var storage: LocalPreviewStorage?
    private enum StorageAction { case refresh, clear(environmentID: String?) }
    private var action: StorageAction?

    init(workspace: WorkspaceController?, saved: [SavedEnvironment], widgets: WorkspaceWidgets? = nil) {
        self.widgets = widgets
        self.saved = saved
        environment = workspace?.environment
        rpc = workspace?.rpc
        super.init(style: .insetGrouped)
        title = String(localized: "This device")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { subscription?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.updateStorage() }, for: .valueChanged)
        updateStorage()
        guard let rpc else { return }
        subscription = Task { [weak self] in
            for await state in await rpc.statusUpdates(connect: false) {
                guard !Task.isCancelled, let self else { return }
                status = state
                render()
            }
        }
    }

    private func render() {
        diagnostics?.update(report)
        let language = Bundle.main.preferredLocalizations.first ?? "en"
        let name = Locale(identifier: language).localizedString(forIdentifier: language) ?? language
        let languageRow = Row(String(localized: "Language"), detail: name + " · " + String(localized: "iOS Settings"),
                              symbol: "globe", accessory: .disclosure) { [weak self] in
            guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
            UIApplication.shared.open(url) { [weak self] opened in
                if !opened { self?.failure(String(localized: "Open Settings to change the app language.")) }
            }
        }
        var result = [Section(nil, [languageRow])]
        if let widgets {
            let rows = WorkspaceWidgets.Surface.allCases.map { surface in
                let on = widgets.enabled.contains(surface)
                let detail = surface == .live && !widgets.liveAvailable ? String(localized: "Off in iOS Settings") : nil
                return Row(surface.title, detail: detail, accessory: .toggle(on) { [weak widgets] value in
                    widgets?.set(surface, enabled: value)
                })
            }
            let info = String(localized: "Widgets and Live Activities can show machine and thread names on the Home Screen and Lock Screen. Open T3 to refresh them.")
            result.append(Section(String(localized: "Widgets and Live Activities"), rows, footer: info))
        }
        sections = result + [storageSection(), connectionSection(), aboutSection()]
    }

    private func connectionSection() -> Section {
        var rows: [Row] = []
        if let active = environment {
            let environment = saved.first { $0.id == active.id } ?? active
            let detail = [status?.settingsLabel, environment.settingsRoute].compactMap { $0 }.joined(separator: " · ")
            rows.append(Row(environment.name, detail: detail,
                            symbol: environment.isCloud ? "cloud" : "desktopcomputer"))
            if let origin = environment.settingsOrigin {
                rows.append(Row(String(localized: "Saved address"), detail: origin, symbol: "link"))
            }
        } else {
            rows.append(Row(String(localized: "No active connection"), symbol: "network"))
        }
        return Section(String(localized: "Connection"), rows)
    }

    private var report: DeviceReport {
        DeviceReport(environment: environment, status: status, previewBytes: storage?.totalBytes)
    }

    private func aboutSection() -> Section {
        Section(String(localized: "About"), [
            Row(DeviceReport.app, detail: DeviceReport.system, symbol: "info.circle"),
            Row(String(localized: "Diagnostics"), symbol: "stethoscope", accessory: .disclosure) { [weak self] in
                guard let self else { return }
                let page = DiagnosticsViewController(rpc: rpc, report: report)
                diagnostics = page
                navigationController?.pushViewController(page, animated: true)
            },
            Row(String(localized: "Open source licenses"), symbol: "doc.on.doc", accessory: .disclosure) { [weak self] in
                self?.navigationController?.pushViewController(LicensesViewController(), animated: true)
            },
            Row(String(localized: "Legal"), detail: "t3.codes/legal", symbol: "safari") { [weak self] in
                self?.present(SFSafariViewController(url: URL(string: "https://t3.codes/legal")!), animated: true)
            }
        ])
    }

    private func storageSection() -> Section {
        let title = String(localized: "Offline previews")
        switch action {
        case .refresh: return Section(title, [Row(String(localized: "Checking storage…"))])
        case .clear: return Section(title, [Row(String(localized: "Clearing previews…"))])
        case nil: break
        }
        guard let storage else {
            return Section(title, [Row(String(localized: "Storage unavailable"), detail: String(localized: "Try again"),
                                       symbol: "arrow.clockwise") { [weak self] in self?.updateStorage() }])
        }
        guard storage.totalBytes > 0 else {
            return Section(title, [Row(String(localized: "No saved previews"))])
        }
        func size(_ bytes: Int64) -> String { ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file) }
        var rows = storage.environments.map { environment, bytes in
            let detail = [size(bytes), environment.settingsOrigin].compactMap { $0 }.joined(separator: " · ")
            return Row(String(localized: "Clear previews for \(environment.name)"), detail: detail, symbol: "trash") { [weak self] in
                self?.confirmClear(environment: environment)
            }
        }
        if storage.otherBytes > 0 {
            rows.append(Row(String(localized: "Other previews"), detail: size(storage.otherBytes)))
        }
        rows.append(Row(String(localized: "Clear all previews"), detail: size(storage.totalBytes),
                        symbol: "trash", color: .systemRed) { [weak self] in self?.confirmClear(environment: nil) })
        return Section(title, rows, footer: String(localized: "The app can save previews again as you use it."))
    }

    private func confirmClear(environment: SavedEnvironment?) {
        let title = environment.map { String(localized: "Clear previews for \($0.name)?") }
            ?? String(localized: "Clear all previews?")
        let message = String(localized: "This removes offline previews from this device. Your connections, drafts, unsent messages and server threads stay intact.")
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Clear previews"), style: .destructive) { [weak self] _ in
            self?.updateStorage(.clear(environmentID: environment?.id))
        })
        present(alert, animated: true)
    }

    private func updateStorage(_ request: StorageAction = .refresh) {
        guard action == nil else { return }
        action = request
        render()
        Task {
            let cache = WorkspaceCache.shared
            if case .clear(let id) = request {
                do { try await cache.clearPreviews(environmentID: id) }
                catch { failure(String(localized: "Could not clear all selected previews. Try again.")) }
            }
            let bytes = try? await cache.previewUsage()
            storage = bytes.map { LocalPreviewStorage(bytes: $0, saved: saved) }
            action = nil
            refreshControl?.endRefreshing()
            render()
        }
    }
}
