export type PiTasksScope = "memory" | "session" | "session-global" | "project";

export interface PiTasksConfig {
  readonly taskScope?: unknown;
}

export interface PiTaskRecord {
  readonly id: string;
  readonly subject: string;
  readonly description: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly activeForm?: unknown;
  readonly owner?: unknown;
  readonly metadata?: unknown;
  readonly blocks?: unknown;
  readonly blockedBy?: unknown;
  readonly createdAt?: unknown;
  readonly updatedAt?: unknown;
}

export function piTasksScope(configs: ReadonlyArray<PiTasksConfig | undefined>): PiTasksScope {
  let scope: PiTasksScope = "session";
  for (const config of configs) {
    const value = config?.taskScope;
    if (
      value === "memory" ||
      value === "session" ||
      value === "session-global" ||
      value === "project"
    ) {
      scope = value;
    }
  }
  return scope;
}

export function parsePiTasksConfigText(text: string): PiTasksConfig {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as PiTasksConfig)
      : {};
  } catch {
    return {};
  }
}

export function piSessionIdFromSessionFile(sessionFile: string): string | undefined {
  const base = sessionFile.split(/[\\/]/).pop() ?? "";
  const match = /^[^_]+_([^_]+)\.jsonl$/.exec(base);
  return match?.[1];
}

export function piTasksProjectKey(cwd: string): string {
  const resolved = cwd.replace(/\\/g, "/");
  return `--${resolved.replace(/^\/+/, "").replace(/[/\\:]/g, "-")}--`;
}

export function piSessionTaskFileCandidates(options: {
  readonly cwd: string;
  readonly sessionId: string;
  readonly scope: "session" | "session-global";
  readonly agentDir: string;
}): ReadonlyArray<string> {
  const workspace = `${options.cwd}/.pi/tasks/tasks-${options.sessionId}.json`;
  if (options.scope === "session") return [workspace];
  return [
    workspace,
    `${options.agentDir}/tasks/sessions/${piTasksProjectKey(options.cwd)}/tasks-${options.sessionId}.json`,
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function parsePiTasksStoreText(text: string): ReadonlyArray<PiTaskRecord> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.tasks)) return undefined;
  const tasks: Array<PiTaskRecord> = [];
  for (const raw of parsed.tasks) {
    if (!isRecord(raw)) continue;
    const id = nonEmpty(raw.id);
    const subject = nonEmpty(raw.subject);
    const status = raw.status;
    if (
      id === undefined ||
      subject === undefined ||
      (status !== "pending" && status !== "in_progress" && status !== "completed")
    ) {
      continue;
    }
    tasks.push({
      id,
      subject,
      description: typeof raw.description === "string" ? raw.description : "",
      status,
      activeForm: raw.activeForm,
      owner: raw.owner,
      metadata: raw.metadata,
      blocks: raw.blocks,
      blockedBy: raw.blockedBy,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    });
  }
  return tasks;
}
