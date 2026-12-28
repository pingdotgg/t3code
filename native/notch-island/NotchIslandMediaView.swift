import AppKit
import AudioToolbox
import CoreAudio
import SwiftUI

@available(macOS 13.0, *)
struct NotchIslandMediaView: View {
    let labels: NotchIslandLabels
    @State private var playback = IslandPlayback()
    @State private var command: IslandPlayer.Command?

    var body: some View {
        HStack(spacing: 10) {
            if let track = playback.track {
                Image(systemName: track.playing ? "waveform" : "music.note")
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
                        .toggle, track.playing ? "pause.fill" : "play.fill",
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
        .task(id: command) {
            if let command {
                if let player = playback.track?.player {
                    await IslandPlayer.shared.send(command, to: player)
                }
                self.command = nil
                return
            }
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
            command = action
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

private struct IslandPlayback: Equatable {
    struct Track: Equatable {
        let player: IslandPlayer.App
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
    enum Command: String { case previous = "Prev", toggle = "PlPs", next = "Next" }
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
        let players = preferred.map { first in [first] + App.allCases.filter { $0 != first } } ?? App.allCases
        for player in players {
            guard !Task.isCancelled, let pid = player.pid else { continue }
            do {
                let state = try get(pid, "pPlS")?.enumCodeValue
                let playing = state == code("kPSP")
                guard playing || state == code("kPSp") else { continue }
                guard playing || result.track == nil else { continue }
                guard let title = try get(pid, "pnam", ofTrack: true)?.stringValue,
                      !title.isEmpty else { continue }
                let artist = try? get(pid, "pArt", ofTrack: true)?.stringValue
                result.track = .init(player: player, playing: playing, title: title, artist: artist ?? "")
                if playing { break }
            } catch {
                if [-1743, -1744].contains((error as NSError).code) { result.denied = true }
            }
        }
        return result
    }

    func send(_ command: Command, to app: App) {
        guard let pid = app.pid else { return }
        _ = try? event(pid, app == .music ? "hook" : "spfy", command.rawValue)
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
    @State private var level: Float?
    @State private var editing = false

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: level == nil || level == 0 ? "speaker.slash.fill" : "speaker.wave.2.fill")
                .font(.system(size: 11))
                .frame(width: 18)
                .accessibilityHidden(true)
            Slider(value: Binding(
                get: { level ?? 0 },
                set: { newLevel in
                    level = newLevel
                    Task { await IslandVolume.shared.set(newLevel) }
                }
            ), in: 0...1, onEditingChanged: { editing = $0 })
            .controlSize(.small)
            .tint(NotchIslandPalette.ink)
            .disabled(level == nil)
            .accessibilityLabel(level == nil ? labels.mediaFixedVolume : labels.mediaVolume)
        }
        .frame(width: 100)
        .help(level == nil ? labels.mediaFixedVolume : labels.mediaVolume)
        .task {
            while !Task.isCancelled {
                let current = await IslandVolume.shared.read()
                guard !Task.isCancelled else { return }
                if !editing && current != level { level = current }
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }
}

private actor IslandVolume {
    static let shared = IslandVolume()
    private var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
        mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain
    )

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

    func read() -> Float? {
        var writable: DarwinBoolean = false
        var level: Float = 0
        var size = UInt32(MemoryLayout.size(ofValue: level))
        guard let device = output(),
              AudioObjectIsPropertySettable(device, &address, &writable) == noErr, writable.boolValue,
              AudioObjectGetPropertyData(device, &address, 0, nil, &size, &level) == noErr,
              (0...1).contains(level) else { return nil }
        return level
    }

    func set(_ level: Float) {
        guard let device = output() else { return }
        var value = level
        let size = UInt32(MemoryLayout.size(ofValue: value))
        AudioObjectSetPropertyData(device, &address, 0, nil, size, &value)
    }
}
