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

    struct Control: Decodable, Equatable {
        let action: String
        let label: String
    }

    struct Device: Decodable, Equatable {
        let address: String
        let name: String
    }

    struct Setup: Decodable, Equatable {
        let find: String
        let empty: String?
        let devices: [Device]
        let field: String
        let hint: String
        let invalid: String
        let enable: String
        let disable: String
    }

    // Mirror SonySpeakerAddress so invalid submissions get feedback before IPC.
    static func isPrivateAddress(_ address: String) -> Bool {
        let parts = address.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4, parts.allSatisfy({ part in
            guard let value = UInt8(part) else { return false }
            return String(value) == part
        }) else { return false }
        switch (parts[0], parts[1]) {
        case ("10", _), ("192", "168"): return true
        case ("172", let second): return (16...31).contains(Int(second) ?? 0)
        default: return false
        }
    }

    let environmentId: String
    let expectedAddress: String?
    let pinned: Bool
    let title: String
    let refresh: String
    let setup: Setup?
    let busy: Bool
    let status: String?
    let error: String?
    let mute: Control?
    let playback: [Control]
    let levels: [Level]
}

@available(macOS 13.0, *)
struct NotchIslandSonyView: View {
    @ObservedObject var model: NotchIslandModel
    let sony: NotchIslandSony
    let reduceMotion: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                target("Mac", "laptopcomputer", !model.showingSony && model.snapshot.mediaControls == true) {
                    model.onMediaMode(.mac)
                    if model.snapshot.mediaControls != true { send("mac") }
                }
                if sony.expectedAddress != nil {
                    target("Sony", "hifispeaker.fill", model.showingSony && model.mediaMode == .automatic) {
                        activate()
                    }
                    .disabled(sony.busy && !sony.pinned)
                }
                Text(model.mediaMode == .address ? sony.title : (sony.expectedAddress ?? sony.title))
                    .foregroundStyle(NotchIslandPalette.muted)
                    .lineLimit(1)
                    .help(sony.title)
                Spacer(minLength: 0)
                if let setup = sony.setup {
                    Button {
                        model.onMediaMode(.picker)
                        send("discover")
                    } label: {
                        Label(setup.find, systemImage: "magnifyingglass")
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .disabled(sony.busy)
                    .buttonStyle(NotchIslandSecondaryButtonStyle())
                    .help(setup.find)
                    Button {
                        model.onMediaMode(model.mediaMode == .address ? .automatic : .address)
                    } label: {
                        if model.mediaMode == .address {
                            Image(systemName: "xmark").frame(width: 28)
                        } else {
                            Text(verbatim: "IPv4")
                        }
                    }
                    .buttonStyle(NotchIslandSecondaryButtonStyle())
                    .fixedSize()
                    .accessibilityLabel(Text(setup.field))
                    .accessibilityAddTraits(model.mediaMode == .address ? .isSelected : [])
                    .help(setup.field)
                }
            }
            .padding(.horizontal, 6)
            .frame(height: NotchIslandGeometry.sonyHeight)

            if model.showingSony {
                Group {
                    if model.mediaMode == .address, let setup = sony.setup {
                        NotchIslandSonyEditor(sony: sony, setup: setup) { address in
                            model.onSony(sony, address == nil ? "disable" : "manual", address)
                        }
                    } else if model.mediaMode == .picker, let setup = sony.setup {
                        picker(setup)
                    } else {
                        controls
                            .disabled(sony.busy)
                            .task(id: sony.expectedAddress) {
                                // Use the latest snapshot on each tick, never a captured control state.
                                while !Task.isCancelled, let current = model.snapshot.sony,
                                      current.environmentId == sony.environmentId,
                                      current.expectedAddress == sony.expectedAddress,
                                      model.showingSony, model.mediaMode == .automatic {
                                    if !current.busy { model.onSony(current, "refresh", nil) }
                                    do { try await Task.sleep(for: .seconds(10)) }
                                    catch { return }
                                }
                            }
                    }
                }
                .frame(height: NotchIslandGeometry.mediaHeight)
                .padding(.horizontal, 8)
            } else if model.snapshot.mediaControls == true {
                NotchIslandMediaView(labels: model.labels, reduceMotion: reduceMotion)
                    .frame(height: NotchIslandGeometry.mediaHeight)
            }
        }
        .font(.system(size: 12))
        .foregroundStyle(NotchIslandPalette.ink)
    }

    private func target(_ name: String, _ symbol: String, _ active: Bool, select: @escaping () -> Void) -> some View {
        Button(action: select) {
            Label(name, systemImage: symbol)
                .fontWeight(.medium)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(active ? Color.indigo.opacity(0.52) : NotchIslandPalette.hover,
                            in: RoundedRectangle(cornerRadius: 7))
        }
        .buttonStyle(NotchIslandPressStyle())
        .accessibilityAddTraits(active ? .isSelected : [])
        .fixedSize()
    }

    private func activate() {
        model.onMediaMode(.automatic)
        if !sony.pinned { send("activate") }
    }

    @ViewBuilder private func picker(_ setup: NotchIslandSony.Setup) -> some View {
        if sony.busy {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity)
        } else if setup.devices.isEmpty {
            HStack {
                Text(sony.error ?? setup.empty ?? sony.title)
                    .foregroundStyle(sony.error == nil ? NotchIslandPalette.muted : Color.orange)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button(setup.field) { model.onMediaMode(.address) }
                    .lineLimit(1)
                    .buttonStyle(NotchIslandSecondaryButtonStyle())
            }
        } else {
            ScrollView {
                VStack(spacing: 2) {
                    if let error = sony.error {
                        Text(error).foregroundStyle(.orange).lineLimit(2).help(error)
                    }
                    ForEach(setup.devices, id: \.address) { device in
                        Button {
                            if device.address == sony.expectedAddress {
                                activate()
                            } else {
                                model.onSony(sony, "select", device.address)
                            }
                        } label: {
                            HStack {
                                Text(device.name).lineLimit(1)
                                Spacer()
                                Text(device.address).monospacedDigit().foregroundStyle(NotchIslandPalette.muted)
                                Image(systemName: device.address == sony.expectedAddress ? "checkmark" : "chevron.right")
                            }
                            .padding(.horizontal, 8)
                            .frame(height: 26)
                            .background(NotchIslandPalette.hover, in: RoundedRectangle(cornerRadius: 7))
                        }
                        .buttonStyle(NotchIslandPressStyle())
                    }
                }
            }
        }
    }

    private var controls: some View {
        let title = sony.error ?? sony.status ?? sony.title
        return VStack(spacing: 5) {
            HStack(spacing: 6) {
                Image(systemName: "hifispeaker.fill")
                    .font(.system(size: 19))
                    .foregroundStyle(NotchIslandPalette.info)
                    .accessibilityHidden(true)
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(sony.error == nil ? NotchIslandPalette.ink : Color.orange)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .help(title)
                HStack(spacing: 0) {
                    ForEach(sony.playback, id: \.action) { control in
                        IslandHoverButton(icon: icon(control.action), label: control.label,
                                          scale: control.action == "play" || control.action == "pause" ? .large : .medium) {
                            send(control.action)
                        }
                    }
                    if let mute = sony.mute {
                        IslandHoverButton(icon: mute.action == "mute" ? "speaker.wave.2.fill" : "speaker.slash.fill",
                                          label: mute.label) { send(mute.action) }
                    }
                    IslandHoverButton(icon: "arrow.clockwise", label: sony.refresh) { send("refresh") }
                }
            }
            .frame(height: 40)
            if !sony.levels.isEmpty {
                HStack(spacing: 6) {
                    ForEach(sony.levels, id: \.channel) { level in
                        VStack(spacing: 0) {
                            Label(level.label, systemImage: icon(level.channel))
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(NotchIslandPalette.muted)
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                            HStack(spacing: 1) {
                                step("minus", level.decrease, level.down)
                                Text(verbatim: String(level.value))
                                    .font(.system(size: 13, weight: .semibold).monospacedDigit())
                                    .frame(width: 27)
                                    .accessibilityLabel(Text(level.label))
                                    .accessibilityValue(Text(verbatim: String(level.value)))
                                step("plus", level.increase, level.up)
                            }
                        }
                        .padding(.top, 4)
                        .frame(maxWidth: .infinity)
                        .background(NotchIslandPalette.hover, in: RoundedRectangle(cornerRadius: 9))
                    }
                }
            }
        }
        .padding(.horizontal, 9)
        .frame(height: NotchIslandGeometry.mediaHeight - 8)
        .background(NotchIslandPalette.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func send(_ action: String) {
        model.onSony(sony, action, nil)
    }

    private func step(_ symbol: String, _ label: String, _ action: String?) -> some View {
        IslandHoverButton(icon: symbol, label: label) {
            if let action { send(action) }
        }
        .disabled(action == nil)
        .opacity(action == nil ? 0.35 : 1)
    }

    private func icon(_ channel: String) -> String {
        switch channel {
        case "previous": return "backward.fill"
        case "next": return "forward.fill"
        case "play": return "play.fill"
        case "pause": return "pause.fill"
        case "subwoofer": return "hifispeaker"
        case "rear": return "hifispeaker.2"
        default: return "speaker.wave.2"
        }
    }
}

@available(macOS 13.0, *)
private struct NotchIslandSonyEditor: View {
    let sony: NotchIslandSony
    let setup: NotchIslandSony.Setup
    let configure: (String?) -> Void
    @State private var draft = ""
    @FocusState private var focused: Bool

    var body: some View {
        let address = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let valid = NotchIslandSony.isPrivateAddress(address)
        let canSave = valid && address != sony.expectedAddress && !sony.busy
        let error = !address.isEmpty && !valid ? setup.invalid : sony.error
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                TextField(setup.field, text: $draft)
                    .font(.system(size: 12, design: .monospaced))
                    .textFieldStyle(.plain)
                    .focused($focused)
                    .onSubmit { if canSave { configure(address) } }
                    .padding(.horizontal, 8)
                    .frame(minWidth: 132, maxWidth: .infinity, minHeight: 24)
                    .background(NotchIslandPalette.hover, in: RoundedRectangle(cornerRadius: 7))
                    .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(focused ? Color.indigo : Color.clear))
                    .accessibilityLabel(Text(setup.field))
                    .help(setup.hint)
                if sony.busy {
                    ProgressView().controlSize(.small)
                } else {
                    Button(setup.enable) { configure(address) }
                        .buttonStyle(NotchIslandPrimaryButtonStyle())
                        .disabled(!canSave)
                        .opacity(canSave ? 1 : 0.45)
                    if let saved = sony.expectedAddress {
                        Button(setup.disable) { configure(nil) }
                            .buttonStyle(NotchIslandSecondaryButtonStyle())
                            .help("\(setup.disable) \(saved)")
                            .disabled(address != saved)
                            .opacity(address == saved ? 1 : 0.45)
                    }
                }
            }
            .lineLimit(1)
            Text(error ?? setup.hint)
                .font(.system(size: 11))
                .foregroundStyle(error == nil ? NotchIslandPalette.muted : Color.orange)
                .lineLimit(2)
                .help(error ?? setup.hint)
        }
        .onAppear {
            draft = sony.expectedAddress ?? ""
            focused = true
        }
    }
}
