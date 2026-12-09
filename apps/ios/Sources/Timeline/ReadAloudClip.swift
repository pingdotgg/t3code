import AVFAudio
import Foundation

// Starting or releasing the audio hardware can block. Keep these operations
// in tap order, including a stop followed immediately by a new reply.
@globalActor actor ReadAloudAudio {
    static let shared = ReadAloudAudio()
    @MainActor private static var pending: Task<Void, Never>?

    @MainActor @discardableResult
    static func enqueue(_ work: @escaping @ReadAloudAudio () async -> Void) -> Task<Void, Never> {
        let previous = pending
        let task = Task { @ReadAloudAudio in
            await previous?.value
            if !Task.isCancelled { await work() }
        }
        pending = task
        return task
    }
}

// Keep short MP3s in memory. A long pause can outlive the host's stream token.
@ReadAloudAudio
final class ReadAloudClip: NSObject, AVAudioPlayerDelegate {
    private let audio: AVAudioPlayer
    private var words: [ReadAloudHost.Word] = []
    private var follow: Task<Void, Never>?
    private var alignment: Task<Void, Never>?
    @MainActor private var starting: Task<Void, Never>?
    @MainActor var onWord: ((NSRange) -> Void)?
    @MainActor var onEnd: ((Bool) -> Void)?

    init(_ sound: ReadAloudHost.Audio, text: String, host: ReadAloudHost) throws {
        audio = try AVAudioPlayer(data: sound.data)
        super.init()
        guard audio.duration.isFinite, audio.duration > 0 else { throw EnvironmentAuthError.invalidResponse }
        audio.delegate = self
        audio.enableRate = true
        let length = text.utf16.count
        text.enumerateSubstrings(in: text.startIndex..<text.endIndex, options: [.byWords, .substringNotRequired]) { _, range, _, _ in
            let word = NSRange(range, in: text)
            self.words.append(.init(start: word.location, end: NSMaxRange(word),
                                    startSeconds: self.audio.duration * Double(word.location) / Double(length)))
        }
        if let token = sound.timingToken {
            alignment = Task { [weak self] in
                guard let timed = try? await host.timings(token), !timed.isEmpty, !Task.isCancelled, let self,
                      timed.allSatisfy({ $0.start >= 0 && $0.start < $0.end && $0.end <= length &&
                          $0.startSeconds >= 0 && $0.startSeconds <= self.audio.duration }) else { return }
                words = timed
                followWords()
            }
        }
    }

    @MainActor func play(at speed: Float) {
        starting = ReadAloudAudio.enqueue { [self] in
            audio.rate = speed
            guard audio.play() else {
                await MainActor.run { self.onEnd?(false) }
                return
            }
            followWords()
        }
    }

    @MainActor func setSpeed(_ speed: Float) {
        ReadAloudAudio.enqueue { [self] in
            audio.rate = speed
            followWords()
        }
    }

    private func followWords() {
        follow?.cancel()
        guard audio.isPlaying else { return }
        let start = words.lastIndex { $0.startSeconds <= audio.currentTime } ?? 0
        follow = Task { [weak self, words] in
            for word in words.dropFirst(start) {
                guard let self, !Task.isCancelled else { return }
                let wait = (word.startSeconds - audio.currentTime) / Double(audio.rate)
                if wait > 0 {
                    do { try await Task.sleep(for: .seconds(wait)) } catch { return }
                }
                guard !Task.isCancelled, audio.isPlaying else { return }
                await MainActor.run {
                    if !Task.isCancelled { self.onWord?(NSRange(location: word.start, length: word.end - word.start)) }
                }
            }
        }
    }

    @MainActor func pause() {
        starting?.cancel()
        ReadAloudAudio.enqueue { [self] in
            follow?.cancel()
            audio.pause()
        }
    }

    @MainActor func stop() {
        starting?.cancel()
        onWord = nil
        onEnd = nil
        ReadAloudAudio.enqueue { [self] in
            alignment?.cancel()
            follow?.cancel()
            audio.delegate = nil
            audio.stop()
        }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in self?.onEnd?(flag) }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        Task { @MainActor [weak self] in self?.onEnd?(false) }
    }
}
