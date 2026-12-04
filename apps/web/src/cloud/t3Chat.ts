import { useAtomValue } from "@effect/atom-react";
import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { callAsAccount } from "@t3tools/client-runtime/live-agents";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  RelayT3ChatAccount,
  type RelayT3ChatAccount as T3ChatAccount,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { AsyncResult, Atom } from "effect/reactivity";

import type { DbConnection } from "@t3tools/spacetime-relay/bindings";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useRelayEnvironmentDiscovery } from "../state/environments";
import { resolveCloudPublicConfig } from "./publicConfig";

const { url, database } = resolveCloudPublicConfig().spacetime;

const asAccount = <A>(call: (conn: DbConnection) => Promise<A>) =>
  url
    ? callAsAccount(
        { url, database, readSession: () => appAtomRegistry.get(managedRelaySessionAtom) },
        call,
      )
    : Effect.fail(
        new ConnectionBlockedError({
          reason: "configuration",
          detail: "T3CODE_SPACETIME_URL is not configured.",
        }),
      );

const decodeAccount = Schema.decodeUnknownEffect(Schema.fromJsonString(RelayT3ChatAccount));

/** The signed-in account's T3 Chat link and tunnel cap, read again on `refreshT3ChatAccount`. */
const t3ChatAccountAtom = Atom.family((accountId: string) =>
  Atom.make(
    asAccount((conn) => conn.procedures.t3ChatAccount({})).pipe(
      Effect.flatMap(decodeAccount),
      Effect.map((account): T3ChatAccount | null => account),
    ),
  ).pipe(Atom.keepAlive, Atom.withLabel(`t3chat-account:${accountId}`)),
);

type AccountResult = Atom.Type<ReturnType<typeof t3ChatAccountAtom>>;

const EMPTY_ACCOUNT_ATOM: Atom.Atom<AccountResult> = Atom.make<AccountResult>(
  AsyncResult.success(null),
).pipe(Atom.keepAlive, Atom.withLabel("t3chat-account:none"));

export function refreshT3ChatAccount() {
  const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
  if (accountId) appAtomRegistry.refresh(t3ChatAccountAtom(accountId));
}

export function useT3ChatAccount() {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const result = useAtomValue(accountId ? t3ChatAccountAtom(accountId) : EMPTY_ACCOUNT_ATOM);
  const failure = AsyncResult.isFailure(result) ? Cause.squash(result.cause) : null;
  return {
    accountId,
    data: AsyncResult.getOrElse(result, () => null),
    error: failure ? errorText(failure) : null,
    isPending: AsyncResult.isWaiting(result) || AsyncResult.isInitial(result),
    refresh: refreshT3ChatAccount,
  };
}

function errorText(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "object" && error !== null && "detail" in error) {
    return String(error.detail);
  }
  return m(msg("Could not reach T3 Connect."));
}

// Rejects with an Error whose message is the text to show.
async function run<A, E>(effect: Effect.Effect<A, E>) {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw new Error(errorText(Cause.squash(exit.cause)));
}

/** Opens a T3 Chat link request; resolves to the URL to confirm it on. */
export const startT3ChatLink = () => run(asAccount((conn) => conn.procedures.startT3ChatLink({})));

export const unlinkT3Chat = () =>
  run(asAccount((conn) => conn.procedures.unlinkT3Chat({}).then(() => undefined)));

/** How this account can raise its tunnel cap: link T3 Chat, or upgrade the linked plan. */
export type ManagedTunnelUpgrade = "link" | "pro" | "premier" | null;

function tunnelUpgrade(account: T3ChatAccount): ManagedTunnelUpgrade {
  if (account.override || !account.available) return null;
  switch (account.link?.plan) {
    case "premier":
      return null;
    case "pro":
      return "premier";
    case "free":
      return "pro";
    case undefined:
      return "link";
  }
}

/** Managed tunnels on this account and its cap. Null fields are still loading, failed or off. */
export function useManagedTunnelUsage() {
  const discovery = useRelayEnvironmentDiscovery();
  const account = useT3ChatAccount();
  const used =
    discovery.account === null || !discovery.listed
      ? null
      : Array.from(discovery.environments.values()).filter(
          (environment) => environment.endpoint.providerKind === "cloudflare_tunnel",
        ).length;
  const listing = discovery.account !== null && !discovery.listed && Option.isNone(discovery.error);
  return {
    used,
    limit: account.data?.maxTunnels ?? null,
    upgrade: account.data ? tunnelUpgrade(account.data) : null,
    // The first load only, so a refresh keeps the meter instead of flickering.
    loading: listing || (account.accountId !== null && account.data === null && account.isPending),
    refresh: refreshT3ChatAccount,
  };
}
