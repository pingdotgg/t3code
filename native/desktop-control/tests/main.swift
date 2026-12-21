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
    .send("Go", revises: false),
    .send("Go to the hub rollout.  thread", revises: false),
    .send("Thread.", revises: false),
  ],
  "today's rule sends \"Go\" on its own")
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

if failures > 0 {
  print("\(failures) failed")
  exit(1)
}
