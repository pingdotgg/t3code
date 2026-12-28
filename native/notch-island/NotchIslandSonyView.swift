import SwiftUI

struct NotchIslandSony: Decodable, Equatable {
    struct Level: Decodable, Equatable {
        let channel: String
        let label: String
        let value: Int
        let down: String?
        let up: String?
        let decrease: String
        let increase: String
    }

    struct Mute: Decodable, Equatable {
        let action: String
        let label: String
    }

    let environmentId: String
    let expectedAddress: String
    let title: String
    let refresh: String
    let busy: Bool
    let status: String?
    let error: String?
    let mute: Mute?
    let levels: [Level]
}

@available(macOS 13.0, *)
struct NotchIslandSonyView: View {
    let sony: NotchIslandSony
    let send: (NotchIslandSony, String) -> Void

    var body: some View {
        VStack(spacing: 4) {
            HStack(spacing: 8) {
                Image(systemName: "hifispeaker.fill")
                Text(sony.title).fontWeight(.medium)
                Spacer(minLength: 4)
                if let mute = sony.mute {
                    Button(mute.label) { send(sony, mute.action) }
                }
                Button { send(sony, "refresh") } label: {
                    Label(sony.refresh, systemImage: "arrow.clockwise")
                }
            }
            .buttonStyle(NotchIslandSecondaryButtonStyle())
            .lineLimit(1)
            if sony.levels.isEmpty {
                Text(sony.error ?? sony.status ?? sony.expectedAddress)
                    .foregroundStyle(sony.error == nil ? NotchIslandPalette.muted : Color.orange)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(spacing: 8) {
                    ForEach(sony.levels, id: \.channel) { level in
                        HStack(spacing: 2) {
                            Image(systemName: icon(level.channel))
                                .frame(width: 19)
                                .help(level.label)
                            step("minus", level.decrease, level.down)
                            Text(verbatim: String(level.value))
                                .monospacedDigit()
                                .frame(width: 26)
                                .accessibilityLabel(Text(level.label))
                                .accessibilityValue(Text(verbatim: String(level.value)))
                            step("plus", level.increase, level.up)
                        }
                        .frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .font(.system(size: 12))
        .foregroundStyle(NotchIslandPalette.ink)
        .padding(.horizontal, 8)
        .disabled(sony.busy)
        .opacity(sony.busy ? 0.6 : 1)
    }

    private func step(_ symbol: String, _ label: String, _ action: String?) -> some View {
        Button {
            if let action { send(sony, action) }
        } label: {
            Image(systemName: symbol)
                .frame(width: 26, height: 24)
                .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 7))
        }
        .buttonStyle(NotchIslandPressStyle())
        .disabled(action == nil)
        .opacity(action == nil ? 0.35 : 1)
        .accessibilityLabel(Text(label))
        .help(label)
    }

    private func icon(_ channel: String) -> String {
        switch channel {
        case "subwoofer": return "hifispeaker"
        case "rear": return "hifispeaker.2"
        default: return "speaker.wave.2"
        }
    }
}
