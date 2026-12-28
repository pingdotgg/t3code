import AppKit
import AudioToolbox
import CoreAudio
import IOKit.hidsystem
import SwiftUI

@available(macOS 13.0, *)
struct NotchIslandMediaView: View {
    let labels: NotchIslandLabels
    let reduceMotion: Bool
    @StateObject private var player = IslandPlayer()

    var body: some View {
        let track = player.track
        let playing = track?.playing
        let title = player.denied ? labels.mediaPermission : (track?.title ?? player.source ?? labels.mediaIdle)
        HStack(spacing: 10) {
            Image(systemName: player.denied ? "lock.fill" : (playing == true ? "waveform" : "music.note"))
                .font(.system(size: 16, weight: .semibold))
                .frame(width: 34, height: 34)
                .foregroundStyle(.white)
                .background(Color.accentColor.gradient, in: RoundedRectangle(cornerRadius: 8))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: player.denied ? 11 : 13, weight: .medium))
                    .lineLimit(player.denied ? 2 : 1)
                if !player.denied, let artist = track?.artist, !artist.isEmpty {
                    Text(artist).font(.system(size: 11)).lineLimit(1)
                        .foregroundStyle(NotchIslandPalette.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .help(player.denied ? title : [title, track?.artist].compactMap { $0 }.joined(separator: " · "))

            HStack(spacing: 0) {
                button(.previous, "backward.fill", labels.mediaPrevious)
                button(.toggle, playing.map { $0 ? "pause.fill" : "play.fill" } ?? "playpause.fill",
                       playing.map { $0 ? labels.mediaPause : labels.mediaPlay } ?? labels.mediaToggle)
                button(.next, "forward.fill", labels.mediaNext)
            }
            IslandVolumeView(labels: labels)
        }
        .padding(.horizontal, 10)
        .frame(height: NotchIslandGeometry.mediaHeight - 8)
        .foregroundStyle(NotchIslandPalette.ink)
        .background(NotchIslandPalette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.vertical, 4)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: track)
        .onAppear { player.start() }
        .onDisappear { player.stop() }
    }

    private func button(_ action: IslandPlayer.Command, _ icon: String, _ label: String) -> some View {
        Button {
            player.send(action)
        } label: {
            Image(systemName: icon)
                .font(.system(size: action == .toggle ? 16 : 12, weight: .semibold))
                .frame(width: 28, height: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(NotchIslandPressStyle())
        .accessibilityLabel(label)
        .help(label)
    }
}

@MainActor
private final class IslandPlayer: ObservableObject {
    struct Track: Equatable {
        let title: String
        let artist: String?
        let playing: Bool?

        init?(_ info: NSDictionary?) {
            guard let title = info?["kMRMediaRemoteNowPlayingInfoTitle"] as? String,
                  !title.isEmpty else { return nil }
            self.title = title
            artist = info?["kMRMediaRemoteNowPlayingInfoArtist"] as? String
            playing = (info?["kMRMediaRemoteNowPlayingInfoPlaybackRate"] as? NSNumber).map { $0.doubleValue != 0 }
        }
    }

    enum Command: UInt32 {
        case toggle = 2, next = 4, previous = 5

        var key: Int {
            switch self {
            case .toggle: return Int(NX_KEYTYPE_PLAY)
            case .next: return Int(NX_KEYTYPE_NEXT)
            case .previous: return Int(NX_KEYTYPE_PREVIOUS)
            }
        }
    }

    @Published private(set) var track: Track?
    @Published private(set) var source: String?
    private var audioWatch: Task<Void, Never>?
    @Published private(set) var denied = false
    private var observers: [NSObjectProtocol] = []
    private var revision = 0

    func start() {
        if #available(macOS 14.2, *), audioWatch == nil {
            audioWatch = Task { [weak self] in
                for await name in AudioSources.names() {
                    guard !Task.isCancelled else { return }
                    if self?.source != name { self?.source = name }
                }
            }
        }
        guard observers.isEmpty, let remote = MediaRemote.shared else { return }
        for name in ["kMRMediaRemoteNowPlayingInfoDidChangeNotification",
                     "kMRMediaRemoteNowPlayingApplicationDidChangeNotification",
                     "kMRMediaRemoteNowPlayingApplicationIsPlayingDidChangeNotification"] {
            observers.append(NotificationCenter.default.addObserver(
                forName: Notification.Name(name), object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.refresh() }
            })
        }
        remote.register(.main)
        refresh()
    }

    func stop() {
        audioWatch?.cancel()
        audioWatch = nil
        source = nil
        guard !observers.isEmpty else { return }
        revision += 1
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        MediaRemote.shared?.unregister()
        track = nil
    }

    private func refresh() {
        revision += 1
        let request = revision
        MediaRemote.shared?.read(.main) { [weak self] info in
            guard let self, self.revision == request else { return }
            let current = Track(info)
            if self.track != current { self.track = current }
        }
    }

    func send(_ command: Command) {
        // Restricted MediaRemote can acknowledge a command without delivering it.
        // Use it only after receiving metadata, otherwise send one hardware-key pair.
        if track != nil, MediaRemote.shared?.send(command.rawValue, nil) == true {
            denied = false
            return
        }
        guard CGPreflightPostEventAccess() || CGRequestPostEventAccess() else {
            denied = true
            return
        }
        denied = false
        func event(_ state: Int) -> CGEvent? {
            NSEvent.otherEvent(
                with: .systemDefined, location: .zero, modifierFlags: .init(rawValue: UInt(state)),
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil,
                subtype: Int16(NX_SUBTYPE_AUX_CONTROL_BUTTONS),
                data1: (command.key << 16) | state, data2: -1
            )?.cgEvent
        }
        guard let down = event(0xA00), let up = event(0xB00) else { return }
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
    }
}

// This private framework is optional. Resolve its entry points once and keep
// the library loaded for the lifetime of any outstanding callback.
private struct MediaRemote {
    typealias Read = @convention(c) (DispatchQueue, @escaping @convention(block) (NSDictionary?) -> Void) -> Void
    typealias Register = @convention(c) (DispatchQueue) -> Void
    typealias Unregister = @convention(c) () -> Void
    typealias Send = @convention(c) (UInt32, NSDictionary?) -> Bool
    let read: Read
    let register: Register
    let unregister: Unregister
    let send: Send

    static let shared: MediaRemote? = {
        guard let handle = dlopen("/System/Library/PrivateFrameworks/MediaRemote.framework/MediaRemote", RTLD_LAZY),
              let read = dlsym(handle, "MRMediaRemoteGetNowPlayingInfo"),
              let register = dlsym(handle, "MRMediaRemoteRegisterForNowPlayingNotifications"),
              let unregister = dlsym(handle, "MRMediaRemoteUnregisterForNowPlayingNotifications"),
              let send = dlsym(handle, "MRMediaRemoteSendCommand") else { return nil }
        return MediaRemote(read: unsafeBitCast(read, to: Read.self),
                           register: unsafeBitCast(register, to: Register.self),
                           unregister: unsafeBitCast(unregister, to: Unregister.self),
                           send: unsafeBitCast(send, to: Send.self))
    }()
}

@available(macOS 13.0, *)
private struct IslandVolumeView: View {
    let labels: NotchIslandLabels
    @State private var output: IslandVolume.Output?
    @State private var editing = false
    @State private var pending: Task<Void, Never>?
    @State private var revision = 0

    var body: some View {
        let muted = output?.muted == true
        let muteLabel = output?.muted == nil ? labels.mediaFixedVolume
            : (muted ? labels.mediaUnmute : labels.mediaMute)
        let volumeLabel = output?.level == nil ? labels.mediaFixedVolume : labels.mediaVolume
        HStack(spacing: 4) {
            Button {
                guard let output, let current = output.muted else { return }
                self.output?.muted = !current
                change(.mute(!current), on: output.device)
            } label: {
                Image(systemName: muted || output?.level == 0 ? "speaker.slash.fill" : "speaker.wave.2.fill")
                    .font(.system(size: 12))
                    .frame(width: 24, height: 32)
                    .contentShape(Rectangle())
            }
            .buttonStyle(NotchIslandPressStyle())
            .disabled(output?.muted == nil)
            .opacity(output?.muted == nil ? 0.45 : 1)
            .accessibilityLabel(muteLabel)
            .help(muteLabel)

            Slider(value: Binding(
                get: { output?.level ?? 0 },
                set: { level in
                    guard let device = output?.device, output?.level != nil else { return }
                    output?.level = level
                    change(.volume(level), on: device)
                }
            ), in: 0...1, onEditingChanged: { editing = $0 })
            .controlSize(.small)
            .tint(NotchIslandPalette.ink)
            .disabled(output?.level == nil)
            .accessibilityLabel(volumeLabel)
            .help(volumeLabel)
        }
        .frame(width: 108)
        .task(id: editing ? nil : output?.device) {
            guard !editing else { return }
            let changes = await IslandVolume.shared.changes(on: output?.device)
            for await _ in changes {
                let before = revision
                let current = await IslandVolume.shared.read()
                guard !Task.isCancelled else { return }
                if !editing, pending == nil, revision == before, current != output { output = current }
            }
        }
    }

    // Keep drag samples in order and discard stale readbacks.
    private func change(_ action: IslandVolume.Action, on device: AudioDeviceID) {
        revision += 1
        let request = revision
        let previous = pending
        pending = Task {
            await previous?.value
            await IslandVolume.shared.apply(action, to: device)
            guard revision == request else { return }
            let current = await IslandVolume.shared.read()
            guard revision == request else { return }
            pending = nil
            if !editing { output = current }
        }
    }
}

private actor IslandVolume {
    static let shared = IslandVolume()

    struct Output: Equatable {
        let device: AudioDeviceID
        var level: Float?
        var muted: Bool?
    }

    enum Action { case mute(Bool), volume(Float) }

    private func output() -> AudioDeviceID? {
        var query = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain
        )
        var device = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout.size(ofValue: device))
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &query, 0, nil,
                                         &size, &device) == noErr, device != kAudioObjectUnknown else { return nil }
        return device
    }

    private func writable(_ selector: AudioObjectPropertySelector,
                          on device: AudioDeviceID) -> AudioObjectPropertyAddress? {
        var address = AudioObjectPropertyAddress(
            mSelector: selector, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain
        )
        var settable: DarwinBoolean = false
        guard AudioObjectIsPropertySettable(device, &address, &settable) == noErr,
              settable.boolValue else { return nil }
        return address
    }

    private func volumeAddress(_ device: AudioDeviceID) -> AudioObjectPropertyAddress? {
        writable(kAudioHardwareServiceDeviceProperty_VirtualMainVolume, on: device)
            ?? writable(kAudioDevicePropertyVolumeScalar, on: device)
    }

    func changes(on device: AudioDeviceID?) -> AsyncStream<Void> {
        var properties = [(AudioObjectID(kAudioObjectSystemObject), AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain
        ))]
        if let device {
            if let volume = volumeAddress(device) { properties.append((device, volume)) }
            if let mute = writable(kAudioDevicePropertyMute, on: device) { properties.append((device, mute)) }
        }
        return AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let listener: AudioObjectPropertyListenerBlock = { _, _ in continuation.yield(()) }
            let registered = properties.filter { object, address in
                var address = address
                return AudioObjectAddPropertyListenerBlock(object, &address, .main, listener) == noErr
            }
            continuation.onTermination = { _ in
                for (object, var address) in registered {
                    AudioObjectRemovePropertyListenerBlock(object, &address, .main, listener)
                }
            }
            continuation.yield(())
        }
    }

    func read() -> Output? {
        guard let device = output() else { return nil }
        var result = Output(device: device)
        var level: Float32 = 0
        var mute: UInt32 = 0
        var size = UInt32(MemoryLayout.size(ofValue: level))
        if var address = volumeAddress(device),
           AudioObjectGetPropertyData(device, &address, 0, nil, &size, &level) == noErr,
           (0...1).contains(level) { result.level = level }
        size = UInt32(MemoryLayout.size(ofValue: mute))
        if var address = writable(kAudioDevicePropertyMute, on: device),
           AudioObjectGetPropertyData(device, &address, 0, nil, &size, &mute) == noErr {
            result.muted = mute != 0
        }
        return result
    }

    func apply(_ action: Action, to device: AudioDeviceID) {
        // Never redirect an in-flight slider drag to newly connected speakers.
        guard device == output() else { return }
        switch action {
        case .mute(let muted):
            guard var address = writable(kAudioDevicePropertyMute, on: device) else { return }
            var value: UInt32 = muted ? 1 : 0
            AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value)
        case .volume(let level):
            guard (0...1).contains(level), var address = volumeAddress(device) else { return }
            var value = level
            AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout<Float32>.size), &value)
        }
    }
}

// macOS may withhold Now Playing metadata. Only show an application when one audio
// source is unambiguous. Never inspect browser tabs or window titles.
@available(macOS 14.2, *)
@MainActor
private final class AudioSources {
    private let system = AudioObjectID(kAudioObjectSystemObject)
    private var listeners: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []
    private var processes: [AudioObjectID] = []
    private let sink: AsyncStream<String?>.Continuation

    private init(_ sink: AsyncStream<String?>.Continuation) { self.sink = sink }

    static func names() -> AsyncStream<String?> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1)) { sink in
            let watch = AudioSources(sink)
            sink.onTermination = { _ in Task { @MainActor in watch.clear() } }
            watch.reload()
        }
    }

    private func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                   mElement: kAudioObjectPropertyElementMain)
    }

    private func clear() {
        for (id, var query, block) in listeners {
            AudioObjectRemovePropertyListenerBlock(id, &query, .main, block)
        }
        listeners.removeAll()
    }

    private func listen(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) {
        var query = address(selector)
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            Task { @MainActor in
                guard let self, !self.listeners.isEmpty else { return }
                if id == self.system { self.reload() } else { self.publish() }
            }
        }
        if AudioObjectAddPropertyListenerBlock(id, &query, .main, block) == noErr {
            listeners.append((id, query, block))
        }
    }

    private func reload() {
        clear()
        listen(system, kAudioHardwarePropertyProcessObjectList)
        var query = address(kAudioHardwarePropertyProcessObjectList)
        var bytes: UInt32 = 0
        processes = []
        defer { publish() }
        guard AudioObjectGetPropertyDataSize(system, &query, 0, nil, &bytes) == noErr, bytes > 0 else { return }
        var ids = [AudioObjectID](repeating: 0, count: Int(bytes)/MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &query, 0, nil, &bytes, &ids) == noErr else { return }
        processes = ids.filter { $0 != kAudioObjectUnknown }
        for id in processes { listen(id, kAudioProcessPropertyIsRunningOutput) }
    }

    private func publish() {
        var names = Set<String>()
        for id in processes {
            var query = address(kAudioProcessPropertyIsRunningOutput)
            var running: UInt32 = 0
            var size = UInt32(MemoryLayout<UInt32>.size)
            guard AudioObjectGetPropertyData(id, &query, 0, nil, &size, &running) == noErr, running != 0 else { continue }
            query = address(kAudioProcessPropertyPID)
            var pid: pid_t = 0
            guard AudioObjectGetPropertyData(id, &query, 0, nil, &size, &pid) == noErr,
                  let app = NSRunningApplication(processIdentifier: pid), let name = app.localizedName else { continue }
            names.insert(name.components(separatedBy: " Helper").first ?? name)
        }
        sink.yield(names.count == 1 ? names.first : nil)
    }
}
