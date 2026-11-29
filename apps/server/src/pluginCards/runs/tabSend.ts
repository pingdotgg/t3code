import type { PluginRunMessageReason } from "@t3tools/contracts";

/** Targets the tab by session id, so a pane renumbering cannot redirect the text. */
export function tabSendArgs(input: {
  readonly sessionId: string;
  readonly text: string;
  readonly key: string;
}): ReadonlyArray<string> {
  return ["tab", "send", input.sessionId, "--text", input.text, "--key", input.key, "--json"];
}

export type TabSendOutcome =
  | { readonly kind: "delivered"; readonly duplicate: boolean }
  | { readonly kind: "transient"; readonly reason: PluginRunMessageReason; readonly detail: string }
  | { readonly kind: "unconfirmed"; readonly detail: string }
  | { readonly kind: "stuck"; readonly detail: string }
  | { readonly kind: "failed"; readonly reason: PluginRunMessageReason; readonly detail: string };

const TRANSIENT_REFUSALS: Readonly<Record<string, PluginRunMessageReason>> = {
  busy: "busy",
  waiting: "waiting-on-terminal",
  composer_not_empty: "composer-not-empty",
  composer_unknown: "composer-not-empty",
  operation_in_progress: "operation-in-progress",
};

interface TabReply {
  readonly type: unknown;
  readonly v: unknown;
  readonly ok?: unknown;
  readonly duplicate?: unknown;
  readonly reason?: unknown;
  readonly msg?: unknown;
}

const parseReply = (stdout: string): TabReply | null => {
  try {
    const value: unknown = JSON.parse(stdout);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as TabReply)
      : null;
  } catch {
    return null;
  }
};

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("ERROR_CODE="));

/**
 * Maps one `dp tab send --json` run onto what the queue does next. An exit or timeout that may
 * have typed the text is unconfirmed, never transient, so it is not sent again automatically.
 */
export function classifyTabSend(output: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}): TabSendOutcome {
  const reply = parseReply(output.stdout);
  const detail =
    (typeof reply?.msg === "string" && reply.msg !== "" ? reply.msg : null) ??
    firstLine(output.stderr) ??
    (output.timedOut
      ? "dp tab send timed out."
      : output.exitCode === null
        ? "dp tab send did not exit."
        : `dp tab send exited with code ${output.exitCode}.`);

  if (output.timedOut || output.exitCode === 22) return { kind: "unconfirmed", detail };
  // Killed by a signal mid-send: dp may already have typed the text.
  if (output.exitCode === null) return { kind: "unconfirmed", detail };
  // With --json every tab exit prints a reply, so its absence (a usage error, a crash) says
  // nothing trustworthy about the exit code.
  if (reply === null) return { kind: "failed", reason: "dp-failed", detail };
  if ((reply.type !== "tab-send" && reply.type !== "tab-error") || reply.v !== 1) {
    return {
      kind: "failed",
      reason: "dp-incompatible",
      detail: `dp printed ${String(reply.type)} v${String(reply.v)}; expected tab-send v1.`,
    };
  }

  switch (output.exitCode) {
    case 0:
      return reply.type === "tab-send" && reply.ok === true
        ? { kind: "delivered", duplicate: reply.duplicate === true }
        : { kind: "failed", reason: "dp-failed", detail };
    case 21: {
      const reason = typeof reply.reason === "string" ? reply.reason : "";
      const transient = TRANSIENT_REFUSALS[reason];
      if (transient !== undefined) return { kind: "transient", reason: transient, detail };
      if (reason === "unsettled_send") return { kind: "stuck", detail };
      if (reason === "not_confirmed") return { kind: "failed", reason: "not-confirmed", detail };
      return { kind: "failed", reason: "refused", detail };
    }
    case 5:
      return { kind: "transient", reason: "operation-in-progress", detail };
    case 2:
      return { kind: "failed", reason: "target-missing", detail };
    case 20:
      return { kind: "failed", reason: "terminal-unavailable", detail };
    case 6:
      return { kind: "failed", reason: "tool-missing", detail };
    default:
      return { kind: "failed", reason: "dp-failed", detail };
  }
}
