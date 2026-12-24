import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

const SANDBOX_OPERATION_LOG_LINES = 80;

export interface SandboxOperation {
  readonly kind: "create" | "open" | "connect-all";
  readonly sandboxName: string | null;
  readonly phase: "running" | "failed";
  readonly message: string;
  readonly logs: ReadonlyArray<string>;
}

/** The one sandbox operation in progress or just failed, shown wherever sandboxes are managed. */
export const sandboxOperationAtom = Atom.make<SandboxOperation | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:sandbox-operation"),
);

/** Runs one sandbox operation at a time and publishes its progress to `sandboxOperationAtom`. */
export function createSandboxOperations(registry: AtomRegistry.AtomRegistry) {
  let running: AbortController | null = null;

  return {
    cancel: () => running?.abort(),
    /** Clears an operation that failed; one still running stays. */
    dismiss: () => {
      if (registry.get(sandboxOperationAtom)?.phase === "failed") {
        registry.set(sandboxOperationAtom, null);
      }
    },
    /** Starts an operation, or returns null while another is running. */
    begin: (operation: Pick<SandboxOperation, "kind" | "sandboxName" | "message">) => {
      if (running !== null) return null;
      const abort = new AbortController();
      running = abort;
      registry.set(sandboxOperationAtom, { ...operation, phase: "running", logs: [] });
      const update = (change: (current: SandboxOperation) => SandboxOperation) => {
        if (running !== abort) return;
        registry.update(sandboxOperationAtom, (current) => (current ? change(current) : current));
      };
      return {
        signal: abort.signal,
        stage: (message: string) => update((current) => ({ ...current, message })),
        log: (line: string | undefined) => {
          const trimmed = line?.trimEnd();
          // A pairing link is a credential: it is used, not shown.
          if (!trimmed || /pairing url|\/pair[#?]/i.test(trimmed)) return;
          update((current) => ({
            ...current,
            logs: [...current.logs, trimmed].slice(-SANDBOX_OPERATION_LOG_LINES),
          }));
        },
        /** Ends the operation: a message keeps it on screen as failed, none clears it. */
        finish: (failure?: string) => {
          if (running !== abort) return;
          running = null;
          registry.update(sandboxOperationAtom, (current): SandboxOperation | null =>
            failure === undefined || current === null
              ? null
              : { ...current, phase: "failed", message: failure },
          );
        },
      };
    },
  };
}
