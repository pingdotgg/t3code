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

    func next(from offset: Int) -> (text: String, range: NSRange)? {
        guard let start = positions.integerGreaterThanOrEqualTo(max(0, offset)) else { return nil }
        for span in positions.rangeView(of: start..<text.length) {
            let range = NSRange(location: span.lowerBound, length: span.count)
            let first = text.rangeOfCharacter(from: .whitespacesAndNewlines.inverted, range: range)
            guard first.location != NSNotFound else { continue }
            let lower = text.rangeOfComposedCharacterSequence(at: first.location).location
            var end = span.upperBound
            if end - lower > 2400 {
                let tail = NSRange(location: lower + 1600, length: 800)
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
    private static weak var active: ReadAloud?
    private var voice: AVSpeechSynthesizer?
    let content: SpokenText
    private var utterance: AVSpeechUtterance?
    private var section = NSRange()
    private(set) var paused = false
    private(set) var word: NSRange?
    var onWord: ((NSRange) -> Void)?
    var onStateChange: (() -> Void)?
    var onStop: (() -> Void)?

    init(_ content: SpokenText) {
        self.content = content
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(pause),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    @discardableResult
    func play(from position: Int = 0) -> Bool {
        guard let next = content.next(from: position) else { return false }
        let changed = paused || Self.active !== self
        if Self.active !== self { Self.active?.stop() }
        Self.active = self
        cancelUtterance()
        if voice == nil {
            let synthesizer = AVSpeechSynthesizer()
            synthesizer.usesApplicationAudioSession = false
            synthesizer.delegate = self
            voice = synthesizer
        }
        let request = AVSpeechUtterance(string: next.text)
        if let id = ReadAloudPreferences.voice { request.voice = AVSpeechSynthesisVoice(identifier: id) }
        request.rate = AVSpeechUtteranceDefaultSpeechRate * ReadAloudPreferences.speed
        utterance = request
        section = next.range
        word = nil
        paused = false
        voice?.speak(request)
        if changed { onStateChange?() }
        return true
    }

    func changeSpeed() {
        let offset = word?.location ?? section.location
        if paused {
            cancelUtterance()
        } else {
            play(from: offset)
        }
    }

    @objc func pause() {
        guard !paused, utterance != nil else { return }
        if voice?.pauseSpeaking(at: .immediate) != true { cancelUtterance() }
        paused = true
        onStateChange?()
    }

    func resume() {
        guard paused else { return }
        if utterance != nil, voice?.continueSpeaking() == true {
            paused = false
            onStateChange?()
        } else if !play(from: word?.location ?? section.location) {
            stop()
        }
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
        cancelUtterance()
        onStop?()
        onStop = nil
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
