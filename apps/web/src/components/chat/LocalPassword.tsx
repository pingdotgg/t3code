import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  localPasswordDestination,
  localPasswordError,
  localPasswordPending,
  type LocalPasswordDestination,
  type SecretRequestItem,
} from "@t3tools/client-runtime/secret-request";
import {
  DesktopLogin,
  type DesktopBridge,
  type DesktopPasswordAction,
  type DesktopPasswordResult,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useContext, useLayoutEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { environmentSession } from "../../state/session";
import { environmentThreadShells, environmentThreadStateAtom } from "../../state/threads";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const isLogin = Schema.is(DesktopLogin);
type Invoke = NonNullable<DesktopBridge["localPassword"]>;
type Linked = Extract<DesktopPasswordResult, { type: "linked" }>;

export function LocalPassword({
  environmentId,
  item,
  invoke,
  onSend,
  onInterrupted,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly invoke: Invoke;
  readonly onInterrupted: () => void;
  readonly onSend: (password: string, generation: number) => void;
}) {
  const registry = useContext(RegistryContext);
  const connectionAtom = environmentSession.localPasswordConnectionAtom(environmentId);
  const shellAtom = environmentThreadShells.threadShellAtom(
    scopeThreadRef(environmentId, item.threadId),
  );
  const threadAtom = environmentThreadStateAtom(environmentId, item.threadId);
  const pending = useAtomValue(threadAtom, (result) => localPasswordPending(item, result));
  const current = useAtomValue(connectionAtom);
  const shell = useAtomValue(shellAtom);
  const destination =
    pending && current
      ? localPasswordDestination(item, current.connection, current.session, shell)
      : null;
  if (!current || !destination) return null;
  return (
    <MainWindowOnly>
      <LoginChoice
        key={JSON.stringify([current.generation, destination.key])}
        destination={destination}
        invoke={invoke}
        onInterrupted={onInterrupted}
        onSend={(password) => {
          const live = registry.get(connectionAtom);
          if (
            !localPasswordPending(item, registry.get(threadAtom)) ||
            live?.generation !== current.generation ||
            localPasswordDestination(item, live.connection, live.session, registry.get(shellAtom))
              ?.key !== destination.key
          ) {
            onInterrupted();
            return;
          }
          onSend(password, live.generation);
        }}
      />
    </MainWindowOnly>
  );
}

/**
 * A thread pop-out is drawn by this page. Native password actions answer only while the main
 * window is focused, so that window is where the login controls belong.
 */
export function MainWindowOnly({ children }: { readonly children: ReactNode }) {
  if (useOwnerWindow() !== window) {
    return (
      <p className="border-t border-border px-1 pt-2 text-xs text-foreground">
        <T>Return to the main window to use 1Password for this request.</T>
      </p>
    );
  }
  return children;
}

export function LoginChoice({
  destination,
  invoke,
  onSend,
  onInterrupted,
}: {
  readonly destination: LocalPasswordDestination;
  readonly invoke: Invoke;
  readonly onInterrupted: () => void;
  readonly onSend: (password: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, projectId, host, route } = destination;
  const [linked, setLinked] = useState<Linked | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const pending = useRef(false);
  const interrupted = useRef<(() => void) | null>(null);
  const lookup = useRef(0);
  const refreshStatus = useStableCallback(() => {
    if (pending.current) return;
    const id = ++lookup.current;
    void invoke({ scope: { environmentId, projectId, host, route }, action: { type: "status" } })
      .then((result) => {
        if (id === lookup.current) setLinked(result.type === "linked" ? result : null);
      })
      .catch(() => {
        if (id === lookup.current) setLinked(null);
      })
      .finally(() => {
        if (id === lookup.current) setBusy(false);
      });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read only the local label and invalidate outstanding native callbacks on card removal.
  useLayoutEffect(() => {
    mounted.current = true;
    refreshStatus();
    window.addEventListener("focus", refreshStatus);
    return () => {
      window.removeEventListener("focus", refreshStatus);
      mounted.current = false;
      lookup.current++;
      interrupted.current?.();
      interrupted.current = null;
    };
  }, [refreshStatus]);
  const unavailable = gt`Couldn’t use this login. Check 1Password and Touch ID on this Mac.`;
  async function run(action: DesktopPasswordAction["action"]) {
    if (pending.current || busy || !document.hasFocus()) return;
    lookup.current++;
    pending.current = true;
    if (action.type === "send") interrupted.current = onInterrupted;
    setBusy(true);
    setError(null);
    const result = await invoke({ scope: { environmentId, projectId, host, route }, action }).catch(
      () => ({ type: "unavailable" }) as const,
    );
    pending.current = false;
    if (!mounted.current) return;
    const lostFocus = result.type === "filled" && action.type === "send" && !document.hasFocus();
    interrupted.current = null;
    if (result.type === "cancelled") {
      refreshStatus();
      return;
    }
    setBusy(false);
    if (lostFocus) {
      onInterrupted();
      return;
    }
    if (result.type === "filled" && action.type === "send") {
      const problem = localPasswordError(result.value, m);
      if (problem) setError(problem);
      else onSend(result.value);
    } else if (result.type === "linked" || result.type === "empty") {
      setLinked(result.type === "linked" ? result : null);
      setEditing(false);
    } else if (result.type === "unavailable") setError(unavailable);
  }
  const fields = {
    label: gt`Login label`,
    account: gt`Account ID`,
    vault: gt`Vault ID`,
    item: gt`Item ID`,
  };
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  function link() {
    const login = Object.fromEntries(
      Object.keys(fields).map((key) => [key, inputs.current[key]?.value.trim()]),
    );
    if (!isLogin(login)) {
      setError(gt`Use a short label and three 26-character IDs.`);
      return;
    }
    void run({ type: "link", login });
  }
  return (
    <div className="grid gap-2 border-t border-border px-1 pt-2 text-xs text-muted-foreground">
      {linked || editing ? (
        <>
          <div className="wrap-anywhere text-foreground">
            <bdi>{destination.label}</bdi> · {host} · {route}
          </div>
          <div className="wrap-anywhere">
            <bdi>{environmentId}</bdi> · <bdi>{destination.threadTitle}</bdi>
          </div>
          <p>{gt`This host receives the password and may store it.`}</p>
        </>
      ) : null}
      {editing ? (
        <>
          <p>{gt`1Password may temporarily authorize access to your whole account. T3 requests only the linked password.`}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {Object.entries(fields).map(([key, label]) => (
              <label key={key}>
                {label}
                <Input
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  ref={(node) => {
                    inputs.current[key] = node;
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.preventDefault();
                  }}
                />
              </label>
            ))}
          </div>
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={link}>{gt`Link login`}</Button>
            <Button
              type="button"
              size="sm"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setError(null);
              }}
            >{gt`Cancel`}</Button>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {linked ? (
            <>
              <span className="wrap-anywhere text-foreground">
                <bdi>{linked.label}</bdi>
              </span>
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => void run({ type: "send", revision: linked.revision })}
              >{gt`Send once with Touch ID`}</Button>
              <Button
                type="button"
                size="sm"
                variant="ghost-muted"
                disabled={busy}
                onClick={() => void run({ type: "forget" })}
              >{gt`Forget`}</Button>
            </>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => {
              setEditing(true);
              setError(null);
            }}
          >
            {linked ? gt`Change login` : gt`Link 1Password on this Mac`}
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
