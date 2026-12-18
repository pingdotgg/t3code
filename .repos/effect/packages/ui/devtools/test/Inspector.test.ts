import { Inspector } from "@effect/ui-devtools"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import * as MessageLog from "effect/ui/MessageLog"
import { TestHost } from "effect/ui/testing"
import * as fs from "node:fs"

type Entry = MessageLog.WireEntry
type Update = Extract<Entry, { readonly _tag: "Update" }>
type Capture = "interrupted" | "open" | "closed" | "switched"

const decode = Schema.decodeUnknownSync(
  Schema.Record(Schema.String, Schema.Array(MessageLog.Wire))
)
const traces = decode(
  JSON.parse(
    fs.readFileSync(
      new URL("./fixtures/two-editor-traces.wire-v1.json", import.meta.url),
      "utf8"
    )
  )
)
const frames = (capture: Capture): ReadonlyArray<Entry> =>
  traces[capture].filter((frame): frame is Entry => frame._tag !== "Hello")

const load = (capture: Capture, size?: number) => {
  const inspector = Inspector.make({ size })
  inspector.ingest(frames(capture))
  const session = inspector.sessions()[0]
  const entries = session.entries()
  const instanceOf = (label: string) => session.instances().find((instance) => instance.path.endsWith(label))!
  const updates = (label: string, message: string) =>
    entries.filter((entry): entry is Update =>
      entry._tag === "Update" && entry.path.endsWith(label) &&
      (entry.message as { _tag: string })._tag === message
    )
  const entry = <Tag extends Entry["_tag"]>(
    seq: number | undefined,
    tag: Tag
  ) => {
    const resolved = session.resolve(seq!)
    assert.strictEqual(resolved._tag, tag)
    return resolved as Extract<Entry, { readonly _tag: Tag }>
  }
  const commandReasons = (label: string) =>
    session.records(instanceOf(label).instance).filter((record) => record.kind === "command").map((record) =>
      record.reason
    )
  return {
    inspector,
    session,
    entries,
    instanceOf,
    updates,
    entry,
    commandReasons
  }
}

describe("Inspector", () => {
  it("follows Editor[n2]'s Save to the Escape that interrupted it, and back", () => {
    const { commandReasons, entry, instanceOf, session, updates } = load(
      "interrupted"
    )
    const n2 = instanceOf("Editor[n2]")

    assert.strictEqual(session.app, "Workspace")
    assert.deepStrictEqual(commandReasons("Editor[n1]"), ["ended"])
    assert.deepStrictEqual(commandReasons("Editor[n2]"), ["interrupt"])
    assert.strictEqual(instanceOf("Editor[n1]").unmounted, undefined)

    const [save] = updates("Editor[n2]", "ClickedSave")
    assert.deepStrictEqual(save.source, { _tag: "DomEvent", name: "click" })
    assert.strictEqual(save.commands[0].name, "notes/SaveNote")
    const run = session.run({ seq: save.seq, index: 0 })!
    const started = entry(run.start, "CommandStarted")
    assert.match(started.spanId, /^[0-9a-f]{16}$/)
    const interrupted = entry(run.end, "CommandInterrupted")
    assert.strictEqual(interrupted.reason, "interrupt")
    assert.strictEqual(run.reason, "interrupt")

    const escape = entry(interrupted.causedBy, "Update")
    assert.deepStrictEqual(escape.message, { _tag: "PressedEscape" })
    assert.strictEqual(escape.instance, n2.instance)
    assert.deepStrictEqual(escape.commands, [{
      _tag: "Interrupt",
      name: "notes/SaveNote",
      group: save.commands[0].group,
      args: null
    }])
    const source = session.back(escape.seq).find((link) => link.rel === "source")
    const subscription = entry(source?.seq, "SubscriptionStarted")
    assert.strictEqual(subscription.instance, n2.instance)
    assert.strictEqual(subscription.name, "effect/ui/html/document")
    assert.deepStrictEqual(subscription.deps, ["keydown"])

    assert.strictEqual(entry(interrupted.issued.seq, "Update"), save)
    assert.deepStrictEqual(session.forward(save.seq), [
      { rel: "causedBy", seq: started.seq },
      { rel: "issued", seq: started.seq, index: 0 },
      { rel: "issued", seq: interrupted.seq, index: 0 }
    ])
    assert.deepStrictEqual(session.forward(escape.seq), [{
      rel: "causedBy",
      seq: interrupted.seq
    }])

    const previous = session.previous(save.seq)!
    const before = entry(previous.seq, "Update")
    assert.deepStrictEqual(before.message, {
      _tag: "UpdatedDraft",
      text: "Follow the command"
    })
    assert.strictEqual(previous.changed, true)
    assert.deepStrictEqual(Inspector.diff(before.model, save.model), [
      { kind: "changed", path: ["status"], before: "Dirty", after: "Saving" }
    ])
    assert.deepStrictEqual(Inspector.diff(before.props, save.props), [
      {
        kind: "unknown",
        path: ["token"],
        before: { "~redacted": true },
        after: { "~redacted": true }
      }
    ])

    const lifecycle = session.records(n2.instance).filter((record) => record.kind !== "command")
    assert.deepStrictEqual(
      lifecycle.map((record) => [record.kind, record.name, record.reason]),
      [
        ["layer", "Editor", "ready"],
        ["subscription", "effect/ui/html/document", "unmount"],
        ["mount", "FocusBody", "completed"]
      ]
    )
    assert.strictEqual(lifecycle[1].end, n2.unmounted)
    entry(n2.unmounted, "Unmounted")
  })

  it("reads the other captures as unmount, switch and still running", () => {
    const closed = load("closed")
    const [closedSave] = closed.updates("Editor[n2]", "ClickedSave")
    const unmounted = closed.entry(
      closed.session.run({ seq: closedSave.seq, index: 0 })!.end,
      "CommandInterrupted"
    )
    assert.strictEqual(unmounted.reason, "unmount")
    assert.deepStrictEqual(closed.entry(unmounted.causedBy, "Update").message, {
      _tag: "ClickedClose",
      noteId: "n2"
    })
    assert.strictEqual(
      closed.entry(closed.instanceOf("Editor[n2]").unmounted, "Unmounted")
        .causedBy,
      unmounted.causedBy
    )

    const switched = load("switched")
    const [first, second] = switched.updates("Editor[n2]", "ClickedSave")
    const cut = switched.entry(
      switched.session.run({ seq: first.seq, index: 0 })!.end,
      "CommandInterrupted"
    )
    assert.strictEqual(cut.reason, "switch")
    assert.strictEqual(cut.causedBy, second.seq)
    assert.deepStrictEqual(switched.commandReasons("Editor[n2]"), [
      "switch",
      undefined
    ])

    const open = load("open")
    const [hung] = open.updates("Editor[n2]", "ClickedSave")
    const run = open.session.run({ seq: hung.seq, index: 0 })!
    assert.match(
      open.entry(run.start, "CommandStarted").spanId,
      /^[0-9a-f]{16}$/
    )
    assert.strictEqual(run.end, undefined)
    assert.strictEqual(run.reason, undefined)
  })

  it("keeps each interruption reason, and gives no start to a run the log has none for", () => {
    const base = { session: "s", path: "/App", instance: 1, component: "App" }
    const reasons = ["interrupt", "switch", "unmount", "layer", "self"] as const
    const command = {
      _tag: "Effect" as const,
      name: "Save",
      group: null,
      args: null
    }
    const issue: Entry = {
      ...base,
      _tag: "Update",
      seq: 1,
      at: 0,
      source: { _tag: "Dispatch" },
      message: null,
      props: null,
      model: null,
      commands: [...reasons.map(() => command), command],
      events: [],
      lists: [],
      sends: []
    }
    const started: Entry = {
      ...base,
      _tag: "CommandStarted",
      seq: 2,
      at: 1,
      name: "Save",
      issued: { seq: 1, index: 0 },
      spanId: "a",
      traceId: "b"
    }
    const interrupted = (
      seq: number,
      issued: MessageLog.Issued,
      reason: MessageLog.InterruptReason
    ): Entry => ({
      ...base,
      _tag: "CommandInterrupted",
      seq,
      at: 2,
      name: "Save",
      issued,
      spanId: issued.index === 0 ? "a" : null,
      traceId: issued.index === 0 ? "b" : null,
      reason
    })
    const inspector = Inspector.make()
    inspector.ingest([
      issue,
      started,
      ...reasons.map((reason, index) => interrupted(3 + index, { seq: 1, index }, reason)),
      interrupted(8, { seq: 0, index: 0 }, "interrupt")
    ])
    const session = inspector.sessions()[0]

    assert.deepStrictEqual(
      session.records(1).map((
        record
      ) => [record.issued?.index, record.start, record.end, record.reason]),
      [
        [0, 2, 3, "interrupt"],
        [1, undefined, 4, "switch"],
        [2, undefined, 5, "unmount"],
        [3, undefined, 6, "layer"],
        [4, undefined, 7, "self"],
        [5, undefined, undefined, undefined]
      ]
    )
    assert.strictEqual(session.run({ seq: 0, index: 0 }), undefined)
  })

  it.effect("ends only the run a Failed names, of two running the same Command", () =>
    Effect.gen(function*() {
      const Message = UiSchema.TaggedEnum({ Saved: {} })
      const Save = Command.make(
        "test/Save",
        { args: { id: Schema.String } },
        ({ id }) => id === "b" ? Effect.die("boom") : Effect.never
      )
      const save = (id: string) => Save.make({ id }).pipe(Command.map(() => Message.Saved()))
      const Editor = Component.define({
        name: "Editor",
        model: Schema.Null,
        message: Message
      }).make({
        init: ($) => $.set(null).run(save("a")).run(save("b")),
        update: ($) => $.model,
        view: (h) => h.text("editor")
      })
      const root = yield* TestHost.mount(Editor, {})
      yield* Effect.exit(TestHost.settle)
      const encoder = MessageLog.makeEncoder()
      const logged = root.log().map((entry) => encoder.encode(entry))
      const failed = logged.find((frame) => frame._tag === "Failed")!
      const before = logged.filter((frame) => frame.seq < failed.seq)
      const mounted = before.find((frame) => frame._tag === "Mounted")!
      const linked: Inspector.Link = {
        rel: "issued",
        seq: failed.seq,
        index: 1
      }
      const runs = (session: Inspector.Session) =>
        session.records().map((
          record
        ) => [record.name, record.issued?.index, record.end, record.reason])

      const inspector = Inspector.make()
      inspector.ingest([...before, failed])
      const session = inspector.sessions()[0]
      assert.deepStrictEqual(runs(session), [
        ["test/Save", 0, undefined, undefined],
        ["test/Save", 1, failed.seq, "failed"]
      ])
      assert.deepInclude(session.back(failed.seq), {
        rel: "issued",
        seq: mounted.seq,
        index: 1
      })
      assert.deepInclude(session.forward(mounted.seq), linked)

      inspector.ingest(logged)
      const other = session.run({ seq: mounted.seq, index: 0 })!
      assert.deepStrictEqual([session.resolve(other.end!)._tag, other.reason], [
        "CommandInterrupted",
        "unmount"
      ])
      assert.strictEqual(
        session.run({ seq: mounted.seq, index: 1 })!.end,
        failed.seq
      )

      const { issued: _, ...unlinked } = failed as Extract<
        Entry,
        { readonly _tag: "Failed" }
      >
      const unnamed = Inspector.make()
      unnamed.ingest([...before, unlinked])
      assert.deepStrictEqual(runs(unnamed.sessions()[0]), [
        ["test/Save", 0, undefined, undefined],
        ["test/Save", 1, undefined, undefined]
      ])
      assert.notDeepInclude(unnamed.sessions()[0].forward(mounted.seq), linked)
    }).pipe(Effect.provide(TestHost.layer())))

  it("drops entries past its size and keeps what is still open", () => {
    const { entries, inspector, instanceOf, session } = load("interrupted", 6)
    const n1 = instanceOf("Editor[n1]")

    assert.deepStrictEqual(entries.map((entry) => entry.seq), [
      24,
      25,
      26,
      27,
      28,
      29
    ])
    assert.deepStrictEqual(session.resolve(21), { _tag: "Outside", seq: 21 })
    assert.deepStrictEqual(session.forward(21), [{
      rel: "issued",
      seq: 27,
      index: 0
    }])
    assert.deepStrictEqual(
      session.records(n1.instance).map((
        record
      ) => [record.kind, record.start, record.end, record.reason]),
      [["subscription", 5, undefined, undefined], ["command", 19, 24, "ended"]]
    )

    inspector.ingest(frames("interrupted"))
    assert.strictEqual(session.entries().length, 6)

    session.clear()
    assert.deepStrictEqual(session.entries(), [])
    assert.deepStrictEqual(
      session.instances().map((instance) => instance.path),
      ["/Workspace", "/Workspace/Editor[n1]"]
    )
    assert.deepStrictEqual(
      session.records().map((record) => [record.kind, record.start]),
      [["subscription", 5]]
    )
  })

  it("compares a Model only with a state entry the buffer holds", () => {
    const full = load("interrupted")
    const [last] = full.updates("Editor[n1]", "PressedEscape")
    const later = (seq: number): Entry => ({ ...last, seq })

    const small = load("interrupted", 3)
    assert.deepStrictEqual(small.session.resolve(last.seq), {
      _tag: "Outside",
      seq: last.seq
    })
    small.inspector.ingest([later(30), later(31)])
    assert.deepStrictEqual(small.session.previous(30), { seq: last.seq })
    assert.deepStrictEqual(small.session.previous(31), {
      seq: 30,
      changed: false
    })
    small.inspector.ingest([later(32), later(33)])
    assert.deepStrictEqual(small.session.resolve(30), {
      _tag: "Outside",
      seq: 30
    })
    assert.deepStrictEqual(small.session.previous(31), {
      seq: 30,
      changed: false
    })

    full.session.clear()
    assert.deepStrictEqual(full.session.resolve(last.seq), {
      _tag: "Outside",
      seq: last.seq
    })
    full.inspector.ingest([later(30)])
    assert.deepStrictEqual(full.session.previous(30), {
      seq: last.seq,
      changed: false,
      model: last.model,
      props: last.props
    })
  })

  it("coalesces excluded updates per instance without evicting shown entries", () => {
    const base = (instance: number, path: string, component: string) => ({
      session: "s",
      path,
      instance,
      component
    })
    const mounted = (
      seq: number,
      instance: number,
      path: string,
      component: string,
      model: Schema.Json
    ): Entry => ({
      ...base(instance, path, component),
      _tag: "Mounted",
      seq,
      at: seq,
      props: {},
      model,
      commands: [],
      events: [],
      adopted: false
    })
    const update = (
      seq: number,
      instance: number,
      path: string,
      component: string,
      tag: string,
      model: Schema.Json,
      causedBy?: number
    ): Entry => ({
      ...base(instance, path, component),
      _tag: "Update",
      seq,
      at: seq,
      ...(causedBy === undefined ? {} : { causedBy }),
      source: { _tag: "Dispatch" },
      message: { _tag: tag },
      props: {},
      model,
      commands: [],
      events: [],
      lists: [],
      sends: []
    })

    const inspector = Inspector.make({ size: 3, exclude: ["Moved"] })
    inspector.ingest([
      mounted(1, 1, "/A", "A", { x: 0, n: 0 }),
      mounted(2, 2, "/B", "B", { y: 0 }),
      update(3, 1, "/A", "A", "Clicked", { x: 0, n: 1 })
    ])
    const session = inspector.sessions()[0]
    assert.deepStrictEqual(session.entries().map((entry) => entry.seq), [
      1,
      2,
      3
    ])

    for (let i = 1; i <= 20; i++) {
      inspector.ingest([update(3 + i, 1, "/A", "A", "Moved", { x: i, n: 1 })])
    }
    inspector.ingest([update(24, 2, "/B", "B", "Moved", { y: 5 }, 4)])
    assert.deepStrictEqual(session.entries().map((entry) => entry.seq), [
      1,
      2,
      3
    ])
    assert.deepStrictEqual(session.resolve(4), { _tag: "Outside", seq: 4 })
    assert.strictEqual(session.resolve(23)._tag, "Update")
    assert.deepStrictEqual(session.back(24), [{ rel: "causedBy", seq: 4 }])

    inspector.ingest([update(25, 2, "/B", "B", "Clicked", { y: 6 })])
    inspector.ingest([update(26, 1, "/A", "A", "Moved", { x: 99, n: 1 })])
    assert.strictEqual(session.resolve(23)._tag, "Update")
    assert.strictEqual(session.resolve(26)._tag, "Update")
    assert.deepStrictEqual(session.entries().map((entry) => entry.seq), [
      2,
      3,
      25
    ])

    inspector.ingest([update(27, 1, "/A", "A", "Clicked", { x: 99, n: 2 })])
    assert.deepStrictEqual(session.entries().map((entry) => entry.seq), [
      3,
      25,
      27
    ])
    assert.deepStrictEqual(session.previous(27), { seq: 26, changed: true })
    assert.deepStrictEqual((session.resolve(26) as Update).model, {
      x: 99,
      n: 1
    })

    inspector.ingest([update(28, 1, "/A", "A", "Moved", { x: 100, n: 2 })])
    session.clear()
    assert.deepStrictEqual(session.entries(), [])
    inspector.ingest([update(29, 1, "/A", "A", "Clicked", { x: 100, n: 3 })])
    assert.deepStrictEqual(session.previous(29), {
      seq: 28,
      changed: true,
      model: { x: 100, n: 2 },
      props: {}
    })

    const quiet = Inspector.make({ size: 2 })
    quiet.ingest([
      mounted(1, 1, "/A", "A", { a: 0 }),
      mounted(2, 2, "/B", "B", { b: 0 }),
      update(3, 2, "/B", "B", "Clicked", { b: 1 })
    ])
    const quietSession = quiet.sessions()[0]
    assert.deepStrictEqual(quietSession.resolve(1), { _tag: "Outside", seq: 1 })
    quietSession.clear()
    assert.deepStrictEqual(quietSession.resolve(1), { _tag: "Outside", seq: 1 })
    quiet.ingest([update(4, 1, "/A", "A", "Clicked", { a: 1 })])
    assert.deepStrictEqual(quietSession.previous(4), {
      seq: 1,
      changed: true,
      model: { a: 0 },
      props: {}
    })

    const late = Inspector.make({ exclude: ["Moved"] })
    late.ingest([
      update(10, 1, "/A", "A", "Moved", { a: 1 }),
      update(11, 2, "/B", "B", "Moved", { b: 1 }),
      update(12, 1, "/A", "A", "Moved", { a: 2 })
    ])
    assert.deepStrictEqual(
      late.sessions()[0].instances().map((instance) => instance.path),
      ["/A", "/B"]
    )

    // Replaced stopped ticks must not retain completed command runs.
    const ticking = Inspector.make({ size: 2 })
    ticking.ingest([mounted(1, 1, "/A", "A", 0)])
    for (let seq = 2; seq < 300; seq += 3) {
      const issued = { seq, index: 0 }
      const run = {
        ...base(1, "/A", "A"),
        at: seq,
        excluded: true,
        name: "Load",
        issued,
        spanId: "a",
        traceId: "b"
      }
      ticking.ingest([
        {
          ...update(seq, 1, "/A", "A", "Ticked", seq) as Update,
          excluded: true,
          commands: [{ _tag: "Effect", name: "Load", group: null, args: null }]
        } as Entry,
        { ...run, _tag: "CommandStarted", seq: seq + 1 } as Entry,
        { ...run, _tag: "CommandEnded", seq: seq + 2, silent: false } as Entry
      ])
    }
    assert.lengthOf(ticking.sessions()[0].records(1), 1)
    ticking.ingest([
      {
        ...base(1, "/A", "A"),
        _tag: "Unmounted",
        seq: 302,
        at: 302,
        excluded: true
      } as Entry
    ])
    // Clear evicts the hidden end with its update, then reaches it again.
    ticking.sessions()[0].clear()
    assert.deepStrictEqual(ticking.sessions()[0].records(1), [])
  })

  it("summarizes instances as entries arrive and leave", () => {
    const base = (seq: number, instance: number, path: string) => ({
      session: "s",
      seq,
      at: seq,
      path,
      instance,
      component: /([^/[]+)\[[^\]]*\]$/.exec(path)?.[1] ?? path.slice(1)
    })
    const mounted = (
      seq: number,
      instance: number,
      path: string,
      commands: Array<string> = []
    ): Entry => ({
      ...base(seq, instance, path),
      _tag: "Mounted",
      props: {},
      model: null,
      commands: commands.map((name) => ({
        _tag: "Effect",
        name,
        group: null,
        args: null
      })),
      events: [],
      adopted: false
    })
    const update = (
      seq: number,
      instance: number,
      path: string,
      tag: string
    ): Entry => ({
      ...base(seq, instance, path),
      _tag: "Update",
      source: { _tag: "Dispatch" },
      message: { _tag: tag },
      props: {},
      model: null,
      commands: [],
      events: [],
      lists: [],
      sends: []
    })
    const save = { seq: 4, index: 0 }
    const inspector = Inspector.make({ exclude: ["Moved"] })
    inspector.ingest([
      mounted(1, 1, "/App"),
      mounted(2, 2, "/App/List[]"),
      mounted(3, 3, "/App/List[]/Group[g]"),
      mounted(4, 4, "/App/List[]/Group[g]/Row[r1]", ["test/Save"]),
      {
        ...base(5, 4, "/App/List[]/Group[g]/Row[r1]"),
        _tag: "CommandStarted",
        name: "test/Save",
        issued: save,
        spanId: "",
        traceId: ""
      }
    ])
    const session = inspector.sessions()[0]
    const paths = (summaries: ReadonlyArray<Inspector.Summary>) => summaries.map((summary) => summary.path)
    const numbers = (summaries: ReadonlyArray<Inspector.Summary>) => summaries.map((summary) => summary.instance)

    assert.strictEqual(session.instanceCount(), 4)
    assert.deepStrictEqual(session.summary(1)!.below, {
      instances: 3,
      failing: 0,
      running: 1
    })

    inspector.ingest([
      update(6, 2, "/App/List[]", "Clicked"),
      {
        ...base(7, 4, "/App/List[]/Group[g]/Row[r1]"),
        _tag: "CommandDropped",
        name: "test/Save",
        issued: save,
        reason: "server"
      },
      update(8, 3, "/App/List[]/Group[g]", "Moved")
    ])
    const row = session.summary(4)!
    assert.deepStrictEqual([row.waiting, row.running, row.ended, row.latest], [
      0,
      0,
      [{ reason: "server", count: 1 }],
      7
    ])
    assert.deepStrictEqual(session.summary(1)!.below, {
      instances: 3,
      failing: 1,
      running: 0
    })
    assert.deepStrictEqual(paths(session.active()), [
      "/App/List[]/Group[g]/Row[r1]",
      "/App/List[]"
    ])
    assert.deepStrictEqual(numbers(session.children()), [1])
    assert.deepStrictEqual(numbers(session.children(2)), [3])
    assert.deepStrictEqual(paths(session.find("row[R")), [
      "/App/List[]/Group[g]/Row[r1]"
    ])
    assert.deepStrictEqual(paths(session.find("group")), [
      "/App/List[]/Group[g]"
    ])

    session.clear()
    assert.deepStrictEqual(session.active(), [])
    assert.deepStrictEqual(session.summary(4)!.ended, [])
    assert.strictEqual(session.summary(4)!.latest, undefined)
    assert.deepStrictEqual(session.summary(1)!.below, {
      instances: 3,
      failing: 0,
      running: 0
    })

    inspector.ingest([
      mounted(9, 5, "/App/Doc[a/b]"),
      mounted(10, 6, "/App/Doc[a/b]/[body]/Note[n]"),
      { ...base(11, 4, "/App/List[]/Group[g]/Row[r1]"), _tag: "Unmounted" },
      { ...base(12, 3, "/App/List[]/Group[g]"), _tag: "Unmounted" },
      mounted(13, 7, "/App/List[]/Group[g]"),
      mounted(14, 8, "/App/List[]/Group[g]/Row[r2]")
    ])
    assert.deepStrictEqual(numbers(session.children(1)), [2, 5])
    assert.deepStrictEqual(numbers(session.children(5)), [6])
    assert.deepStrictEqual(numbers(session.children(2)), [3, 7])
    assert.deepStrictEqual(numbers(session.children(3)), [4])
    assert.deepStrictEqual(numbers(session.children(7)), [8])
    assert.strictEqual(session.summary(8)!.parent, 7)
    assert.strictEqual(session.summary(7)!.below.instances, 1)
    assert.strictEqual(session.summary(1)!.below.instances, 7)
    assert.deepStrictEqual(numbers(session.find("doc[a/b]")), [5])
    assert.deepStrictEqual(numbers(session.find("note[")), [6])
  })

  it("diffs nested values by key and by index", () => {
    assert.deepStrictEqual(
      Inspector.diff(
        { open: ["n1", "n2"], draft: { text: "a" }, saved: null },
        { open: ["n1"], draft: { text: "a", size: 1 }, viewers: 2 }
      ),
      [
        { kind: "removed", path: ["open", 1], before: "n2" },
        { kind: "added", path: ["draft", "size"], after: 1 },
        { kind: "removed", path: ["saved"], before: null },
        { kind: "added", path: ["viewers"], after: 2 }
      ]
    )
  })
})
