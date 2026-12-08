interface SyncPullFields {
  readonly number: number;
  readonly state: string;
  readonly draft?: boolean;
  readonly labels?: ReadonlyArray<{ readonly name?: string }>;
  readonly head: {
    readonly ref: string;
    readonly sha: string;
    readonly repo?: { readonly full_name?: string } | null;
  };
}

interface ResolveContext {
  readonly repo: { readonly owner: string; readonly repo: string };
  readonly payload: Record<string, unknown>;
  readonly serverUrl?: string;
  readonly runId?: number;
}

interface ResolveCore {
  info(message: string): void;
  setOutput(name: string, value: string): void;
}

type ResolveGithub = unknown;

type Sleep = (ms: number) => Promise<void>;

export const ATTEMPT_CAP: number;

export function isSyncPull(pull: SyncPullFields, repository: string): boolean;

export function findSyncPull(params: {
  github: ResolveGithub;
  context: ResolveContext;
  prNumber?: number;
}): Promise<{ number: number; sha: string; branch: string } | undefined>;

export function chooseAction(params: {
  mergeable: boolean | null;
  checks?: { status: string; conclusion: string | null };
}): "resolve-conflict" | "resolve-checks" | "merge" | "none";

export function countAttempts(
  comments: ReadonlyArray<{ user: { login: string } | null; body?: string }>,
  tag: string,
): number;

export function decide(params: {
  github: ResolveGithub;
  context: ResolveContext;
  core: ResolveCore;
  pr: number;
  tag: string;
  manual: boolean;
  sleep?: Sleep;
}): Promise<void>;

export function mergeSyncPull(params: {
  github: ResolveGithub;
  context: ResolveContext;
  core: ResolveCore;
  pr: number;
  sha: string;
  tag: string;
}): Promise<void>;

export function cancelInheritedRuns(params: {
  github: ResolveGithub;
  context: ResolveContext;
  core: ResolveCore;
  sha: string;
  sleep?: Sleep;
}): Promise<void>;
