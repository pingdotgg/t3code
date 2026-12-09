import AVFAudio
import UIKit

// Keep offsets in the displayed string. A code block can span many screens,
// so skipping one must not move the highlight on the paragraphs after it.
struct SpokenText {
    private let text: NSString
    private let positions: IndexSet

    init(_ rendered: NSAttributedString, skipCode: Bool) {
        text = rendered.string as NSString
        let all = NSRange(location: 0, length: rendered.length)
        var included = IndexSet(integersIn: 0..<rendered.length)
        let excluded: [NSAttributedString.Key] = skipCode ? [.chatAccessory, .chatCodeSurface] : [.chatAccessory]
        for key in excluded {
            rendered.enumerateAttribute(key, in: all) { value, range, _ in
                if value != nil { included.remove(integersIn: range.location..<NSMaxRange(range)) }
            }
        }
        positions = included
    }

    func matches(_ string: String) -> Bool {
        text.length == string.utf16.count && text.isEqual(to: string)
    }

    func includes(_ offset: Int) -> Bool { positions.contains(offset) }

    func next(from offset: Int, limit: Int = 2400) -> (text: String, range: NSRange)? {
        guard let start = positions.integerGreaterThanOrEqualTo(max(0, offset)) else { return nil }
        for span in positions.rangeView(of: start..<text.length) {
            let range = NSRange(location: span.lowerBound, length: span.count)
            let first = text.rangeOfCharacter(from: .whitespacesAndNewlines.inverted, range: range)
            guard first.location != NSNotFound else { continue }
            let lower = text.rangeOfComposedCharacterSequence(at: first.location).location
            var end = span.upperBound
            if end - lower > limit {
                let tail = NSRange(location: lower + limit - limit / 3, length: limit / 3)
                let boundary = text.rangeOfCharacter(from: .whitespacesAndNewlines, options: .backwards, range: tail)
                end = boundary.location == NSNotFound
                    ? NSMaxRange(text.rangeOfComposedCharacterSequence(at: NSMaxRange(tail) - 1))
                    : NSMaxRange(boundary)
            }
            let chosen = NSRange(location: lower, length: end - lower)
            return (text.substring(with: chosen), chosen)
        }
        return nil
    }
}

@MainActor
final class ReadAloud: NSObject, AVSpeechSynthesizerDelegate {
    struct Reply {
        let machine: String
        let thread: String
        let id: String
        let text: String

        func matches(_ item: TimelineItem) -> Bool {
            item.id == id && item.kind == .assistant && !item.isStreaming && item.raw["type"] != "dynamic_tool"
                && item.text.utf8.elementsEqual(text.utf8)
        }
    }

    // Keep the selected reply alive across navigation, without retaining its chat.
    private static var active: ReadAloud?
    static var currentReply: ReadAloud? { active?.reply == nil ? nil : active }

    static func stop(in machine: String) {
        if active?.reply?.machine == machine || active?.local?.host.environment.id == machine { active?.stop() }
    }

    static func stopAll() { active?.stop() }

    static func preferencesChanged() {
        guard let player = active else { return }
        if player.local != nil {
            player.clip?.setSpeed(ReadAloudPreferences.speed)
            player.onStateChange?()
            return
        }
        let offset = player.word?.location ?? player.section.location
        player.cancelUtterance()
        if !ReadAloudPreferences.background { player.releaseAudio() }
        if !player.paused { player.play(from: offset) }
        player.onStateChange?()
    }

    static func controls(before items: [UIMenuElement]) -> [UIMenuElement] {
        guard let player = currentReply else { return items }
        let label = player.toggleTitle
        let toggle = UIAction(title: label, image: player.toggleImage) { [weak player] _ in
            guard let player, player === currentReply, player.toggleTitle == label else { return }
            player.toggle()
        }
        let stop = UIAction(title: String(localized: "Stop reading"), image: UIImage(systemName: "stop.fill")) { [weak player] _ in
            guard let player, player === currentReply else { return }
            player.stop()
        }
        return [UIMenu(options: .displayInline, children: [toggle, stop])] + items
    }

    let reply: Reply?
    private var voice: AVSpeechSynthesizer?
    private var local: (host: ReadAloudHost, voice: ReadAloudHost.Voice)?
    private var clip: ReadAloudClip?
    private var nextClip: (range: NSRange, clip: ReadAloudClip?)?
    private var fetching: Task<Void, Never>?
    private(set) var voiceUnavailable = false
    var loading: Bool { local != nil && (clip == nil || activation != nil) && !voiceUnavailable }
    private var activation: Task<Void, Never>?
    private var ownsAudioSession = false
    let content: SpokenText
    private var utterance: AVSpeechUtterance?
    private var section = NSRange()
    private(set) var paused = false
    private(set) var word: NSRange?
    var onWord: ((NSRange) -> Void)?
    var onStateChange: (() -> Void)?
    var onStop: (() -> Void)?

    init(_ content: SpokenText, reply: Reply? = nil, workspace: WorkspaceController? = nil) {
        self.content = content
        self.reply = reply
        if let workspace, reply?.machine == workspace.environment.id,
           let selected = ReadAloudPreferences.host(in: workspace.environment) {
            local = (ReadAloudHost(workspace), selected)
        }
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(enteredBackground),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(audioChanged(_:)),
                                               name: AVAudioSession.interruptionNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(audioChanged(_:)),
                                               name: AVAudioSession.routeChangeNotification, object: nil)
    }

    convenience init(preview: String, host: ReadAloudHost, voice: ReadAloudHost.Voice) {
        self.init(SpokenText(NSAttributedString(string: preview), skipCode: true))
        local = (host, voice)
    }

    var toggleTitle: String {
        if voiceUnavailable { return String(localized: "Use system voice") }
        return paused ? String(localized: "Resume reading") : String(localized: "Pause reading")
    }

    var toggleImage: UIImage? {
        UIImage(systemName: voiceUnavailable ? "speaker.wave.2" : paused ? "play.fill" : "pause.fill")
    }

    func toggle() {
        guard Self.active === self else { return }
        if voiceUnavailable {
            local = nil
            voiceUnavailable = false
            play(from: word?.location ?? section.location)
            onStateChange?()
        } else if paused { resume() } else { pause() }
    }

    @objc private func enteredBackground() {
        if reply == nil { stop() }
        else if !ReadAloudPreferences.background || !ownsAudioSession { pause() }
    }

    @objc nonisolated private func audioChanged(_ note: Notification) {
        let interruption = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        let route = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        guard interruption == AVAudioSession.InterruptionType.began.rawValue ||
                route == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
        Task { @MainActor [weak self] in self?.pause() }
    }

    private func prepareAudio(_ start: @escaping @MainActor (ReadAloud) -> Void) {
        guard local != nil || (reply != nil && ReadAloudPreferences.background), !ownsAudioSession else {
            start(self)
            return
        }
        activation?.cancel()
        activation = ReadAloudAudio.enqueue { [weak self] in
            let session = AVAudioSession.sharedInstance()
            let active: Bool
            do {
                try session.setCategory(.playback, mode: .spokenAudio)
                try session.setActive(true)
                active = true
            } catch { active = false }
            await MainActor.run { [weak self] in
                guard let self, !Task.isCancelled else { return }
                self.activation = nil
                self.ownsAudioSession = active
                start(self)
            }
        }
    }

    private func releaseAudio() {
        guard ownsAudioSession || activation != nil else { return }
        activation?.cancel()
        activation = nil
        ownsAudioSession = false
        ReadAloudAudio.enqueue {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    @discardableResult
    func play(from position: Int = 0) -> Bool {
        guard let next = content.next(from: position, limit: local == nil ? 2400 : 300) else { return false }
        let changed = paused || Self.active !== self
        if Self.active !== self { Self.active?.stop() }
        Self.active = self
        cancelUtterance()
        section = next.range
        word = nil
        paused = false
        if local != nil {
            cancelClips()
            voiceUnavailable = false
            fetch(next)
            onStateChange?()
            return true
        }
        let request = AVSpeechUtterance(string: next.text)
        if let id = ReadAloudPreferences.voice { request.voice = AVSpeechSynthesisVoice(identifier: id) }
        request.rate = AVSpeechUtteranceDefaultSpeechRate * ReadAloudPreferences.speed
        utterance = request
        prepareAudio { player in
            guard player.utterance === request, !player.paused else { return }
            if player.voice == nil {
                let synthesizer = AVSpeechSynthesizer()
                synthesizer.usesApplicationAudioSession = player.ownsAudioSession
                synthesizer.delegate = player
                player.voice = synthesizer
            }
            player.voice?.speak(request)
        }
        if changed { onStateChange?() }
        return true
    }

    func pause() {
        guard !paused, !voiceUnavailable, utterance != nil || local != nil else { return }
        if local != nil { clip?.pause() }
        else if ownsAudioSession || voice?.pauseSpeaking(at: .immediate) != true { cancelUtterance() }
        releaseAudio()
        paused = true
        onStateChange?()
    }

    func resume() {
        guard Self.active === self, paused else { return }
        if local != nil {
            paused = false
            startClip()
        } else if utterance != nil, voice?.continueSpeaking() == true {
            paused = false
            onStateChange?()
        } else if !play(from: word?.location ?? section.location) {
            stop()
        }
    }

    // Fetch one short passage ahead while the current one plays. No audio is
    // requested for code or accessories excluded by the displayed transcript.
    private func fetch(_ part: (text: String, range: NSRange)) {
        guard let local else { return }
        fetching = Task { [weak self] in
            let prepared: ReadAloudClip?
            do {
                let sound = try await local.host.audio(part.text, voice: local.voice)
                try Task.checkCancellation()
                prepared = try await ReadAloudClip(sound, text: part.text, host: local.host)
            } catch { prepared = nil }
            guard !Task.isCancelled, let self else { prepared?.stop(); return }
            fetching = nil
            nextClip = (part.range, prepared)
            if clip == nil { advanceClip() }
        }
    }

    private func advanceClip() {
        guard let nextClip else {
            if fetching == nil { stop() } else { onStateChange?() }
            return
        }
        self.nextClip = nil
        section = nextClip.range
        word = nil
        guard let ready = nextClip.clip else { failClip(); return }
        clip = ready
        ready.onWord = { [weak self, weak ready] range in
            guard let self, let ready, clip === ready, !paused else { return }
            let current = NSRange(location: section.location + range.location, length: range.length)
            word = current
            onWord?(current)
        }
        ready.onEnd = { [weak self, weak ready] success in
            guard let self, let ready, clip === ready else { return }
            if !success { failClip(); return }
            clip?.stop()
            clip = nil
            advanceClip()
        }
        startClip()
    }

    private func startClip() {
        guard let clip, !paused else { onStateChange?(); return }
        prepareAudio { player in
            guard player.clip === clip, !player.paused else { return }
            guard player.ownsAudioSession else { player.failClip(); return }
            clip.play(at: ReadAloudPreferences.speed)
            if player.nextClip == nil, player.fetching == nil,
               let next = player.content.next(from: NSMaxRange(player.section), limit: 480) {
                player.fetch(next)
            }
            player.onStateChange?()
        }
        if activation != nil { onStateChange?() }
    }

    private func failClip() {
        cancelClips()
        releaseAudio()
        voiceUnavailable = true
        paused = false
        onStateChange?()
    }

    private func cancelClips() {
        fetching?.cancel()
        fetching = nil
        nextClip?.clip?.stop()
        nextClip = nil
        clip?.stop()
        clip = nil
    }

    private func cancelUtterance() {
        guard utterance != nil else { return }
        utterance = nil
        // A seek during startup can otherwise put the new request in the
        // queue still being cleared by stopSpeaking.
        voice?.delegate = nil
        voice?.stopSpeaking(at: .immediate)
        voice = nil
    }

    func stop() {
        if Self.active === self { Self.active = nil }
        cancelClips()
        cancelUtterance()
        releaseAudio()
        onWord = nil
        onStateChange = nil
        let stopped = onStop
        onStop = nil
        stopped?()
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString range: NSRange,
                                      utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self, self.utterance === utterance, !paused,
                  range.length > 0, NSMaxRange(range) <= section.length else { return }
            let current = NSRange(location: section.location + range.location, length: range.length)
            word = current
            onWord?(current)
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self, self.utterance === utterance else { return }
            self.utterance = nil
            guard !paused else { return }
            if !play(from: NSMaxRange(section)) { stop() }
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self, self.utterance === utterance else { return }
            self.utterance = nil
            stop()
        }
    }
}
