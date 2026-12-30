import AVFoundation
import Foundation

// Replays what the pill's microphone and speech engine reported, in time, through VoiceEndpointer.
// The volatile texts and finals are what a real session on 2026-12-21 sent to the agent; result
// times are rebuilt from the send times (each send came 2.2 s after the result it carried).

struct Result {
  let at: TimeInterval
  let text: String
  let final: Bool
}

struct Replay {
  /// Times the user was speaking; the level is loud inside them and silent outside.
  let speaking: [ClosedRange<TimeInterval>]
  let results: [Result]
  let until: TimeInterval
}

/// Runs a replay. A `.finalize` makes the next scheduled final arrive 0.2 s later, as the engine does.
func run(_ replay: Replay, careful: Bool) -> [VoiceEndpointer.Action] {
  var endpointer = VoiceEndpointer(careful: careful)
  var pending = replay.results.sorted { $0.at < $1.at }
  var sent: [VoiceEndpointer.Action] = []
  let step = 0.05
  var now = 0.0
  while now <= replay.until {
    while let next = pending.first, next.at <= now + 1e-9 {
      pending.removeFirst()
      endpointer.heard(next.text, final: next.final, at: now)
    }
    let loud = replay.speaking.contains { $0.contains(now) }
    endpointer.level(loud ? 0.4 : 0.01, at: now)
    switch endpointer.tick(at: now) {
    case .send(let text, let revises)?:
      sent.append(.send(text, revises: revises))
    case .finalize?:
      if let index = pending.firstIndex(where: { $0.final }) {
        let final = pending.remove(at: index)
        pending.insert(Result(at: now + 0.2, text: final.text, final: true), at: 0)
        pending.sort { $0.at < $1.at }
      }
    case nil:
      break
    }
    now += step
  }
  return sent
}

var failures = 0
func expect(_ actual: [VoiceEndpointer.Action], _ expected: [VoiceEndpointer.Action], _ name: String) {
  if actual == expected {
    print("ok - \(name)")
  } else {
    failures += 1
    print("FAIL - \(name)\n  expected: \(expected)\n  actual:   \(actual)")
  }
}

// "Um Whenever…": results arrived about every 3.8 s while the user kept talking.
let whenever = [
  "Um Whenever",
  "Um Whenever like type type in that prompt right they're on the right saying",
  "Um Whenever like type type in that prompt right they're on the right saying whenever tand",
  "Um Whenever like type type in that prompt right they're on the right saying whenever tandem sends a command or sends a message to an existing",
  "Um Whenever like type type in that prompt right they're on the right saying whenever tandem sends a command or sends a message to an existing thread, it needs to effectively",
  "Um Whenever like type type in that prompt right they're on the right saying whenever tandem sends a command or sends a message to an existing thread, it needs to effectively like be taken",
  "Um Whenever like type type in that prompt right they're on the right saying whenever tandem sends a command or sends a message to an existing thread, it needs to effectively like be taken as the users",
  "Um Whenever like type type in that prompt right they're on the right saying whenever tandem sends a command or sends a message to an existing thread, it needs to effectively like be taken as the users's actual message like the agent that's in the thread",
]
let wheneverFinal =
  "Um, whenever, like, type, type in that prompt right, they're on the right, saying whenever tandem, uh, sends a command or sends a message to an existing thread, it needs to effectively, like, be taken as the user's actual message, like the agent that's in the thread,"
let wheneverTail = "needs to take that as the human, essentially,"
let wheneverTailFinal =
  "needs to take that as the human, essentially, like we need some sort of instructions built into T3 for that."
let wheneverReplay = Replay(
  speaking: [0...33.0],
  results: whenever.enumerated().map { Result(at: Double($0.offset) * 3.8, text: $0.element, final: false) }
    + [
      Result(at: 30.4, text: wheneverFinal, final: true),
      Result(at: 30.4, text: wheneverTail, final: false),
      Result(at: 34.0, text: wheneverTailFinal, final: true),
    ],
  until: 45)

expect(
  run(wheneverReplay, careful: false),
  whenever.map { .send($0, revises: false) } + [
    .send("\(wheneverFinal) \(wheneverTail)", revises: false),
    .send(wheneverTailFinal, revises: false),
  ],
  "today's rule reproduces the ten fragments sent for one sentence")
expect(
  run(wheneverReplay, careful: true),
  [.send("\(wheneverFinal) \(wheneverTailFinal)", revises: false)],
  "careful endpointing sends that sentence once")

// "Go…": a short hesitation after "Go" while the engine was slow to report.
let goReplay = Replay(
  speaking: [0...0.4, 1.0...4.5],
  results: [
    Result(at: 0, text: "Go", final: false),
    Result(at: 3.7, text: "Go to the hub rollout.", final: true),
    Result(at: 3.78, text: " thread", final: false),
    Result(at: 7.4, text: "Thread.", final: true),
  ],
  until: 12)
expect(
  run(goReplay, careful: false),
  [
    .send("Go to the hub rollout.  thread", revises: false),
    .send("Thread.", revises: false),
  ],
  "a bare \"Go\" is held until more arrives, even without careful endpointing")
expect(
  run(goReplay, careful: true),
  [.send("Go to the hub rollout. Thread.", revises: false)],
  "careful endpointing waits through the hesitation and asks the engine to finish")

// "Open the local…": a real two-second pause mid-request, so the first part goes out on its own.
let localReplay = Replay(
  speaking: [0...1.2, 4.0...6.5],
  results: [
    Result(at: 1.6, text: "Open the local", final: true),
    Result(at: 4.5, text: "model on Mac", final: false),
    Result(at: 7.0, text: "model on Mac mini's link.", final: true),
  ],
  until: 12)
expect(
  run(localReplay, careful: true),
  [
    .send("Open the local", revises: false),
    .send("Open the local model on Mac mini's link.", revises: true),
  ],
  "a request cut off by a pause is resent whole, marked as revising the fragment")

// A request that trails off waits longer before it goes.
let trailing = Replay(
  speaking: [0...1.0],
  results: [Result(at: 1.2, text: "Open my calendar and", final: true)],
  until: 3.9)
expect(run(trailing, careful: true), [], "a trailing \"and\" holds the request past 2.9 s of quiet")
expect(
  run(Replay(speaking: trailing.speaking, results: trailing.results, until: 4.1), careful: true),
  [.send("Open my calendar and", revises: false)],
  "and sends it after 3 s")

// The engine's period wins over a function word ("for that."), but not over a filler ("um.").
let endsThat = Replay(
  speaking: [0...1.0], results: [Result(at: 1.2, text: "We need instructions for that.", final: true)], until: 2.6)
expect(
  run(endsThat, careful: true), [.send("We need instructions for that.", revises: false)],
  "a sentence that ends in a period goes after 1.5 s, whatever its last word")
let endsUm = Replay(
  speaking: [0...1.0], results: [Result(at: 1.2, text: "Open my calendar and um.", final: true)], until: 3.9)
expect(run(endsUm, careful: true), [], "a filler before the period still holds the request")

// What Apple's engine did with fast results on `say` audio: it puts a period on the words before
// a pause about a second in, so a period alone can't be trusted to mean the request is over.
let shortPause = Replay(
  speaking: [0...1.2, 3.4...5.5],
  results: [
    Result(at: 2.0, text: "Open the local.", final: false),
    Result(at: 2.06, text: "Open the local.", final: true),
    Result(at: 4.4, text: " Model on the Mac", final: false),
    Result(at: 6.1, text: " Model on the Mac mini link in the browser.", final: true),
  ],
  until: 10)
expect(
  run(shortPause, careful: true),
  [.send("Open the local. Model on the Mac mini link in the browser.", revises: false)],
  "a 2.2 s pause after a period the engine added does not end the request")
let longPause = Replay(
  speaking: [0...1.2, 4.7...6.8],
  results: [
    Result(at: 2.0, text: "Open the local.", final: false),
    Result(at: 2.09, text: "Open the local.", final: true),
    Result(at: 5.7, text: " Model on the Mac", final: false),
    Result(at: 8.18, text: " Model on the Mac mini link in the browser.", final: true),
  ],
  until: 12)
expect(
  run(longPause, careful: true),
  [
    .send("Open the local.", revises: false),
    .send("Open the local. Model on the Mac mini link in the browser.", revises: true),
  ],
  "speech that starts again right after a send revises it, period or not")

// A request that starts well after a finished one is its own request.
let twoRequests = Replay(
  speaking: [0...1.0, 6.0...7.0],
  results: [
    Result(at: 1.2, text: "Switch back to TruHub.", final: true),
    Result(at: 7.2, text: "Open the rollout thread.", final: true),
  ],
  until: 11)
expect(
  run(twoRequests, careful: true),
  [.send("Switch back to TruHub.", revises: false), .send("Open the rollout thread.", revises: false)],
  "a finished request is not revised by a later one")

// Return or the send button while listening sends what is shown, volatile words included.
var forced = VoiceEndpointer(careful: true)
forced.heard("Open the", final: true, at: 0)
forced.heard("rollout", final: false, at: 0.5)
expect(
  [forced.flush(at: 0.6)].compactMap { $0 }, [.send("Open the rollout", revises: false)],
  "flushing sends everything heard right away")

// Sending volatile words early makes the engine finish that segment; its final must not go out again.
let forcedReplay = Replay(
  speaking: [0...0.6, 2.0...3.0],
  results: [
    Result(at: 0.2, text: "Open the", final: true),
    Result(at: 0.5, text: "rollout", final: false),
    Result(at: 1.5, text: "rollout.", final: true),
    Result(at: 2.5, text: "Then close it.", final: true),
  ],
  until: 6)
func runForced(_ replay: Replay, flushAt: TimeInterval) -> [VoiceEndpointer.Action] {
  var endpointer = VoiceEndpointer(careful: true)
  var pending = replay.results
  var sent: [VoiceEndpointer.Action] = []
  var now = 0.0
  var flushed = false
  while now <= replay.until {
    while let next = pending.first, next.at <= now + 1e-9 {
      pending.removeFirst()
      endpointer.heard(next.text, final: next.final, at: now)
    }
    endpointer.level(replay.speaking.contains { $0.contains(now) } ? 0.4 : 0.01, at: now)
    if !flushed, now >= flushAt, let action = endpointer.flush(at: now) {
      flushed = true
      sent.append(action)
    } else if case .send(let text, let revises)? = endpointer.tick(at: now) {
      sent.append(.send(text, revises: revises))
    }
    now += 0.05
  }
  return sent
}
expect(
  runForced(forcedReplay, flushAt: 0.6),
  [.send("Open the rollout", revises: false), .send("Then close it.", revises: false)],
  "a final for words already sent is not sent again")

// A pill request stops the batch it lands in, and the next one if its agent had not read it yet.
func expectStop(_ signal: StopSignal, _ expected: String?, _ name: String) {
  if signal.current == expected {
    print("ok - \(name)")
  } else {
    failures += 1
    print("FAIL - \(name)\n  expected: \(expected ?? "nil")\n  actual:   \(signal.current ?? "nil")")
  }
}
let signal = StopSignal()
signal.begin(generation: 0)
expectStop(signal, nil, "a batch runs when the pill has asked nothing")
let first = signal.request()
expectStop(signal, "steer", "a request stops the running batch")
signal.begin(generation: first)
let second = signal.request()
signal.begin(generation: first)
expectStop(signal, "steer", "a batch chosen before the newest request stops at once")
signal.begin(generation: second)
expectStop(signal, nil, "a batch chosen after reading the newest request runs")

// RequestLines: a cancel reaches a running batch, and stops nothing sent after it.
let lineSignal = StopSignal()
let lines = RequestLines(stopping: lineSignal)
lines.add(#"{"id":1,"op":"act"}"#)
lines.add(#"{"id":2,"op":"type","text":"cancel-act"}"#)
let begun = lines.next()!
lineSignal.begin(generation: 0, line: begun.number)
expectStop(lineSignal, nil, "a request that mentions cancel-act stops nothing")
lines.add(#"{"op":"cancel-act"}"#)
expectStop(lineSignal, "cancelled", "a cancel stops the batch that runs")
let queued = lines.next()!
lineSignal.begin(generation: 0, line: queued.number)
expectStop(lineSignal, "cancelled", "a cancel stops a batch read before it that had not begun")
lines.add(#"{"id":3,"op":"act"}"#)
let later = lines.next()!
lineSignal.begin(generation: 0, line: later.number)
expectStop(lineSignal, nil, "a batch sent after the cancel runs")
lines.close()
if begun.text.contains("act"), queued.text.contains("type"), later.text.contains(":3"), lines.next() == nil {
  print("ok - requests come in order and the end comes last")
} else {
  failures += 1
  print("FAIL - requests come in order and the end comes last")
}

// Timing log: voiceEnd follows the microphone's last loud sound, not a late transcript arrival.
var timed = VoiceEndpointer(careful: false)
timed.level(0.4, at: 10.0)
timed.level(0.4, at: 11.2)
timed.heard("open my email", final: false, at: 13.0)
_ = timed.tick(at: 16.0)
if let voice = timed.sentVoice, abs(voice.start - 10.0) < 1e-6, abs(voice.end - 11.2) < 1e-6 {
  print("ok - sentVoice ends at lastLoud, ignoring late volatile results")
} else {
  failures += 1
  print("FAIL - sentVoice ends at lastLoud\n  actual: \(String(describing: timed.sentVoice))")
}

// A direct-final result with no mic level above threshold still records sentVoice.
var quietFinal = VoiceEndpointer(careful: false)
quietFinal.heard("open mail.", final: true, at: 20.0)
_ = quietFinal.tick(at: 21.5)
if let voice = quietFinal.sentVoice, abs(voice.start - 20.0) < 1e-6, abs(voice.end - 20.0) < 1e-6 {
  print("ok - sentVoice records direct-final speech without loud mic levels")
} else {
  failures += 1
  print("FAIL - sentVoice records direct-final speech\n  actual: \(String(describing: quietFinal.sentVoice))")
}

failures += cursorStyleTests()

// StopSignal: additive continuation does not abort the running batch.
let contSignal = StopSignal()
let baseGen = contSignal.request()
contSignal.begin(generation: baseGen)
let contGen = contSignal.request(interrupt: false)
expectStop(contSignal, nil, "additive continuation keeps the running batch going")
if contGen == baseGen {
  print("ok - additive continuation preserves the generation number")
} else {
  failures += 1
  print("FAIL - additive continuation generation\n  expected: \(baseGen)\n  actual:   \(contGen)")
}

// Real-time endpointer: 2-word openers do not emit a draft; 4-word settled clauses do;
// trailing "and" outranks a period; finalize timeout promotes text instead of stalling;
// continuations set continuation=true while contradictions set continuation=false.
var rtId = 0
var rt = RealtimeVoiceEndpointer(nextId: {
  rtId += 1
  return "u-\(rtId)"
})
rt.level(0.4, at: 0.0)
rt.heard("Open my", final: false, at: 0.1)
rt.level(0.4, at: 0.5)
if rt.tick(at: 0.7) == nil {
  print("ok - real-time endpointer does not emit a draft on a 2-word opener")
} else {
  failures += 1
  print("FAIL - 2-word opener emitted a draft")
}

rt.heard("Open the helpdesk chat", final: false, at: 0.8)
rt.level(0.4, at: 1.3)
if case .send(let d1)? = rt.tick(at: 1.35), !d1.final, d1.rev == 1, !d1.continuation,
  d1.text == "Open the helpdesk chat"
{
  print("ok - real-time endpointer emits draft 1 once a 4-word clause settles")
} else {
  failures += 1
  print("FAIL - draft 1 did not emit as expected")
}

// Trailing "and" holds past 0.6s even with a period, then finalize timeout promotes final.
rt.heard("Open the helpdesk chat and.", final: false, at: 1.5)
if rt.tick(at: 2.3) == nil {
  print("ok - trailing conjunction outranks a period in real-time mode")
} else {
  failures += 1
  print("FAIL - trailing conjunction ended too early")
}

rt.heard("Open the helpdesk chat and send hello to Bob.", final: false, at: 2.4)
rt.level(0.4, at: 2.4)
if rt.tick(at: 3.1) == .finalize {
  print("ok - real-time endpointer requests finalize after sentence pause")
} else {
  failures += 1
  print("FAIL - real-time endpointer did not request finalize")
}
if case .send(let fin)? = rt.tick(at: 3.55), fin.final, fin.rev == 2, fin.continuation,
  fin.text == "Open the helpdesk chat and send hello to Bob.",
  let end = fin.voiceEnd, abs(end - 2.4) < 1e-6
{
  print("ok - finalize timeout promotes settled text to final with continuation=true and lastLoud voiceEnd")
} else {
  failures += 1
  print("FAIL - finalize timeout did not promote final as expected")
}

// A contradictory final (prefix changed) marks continuation=false so the server/helper stops the old batch.
rt.level(0.4, at: 10.0)
rt.heard("Open Slack right now", final: false, at: 10.1)
rt.level(0.4, at: 10.6)
_ = rt.tick(at: 10.65)
rt.heard("Actually open Mail.", final: true, at: 10.8)
if case .send(let corrected)? = rt.tick(at: 11.5), corrected.final, !corrected.continuation {
  print("ok - contradictory final marks continuation=false")
} else {
  failures += 1
  print("FAIL - contradictory final did not clear continuation")
}

func check(_ passed: Bool, _ name: String) {
  if passed {
    print("ok - \(name)")
  } else {
    failures += 1
    print("FAIL - \(name)")
  }
}

// Only a stop or a revision ends the running batch; a follow-up waits its turn.
check(!VoiceIntent.interrupts("then reply to Bryant about lunch", revises: false), "a follow-up does not interrupt")
check(!VoiceIntent.interrupts("open the waiting room thread", revises: false), "\"waiting\" is not \"wait\"")
for words in ["Stop.", "cancel that", "Wait", "hold on", "Never mind", "abort", "don’t send it", "do not send it"] {
  check(VoiceIntent.interrupts(words, revises: false), "\"\(words)\" interrupts")
}
check(VoiceIntent.interrupts("Open the local model", revises: true), "a revision interrupts")

let followSignal = StopSignal()
let running = followSignal.request()
followSignal.begin(generation: running)
_ = followSignal.request(interrupt: VoiceIntent.interrupts("and then archive it", revises: false))
expectStop(followSignal, nil, "unrelated speech leaves the running batch alone")
_ = followSignal.request(interrupt: VoiceIntent.interrupts("stop", revises: false))
expectStop(followSignal, "steer", "\"stop\" ends the running batch")

/// Says `steps` to a real-time endpointer and returns what it sent.
func realtime(_ steps: [(at: TimeInterval, text: String, final: Bool)], until: TimeInterval)
  -> [RealtimeVoiceEndpointer.Utterance]
{
  var endpointer = RealtimeVoiceEndpointer(nextId: { "u" })
  var pending = steps
  var sent: [RealtimeVoiceEndpointer.Utterance] = []
  var now = 0.0
  while now <= until {
    while let next = pending.first, next.at <= now + 1e-9 {
      pending.removeFirst()
      endpointer.heard(next.text, final: next.final, at: now)
    }
    if case .send(let utterance)? = endpointer.tick(at: now) { sent.append(utterance) }
    now += 0.05
  }
  return sent
}

for opener in ["um", "hey tandem", "can you", "open", "so I want", "so I want to"] {
  check(realtime([(0, opener, true)], until: 5).isEmpty, "\"\(opener)\" alone is held")
}
for noise in [".", "..", "...", "…"] {
  check(realtime([(0, noise, true)], until: 5).isEmpty, "\"\(noise)\" never emits")
  var legacy = VoiceEndpointer(careful: false)
  legacy.heard(noise, final: true, at: 0)
  check(legacy.tick(at: 5) == nil && legacy.flush(at: 6) == nil, "\"\(noise)\" is never a request")
}
check(realtime([(0, "hey tandem can you", false)], until: 0.7).isEmpty, "four opener words are not a draft")
check(realtime([(0, "open Slack and,", false)], until: 0.7).isEmpty, "a three-word clause is not a draft yet")
let held = realtime([(0, "can you", true), (3, "open the rollout thread", true)], until: 8)
check(held.map(\.text) == ["can you open the rollout thread"], "a held opener goes out with what follows")
check(held.first?.interrupt == false, "a new utterance does not interrupt")
let stop = realtime([(0, "stop", false)], until: 0.7)
check(stop.map(\.text) == ["stop"] && stop.first?.interrupt == true, "\"stop\" goes at once and interrupts")
let stopThenMore = realtime([(0, "stop", false), (0.5, "stop that right now", false)], until: 2.5)
check(stopThenMore.map(\.interrupt) == [true, false], "one spoken stop interrupts once")

var asked = VoiceEndpointer(careful: true)
asked.heard("open", final: true, at: 0)
check(asked.tick(at: 10) == nil, "careful endpointing holds a bare opener")
check(asked.flush(at: 11) == .send("open", revises: false), "Return sends a held opener")

// Punctuation on its own is a breath or a click to the speech engine, never a request.
for noise in ["", " ", ".", "..", "...", " . , ", ",", "?", "!", "…"] {
  check(!isMeaningfulUtterance(noise), "\"\(noise)\" is not an utterance")
}
for words in ["ok", "1", "open Slack"] {
  check(isMeaningfulUtterance(words), "\"\(words)\" is an utterance")
}
for noise in [".", ".."] {
  for careful in [false, true] {
    for final in [false, true] {
      let replay = Replay(speaking: [0...0.5], results: [Result(at: 0.6, text: noise, final: final)], until: 12)
      expect(
        run(replay, careful: careful), [],
        "\(careful ? "careful" : "quick") endpointer drops \(final ? "final" : "volatile") \"\(noise)\"")
    }
  }
  var realtime = RealtimeVoiceEndpointer()
  realtime.level(0.4, at: 0)
  realtime.heard(noise, final: false, at: 0.2)
  let early = realtime.tick(at: 2)
  realtime.heard(noise, final: true, at: 2.1)
  check(
    early == nil && realtime.tick(at: 5) == nil && realtime.flush(at: 6) == nil,
    "real-time endpointer drops \"\(noise)\"")
}

// Tandem window placement on an ultrawide left of and above the main display.
func checkRect(_ actual: CGRect, _ expected: CGRect, _ name: String) {
  if actual == expected {
    print("ok - \(name)")
  } else {
    failures += 1
    print("FAIL - \(name)\n  expected: \(expected)\n  actual:   \(actual)")
  }
}
let ultrawide = CGRect(x: -3440, y: -382, width: 3440, height: 1415)
checkRect(
  tileRect(.left, in: ultrawide), CGRect(x: -3440, y: -382, width: 1720, height: 1415),
  "tile_left on a negative-coordinate ultrawide")
checkRect(
  tileRect(.right, in: ultrawide), CGRect(x: -1720, y: -382, width: 1720, height: 1415),
  "tile_right meets tile_left")
checkRect(tileRect(.maximize, in: ultrawide), ultrawide, "maximize fills the visible area")
checkRect(
  tileRect(.right, in: CGRect(x: -1001, y: -20, width: 1001, height: 700)),
  CGRect(x: -501, y: -20, width: 501, height: 700), "tile_right takes the odd point")
// Cocoa frame of that ultrawide's visible area, with a 1117-point primary display.
checkRect(
  globalRect(fromCocoa: CGRect(x: -3440, y: 84, width: 3440, height: 1415), primaryHeight: 1117),
  ultrawide, "a Cocoa visible frame converts to global points")
checkRect(
  movedRect(
    CGRect(x: 0, y: 25, width: 864, height: 1092), from: CGRect(x: 0, y: 25, width: 1728, height: 1092),
    to: ultrawide),
  CGRect(x: -3440, y: -382, width: 864, height: 1092), "a move keeps size and relative place")
let screensForTest = [CGRect(x: 0, y: 0, width: 1728, height: 1117), ultrawide]
if displayIndex(of: CGRect(x: -100, y: 0, width: 300, height: 300), in: screensForTest) == 0,
  displayIndex(of: CGRect(x: -250, y: 0, width: 300, height: 300), in: screensForTest) == 1,
  displayIndex(of: CGRect(x: 9000, y: 0, width: 10, height: 10), in: screensForTest) == 0
{
  print("ok - a window belongs to the display holding most of it")
} else {
  failures += 1
  print("FAIL - display choice")
}
// 2026-12-28: Slack was focused on one display, but the reply showed by the pill on another, where the
// pointer had stayed. With the pointer there, only the focused window tells them apart.
let slackWindow = CGPoint(x: -1700, y: 300)
let pointerByPill = CGPoint(x: 800, y: 33)
if workingDisplayIndex(focused: slackWindow, pointer: pointerByPill, in: screensForTest) == 1,
  workingDisplayIndex(focused: nil, pointer: slackWindow, in: screensForTest) == 1,
  workingDisplayIndex(
    focused: CGPoint(x: 9000, y: 0), pointer: pointerByPill, in: screensForTest) == 0,
  workingDisplayIndex(focused: nil, pointer: CGPoint(x: 9000, y: 0), in: screensForTest) == nil
{
  print("ok - replies go to the focused window's display, else the pointer's")
} else {
  failures += 1
  print("FAIL - working display")
}
if !reusesAnswerCard(id: 2, display: 1, lastAnswered: 2, working: 3),
  reusesAnswerCard(id: 2, display: 1, lastAnswered: 2, working: 1),
  reusesAnswerCard(id: 5, display: 1, lastAnswered: 2, working: 3)
{
  print("ok - an answered card on another display is left; a newly drawn one is filled")
} else {
  failures += 1
  print("FAIL - answer card reuse")
}

// The listening stream's tiles: layout, pixel sizes, and the 0...1000 answer back to global points.
do {
  func expectTiles(
    _ display: CGRect, _ expected: [(String, CGRect, CGSize)], _ name: String
  ) {
    let tiles = frameTiles(width: display.width, height: display.height)
    let scale = frameScale(tiles)
    let actual = tiles.map { ($0.id, $0.rect, framePixelRect($0.rect, scale: scale).size) }
    if actual.count == expected.count, zip(actual, expected).allSatisfy({ $0 == $1 }) {
      print("ok - \(name)")
    } else {
      failures += 1
      print("FAIL - \(name)\n  expected: \(expected)\n  actual:   \(actual)")
    }
  }

  let superUltrawide = CGRect(x: 1728, y: -200, width: 5120, height: 1440)
  let ultrawide = CGRect(x: -3440, y: -382, width: 3440, height: 1440)
  let portrait = CGRect(x: -1440, y: 0, width: 1440, height: 2560)
  let laptop = CGRect(x: 0, y: 0, width: 1728, height: 1117)
  expectTiles(
    superUltrawide,
    [
      ("left", CGRect(x: 0, y: 0, width: 2680, height: 1440), CGSize(width: 1568, height: 843)),
      ("right", CGRect(x: 2440, y: 0, width: 2680, height: 1440), CGSize(width: 1568, height: 843)),
    ], "a display shrunk past 2.5x splits left and right")
  expectTiles(
    ultrawide,
    [("full", CGRect(x: 0, y: 0, width: 3440, height: 1440), CGSize(width: 1568, height: 656))],
    "a 3440-wide display is one tile, so a click's first look can use it")
  expectTiles(
    portrait,
    [("full", CGRect(x: 0, y: 0, width: 1440, height: 2560), CGSize(width: 882, height: 1568))],
    "a portrait display is one tile")
  expectTiles(
    laptop,
    [("full", CGRect(x: 0, y: 0, width: 1728, height: 1117), CGSize(width: 1568, height: 1014))],
    "a laptop display is one tile")

  for (display, x, y, expected, name) in [
    (superUltrawide, 500.0, 500.0, CGPoint(x: 5508, y: 520), "super-ultrawide right tile"),
    (portrait, 1000.0, 1000.0, CGPoint(x: 0, y: 2560), "portrait tile"),
    (laptop, 250.0, 500.0, CGPoint(x: 432, y: 558.5), "laptop tile"),
  ] {
    let tile = frameTiles(width: display.width, height: display.height).last!.rect
    let point = frameGlobalPoint(display: display, tile: tile, x: x, y: y)
    if point == expected {
      print("ok - \(name) maps to global points")
    } else {
      failures += 1
      print("FAIL - \(name) mapped to \(point), not \(expected)")
    }
  }

  // An unchanged tile keeps its hash; a changed pixel changes only its tile's.
  var pixels = [UInt32](repeating: 0, count: 64 * 16)
  let halves = [CGRect(x: 0, y: 0, width: 32, height: 16), CGRect(x: 32, y: 0, width: 32, height: 16)]
  func hashHalves() -> [UInt64] {
    pixels.withUnsafeBytes { bytes in
      halves.map { frameTileHash(base: bytes.baseAddress!, bytesPerRow: 64 * 4, rect: $0) }
    }
  }
  let still = hashHalves()
  let again = hashHalves()
  pixels[4 * 64 + 35] = 1
  let typed = hashHalves()
  if still == again, typed[0] == still[0], typed[1] != still[1] {
    print("ok - only the tile that changed gets a new hash")
  } else {
    failures += 1
    print("FAIL - tile hashes did not follow the change")
  }
}
if ListeningChange.from(listening: false, to: true, pillCanShow: false) == .refuse,
  ListeningChange.from(listening: false, to: true, pillCanShow: true) == .start,
  ListeningChange.from(listening: true, to: false, pillCanShow: false) == .stop,
  ListeningChange.from(listening: true, to: true, pillCanShow: false) == .none
{
  print("ok - an agent can mute any time, but starts the microphone only where the pill shows")
} else {
  failures += 1
  print("FAIL - listening changes")
}
do {
  let asleep = SessionPillState(listening: true, sleeping: true)
  let off = SessionPillState()
  let busy = SessionPillState(listening: true, working: true, status: "Checking Stripe")
  var gate = HearingGate()
  if asleep.mark == .moon, asleep.mic == .waiting, asleep.words == "Sleeping",
    off.mark == .fadedLogo, off.mic == .crossed, off.words == "Off",
    busy.mark == .stop, busy.mic == .open, busy.words == "Checking Stripe",
    gate.hears(0.3, at: 1), gate.hears(0.01, at: 1.4), !gate.hears(0.01, at: 2)
  {
    print("ok - the session pill crosses out the microphone only when off, and its ring holds between words")
  } else {
    failures += 1
    print("FAIL - session pill states")
  }
}
do {
  /// `backUp`, `backDown`: the listener is on again after it missed input, and where Control is then.
  enum Input { case down, up, key, scroll, shift, backUp, backDown }
  /// Plays input at the given seconds through the watcher, and ticks it at every tenth in between.
  func gestures(_ inputs: [(Double, Input)], until end: Double, on: Bool = true) -> [ControlKeyGesture.Action] {
    var seen: [ControlKeyGesture.Action] = []
    let watcher = ControlKeyWatcher(enabled: { on }, perform: { seen.append($0) })
    var left = inputs[...]
    for tenth in 0...Int(end * 10) {
      let now = Double(tenth) / 10
      watcher.tick(at: now)
      while let (at, input) = left.first, at <= now + 0.001 {
        left.removeFirst()
        switch input {
        case .down: watcher.saw(.flagsChanged, keyCode: 59, flags: .maskControl, at: at)
        case .up: watcher.saw(.flagsChanged, keyCode: 59, flags: [], at: at)
        case .shift: watcher.saw(.flagsChanged, keyCode: 56, flags: [.maskControl, .maskShift], at: at)
        case .key: watcher.saw(.keyDown, keyCode: 8, flags: .maskControl, at: at)
        case .scroll: watcher.saw(.scrollWheel, keyCode: 0, flags: .maskControl, at: at)
        case .backUp: watcher.isBack(controlIsDown: false)
        case .backDown: watcher.isBack(controlIsDown: true)
        }
      }
    }
    return seen
  }
  func check(_ name: String, _ passed: Bool) {
    if passed {
      print("ok - \(name)")
    } else {
      failures += 1
      print("FAIL - \(name)")
    }
  }
  let tap: [(Double, Input)] = [(0.1, .down), (0.2, .up)]
  check(
    "a tap, then Control held for a second, talks until it is let go",
    gestures(tap + [(0.4, .down), (3, .up)], until: 4) == [.pressed, .hold, .holdEnded])
  check(
    "a double press is not a hold, and one press, a slow second one or a long first one is neither",
    gestures(tap + [(0.4, .down), (0.5, .up)], until: 3) == [.pressed, .doublePress]
      && gestures(tap, until: 3) == [] && gestures([(0.1, .down), (3, .up)], until: 4) == []
      && gestures(tap + [(1, .down), (1.1, .up)], until: 3) == []
      && gestures(tap + [(0.4, .down), (1.2, .up)], until: 3) == [.pressed, .abandoned])
  check(
    "another key, a modifier or a scroll ends the gesture, before the second and after it",
    gestures(tap + [(0.4, .down), (0.6, .key), (3, .up)], until: 4) == [.pressed, .abandoned]
      && gestures(tap + [(0.4, .down), (2, .scroll), (3, .up)], until: 4) == [.pressed, .hold, .holdEnded]
      && gestures([(0.1, .down), (0.2, .shift), (0.3, .up), (0.4, .down), (0.5, .up)], until: 3) == []
      && gestures([(0.1, .down), (0.2, .key), (0.3, .up), (0.4, .down), (0.5, .up)], until: 3) == [])
  check(
    "Control let go while macOS had the listener off ends the talk, and the next tap and hold works",
    gestures(tap + [(0.4, .down), (3, .backUp), (4, .down), (4.1, .up), (4.3, .down), (6, .up)], until: 7)
      == [.pressed, .hold, .holdEnded, .pressed, .hold, .holdEnded]
      && gestures(tap + [(0.4, .down), (0.6, .backUp)], until: 3) == [.pressed, .abandoned])
  check(
    "Control still down when the listener is on again talks on",
    gestures(tap + [(0.4, .down), (3, .backDown), (4, .up)], until: 5) == [.pressed, .hold, .holdEnded])
  check(
    "with the live session off, Control does nothing",
    gestures(tap + [(0.4, .down), (3, .up)], until: 4, on: false) == []
      && gestures(tap + [(0.4, .down), (0.5, .up)], until: 3, on: false) == [])
}
do {
  let room = CGRect(x: 0, y: 25, width: 1000, height: 700)
  let card = CGSize(width: 200, height: 60)
  func check(_ name: String, _ passed: Bool) {
    if passed {
      print("ok - \(name)")
    } else {
      failures += 1
      print("FAIL - \(name)")
    }
  }

  // A pointer in the corner, over a word, while a wide field holds the caret.
  let field = CGRect(x: 40, y: 600, width: 920, height: 90)
  let work = WorkSpot(
    cursor: CGPoint(x: 960, y: 590), caret: CGRect(x: 700, y: 640, width: 1, height: 18), field: field,
    hovered: CGRect(x: 900, y: 580, width: 90, height: 18))
  let near = cardNearCursor(card, work: work, room: room, avoiding: [])
  check(
    "a card near the cursor leaves the field, the caret and what is pointed at in view",
    room.contains(near) && !near.intersects(field) && !near.intersects(work.hovered!) && !near.contains(work.cursor))

  let target = CGRect(x: 700, y: 300, width: 120, height: 30)
  let first = cardBeside(card, target: target, room: room, avoiding: [])
  let nudged = cardBeside(card, target: target.offsetBy(dx: 30, dy: 0), room: room, avoiding: [], keeping: first.side)
  let second = cardBeside(card, target: target, room: room, avoiding: [first.rect])
  check(
    "a card keeps its side while its target moves, and two about one target don't overlap",
    first.side == nudged.side && !nudged.rect.intersects(target.offsetBy(dx: 30, dy: 0))
      && !second.rect.intersects(first.rect) && !second.rect.intersects(target))

  let view = CGRect(x: 100, y: 100, width: 600, height: 400)
  let above = CGRect(x: 200, y: -300, width: 120, height: 30)
  let edge = cardAtEdge(card, target: above, view: view, room: room)
  check(
    "a card whose target scrolled off the top waits at the top edge",
    isScrolledAway(above, from: view) && view.contains(edge) && edge.minY < 120)
  // What Chromium reports for a control above a list that starts under a 60-point header.
  let cut = CGRect(x: 200, y: 160, width: 80, height: 1)
  check(
    "a control Chromium cut to a line counts as scrolled away, and its card stays under the header",
    isScrolledAway(cut, from: view) && cardAtEdge(card, target: cut, view: view, room: room).minY > 160)

  func window(_ id: UInt32, _ bounds: CGRect, pid: pid_t = 9, layer: Int = 0) -> ListedWindow {
    ListedWindow(id: id, pid: pid, layer: layer, bounds: bounds, alpha: 1)
  }
  let mine = window(1, view)
  let spot = CGRect(x: 200, y: 200, width: 100, height: 30)
  check(
    "a target is covered by windows over most of it, not by the Dock or Tandem's own",
    isCovered(spot, of: 1, by: [window(2, view), mine], own: 5)
      && !isCovered(spot, of: 1, by: [window(2, CGRect(x: 200, y: 0, width: 50, height: 900)), mine], own: 5)
      && !isCovered(spot, of: 1, by: [window(2, view, layer: 20), window(3, view, pid: 5), mine], own: 5)
      && !isCovered(spot, of: 1, by: [mine, window(2, view)], own: 5))
}
do {
  // Everything plays into memory here: no speaker, no microphone.
  func silentEngine() -> AVAudioEngine {
    let engine = AVAudioEngine()
    let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
    try! engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4_096)
    return engine
  }
  func render(_ engine: AVAudioEngine, _ frames: Int) -> [Float] {
    voiceAudioQueue.sync {
      let out = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: 4_096)!
      guard try! engine.renderOffline(AVAudioFrameCount(frames), to: out) == .success else { return [] }
      return Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
    }
  }
  func piece(_ value: Int16, _ frames: Int) -> Data {
    [Int16](repeating: value, count: frames).withUnsafeBytes { Data($0) }
  }
  let own = silentEngine()
  let microphone = silentEngine()
  let player = ReplyPlayer(engine: own)
  player.play(piece(8_192, 1_000), rate: 24_000, first: true)
  player.play(piece(16_384, 1_000), rate: 24_000, first: false)
  let before = render(own, 400)
  voiceAudioQueue.sync {
    _ = microphone.mainMixerNode
    try! microphone.start()
    player.move(to: microphone)
  }
  let after = render(microphone, 2_000)
  // Measured against the first sample: mixing down to one channel lowers all of it.
  let level = after.first ?? 0
  let quiet = after.filter { abs($0 - level) < 0.01 }.count
  let loud = after.filter { abs($0 - 2 * level) < 0.01 }.count
  check(
    before.allSatisfy { abs($0 - 0.25) < 0.01 } && level > 0.1 && abs(quiet - 600) <= 2 && abs(loud - 1_000) <= 2,
    "a reply goes on where it was when the microphone opens, in the microphone's engine")

  player.play(piece(8_192, 1_000), rate: 24_000, first: true)
  player.talkedOver()
  player.play(piece(8_192, 1_000), rate: 24_000, first: false)
  let cut = render(microphone, 500)
  player.play(piece(8_192, 1_000), rate: 24_000, first: true)
  let next = render(microphone, 500)
  check(
    cut.allSatisfy { $0 == 0 } && next.contains { $0 > 0.1 },
    "talking over a reply drops the rest of it, and the next one plays")

  var overs: [String] = []
  /// What was over since it was last asked.
  func over() -> [String] {
    // Playing out, or Apple's voice being done, is told of through these two queues.
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    return voiceAudioQueue.sync {
      defer { overs = [] }
      return overs
    }
  }
  func numbered(_ engine: AVAudioEngine) -> ReplyPlayer {
    let player = ReplyPlayer(engine: engine, played: .dataRendered)
    player.turn.over = { id, cut in overs.append("\(id.map(String.init) ?? "none") \(cut?.rawValue ?? "played")") }
    return player
  }
  let speakers = silentEngine()
  let numberedPlayer = numbered(speakers)
  numberedPlayer.begin(1)
  numberedPlayer.play(piece(8_192, 1_000), rate: 24_000, first: true)
  _ = render(speakers, 2_000)
  let between = over()
  numberedPlayer.play(piece(8_192, 1_000), rate: 24_000, first: false)
  numberedPlayer.end(1, cut: false) {}
  let playing = over()
  _ = render(speakers, 2_000)
  check(
    between.isEmpty && playing.isEmpty && over() == ["1 played"],
    "a reply is over once all its pieces have played, not between two of them")

  numberedPlayer.begin(2)
  numberedPlayer.play(piece(8_192, 1_000), rate: 24_000, first: true)
  numberedPlayer.talkedOver()
  let talked = over()
  numberedPlayer.begin(3)
  numberedPlayer.play(piece(8_192, 1_000), rate: 24_000, first: true)
  numberedPlayer.stop(by: .stop)
  numberedPlayer.stop()
  let stopped = over()
  numberedPlayer.end(3, cut: false) {}
  check(
    talked == ["2 user"] && stopped == ["3 stop", "none user"] && over() == ["3 played"],
    "a reply that is cut off is over at once, by whoever did it first, and its late end is answered")

  numberedPlayer.begin(4)
  numberedPlayer.play(piece(8_192, 1_000), rate: 24_000, first: true)
  numberedPlayer.end(4, cut: false) {}
  voiceAudioQueue.sync { speakers.stop() }
  NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: speakers)
  check(
    over() == ["4 played"],
    "a reply whose sound device went away is over")

  numberedPlayer.talkedOver()
  numberedPlayer.stop()
  let betweenReplies = over()
  numberedPlayer.stop(by: .stop)
  numberedPlayer.stop(by: .next)
  check(
    betweenReplies == ["none user", "none user"] && over().isEmpty,
    "the user talking or pressing the key between two replies is told of, and Stop or the next one isn't")

  let turn = SpokenTurn()
  turn.over = { id, cut in overs.append("\(id.map(String.init) ?? "none") \(cut?.rawValue ?? "played")") }
  let said = AVSpeechUtterance(string: "One.")
  voiceAudioQueue.sync {
    turn.begin(5, speech: said)
    turn.end(5)
  }
  let speaking = over()
  turn.spoke(AVSpeechUtterance(string: "An older one."))
  let older = over()
  turn.spoke(said)
  check(
    speaking.isEmpty && older.isEmpty && over() == ["5 played"],
    "Apple's voice is over when it says so itself, for that reply")

  var talk = TalkOver()
  let click = talk.hears(0.5, for: 0.04) || talk.hears(0.02, for: 0.04) || talk.hears(0.5, for: 0.04)
  let speech = [0.3, 0.3, 0.3, 0.3].map { talk.hears($0, for: 0.04) }
  check(
    !click && speech == [false, true, false, false],
    "about 120 ms of loud talk counts as talking over a reply, once, and a click does not")
}
checkTandemCall()
checkTandemDrops()
checkScreenLock()
checkPointerLease()
checkSpeechParts()
try await checkSpeechRelay()
if failures > 0 {
  print("\(failures) failed")
  exit(1)
}
