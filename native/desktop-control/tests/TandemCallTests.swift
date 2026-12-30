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
  _ = words.take(keep: 0, settled: [], tail: ["ask", "Sam"], audioMs: 700)
  _ = words.take(keep: 0, settled: ["ask", "Sam"], tail: ["about", "the"], audioMs: 1_300)
  let rest = words.rest
  check(
    rest == .init(id: "c:1", stands: "ask Sam", pending: 2, fromMs: 700),
    "a drop in mid-sentence keeps the settled words and goes on after them")
  _ = words.take(keep: 2, settled: ["about", "the"], tail: [], audioMs: 1_300)
  check(
    words.rest == .init(id: nil, stands: "", pending: 0, fromMs: 1_300),
    "between two utterances nothing is left to finish")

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
    "after a drop the Mac hears everything the call had not settled, once and in order")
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
    talked.replayedFrom == clock - 1, "what the Mac hears again is known to be as old as it is")
  talked.toCall(fresh: true) { _ in }
  _ = talked.hears(pcm(100, 5))
  talked.forget()
  clock += 1
  _ = talked.hears(pcm(100, 6))
  talked.toLocal()
  check(
    talked.replayedFrom == clock && talked.takeReplay() == pcm(100, 6),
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

  var endpointer = RealtimeVoiceEndpointer(nextId: { "new" })
  endpointer.resume("c:1", after: "ask Sam", at: 10)
  endpointer.heard("about the invoice", final: false, at: 10.2)
  check(
    endpointer.currentId() == "c:1" && endpointer.shown == "ask Sam about the invoice"
      && endpointer.tick(at: 10.3) == nil,
    "the Mac goes on with the call's utterance under its own id")

  var again = RealtimeVoiceEndpointer(nextId: { "new" })
  again.level(0.4, at: 5)
  again.level(0.4, at: 6)
  again.hearsAgain(from: 1, until: 12)
  again.resume("c:1", after: "", at: 10)
  again.heard("send it to Sam", final: true, at: 10.1)
  let silent = again.quiet(at: 10.1)
  again.level(0.4, at: 10.5)
  let spokenOver = again.quiet(at: 10.5)
  check(
    silent == 5.1 && spokenOver == 5.5 && again.quiet(at: 12.5) == 2,
    "words heard again are as old as their audio, whoever speaks meanwhile")
  guard case .send(let last)? = again.flush(at: 11) else { return check(false, "they are sent") }
  check(last.voiceEnd == 5, "and so are those that are only sent as the microphone closes")

  let signal = StopSignal()
  var called: [String] = []
  let lines = RequestLines(stopping: signal) { called.append($0["callId"] as? String ?? "") }
  lines.add(#"{"op":"act","id":1}"#)
  lines.add(#"{"op":"tandem-call","callId":"c","stay":true}"#)
  check(called == ["c"] && lines.next()?.text == #"{"op":"act","id":1}"#, "a line for the call does not wait behind a batch")
}
