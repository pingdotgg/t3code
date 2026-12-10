import UIKit

struct DeviceReport: Equatable {
    let text: String
    let canReadServer: Bool

    static var app: String {
        let info = Bundle.main.infoDictionary
        let name = info?["CFBundleDisplayName"] as? String ?? info?["CFBundleName"] as? String ?? "T3 Code"
        let version = info?["CFBundleShortVersionString"] as? String
        let build = (info?["CFBundleVersion"] as? String).map { "(\($0))" }
        return [name, version, build].compactMap { $0 }.joined(separator: " ")
    }

    @MainActor static var system: String {
        let device = UIDevice.current
        return "\(device.model) · \(device.systemName) \(device.systemVersion)"
    }

    @MainActor init(environment: SavedEnvironment?, status: RPCClient.Status?, previewBytes: Int64?) {
        canReadServer = status == .connected && environment?.permissions.contains("orchestration:read") == true
        var lines = [Self.app, Self.system]
        if let environment {
            lines.append([environment.settingsRoute, status?.settingsLabel].compactMap { $0 }.joined(separator: " · "))
        } else {
            lines.append(String(localized: "No active connection"))
        }
        if let previewBytes {
            let size = ByteCountFormatter.string(fromByteCount: previewBytes, countStyle: .file)
            lines.append("\(String(localized: "Offline previews")) · \(size)")
        }
        text = lines.joined(separator: "\n")
    }

    // Only numeric fields from getHostResources belong in a report. Never include raw RPC errors or logs.
    static func server(_ sample: JSON) -> String? {
        func size(_ bytes: Int) -> String {
            ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
        }
        guard let milliseconds = sample["sampledAt"].int, milliseconds >= 0,
              let available = sample["availableMemoryBytes"].int, available >= 0,
              let total = sample["totalMemoryBytes"].int, total >= available else { return nil }
        let time = Date(timeIntervalSince1970: Double(milliseconds) / 1000)
        var lines = ["\(String(localized: "Server resources")) · \(time.formatted(date: .abbreviated, time: .standard))"]
        if let cpu = sample["cpuUtilization"].double, (0...1).contains(cpu) {
            lines.append("CPU · \(cpu.formatted(.percent.precision(.fractionLength(0...1))))")
        }
        lines.append("\(String(localized: "Available memory")) · \(size(available)) / \(size(total))")
        if let free = sample["diskFreeBytes"].int, free >= 0 {
            let capacity = sample["diskTotalBytes"].int.flatMap { $0 >= free ? " / \(size($0))" : nil }
            lines.append("\(String(localized: "Free disk space")) · \(size(free))\(capacity ?? "")")
        }
        return lines.joined(separator: "\n")
    }
}

final class DiagnosticsViewController: SettingsList {
    private let rpc: RPCClient?
    private var report: DeviceReport
    private var request: Task<Void, Never>?
    private var server: String?

    init(rpc: RPCClient?, report: DeviceReport) {
        self.rpc = rpc
        self.report = report
        super.init(style: .insetGrouped)
        title = String(localized: "Diagnostics")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { request?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        render()
    }

    func update(_ next: DeviceReport) {
        guard next != report else { return }
        report = next
        if !next.canReadServer { clearServer() }
        render()
    }

    private func render(copied: Bool = false) {
        let preview = [report.text, server].compactMap { $0 }.joined(separator: "\n\n")
        var rows = [Row(preview)]
        if report.canReadServer {
            let enabled = request != nil || server != nil
            rows.append(Row(String(localized: "Include server resources"),
                            detail: request == nil ? nil : String(localized: "Loading…"),
                            accessory: .toggle(enabled) { [weak self] in self?.includeServer($0) }))
        }
        let help = String(localized: "For crash logs, open Settings → Privacy & Security → Analytics & Improvements → Analytics Data. Check each log for private information before sharing it.")
        sections = [Section(String(localized: "Report preview"), rows),
                    Section(nil, request == nil ? actions(for: preview, copied: copied) : [], footer: help)]
    }

    private func actions(for preview: String, copied: Bool) -> [Row] {
        [
            Row(copied ? String(localized: "Copied") : String(localized: "Copy"),
                symbol: copied ? "checkmark" : "doc.on.doc") { [weak self] in
                UIPasteboard.general.string = preview
                self?.render(copied: true)
                UIAccessibility.post(notification: .announcement, argument: String(localized: "Copied"))
            },
            Row(String(localized: "Share…"), symbol: "square.and.arrow.up") { [weak self] in
                guard let self else { return }
                let sheet = UIActivityViewController(activityItems: [preview], applicationActivities: nil)
                sheet.popoverPresentationController?.sourceView = tableView
                sheet.popoverPresentationController?.sourceRect = tableView.bounds
                sheet.popoverPresentationController?.permittedArrowDirections = []
                present(sheet, animated: true)
            }
        ]
    }

    private func clearServer() {
        request?.cancel()
        request = nil
        server = nil
    }

    private func includeServer(_ include: Bool) {
        clearServer()
        guard include, report.canReadServer, let rpc else { return render() }
        request = Task { [weak self] in
            let sample = try? await rpc.call("server.getHostResources")
            guard !Task.isCancelled, let self else { return }
            request = nil
            server = sample.flatMap(DeviceReport.server)
            render()
            if server == nil { failure(String(localized: "Could not load server resources.")) }
        }
        render()
    }
}
