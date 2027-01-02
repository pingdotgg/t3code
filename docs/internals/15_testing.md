# Testing

## What to test

**Prove every fix.** Record a repro, temporary test, [scenario](#scenarios), trace or captures in
the PR's Verification section. Delete temporary tests before committing unless they qualify below.
A narrow fix can ship with zero new tests.

**Keep a test or table row only when both apply:**

1. It catches a realistic regression missed by types, schemas, lint and existing tests.
2. Ordinary users would hit it and we'd interrupt other work to fix it, or it protects security,
   permissions, secrets, data integrity, migrations, run completion, protocol correctness, git/worktree safety
   or a documented performance budget.

**Backend changes** to orchestration, persistence, auth, git/worktree safety, or provider protocol
main flows ship with focused tests.

Extend an existing case or table at the lowest layer that fails on `main`. One representative
caller covers a shared fix. A single bug rarely warrants a new file.

- **Proof alone** covers cosmetic changes, copy, ordering, thresholds, focus and scroll-hide.
  Skip trivial guards, dev/CI scripts, smoke tests, mock or callback wiring, static prop checks,
  exotic encodings, harmless symlink swaps or races and rows repeating the same branch.
- **Browser tests** must also require a real browser, such as a worker or critical hook integration.
  Each file pays a startup cost. Test pure logic nearby in `*.logic.test.ts`.
- **Watch what tests load in CI.** A syntax highlighter or diff worker can slow down every file that imports it.
  In `vi.mock`, stub the exports you need without importing the heavy module.
- **Reviewers** asking for a test must name the realistic future regression and why existing checks
  miss it. Never request tests for exotic edges, cosmetic/focus/threshold tweaks, or optional review
  nits. Authors may decline optional coverage requests.
  Flag low-value additions with a concrete fix (delete, fold, deduplicate or move down a layer).

## Server test layout

Under [apps/server](../../apps/server), match the source filename and case for colocated unit and
boundary tests. Use PascalCase for shared fixtures and suites.

- Keep multi-step specs and `[#NNNN]` regressions together in `stories/<Domain>.story.ts`.
- Keep provider transcripts in `testkit/fixtures/` and suites in `replays/<Provider>.replay.test.ts`.
  [Testkit](../../apps/server/testkit) contains reusable infrastructure only. Never put tests there.
- [CI](../../.github/workflows/ci.yml) runs the [wire and SQL benchmarks](../../apps/server/benchmarks).
  [Thread Transfer Report](../../.github/workflows/thread-transfer-report.yml) posts results on PRs.
  Run `vp run report:wire run --out /tmp/wire.json` for local wire checks.

## Web-effect test layout

`apps/web-effect` tests run the real app. Only the server is fake, at the wire: client-runtime's `FakeHost` answers RPCs and HTTP the way a T3 server would. A story fails on anything it did not account for: a request nothing answered, a fake reply that died, or a default that refused for data the story never gave (`FakeServer.misses`, which a story that means one drains and asserts). The list names each host and request and is printed with the story's own failure.

- **User behavior & regressions (`apps/web-effect/stories/<Area>.story.ts`):** `HtmlPlay`s over `makePlayApp` (`testkit/PlayApp.ts`), which builds the app's real services over fake servers, a memory router and the test host. Stories act as a user does and check what the user or the server sees. `[#NNNN]` regressions live in the area's file. `stories/` holds only `*.story.ts`; split a large area into several files so they run in parallel.
- **Colocated tests (`apps/web-effect/src/**/<SourceFile>.test.ts`):** pure tables over a large input space, `Story.explore` invariants, and message-ordering races a Play can't order deterministically. Anything a story can reach belongs in a story.
- **Test infrastructure (`apps/web-effect/testkit/`):** the app composition (`PlayApp`), the domain fake server (`FakeServer`), fakes for platform services (microphone, upload transport, desktop bridge, the page's window), and hosts and helpers that several story files share (`ComposerHost`). Fake-host behavior that isn't web-specific belongs in `packages/client-runtime/testkit`, as do the typed wire helpers (`Wire`).
- **The fake server is built area by area** (`testkit/server/<Area>.ts`, data in `testkit/fixtures/`), so areas move onto it without editing each other's files. An area serves only what boot and existing stories request, and grows when a story needs more, reusing the server's shared helpers over reimplementing its logic. Collections such as files and pull requests default to empty: a story passes the data it depends on.
- A story says what a server holds through that area's options, typed by the contracts. It replaces a reply only through `answers` (RPCs, typed by the RPC contract). HTTP routes are served by contract endpoint (`serve`), so a reply's shape fails to compile when it drifts from the contract. A server applies commands the way its projection does and streams the change only to the subscriptions it concerns; a command it does not apply yet is a miss. A story checks what the server holds and what the page shows, not which calls were made.
- Platform access goes through injected services (`Microphone`, `UploadTransport`, `PageLocation`, `DesktopBridgeRef`), so a Play replaces them without patching globals. The one global a Play installs is its page's `window` (storage, address and page events such as `pagehide` and `storage`), because the app reads storage synchronously everywhere; the layer is scoped and refuses to install over another Play's.
- Colocated tests run over `makePlayApp` too. A reply the fake server doesn't give comes from `answers` at the wire, typed by the contract, never from replacing an app service above the wire. The one exception is a browser test whose real iframe loads a minted asset (`McpAppFrame.browser.test.ts`): the frame can't reach the fake origin, so `mintedAsset` hands it a data URL.

## Waiting for work

Commands commit before side effects finish. Drain [the effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts)
with `OrchestrationEffectWorkerV2.drain`, await the persisted event or `Deferred`, or take from a
`Queue`. Never poll or sleep to wait for completion.

Use `TestClock.adjust` for time in `it.effect`. Reserve `it.live` for subprocess or network fixtures.
Assert events and counts. Never use elapsed time, retries or per-test timeouts. Put
`// quarantine: #1234 <why>` immediately above a skipped test.

## Web browser tests

In `*.browser.test.ts` or `*.browser.test.tsx`, use `await using screen = await render(...)` from
[render.tsx](../../apps/web/test/render.tsx). For whole-app tests, call `installFakeEnvironment(threads)`
then [`await using app = await openApp(path)`](../../apps/web/test/openApp.tsx).

- Resources dispose in reverse order. Acquire what the first render reads before mounting and what
  the test drives afterwards, so timers and spies release before unmount.
- A helper that waits or clicks after mounting must own the screen in an `AsyncDisposableStack`.
  Transfer ownership with `move()` only on success so a failed wait still unmounts.
- Reset shared mock state in `setup()` at each test's start. Never use lifecycle hooks
  (such as `beforeEach` or `afterEach`) or mutable state at module scope.
- Explain `router: false` in a comment. Pass a fresh element to each `rerender`. Assert with
  `expect.element` or `vi.waitFor`, never animation frames or transition events.

```tsx
it("saves on Enter", async () => {
  const onSave = vi.fn();
  using _now = vi.spyOn(Date, "now").mockReturnValue(0);
  await using screen = await render(<TitleEditor onSave={onSave} />, { router: "/threads/1" });
  await userEvent.type(screen.getByRole("textbox"), "Title{Enter}");
  expect(onSave).toHaveBeenCalledWith("Title");
});
```

## Scenarios

Use a [scenario](../../scripts/scenarios) for real-app proof on web or pooled iOS with Replay (dev).
Desktop shell/IPC, Android and provider-specific protocols require other proof.
A passing scenario doesn't prove a speedup. [Measure performance](16_performance-regressions.md)
before and after the change.

```sh
vp run scenarios:prove scripts/scenarios/<name>.e2e.ts --base main --upload-command "ghdrop upload"
```

[The runner](../../scripts/prove-scenario.ts) compares commits (head defaults to `HEAD`). Run one
scenario job per checkout. If `ghdrop` fails, upload the local captures before posting the PR.
Exit codes are 0 for failure on base and success on head, 1 for inconclusive, 2 for setup
or app failure and 3 for failure before the assertion.

- One test per file. Use `WEB` from `./t3.ts` or `IOS` from `./t3-mobile.ts`. Seed with `t3.project`
  and `t3.thread` before opening to bypass first-run setup. On web open the thread or settings path
  directly unless testing navigation.
- Assert only the broken behavior with `expect`. Capture it with `app.screenshot("label")` for
  matching base/head images. No model runs, so never call `agent.act` or `agent.assert`.
- The app gets a minimal environment. Pass extras via `T3_SCENARIO_INHERIT_ENV='VAR,PREFIX_*'`.
  iOS needs a Simlock lease, `SIMLOCK_AGENT_DEVICE_URL` and `AGENT_DEVICE_DAEMON_AUTH_TOKEN`.
