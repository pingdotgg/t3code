import AppKit
import ApplicationServices
import AudioToolbox
import CoreAudio
import IOKit.hidsystem
import SwiftUI

@MainActor
enum IslandMediaAccess {
    private(set) static var requested = false

    static func request() {
        guard !CGPreflightPostEventAccess(), !requested else { return }
        requested = true
        // The process that posts the media keys must ask macOS for permission.
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        if AXIsProcessTrustedWithOptions([key: true] as CFDictionary) {
            _ = CGRequestPostEventAccess()
        }
    }

    static func openSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }
}

@available(macOS 13.0, *)
struct NotchIslandMediaView: View {
    let labels: NotchIslandLabels
    let reduceMotion: Bool
    @StateObject private var player = IslandPlayer()

    var body: some View {
        let track = player.track
        let playing = track?.playing
        let title = track?.title ?? player.source ?? labels.mediaIdle
        Group {
            if player.denied {
                VStack(spacing: 5) {
                    Button {
                        player.checkAccess()
                        if player.denied { IslandMediaAccess.openSettings() }
                    } label: {
                        HStack(spacing: 9) {
                            Image(systemName: "lock.fill")
                            Text(labels.mediaPermission)
                                .multilineTextAlignment(.leading)
                                .lineLimit(2)
                                .minimumScaleFactor(0.9)
                            Spacer(minLength: 0)
                            Image(systemName: "arrow.up.forward")
                        }
                        .font(.system(size: 14, weight: .medium))
                        .padding(.horizontal, 12)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(Color.indigo.opacity(0.4), in: RoundedRectangle(cornerRadius: 9))
                    }
                    .buttonStyle(NotchIslandPressStyle())
                    .help(labels.mediaPermission)
                    HStack(spacing: 12) {
                        Text(title).lineLimit(1).font(.system(size: 13, weight: .medium))
                        Spacer(minLength: 0)
                        IslandVolumeView(labels: labels)
                    }
                }
            } else {
                HStack(spacing: 14) {
                    IslandAlbumArt(artwork: track?.artwork, playing: playing != false)
                        .frame(width: 84, height: 84)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title)
                            .font(.system(size: 14, weight: .semibold))
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .help(title)
                        if let artist = track?.artist, !artist.isEmpty {
                            Text(artist)
                                .font(.system(size: 12, weight: .medium))
                                .lineLimit(1)
                                .foregroundStyle(NotchIslandPalette.muted)
                                .help(artist)
                        }
                        if let track, let elapsed = track.elapsed, let duration = track.duration {
                            IslandMusicSlider(
                                label: labels.mediaPosition, elapsed: elapsed, duration: duration,
                                timestamp: track.timestamp, rate: track.rate ?? 0,
                                seek: player.canSeek ? { player.seek(to: $0, in: track) } : nil
                            )
                            .id(track.title)
                        }
                        HStack(spacing: 3) {
                            button(.previous, "backward.fill", labels.mediaPrevious)
                            button(.toggle, playing.map { $0 ? "pause.fill" : "play.fill" } ?? "playpause.fill",
                                   playing.map { $0 ? labels.mediaPause : labels.mediaPlay } ?? labels.mediaToggle)
                            button(.next, "forward.fill", labels.mediaNext)
                            Spacer(minLength: 0)
                            IslandVolumeView(labels: labels)
                        }
                        .frame(height: 40)
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .frame(height: NotchIslandGeometry.mediaHeight - 8)
        .foregroundStyle(NotchIslandPalette.ink)
        .background(NotchIslandPalette.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .padding(.vertical, 4)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: title)
        .onAppear { player.start() }
        .onDisappear { player.stop() }
        .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.didActivateApplicationNotification)) { _ in
            if player.denied { player.checkAccess() }
        }
    }

    private func button(_ action: IslandPlayer.Command, _ icon: String, _ label: String) -> some View {
        IslandHoverButton(icon: icon, label: label, scale: action == .toggle ? .large : .medium) {
            player.send(action)
        }
    }
}

@MainActor
private final class IslandPlayer: ObservableObject {
    struct Track: Equatable {
        let title: String
        let artist: String?
        let artwork: Data?
        let rate: Double?
        let duration: Double?
        var elapsed: Double?
        var timestamp: Date
        var playing: Bool? { rate.map { $0 != 0 } }

        init?(_ info: NSDictionary?) {
            guard let title = info?["kMRMediaRemoteNowPlayingInfoTitle"] as? String,
                  !title.isEmpty else { return nil }
            self.title = title
            artist = info?["kMRMediaRemoteNowPlayingInfoArtist"] as? String
            let data = info?["kMRMediaRemoteNowPlayingInfoArtworkData"] as? Data
            artwork = data.flatMap { $0.count <= 4_194_304 ? $0 : nil }
            func number(_ key: String) -> Double? {
                guard let n = (info?["kMRMediaRemoteNowPlayingInfo" + key] as? NSNumber)?.doubleValue,
                      n.isFinite else { return nil }
                return n
            }
            rate = number("PlaybackRate")
            duration = number("Duration").flatMap { $0 > 0 && $0 <= 604800 ? $0 : nil }
            elapsed = number("ElapsedTime")
            timestamp = (info?["kMRMediaRemoteNowPlayingInfoTimestamp"] as? Date) ?? Date()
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
    private var needsMediaKeys = false
    private var observers: [NSObjectProtocol] = []
    private var revision = 0

    func checkAccess() {
        denied = IslandMediaAccess.requested && (track == nil || needsMediaKeys) && !CGPreflightPostEventAccess()
    }

    func start() {
        checkAccess()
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
            if self.track != current {
                self.track = current
                self.checkAccess()
            }
        }
    }

    var canSeek: Bool { MediaRemote.shared?.seek != nil }

    func seek(to seconds: Double, in current: Track) {
        guard var track, track == current, let duration = track.duration,
              (0...duration).contains(seconds), let seek = MediaRemote.shared?.seek else { return }
        seek(seconds)
        track.timestamp = Date()
        track.elapsed = seconds
        self.track = track
    }

    func send(_ command: Command) {
        // Restricted MediaRemote can acknowledge a command without delivering it.
        // Use it only after receiving metadata, otherwise send one hardware-key pair.
        if track != nil, MediaRemote.shared?.send(command.rawValue, nil) == true {
            needsMediaKeys = false
            denied = false
            return
        }
        guard CGPreflightPostEventAccess() else {
            IslandMediaAccess.request()
            needsMediaKeys = true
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
    typealias Seek = @convention(c) (Double) -> Void
    let send: Send
    let seek: Seek?

    static let shared: MediaRemote? = {
        guard let handle = dlopen("/System/Library/PrivateFrameworks/MediaRemote.framework/MediaRemote", RTLD_LAZY),
              let read = dlsym(handle, "MRMediaRemoteGetNowPlayingInfo"),
              let register = dlsym(handle, "MRMediaRemoteRegisterForNowPlayingNotifications"),
              let unregister = dlsym(handle, "MRMediaRemoteUnregisterForNowPlayingNotifications"),
              let send = dlsym(handle, "MRMediaRemoteSendCommand") else { return nil }
        return MediaRemote(read: unsafeBitCast(read, to: Read.self),
                           register: unsafeBitCast(register, to: Register.self),
                           unregister: unsafeBitCast(unregister, to: Unregister.self),
                           send: unsafeBitCast(send, to: Send.self),
                           seek: dlsym(handle, "MRMediaRemoteSetElapsedTime").map {
                               unsafeBitCast($0, to: Seek.self)
                           })
    }()
}

@available(macOS 13.0, *)
private struct IslandVolumeView: View {
    let labels: NotchIslandLabels
    @State private var output: IslandVolume.Output?
    @State private var lastVolumeUpdate = Date.distantPast
    @State private var pending: Task<Void, Never>?
    @State private var revision = 0

    var body: some View {
        let muted = output?.muted == true
        let muteLabel = output?.muted == nil ? labels.mediaFixedVolume
            : (muted ? labels.mediaUnmute : labels.mediaMute)
        let volumeLabel = output?.level == nil ? labels.mediaFixedVolume : labels.mediaVolume
        HStack(spacing: 4) {
            IslandHoverButton(
                icon: muted || output?.level == 0 ? "speaker.slash.fill" : "speaker.wave.2.fill",
                label: muteLabel
            ) {
                guard let output, let current = output.muted else { return }
                self.output?.muted = !current
                change(.mute(!current), on: output.device)
            }
            .disabled(output?.muted == nil)
            .opacity(output?.muted == nil ? 0.45 : 1)

            let device = output?.device
            IslandCustomSlider(value: Double(output?.level ?? 0), range: 0...1, label: volumeLabel,
                               voiceValue: { $0.formatted(.percent.precision(.fractionLength(0))) },
                               step: 0.05, onDragChange: { level in
                let now = Date()
                if now.timeIntervalSince(lastVolumeUpdate) > 0.1 {
                    lastVolumeUpdate = now
                    setLevel(level, on: device)
                }
            }) { level in
                setLevel(level, on: device)
            }
            .frame(height: 24)
            .id(device)
            .disabled(output?.level == nil)
        }
        .frame(width: 123)
        .task(id: output?.device) {
            let changes = await IslandVolume.shared.changes(on: output?.device)
            for await _ in changes {
                let before = revision
                let current = await IslandVolume.shared.read()
                guard !Task.isCancelled else { return }
                if pending == nil, revision == before, current != output { output = current }
            }
        }
    }

    private func setLevel(_ level: Double, on device: AudioDeviceID?) {
        guard let device, device == output?.device, output?.level != nil else { return }
        output?.level = Float(level)
        change(.volume(Float(level)), on: device)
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
            output = current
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
