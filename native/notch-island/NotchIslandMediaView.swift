import AppKit
import AudioToolbox
import CoreAudio
import SwiftUI

@available(macOS 13.0, *)
struct NotchIslandMediaView: View {
    let labels: NotchIslandLabels
    let reduceMotion: Bool
    @State private var playback = IslandPlayback()
    @State private var command: IslandPlayer.Command?
    @State private var commandFailed = false
    @State private var refresh = 0

    var body: some View {
        HStack(spacing: 10) {
            if let track = playback.track {
                Image(systemName: commandFailed ? "exclamationmark.triangle" : (track.playing ? "waveform" : "music.note"))
                    .font(.system(size: 16, weight: .semibold))
                    .frame(width: 34, height: 34)
                    .foregroundStyle(.white)
                    .background(track.player.tint.gradient, in: RoundedRectangle(cornerRadius: 8))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(track.title).font(.system(size: 13, weight: .medium))
                    Text(track.artist.isEmpty ? track.player.name : track.artist)
                        .font(.system(size: 11))
                        .foregroundStyle(NotchIslandPalette.muted)
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                .help([track.title, track.artist, track.player.name].filter { !$0.isEmpty }.joined(separator: " · "))

                HStack(spacing: 0) {
                    button(.previous, "backward.fill", labels.mediaPrevious)
                    button(
                        track.playing ? .pause : .play, track.playing ? "pause.fill" : "play.fill",
                        track.playing ? labels.mediaPause : labels.mediaPlay
                    )
                    button(.next, "forward.fill", labels.mediaNext)
                }
                .disabled(command != nil)
            } else {
                Image(systemName: playback.denied ? "lock.fill" : "music.note")
                    .frame(width: 24)
                    .accessibilityHidden(true)
                Text(playback.denied ? labels.mediaPermission : labels.mediaIdle)
                    .font(.system(size: 12))
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .help(playback.denied ? labels.mediaPermission : labels.mediaIdle)
            }
            IslandVolumeView(labels: labels)
        }
        .padding(.horizontal, 10)
        .frame(height: NotchIslandGeometry.mediaHeight - 8)
        .foregroundStyle(NotchIslandPalette.ink)
        .background(NotchIslandPalette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.vertical, 4)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: playback)
        .task(id: refresh) {
            while !Task.isCancelled {
                let snapshot = await IslandPlayer.shared.read(preferred: playback.track?.player)
                guard !Task.isCancelled, command == nil else { return }
                if playback != snapshot { playback = snapshot }
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func button(_ action: IslandPlayer.Command, _ icon: String, _ label: String) -> some View {
        Button {
            guard let track = playback.track, command == nil else { return }
            commandFailed = false
            command = action
            // The island can collapse as soon as the pointer leaves. A user's
            // command must outlive the view's cancellable polling task.
            Task {
                do {
                    try await IslandPlayer.shared.send(action, to: track)
                } catch {
                    if IslandPlayer.permissionDenied(error) {
                        playback = IslandPlayback(denied: true)
                    } else {
                        commandFailed = true
                    }
                }
                command = nil
                refresh += 1
            }
        } label: {
            Image(systemName: icon)
                .font(.system(size: (action == .play || action == .pause) ? 16 : 12, weight: .semibold))
                .frame(width: 28, height: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(NotchIslandPressStyle())
        .accessibilityLabel(label)
        .help(label)
    }
}

private struct IslandPlayback: Equatable {
    struct Track: Equatable {
        let player: IslandPlayer.App
        let pid: pid_t
        let playing: Bool
        let title: String
        let artist: String
    }

    var track: Track?
    var denied = false
}

// Apple events can wait for a permission dialog. Serialize them away from both
// the panel and the volume slider, targeting only an already running process.
private actor IslandPlayer {
    static let shared = IslandPlayer()
    enum Command: String { case previous = "Prev", play = "Play", pause = "Paus", next = "Next" }
    enum App: String, CaseIterable {
        case music = "com.apple.Music", spotify = "com.spotify.client"

        var name: String { self == .music ? "Apple Music" : "Spotify" }
        var tint: Color { self == .music ? Color(hex: 0xF53858) : Color(hex: 0x168746) }
        var pid: pid_t? {
            NSRunningApplication.runningApplications(withBundleIdentifier: rawValue)
                .first { $0.isFinishedLaunching && !$0.isTerminated }?.processIdentifier
        }
    }

    func read(preferred: App?) -> IslandPlayback {
        var result = IslandPlayback()
        var hasPausedTrack = false
        let players = preferred.map { first in [first] + App.allCases.filter { $0 != first } } ?? App.allCases
        for player in players {
            guard !Task.isCancelled, let pid = player.pid else { continue }
            do {
                let state = try get(pid, "pPlS")?.enumCodeValue
                let playing = state == code("kPSP")
                let paused = state == code("kPSp")
                guard playing || paused || state == code("kPSS") else { continue }
                guard playing || result.track == nil || (paused && !hasPausedTrack) else { continue }
                // Some streams have no track metadata. Transport still works.
                let title = (try? get(pid, "pnam", ofTrack: true)?.stringValue) ?? ""
                guard playing || paused || !title.isEmpty else { continue }
                let artist = try? get(pid, "pArt", ofTrack: true)?.stringValue
                hasPausedTrack = paused
                result.track = .init(player: player, pid: pid, playing: playing,
                                     title: title.isEmpty ? player.name : title, artist: artist ?? "")
                if playing { break }
            } catch {
                if Self.permissionDenied(error) { result.denied = true }
            }
        }
        return result
    }

    static func permissionDenied(_ error: Error) -> Bool {
        [-1743, -1744].contains((error as NSError).code)
    }

    func send(_ command: Command, to track: IslandPlayback.Track) throws {
        guard track.player.pid == track.pid else { return }
        _ = try event(track.pid, track.player == .music ? "hook" : "spfy", command.rawValue)
    }

    // Music and Spotify share the property codes in their scripting dictionaries.
    private func get(_ pid: pid_t, _ name: String, ofTrack: Bool = false) throws -> NSAppleEventDescriptor? {
        func property(_ key: String, of container: NSAppleEventDescriptor) throws -> NSAppleEventDescriptor {
            let record = NSAppleEventDescriptor.record()
            record.setDescriptor(.init(typeCode: code("prop")), forKeyword: code("want"))
            record.setDescriptor(.init(enumCode: code("prop")), forKeyword: code("form"))
            record.setDescriptor(.init(typeCode: code(key)), forKeyword: code("seld"))
            record.setDescriptor(container, forKeyword: code("from"))
            guard let descriptor = record.coerce(toDescriptorType: code("obj ")) else {
                throw CocoaError(.coderInvalidValue)
            }
            return descriptor
        }
        let container = ofTrack ? try property("pTrk", of: .null()) : .null()
        return try event(pid, "core", "getd", object: property(name, of: container))
    }

    private func event(_ pid: pid_t, _ suite: String, _ id: String,
                       object: NSAppleEventDescriptor? = nil) throws -> NSAppleEventDescriptor? {
        try Task.checkCancellation()
        let request = NSAppleEventDescriptor(
            eventClass: code(suite), eventID: code(id), targetDescriptor: .init(processIdentifier: pid),
            returnID: -1, transactionID: 0
        )
        if let object { request.setParam(object, forKeyword: code("----")) }
        let reply = try request.sendEvent(options: .waitForReply, timeout: 1)
        if let error = reply.paramDescriptor(forKeyword: code("errn"))?.int32Value, error != 0 {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(error))
        }
        return reply.paramDescriptor(forKeyword: code("----"))
    }

    private func code(_ string: String) -> OSType {
        string.utf8.reduce(0) { ($0 << 8) | OSType($1) }
    }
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
        .task {
            while !Task.isCancelled {
                let before = revision
                let current = await IslandVolume.shared.read()
                guard !Task.isCancelled else { return }
                if !editing, pending == nil, revision == before, current != output { output = current }
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    // Keep drag samples in order and discard stale readbacks. Modal permission
    // requests from a player never block this independent Core Audio actor.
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
