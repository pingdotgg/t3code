/**
 * Sandboxes through an sbxctl control plane (`sbx serve`): each `sbx` command runs there as the
 * signed-in person, and prints the same `--json` documents the local `sbx` would, so the same
 * parsers apply. Only its address and a token of the person's S3 sign-in are needed here.
 */
import {
  type SandboxControlPlane,
  SandboxOperationError,
  type SandboxProfileSetting,
  type SandboxProfileSettingChange,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** What one command printed, and how it ended. */
export interface ControlPlaneResult {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ControlPlaneFetch = (url: string, init: RequestInit) => Promise<Response>;

const failure = (message: string) => new SandboxOperationError({ message });
const isSandboxOperationError = Schema.is(SandboxOperationError);

/** The control plane's address as it is used: https, no slash at the end. */
export function controlPlaneBase(url: string): string {
  const base = url.trim().replace(/\/+$/, "");
  if (
    !/^https:\/\/[^\s/]+(\/\S*)?$/.test(base) &&
    !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)
  ) {
    throw failure(`The control plane's address must be https://…, not "${url}".`);
  }
  return base;
}

/** The last line of what a failed command said, without its `sbx: ` prefix. */
export function controlPlaneError(result: ControlPlaneResult, fallback: string): string {
  const lines = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = [...lines].reverse().find((line) => /^sbx(ctl)?:/.test(line)) ?? lines.at(-1);
  return last ? last.replace(/^sbx(ctl)?:\s*/, "") : fallback;
}

const send = async (
  controlPlane: SandboxControlPlane,
  path: string,
  body: unknown,
  get: ControlPlaneFetch,
  signal?: AbortSignal,
): Promise<Response> => {
  const base = controlPlaneBase(controlPlane.url);
  let response: Response;
  try {
    response = await get(`${base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${controlPlane.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    throw failure(
      `Could not reach the control plane at ${base}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (!response.ok) {
    let said = "";
    try {
      said = String(((await response.json()) as { error?: unknown }).error ?? "");
    } catch {
      // Not the control plane's own answer (a proxy in front of it).
    }
    throw failure(
      response.status === 401
        ? `The control plane at ${base} did not take your S3 sign-in${said ? `: ${said}` : ""}.`
        : said || `The control plane at ${base} answered HTTP ${response.status}.`,
    );
  }
  return response;
};

/** One `sbx` command on the control plane, answered at the end. */
export async function callControlPlane(
  controlPlane: SandboxControlPlane,
  request: { readonly profile?: string | undefined; readonly argv: ReadonlyArray<string> },
  get: ControlPlaneFetch = fetch,
): Promise<ControlPlaneResult> {
  const response = await send(
    controlPlane,
    "/v1/call",
    { ...(request.profile ? { profile: request.profile } : {}), argv: request.argv },
    get,
    AbortSignal.timeout(120_000),
  );
  const answer = (await response.json()) as Partial<ControlPlaneResult>;
  return {
    exit: typeof answer.exit === "number" ? answer.exit : 1,
    stdout: typeof answer.stdout === "string" ? answer.stdout : "",
    stderr: typeof answer.stderr === "string" ? answer.stderr : "",
  };
}

/**
 * One `sbx` command on the control plane, with each line it writes to stderr handed to `onLine`
 * as it comes (what a person reads while it works). Resolves to everything, once it has ended.
 */
export async function runControlPlane(
  controlPlane: SandboxControlPlane,
  request: { readonly profile?: string | undefined; readonly argv: ReadonlyArray<string> },
  onLine: (line: string) => void,
  get: ControlPlaneFetch = fetch,
  signal?: AbortSignal,
): Promise<ControlPlaneResult> {
  const response = await send(
    controlPlane,
    "/v1/run",
    { ...(request.profile ? { profile: request.profile } : {}), argv: request.argv },
    get,
    signal,
  );
  if (!response.body) throw failure("The control plane answered with nothing.");
  let stdout = "";
  let stderr = "";
  let partial = "";
  let exit: number | undefined;
  const take = (line: string) => {
    if (!line.trim()) return;
    let event: { out?: unknown; err?: unknown; exit?: unknown; error?: unknown };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      return;
    }
    if (typeof event.out === "string") stdout += event.out;
    if (typeof event.err === "string") {
      stderr += event.err;
      partial += event.err;
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const one of lines) if (one.trim()) onLine(one);
    }
    if (typeof event.error === "string") throw failure(event.error);
    if (typeof event.exit === "number") exit = event.exit;
  };
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = pending.indexOf("\n")) >= 0) {
      take(pending.slice(0, at));
      pending = pending.slice(at + 1);
    }
  }
  take(pending + decoder.decode());
  if (partial.trim()) onLine(partial);
  if (exit === undefined) {
    throw failure(
      "The connection to the control plane ended before the command did; what it did is not known.",
    );
  }
  return { exit, stdout, stderr };
}

/** What `sbx up --json` printed about the sandbox. */
export function parseUpResult(stdout: string): {
  readonly workdir: string | null;
  readonly s3EnvironmentId: string | null;
} {
  try {
    const document = JSON.parse(stdout.trim()) as {
      sandbox?: { workdir?: unknown; s3EnvironmentId?: unknown };
    };
    return {
      workdir: typeof document.sandbox?.workdir === "string" ? document.sandbox.workdir : null,
      s3EnvironmentId:
        typeof document.sandbox?.s3EnvironmentId === "string"
          ? document.sandbox.s3EnvironmentId
          : null,
    };
  } catch {
    return { workdir: null, s3EnvironmentId: null };
  }
}

/** `sbx profile settings NAME --json`: one entry for each setting, and whether the person is an admin. */
export function parseProfileSettingsDocument(stdout: string): {
  readonly settings: ReadonlyArray<SandboxProfileSetting>;
  readonly admin?: boolean;
} {
  let document: {
    admin?: unknown;
    sections?: ReadonlyArray<{
      name?: unknown;
      entries?: ReadonlyArray<{
        setting?: unknown;
        key?: unknown;
        value?: unknown;
        from?: unknown;
        changeable?: unknown;
        scope?: unknown;
        about?: unknown;
      }>;
    }>;
  };
  try {
    document = JSON.parse(stdout.trim()) as typeof document;
  } catch {
    throw failure("The control plane's profile settings could not be read.");
  }
  const settings = (document.sections ?? []).flatMap((section) =>
    (section.entries ?? []).map((entry) => ({
      setting:
        typeof entry.setting === "string"
          ? entry.setting
          : `${String(section.name ?? "")}.${String(entry.key ?? "")}`,
      value: entry.value,
      from: String(entry.from ?? ""),
      changeable: entry.changeable === true,
      ...(entry.scope === "yours" || entry.scope === "team" || entry.scope === null
        ? { scope: entry.scope as "yours" | "team" | null }
        : {}),
      ...(typeof entry.about === "string" ? { about: entry.about } : {}),
    })),
  );
  return typeof document.admin === "boolean" ? { settings, admin: document.admin } : { settings };
}

/** `sbx profile settings NAME --json`, one entry for each setting. */
export function parseProfileSettings(stdout: string): ReadonlyArray<SandboxProfileSetting> {
  return parseProfileSettingsDocument(stdout).settings;
}

/** `sbx profile history NAME --json`: the team's settings' changes, newest first; [] if unreadable. */
export function parseProfileHistory(stdout: string): ReadonlyArray<SandboxProfileSettingChange> {
  try {
    const document = JSON.parse(stdout.trim()) as { changes?: unknown };
    if (!Array.isArray(document.changes)) return [];
    return document.changes.flatMap((change: unknown) => {
      if (typeof change !== "object" || change === null) return [];
      const { person, setting, before, after, at } = change as Record<string, unknown>;
      if (typeof person !== "string" || typeof setting !== "string" || typeof at !== "string") {
        return [];
      }
      return [{ person, setting, before: before ?? null, after: after ?? null, at }];
    });
  } catch {
    return [];
  }
}

/** The same as Effects, failing with what the control plane said. */
export const ControlPlane = {
  call: (
    controlPlane: SandboxControlPlane,
    request: { readonly profile?: string | undefined; readonly argv: ReadonlyArray<string> },
  ) =>
    Effect.tryPromise({
      try: () => callControlPlane(controlPlane, request),
      catch: (cause) =>
        isSandboxOperationError(cause)
          ? cause
          : failure(cause instanceof Error ? cause.message : String(cause)),
    }),
  run: (
    controlPlane: SandboxControlPlane,
    request: { readonly profile?: string | undefined; readonly argv: ReadonlyArray<string> },
    onLine: (line: string) => void,
  ) =>
    Effect.tryPromise({
      try: (signal) => runControlPlane(controlPlane, request, onLine, fetch, signal),
      catch: (cause) =>
        isSandboxOperationError(cause)
          ? cause
          : failure(cause instanceof Error ? cause.message : String(cause)),
    }),
};
