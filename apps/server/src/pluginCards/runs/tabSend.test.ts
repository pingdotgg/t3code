import { expect, it } from "@effect/vitest";

import { classifyTabSend, type TabSendOutcome, tabSendArgs } from "./tabSend.ts";

const SESSION = "00000000-0000-4000-8000-000000000003";

const sent = (duplicate: boolean) =>
  JSON.stringify({
    v: 1,
    type: "tab-send",
    ok: true,
    duplicate,
    session_id: SESSION,
    pane_id: "%43",
    outcome: "submitted",
    enters: 1,
  });

const refused = (code: string, reason: string, msg = `dp: ${reason}`) =>
  JSON.stringify({ v: 1, type: "tab-error", ok: false, code, reason, msg });

const NO_PANE = refused("tab_not_found", "no_pane", "tab: no pane for session");

it("targets the session id and passes text and key as separate arguments", () => {
  expect(tabSendArgs({ sessionId: SESSION, text: "a b --json", key: "rucode:m1:s:1" })).toEqual([
    "tab",
    "send",
    SESSION,
    "--text",
    "a b --json",
    "--key",
    "rucode:m1:s:1",
    "--json",
  ]);
});

it.each<
  [
    string,
    { stdout: string; stderr?: string; exitCode: number | null; timedOut?: boolean },
    TabSendOutcome,
  ]
>([
  ["a fresh send", { stdout: sent(false), exitCode: 0 }, { kind: "delivered", duplicate: false }],
  ["a replayed key", { stdout: sent(true), exitCode: 0 }, { kind: "delivered", duplicate: true }],
  [
    "busy",
    { stdout: refused("tab_refused", "busy", "tab is busy"), exitCode: 21 },
    { kind: "transient", reason: "busy", detail: "tab is busy" },
  ],
  [
    "waiting",
    { stdout: refused("tab_refused", "waiting"), exitCode: 21 },
    { kind: "transient", reason: "waiting-on-terminal", detail: "dp: waiting" },
  ],
  [
    "composer_not_empty",
    { stdout: refused("tab_refused", "composer_not_empty"), exitCode: 21 },
    { kind: "transient", reason: "composer-not-empty", detail: "dp: composer_not_empty" },
  ],
  [
    "composer_unknown",
    { stdout: refused("tab_refused", "composer_unknown"), exitCode: 21 },
    { kind: "transient", reason: "composer-not-empty", detail: "dp: composer_unknown" },
  ],
  [
    "operation_in_progress",
    { stdout: refused("tab_refused", "operation_in_progress"), exitCode: 21 },
    { kind: "transient", reason: "operation-in-progress", detail: "dp: operation_in_progress" },
  ],
  [
    "unsettled_send",
    { stdout: refused("tab_refused", "unsettled_send"), exitCode: 21 },
    { kind: "stuck", detail: "dp: unsettled_send" },
  ],
  [
    "not_confirmed",
    { stdout: refused("tab_refused", "not_confirmed"), exitCode: 21 },
    { kind: "failed", reason: "not-confirmed", detail: "dp: not_confirmed" },
  ],
  [
    "another exit-21 reason",
    { stdout: refused("tab_refused", "slash_command"), exitCode: 21 },
    { kind: "failed", reason: "refused", detail: "dp: slash_command" },
  ],
  [
    "an exit-21 reply without a reason",
    { stdout: JSON.stringify({ v: 1, type: "tab-error", ok: false, msg: "no" }), exitCode: 21 },
    { kind: "failed", reason: "refused", detail: "no" },
  ],
  [
    "a held lock",
    { stdout: refused("locked", "locked"), exitCode: 5 },
    { kind: "transient", reason: "operation-in-progress", detail: "dp: locked" },
  ],
  [
    "exit 22",
    { stdout: refused("tab_unconfirmed", "submit_unconfirmed"), exitCode: 22 },
    { kind: "unconfirmed", detail: "dp: submit_unconfirmed" },
  ],
  [
    "exit 22 without a JSON reply",
    { stdout: "", stderr: "submit not confirmed\nERROR_CODE=tab_unconfirmed\n", exitCode: 22 },
    { kind: "unconfirmed", detail: "submit not confirmed" },
  ],
  [
    "a timeout",
    { stdout: "", exitCode: null, timedOut: true },
    { kind: "unconfirmed", detail: "dp tab send timed out." },
  ],
  [
    "a dp killed by a signal",
    { stdout: "", exitCode: null },
    { kind: "unconfirmed", detail: "dp tab send did not exit." },
  ],
  [
    "the captured missing-pane refusal",
    { stdout: NO_PANE, exitCode: 2 },
    { kind: "failed", reason: "target-missing", detail: "tab: no pane for session" },
  ],
  [
    "tab off",
    { stdout: refused("tab_off", "no_server"), exitCode: 20 },
    { kind: "failed", reason: "terminal-unavailable", detail: "dp: no_server" },
  ],
  [
    "a missing tool",
    { stdout: refused("tool_missing", "tmux_missing"), exitCode: 6 },
    { kind: "failed", reason: "tool-missing", detail: "dp: tmux_missing" },
  ],
  [
    "an internal error",
    { stdout: refused("internal_error", "internal_error"), exitCode: 7 },
    { kind: "failed", reason: "dp-failed", detail: "dp: internal_error" },
  ],
  [
    "a usage error that printed no JSON",
    { stdout: "", stderr: "dp: unknown command: tab send\nERROR_CODE=usage\n", exitCode: 2 },
    { kind: "failed", reason: "dp-failed", detail: "dp: unknown command: tab send" },
  ],
  [
    "exit 0 without a JSON reply",
    { stdout: "sent\n", exitCode: 0 },
    { kind: "failed", reason: "dp-failed", detail: "dp tab send exited with code 0." },
  ],
  [
    "exit 0 with a reply that is not ok",
    { stdout: JSON.stringify({ v: 1, type: "tab-send", ok: false }), exitCode: 0 },
    { kind: "failed", reason: "dp-failed", detail: "dp tab send exited with code 0." },
  ],
  [
    "a reply of another type",
    { stdout: JSON.stringify({ v: 1, type: "tab-caps", ok: true }), exitCode: 0 },
    {
      kind: "failed",
      reason: "dp-incompatible",
      detail: "dp printed tab-caps v1; expected tab-send v1.",
    },
  ],
  [
    "a reply of another version",
    { stdout: JSON.stringify({ v: 2, type: "tab-send", ok: true }), exitCode: 0 },
    {
      kind: "failed",
      reason: "dp-incompatible",
      detail: "dp printed tab-send v2; expected tab-send v1.",
    },
  ],
  [
    "a refusal of another version",
    { stdout: JSON.stringify({ v: 2, type: "tab-error", reason: "busy" }), exitCode: 21 },
    {
      kind: "failed",
      reason: "dp-incompatible",
      detail: "dp printed tab-error v2; expected tab-send v1.",
    },
  ],
])("classifies %s", (_name, output, expected) => {
  expect(
    classifyTabSend({
      stdout: output.stdout,
      stderr: output.stderr ?? "",
      exitCode: output.exitCode,
      timedOut: output.timedOut ?? false,
    }),
  ).toEqual(expected);
});
