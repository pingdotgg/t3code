/**
 * An sbxctl control plane (`sbx serve`) runs each `sbx` command as the signed-in person and prints
 * what the local `sbx --json` would. Plain promises over an injected `fetch`, so the server and
 * the mobile app send the very same requests.
 */
import {
  type SandboxControlPlane,
  SandboxOperationError,
  type SandboxProfileSetting,
  type SandboxProfileSettingChange,
  type SandboxTeamMember,
  type SandboxTeamProgram,
  type SandboxTeamResult,
} from "@t3tools/contracts";

/** What one command printed, and how it ended. */
export interface ControlPlaneResult {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ControlPlaneFetch = (url: string, init: RequestInit) => Promise<Response>;

const failure = (message: string) => new SandboxOperationError({ message });

/** A signal that aborts after `ms`, where the runtime has no `AbortSignal.timeout` (Hermes). */
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const controller = new AbortController();
  // @effect-diagnostics-next-line globalTimers:off - Plain promises, called outside an Effect runtime.
  setTimeout(() => controller.abort(new Error("The control plane did not answer in time.")), ms);
  return controller.signal;
}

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

/** Who a request is from: the sign-in's token, and the access token beside an ID token. */
export function controlPlaneSignInHeaders(
  controlPlane: SandboxControlPlane,
): Record<string, string> {
  return {
    ...(controlPlane.token ? { authorization: `Bearer ${controlPlane.token}` } : {}),
    ...(controlPlane.accessToken ? { "x-sbx-access-token": controlPlane.accessToken } : {}),
  };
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
        ...controlPlaneSignInHeaders(controlPlane),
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
        ? controlPlane.token
          ? `The control plane at ${base} did not take your sign-in${said ? `: ${said}` : ""}. Sign in again.`
          : `Sign in to the control plane at ${base} to manage sandboxes.`
        : said || `The control plane at ${base} answered HTTP ${response.status}.`,
    );
  }
  return response;
};

/** One `sbx` command on the control plane, answered at the end. */
export async function callControlPlane(
  controlPlane: SandboxControlPlane,
  request: {
    readonly profile?: string | undefined;
    readonly argv: ReadonlyArray<string>;
    readonly stdin?: string | undefined;
  },
  get: ControlPlaneFetch = fetch,
): Promise<ControlPlaneResult> {
  const response = await send(
    controlPlane,
    "/v1/call",
    {
      ...(request.profile ? { profile: request.profile } : {}),
      argv: request.argv,
      ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
    },
    get,
    timeoutSignal(120_000),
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
  request: {
    readonly profile?: string | undefined;
    readonly argv: ReadonlyArray<string>;
    readonly stdin?: string | undefined;
  },
  onLine: (line: string) => void,
  get: ControlPlaneFetch = fetch,
  signal?: AbortSignal,
): Promise<ControlPlaneResult> {
  const response = await send(
    controlPlane,
    "/v1/run",
    {
      ...(request.profile ? { profile: request.profile } : {}),
      argv: request.argv,
      ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
    },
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
  // Split on the newline byte before decoding: each line is whole UTF-8, and no streaming
  // decoder is needed (Hermes's TextDecoder has no `stream` option).
  const decoder = new TextDecoder();
  let pending = new Uint8Array(0);
  const takeBytes = (bytes: Uint8Array) => take(decoder.decode(bytes));
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const joined = new Uint8Array(pending.length + value.length);
      joined.set(pending);
      joined.set(value, pending.length);
      let start = 0;
      for (let at = joined.indexOf(10, start); at >= 0; at = joined.indexOf(10, start)) {
        takeBytes(joined.subarray(start, at));
        start = at + 1;
      }
      pending = joined.slice(start);
    }
  } catch (cause) {
    // As a `for await` would: stop reading what is left.
    void reader.cancel().catch(() => {});
    throw cause;
  }
  takeBytes(pending);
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
  readonly stored?: boolean;
  readonly source?: string;
} {
  let document: {
    admin?: unknown;
    source?: unknown;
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
  const source = typeof document.source === "string" ? document.source : undefined;
  const settings = (document.sections ?? []).flatMap((section) =>
    (section.entries ?? []).map((entry) => {
      const changeable = entry.changeable === true;
      // On profiles made on the control plane (`sbx profile add --control`), `changeable` can be
      // true for the maker or an admin while `scope` is null (settingLayer only checks team files);
      // those writes change the profile itself for everyone.
      const scope: "yours" | "team" | null | undefined =
        entry.scope === "yours" || entry.scope === "team"
          ? entry.scope
          : entry.scope === null
            ? changeable
              ? "team"
              : null
            : undefined;
      return {
        setting:
          typeof entry.setting === "string"
            ? entry.setting
            : `${String(section.name ?? "")}.${String(entry.key ?? "")}`,
        value: entry.value,
        from: String(entry.from ?? ""),
        changeable,
        ...(scope !== undefined ? { scope } : {}),
        ...(typeof entry.about === "string" ? { about: entry.about } : {}),
      };
    }),
  );
  const stored =
    (source !== undefined && source.includes("(made on its control plane")) ||
    settings.some((entry) => entry.from.startsWith("profile ("));
  return {
    settings,
    ...(typeof document.admin === "boolean" ? { admin: document.admin } : {}),
    ...(stored ? { stored: true } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

/** `sbx profile settings NAME --json`, one entry for each setting. */
export function parseProfileSettings(stdout: string): ReadonlyArray<SandboxProfileSetting> {
  return parseProfileSettingsDocument(stdout).settings;
}

/** `sbx team ls --json`: who may sign in to the control plane, and whether the caller is an admin. */
export function parseTeamDocument(stdout: string): SandboxTeamResult {
  let document: {
    members?: unknown;
    allowDomain?: unknown;
    programs?: unknown;
    you?: unknown;
    admin?: unknown;
  };
  try {
    document = JSON.parse(stdout.trim()) as typeof document;
  } catch {
    throw failure("The control plane's team list could not be read.");
  }
  const members: SandboxTeamMember[] = Array.isArray(document.members)
    ? document.members.flatMap((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) return [];
        const raw = entry as Record<string, unknown>;
        if (typeof raw.email !== "string") return [];
        return [
          {
            email: raw.email,
            name: typeof raw.name === "string" ? raw.name : null,
            admin: raw.admin === true,
            from: typeof raw.from === "string" ? raw.from : "control plane",
            ...(typeof raw.by === "string" ? { by: raw.by } : {}),
            ...(typeof raw.at === "string" ? { at: raw.at } : {}),
          },
        ];
      })
    : [];
  const programs: SandboxTeamProgram[] = Array.isArray(document.programs)
    ? document.programs.flatMap((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) return [];
        const raw = entry as Record<string, unknown>;
        if (typeof raw.name !== "string") return [];
        return [{ name: raw.name, issuer: typeof raw.issuer === "string" ? raw.issuer : "" }];
      })
    : [];
  return {
    members,
    ...(typeof document.allowDomain === "string" ? { allowDomain: document.allowDomain } : {}),
    programs,
    you: typeof document.you === "string" ? document.you : "",
    admin: document.admin === true,
  };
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
