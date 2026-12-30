import Foundation

/// Plays the call's transcript frames, and hands its audio back to the Mac.
func checkTandemCall() {
  var words = TandemCallWords(callId: "c")
  typealias Heard = TandemCallWords.Utterance
  let started = words.take(keep: 0, settled: [], tail: ["find", "Sam"], audioMs: 600)
  let goesOn = words.take(keep: 0, settled: ["find"], tail: ["Sam", "Rivers"], audioMs: 1_000)
  let settled = words.take(keep: 1, settled: ["Sam", "Rivera"], tail: [], audioMs: 1_050)
  check(
    started == [Heard(id: "c:1", text: "find Sam", settled: 0, final: false)]
      && goesOn == [Heard(id: "c:1", text: "find Sam Rivers", settled: 1, final: false)]
      && settled == [Heard(id: "c:1", text: "find Sam Rivera", settled: 3, final: true)],
    "the call's frames become one utterance that is rewritten, then final")
  let next = words.take(keep: 3, settled: [], tail: ["in"], audioMs: 3_000)
  check(
    next == [Heard(id: "c:2", text: "in", settled: 0, final: false)],
    "words after everything settled are another utterance")
  let back = words.take(keep: 2, settled: ["Rivers"], tail: [], audioMs: 1_050)
  check(
    back == [
      Heard(id: "c:2", text: "", settled: 0, final: true),
      Heard(id: "c:1", text: "find Sam Rivers", settled: 3, final: true),
    ], "a re-read that reaches back rewrites the earlier utterance and takes the later one back")

  words = TandemCallWords(callId: "c")
  _ = words.take(
    keep: 0, settled: ["okay"], tail: [], audioMs: 700, starts: [100], ends: [500])
  _ = words.take(
    keep: 1, settled: ["ask"], tail: ["Sam"], audioMs: 2_100, starts: [1_200, 1_600],
    ends: [1_500, 2_000])
  let asks = Heard(id: "c:2", text: "ask Sam", settled: 1, final: true)
  check(
    words.finishedMs == 500
      && words.rest(keptMs: 500) == .init(unfinished: asks, isHeardAgain: true, fromMs: 850),
    "a drop in mid-sentence hears all of it again, from the middle of the gap before it")
  check(
    words.rest(keptMs: 1_000) == .init(unfinished: asks, isHeardAgain: false, fromMs: 2_000),
    "its words stand when its start is no longer kept")
  _ = words.take(
    keep: 1, settled: ["ask"], tail: ["Sam"], audioMs: 4_100, starts: [3_200, 3_600],
    ends: [3_500, 4_000])
  check(words.rest(keptMs: 500).fromMs == 900, "no later in a long gap than it has to be")
  _ = words.take(
    keep: 1, settled: ["ask"], tail: ["Sam"], audioMs: 1_300, starts: [730, 1_000],
    ends: [970, 1_200])
  check(
    !words.rest(keptMs: 500).isHeardAgain, "or when it began right after a finished one")
  _ = words.take(
    keep: 1, settled: [], tail: ["ask"], audioMs: 2_100, starts: [1_200], ends: [1_500])
  check(
    !words.rest(keptMs: 500).isHeardAgain, "or when the time of its first word can still change")
  _ = words.take(keep: 1, settled: ["ask"], tail: ["Sam"], audioMs: 1_300)
  check(
    words.rest(keptMs: 500) == .init(unfinished: asks, isHeardAgain: false, fromMs: 1_300),
    "or when the call didn't say where its words are")
  _ = words.take(
    keep: 1, settled: ["ask"], tail: [], audioMs: 1_300, starts: [900], ends: [1_200])
  check(
    words.rest(keptMs: 500) == .init(unfinished: nil, isHeardAgain: false, fromMs: 1_200),
    "between two utterances nothing is left to finish")

  /// The call finished "one two" in the first second.
  func rest(starts: [Double], ends: [Double]) -> TandemCallWords.Rest {
    var words = TandemCallWords(callId: "c")
    _ = words.take(
      keep: 0, settled: ["one", "two"], tail: [], audioMs: 1_000, starts: starts, ends: ends)
    return words.rest(keptMs: 0)
  }
  check(
    rest(starts: [0, 200], ends: [200, 100]).fromMs == 1_000
      && rest(starts: [200, 100], ends: [250, 300]).fromMs == 1_000
      && rest(starts: [0, 200], ends: [200, 9_000]).fromMs == 1_000,
    "times that go backwards or past the audio count as none")
  check(
    rest(starts: [0, 200.5], ends: [200.5, 300.25]).fromMs == 300, "a time can be a fraction")

  func pcm(_ ms: Int, _ value: UInt8) -> Data { Data(repeating: value, count: ms * 32) }
  let audio = TandemCallAudio()
  var sent = Data()
  check(audio.hears(pcm(10, 1)) == .local(replay: Data()), "the Mac hears until the call takes over")
  audio.hold()
  _ = audio.hears(pcm(100, 2))
  audio.toCall(fresh: true) { sent.append($0) }
  _ = audio.hears(pcm(100, 3))
  check(sent == pcm(100, 2) + pcm(100, 3), "the call first hears what was held for it")
  audio.settled(throughMs: 150)
  audio.toLocal()
  check(
    audio.hears(pcm(10, 4)) == .local(replay: pcm(50, 3))
      && audio.hears(pcm(10, 5)) == .local(replay: Data()),
    "after a drop the Mac hears everything the call left, once and in order")
  audio.hold()
  _ = audio.hears(pcm(10, 6))
  audio.toLocal()
  check(
    audio.hears(pcm(10, 7)) == .local(replay: pcm(10, 6)), "audio held for a call that never came is heard here")

  var clock: TimeInterval = 100
  let talked = TandemCallAudio(now: { clock })
  talked.toCall(fresh: true) { _ in }
  _ = talked.hears(pcm(500, 1))
  let followed = talked.quietMs(after: 200)
  clock += 0.8
  check(
    followed == 300 && talked.quietMs(after: 500) == 800,
    "words that come after the key was let go are as old as the wait for them")
  clock += 2.2
  talked.hold()
  _ = talked.hears(pcm(100, 2))
  let pressed = talked.quietMs(after: 500)
  talked.toCall(fresh: false) { _ in }
  clock += 0.1
  _ = talked.hears(pcm(100, 3))
  check(
    pressed == 3000 && talked.quietMs(after: 500) == 3100 && talked.quietMs(after: 600) == 100,
    "they are no newer once the key is pressed again")
  talked.hold()
  clock += 1
  _ = talked.hears(pcm(100, 4))
  clock += 1
  talked.toCall(fresh: true) { _ in }
  check(talked.quietMs(after: 100) == 1000, "what was held for a new call is as old there")

  talked.toLocal()
  check(
    talked.takeReplayStart() == clock - 1, "what the Mac hears again is known to be as old as it is")
  talked.toCall(fresh: true) { _ in }
  _ = talked.hears(pcm(100, 5))
  talked.forget()
  clock += 1
  _ = talked.hears(pcm(100, 6))
  talked.toLocal()
  check(
    talked.takeReplayStart() == clock && talked.takeReplay() == pcm(100, 6),
    "what was said before Stop is not heard again")
  // Positions in what the Mac was given to hear. The call's audio is given to it after the change.
  var account = OtherAccountAudio()
  check(!account.holds(0), "nothing is another account's before a change")
  account.changed(at: 100)
  check(
    account.holds(99) && !account.holds(100), "what was being heard as the account changed is the last one's")
  account.replayed(through: 500)
  check(
    account.holds(499) && !account.holds(500), "so is what the ended call gives back to hear again")
  account.replayed(through: 900)
  check(!account.holds(600), "but not what a later call gives back")
  account.changed(at: 1_000)
  account.joined()
  account.replayed(through: 2_000)
  check(!account.holds(1_500), "nor what the new account's call gives back when nothing came before")
  talked.hold()
  _ = talked.hears(pcm(100, 7))
  talked.toLocal()
  _ = talked.hears(pcm(100, 7))
  clock += 70
  talked.forget()
  talked.toLocal()
  check(
    talked.takeReplayStart() == nil,
    "a call that ends without joining after Stop gives new words no earlier press's age")

  // An endpoint that is no address ends the call at once, on its own queue.
  let call = TandemCall()
  var ended = false
  call.onEvent = { if case .ended = $0 { ended = true } }
  call.connect(callId: "c", endpoint: "", token: "")
  Thread.sleep(forTimeInterval: 0.1)
  // The microphone opens before the pill has heard of that.
  call.audio.hold()
  _ = call.audio.hears(pcm(10, 8))
  while !ended { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01)) }
  check(
    call.audio.hears(pcm(10, 9)) == .local(replay: pcm(10, 8)),
    "the Mac hears a microphone that opened just as the call ended")

  var again = RealtimeVoiceEndpointer(nextId: { "new" })
  again.level(0.4, at: 5)
  again.level(0.4, at: 6)
  again.hearsAgain(from: 1)
  again.resume("c:1", shown: "send it to Kim", at: 10)
  again.level(0.4, at: 10.1)
  again.heard("Send it to Sam", final: true, at: 10.2)
  let catching = again.quiet(at: 10.5)
  check(
    again.heardAgain(at: 10.6) == nil && again.currentId() == "c:1"
      && again.shown == "Send it to Sam",
    "what the Mac heard replaces all of the call's utterance, under its own id")
  let silent = again.quiet(at: 11)
  again.heard("please", final: true, at: 11.2)
  check(
    catching == 5.5 && silent == 6 && abs(again.quiet(at: 11.1)! - 1) < 0.001,
    "words heard again are as old as their audio, whoever speaks meanwhile")

  func stands(_ end: (inout RealtimeVoiceEndpointer) -> RealtimeVoiceEndpointer.Action?) -> Bool {
    var endpointer = RealtimeVoiceEndpointer(nextId: { "new" })
    endpointer.hearsAgain(from: 1)
    endpointer.resume("c:1", shown: "don't delete it", at: 10)
    endpointer.heard("…", final: true, at: 10.2)
    guard case .send(let last)? = end(&endpointer) else { return false }
    return last.id == "c:1" && last.final && last.text == "don't delete it" && last.voiceEnd == 1
      && endpointer.currentId() == "new"
  }
  check(
    stands { $0.heardAgain(at: 11) }, "the call's words are final when nothing is heard in them")
  check(
    stands {
      $0.heard("Delete", final: false, at: 10.3)
      return $0.flush(at: 11)
    }, "or when the microphone closes before all of it was heard again")

  var missed = RealtimeVoiceEndpointer(nextId: { "new" })
  missed.hearsAgain(from: 1)
  missed.resume("c:1", shown: "archive that", at: 10)
  missed.level(0.4, at: 11)
  missed.heard("What time", final: false, at: 11.5)
  missed.accountChanged()
  var kept: RealtimeVoiceEndpointer.Utterance?, after: RealtimeVoiceEndpointer.Utterance?
  if case .send(let one)? = missed.heardAgain(at: 13, newFrom: 10.8) { kept = one }
  let quiet = missed.quiet(at: 13)
  if case .send(let one)? = missed.flush(at: 13) { after = one }
  check(
    kept?.id == "c:1" && kept?.final == true && kept?.text == "archive that" && kept?.voiceEnd == 1
      && after?.id == "new" && after?.text == "What time" && quiet == 2,
    "words from after what the call left are the next request, and the call's stand")
  check(after?.voiceStart == 10.8 && after?.voiceEnd == 11, "those words are as old as they are")
  check(after?.otherAccount == true, "and another account's if they were said before it changed")

  /// The first words end 0.8 s past what the call left, which was up to 4.
  func areNew(from start: TimeInterval) -> Bool {
    var endpointer = RealtimeVoiceEndpointer(nextId: { "new" }), catchUp = TandemCatchUp()
    _ = catchUp.begin(
      from: 1, again: .init(id: "c:1", text: "archive that", settled: 2, final: false), listening: true, in: &endpointer, at: 10)
    endpointer.heard("What", final: false, at: 11)
    catchUp.result(from: start, through: 4.8, final: false, isSpeech: true, given: (5, 4))
    guard case .send(let one)? = catchUp.end(given: (5, 4), in: &endpointer, at: 11) else { return false }
    return one.id == "c:1" && one.text == "archive that" && endpointer.shown == "What"
  }
  check(
    areNew(from: 4) && !areNew(from: 3.9),
    "words that start right after what the call left don't replace what it had shown")

  func isDone(
    given: TimeInterval, heard: TimeInterval, final: TimeInterval, quiet: TimeInterval, isOpen: Bool
  ) -> Bool {
    var catchUp = TandemCatchUp()
    catchUp.result(from: 0, through: final, final: true, isSpeech: true, given: (given, 4))
    catchUp.result(from: 0, through: heard, final: false, isSpeech: true, given: (given, 4))
    return catchUp.isDone(given: (given, 4), quiet: quiet, isOpen: isOpen)
  }
  check(
    !isDone(given: 5, heard: 4, final: 2, quiet: 1.5, isOpen: false)
      && !isDone(given: 5, heard: 4, final: 4, quiet: 1.5, isOpen: true)
      && isDone(given: 5, heard: 4, final: 4, quiet: 1.5, isOpen: false),
    "the Mac has caught up once no word can still change in all that was said")
  check(
    !isDone(given: 6, heard: 4.9, final: 2, quiet: 0, isOpen: true)
      && isDone(given: 6, heard: 5, final: 2, quiet: 0, isOpen: true),
    "or, while they talk on, once words come from well after what the call left")
  check(
    !isDone(given: 6.9, heard: 0, final: 0, quiet: 5, isOpen: false)
      && isDone(given: 7, heard: 0, final: 0, quiet: 5, isOpen: false),
    "or when the recognizer had time enough and says nothing")

  let signal = StopSignal()
  var called: [String] = []
  let lines = RequestLines(stopping: signal) { called.append($0["callId"] as? String ?? "") }
  lines.add(#"{"op":"act","id":1}"#)
  lines.add(#"{"op":"tandem-call","callId":"c","stay":true}"#)
  check(called == ["c"] && lines.next()?.text == #"{"op":"act","id":1}"#, "a line for the call does not wait behind a batch")
}

/// Drops 1,000 random conversations at a random moment, for each way a call can time its words.
func checkTandemDrops() {
  struct Seeded: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
      state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      return state ^ (state >> 29)
    }
  }
  enum Times: CaseIterable { case exact, measured, withoutGaps, none }
  // How often and by how much the cluster's times were off when it was measured, in ms.
  typealias Off = (part: Double, half: Int, most: Int, all: Int)
  let starts: (early: Off, late: Off) = ((0.51, 50, 150, 190), (0.2, 80, 400, 1_600))
  let ends: (early: Off, late: Off) = ((0.61, 110, 210, 510), (0.35, 60, 390, 430))
  // Quiet speech is heard as well, but never passes the level that tells a voice.
  for (times, isQuiet) in Times.allCases.flatMap({ times in [(times, false), (times, true)] }) {
    var clipped = 0
    for run in 0..<1_000 {
      var random = Seeded(state: UInt64(run) &* 0x9E37_79B9_7F4A_7C15)
      func pick<T>(_ values: T...) -> T { values.randomElement(using: &random)! }
      // In 100 ms pieces. The call writes the third word as "w3", and the Mac as "W3".
      var said: [(from: Int, to: Int)] = []
      for _ in 0..<8 {
        let from = (said.last?.to ?? pick(0, 1, 5)) + pick(0, 0, 0, 1, 2, 4, 7, 12, 20)
        said.append((from, from + pick(2, 3, 5, 8)))
      }
      let length = said.last!.to + 20
      let dropAt = Int.random(in: 1..<length, using: &random)
      let phase = pick(0, 1, 2)
      let tells = pick("early", "next", "late")
      let missesEvery = pick(99, 4, 1)
      func isMissed(_ word: Int) -> Bool { (word + run) % missesEvery == 0 }

      var words = TandemCallWords(callId: "c")
      var clock: TimeInterval = 0
      let audio = TandemCallAudio(now: { clock })
      audio.toCall(fresh: true) { _ in }
      var texts: [(id: String, text: String)] = []
      func say(_ utterances: [TandemCallWords.Utterance]) {
        for one in utterances where one.final && !one.text.isEmpty { texts.append((one.id, one.text)) }
      }

      // The call reads it again every 300 ms, and what two more reads leave alone is settled.
      var settled = 0, told = 0, readUntil = 0
      var reads = [0, 0]
      func callHears(_ pieces: Int) {
        told = said.filter { word in
          let at = ["early": min(word.to, word.from + 2), "next": word.to][tells] ?? word.to + 3
          return at <= pieces
        }.count
        readUntil = pieces
        let keep = settled
        settled = max(settled, min(told, reads[reads.count - 1], reads[reads.count - 2]))
        // It can also finish at once, in the middle of a word or with the next one begun.
        if Double.random(in: 0..<1, using: &random) < 0.15 { settled = told }
        reads.append(told)
        let added = Array(keep..<max(keep, told))
        func off(_ edge: (early: Off, late: Off)) -> Int {
          guard times == .measured else { return 0 }
          let which = Double.random(in: 0..<1, using: &random)
          guard which < edge.early.part + edge.late.part else { return 0 }
          let (_, half, most, all) = which < edge.early.part ? edge.early : edge.late
          let at = Double.random(in: 0..<1, using: &random)
          let range = at < 0.5 ? 0...half : at < 0.95 ? half...most : most...all
          return Int.random(in: range, using: &random) * (which < edge.early.part ? -1 : 1)
        }
        let starts = added.map { word in
          let from = times == .withoutGaps ? (word == 0 ? 0 : said[word - 1].to) : said[word].from
          return max(0, from * 100 + off(starts))
        }
        // It takes a word to last 240 ms from its last piece on, or until the next one.
        let ends = added.enumerated().map { at, word in
          times == .measured
            ? min(
              max(said[word].to * 100 + off(ends), starts[at] + 240),
              at + 1 < starts.count ? starts[at + 1] : .max)
            : min(said[word].to, pieces) * 100
        }
        say(
          words.take(
            keep: keep, settled: added.prefix(settled - keep).map { "w\($0)" },
            tail: added.dropFirst(settled - keep).map { "w\($0)" }, audioMs: pieces * 100,
            starts: times == .none ? [] : starts.map(Double.init),
            ends: times == .none ? [] : ends.map(Double.init)))
        audio.settled(throughMs: words.finishedMs)
      }

      // Its words come half a second late, and of a word that was cut it hears a part.
      var endpointer = RealtimeVoiceEndpointer(nextId: { "mac" })
      // In a pause they are final by themselves, a second in.
      var catchUp = TandemCatchUp(), isFinal = false
      var fed = Data(), counted = 0, replayEnd: Int?, left = 0..<0
      var heardMs = Array(repeating: 0, count: said.count + 1)
      func seconds(_ bytes: Int) -> TimeInterval {
        Double(bytes) / Double(1_000 * TandemCallAudio.bytesPerMs)
      }
      func given() -> TandemCatchUp.Given { (seconds(fed.count), replayEnd.map(seconds)) }
      func result(through end: Int, final isFinal: Bool) {
        for at in stride(from: counted, to: end, by: 10 * TandemCallAudio.bytesPerMs) {
          heardMs[Int(fed[at])] += 10
        }
        counted = max(counted, end)
        var heard: [String] = []
        for (word, one) in said.enumerated() {
          let ms = heardMs[word + 1]
          if ms <= 80 { continue }
          if ms >= (one.to - one.from) * 100 - 80 {
            if !isMissed(word) { heard.append("W\(word)") }
          } else if isFinal || Int(fed[end - 1]) != word + 1 {
            heard.append("part\(word)")
          }
        }
        endpointer.heard(heard.joined(separator: " "), final: isFinal, at: clock)
        catchUp.result(
          from: 0, through: seconds(end), final: isFinal, isSpeech: !heard.isEmpty, given: given())
        if isFinal { heardMs = heardMs.map { _ in 0 } }
      }
      func perform(_ action: RealtimeVoiceEndpointer.Action?) {
        if case .send(let one)? = action, one.final { texts.append((one.id, one.text)) }
      }

      var lastLoud: TimeInterval = isQuiet ? -10 : 0
      var lastSaid: TimeInterval = 0
      for at in 0..<length {
        clock = Double(at + 1) / 10
        let word = said.firstIndex { $0.from <= at && at < $0.to }
        if word != nil {
          lastSaid = clock
          isFinal = false
          if !isQuiet {
            lastLoud = clock
            endpointer.level(0.4, at: clock)
          }
        }
        let piece = Data(repeating: UInt8((word ?? -1) + 1), count: 100 * TandemCallAudio.bytesPerMs)
        if case .local(let replay) = audio.hears(piece) {
          fed += replay
          if !replay.isEmpty { replayEnd = fed.count }
          fed += piece
          let late = fed.count - 500 * TandemCallAudio.bytesPerMs
          if late > counted { result(through: late, final: false) }
          if !isFinal, clock - lastSaid >= 1 {
            isFinal = true
            result(through: fed.count, final: true)
          }
          if catchUp.isOn,
            catchUp.isDone(given: given(), quiet: clock - lastLoud, isOpen: endpointer.isOpen)
          {
            perform(catchUp.end(given: given(), in: &endpointer, at: clock))
          }
          if !catchUp.isOn, let action = endpointer.tick(at: clock) {
            if action == .finalize { result(through: fed.count, final: true) } else { perform(action) }
          }
        }
        if at < dropAt, at % 3 == phase { callHears(at + 1) }
        if at == dropAt {
          let (stands, again) = words.leave(audio, listening: true)
          if let stands { say([stands]) }
          perform(
            catchUp.begin(
              from: audio.takeReplayStart(), again: again, listening: true, in: &endpointer, at: clock))
          if let one = again {
            left = told - one.text.split(separator: " ").count..<told
          }
        }
      }
      // The key is let go.
      result(through: fed.count, final: true)
      if catchUp.isOn { perform(catchUp.end(given: given(), in: &endpointer, at: clock)) }
      perform(endpointer.flush(at: clock))

      let all = texts.flatMap { $0.text.split(separator: " ").map(String.init) }
      let whole = all.filter { !$0.hasPrefix("part") }.compactMap { Int($0.dropFirst()) }
      let isMixed = texts.contains { one in
        one.text.contains("w") && one.text.contains { $0 == "W" || $0 == "p" }
      }
      // Without exact times the Mac goes on from what the call had heard, which can be inside the next word.
      func isCut(_ word: Int) -> Bool {
        (times == .none || times == .measured) && word >= told && said[word].from < readUntil
      }
      // A word the Mac missed counts as lost if the call had told it and the Mac heard nothing else in
      // what the call left. For words within a second after that, it can't be known.
      let isReplaced = said.indices.contains {
        $0 >= left.lowerBound && said[$0].to < dropAt + 10 && (!isMissed($0) || said[$0].to > dropAt)
      }
      func isForgiven(_ word: Int) -> Bool { isMissed(word) && (!left.contains(word) || isReplaced) }
      let isInexact = times == .measured
      // Without a level the pill ends an utterance by its late words alone, inside the next word as well.
      let checked = said.indices.prefix(isQuiet ? told : said.count)
      let isLost = !isInexact && checked.contains { !isForgiven($0) && !isCut($0) && !whole.contains($0) }
      // The rest of a word that was told while it was being said can't be known for that.
      let isClipped = !isInexact && checked.contains {
        !isCut($0) && all.contains("part\($0)") && !all.contains("w\($0)")
      }
      if isInexact {
        clipped += said.indices.filter { $0 < told && !isMissed($0) && !whole.contains($0) }.count
      }
      if isMixed || isLost || isClipped || whole != Array(Set(whole)).sorted() {
        return check(
          false,
          "a drop loses, repeats or mixes no word: \(times), quiet \(isQuiet), run \(run), told \(tells) until \(told), drop at \(dropAt) of \(said): \(texts)"
        )
      }
    }
    // Times that are off can show a gap where there is none.
    check(clipped <= 2, "wrong times cost next to no word the call told: \(clipped)")
  }
  check(true, "a drop at any moment loses, repeats or mixes no word the call told")
}
