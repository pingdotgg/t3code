import SwiftUI
import WidgetKit

extension AgentActivity.ContentState.Phase {
    var title: String {
        switch self {
        case .approval: String(localized: "Approval")
        case .input: String(localized: "Needs input")
        case .working: String(localized: "Working")
        case .failed: String(localized: "Failed")
        case .done: String(localized: "Done")
        }
    }

    var symbol: String {
        switch self {
        case .approval: "hand.raised.fill"
        case .input: "questionmark.bubble.fill"
        case .working: "terminal.fill"
        case .failed: "exclamationmark.triangle.fill"
        case .done: "checkmark.circle.fill"
        }
    }

    var color: Color {
        switch self {
        case .approval, .input: .orange
        case .working: .green
        case .failed: .red
        case .done: .secondary
        }
    }
}

extension AgentActivity.ContentState {
    func headline(stale: Bool) -> String {
        if stale { return String(localized: "Out of date") }
        if waiting > 0 { return String(localized: "Needs attention") + " · " + waiting.formatted() }
        if active > 0 { return String(localized: "Working") + " · " + active.formatted() }
        if offline > 0 { return String(localized: "Offline") + " · " + offline.formatted() }
        if let first = rows.first { return first.phase.title }
        return String(localized: "No active agents")
    }
}

struct AgentStatusView: View {
    let status: AgentActivity.ContentState
    let stale: Bool
    let count: Int
    var compact = false

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 4 : 9) {
            HStack(spacing: 6) {
                Image(systemName: stale ? "clock" : status.rows.first?.phase.symbol ?? "terminal")
                    .accessibilityHidden(true)
                    .foregroundStyle(stale ? .secondary : status.rows.first?.phase.color ?? .primary)
                Text(status.headline(stale: stale)).font(.subheadline.bold()).minimumScaleFactor(0.8)
                Spacer(minLength: 0)
                if !compact && status.offline > 0 && status.active > 0 {
                    Label(status.offline.formatted(), systemImage: "wifi.slash").font(.caption)
                }
            }
            .lineLimit(1)
            if stale {
                Text("Open T3 to refresh").font(.caption).foregroundStyle(.secondary)
            } else if status.rows.isEmpty {
                Text("T3 Code").font(.caption).foregroundStyle(.secondary)
            } else {
                ForEach(status.rows.prefix(count)) { row in
                    Link(destination: row.url) {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(row.title).font(.subheadline.weight(.medium)).lineLimit(compact && count == 1 ? 2 : 1)
                            HStack(spacing: 5) {
                                Text(row.machine).foregroundStyle(.secondary)
                                if row.phase != .working || status.waiting > 0 {
                                    Text(row.phase.title).foregroundStyle(row.phase.color).layoutPriority(1)
                                }
                            }
                            .font(.caption).lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityElement(children: .combine)
                        .privacySensitive()
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
