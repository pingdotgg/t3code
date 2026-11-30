import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  ANOTHER_ADDRESS,
  type LinkableMachine,
  linkableMachines,
  linkDestination,
  linkRequestAnswerInput,
  linkRequestDefaultAccess,
  linkRequestDisplay,
  linkRequestFailureMessage,
  linkRequestInitialMachine,
  type LinkRequestItem,
  linkRequestTarget,
  rankMachinesByHint,
} from "@t3tools/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { T3UIKit } from "app-t3uikit";
import { msg } from "gt-i18n";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Result from "effect/Result";
import { useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "react-nitro-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { mintPairingCodeOn, peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MACHINE_SYMBOLS } from "../settings/EnvironmentRows.tsx";
import {
  Card,
  RequestError,
  RequestField,
  RequestNote,
  RequestOutcome,
  RequestTitle,
} from "./RequestCards.tsx";

/** apps/mobile's LINK_ACCESS_CHOICES: read-only, then the runtime modes. */
const LINK_ACCESS_CHOICES: ReadonlyArray<{
  readonly access: AuthMcpClientAccess;
  readonly label: string;
  readonly description: string;
}> = [
  {
    access: "read-only",
    label: msg("Read only"),
    description: msg("Read projects and threads. Cannot start, message or change anything."),
  },
  {
    access: "approval-required",
    label: msg("Supervised"),
    description: msg("Ask before commands and file changes."),
  },
  {
    access: "auto-accept-edits",
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  {
    access: "auto",
    label: msg("Auto"),
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  {
    access: "full-access",
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
];

const accessLabel = (access: AuthMcpClientAccess, resolve: MessageResolver) => {
  const label = LINK_ACCESS_CHOICES.find((choice) => choice.access === access)?.label;
  return label === undefined ? access : resolve(label);
};

/** Whether the agent left the machine for the user to pick. */
const picksMachine = (item: LinkRequestItem) =>
  item.environmentId === undefined && item.url === undefined;

const declineOptions = { reportFailure: false, reportDefect: false } as const;

/**
 * Feed card for a link an agent asked the user to make. The user picks the access in a sheet;
 * the pairing code lives only in that sheet's ref and the RPC payload, never in state or logs.
 */
export function LinkRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "link_request") return null;
  const display = linkRequestDisplay(item, visibility, (access) => accessLabel(access, m), m);
  if (display.kind === "pending") {
    return <PendingLinkRequest environmentId={props.environmentId} item={item} />;
  }
  return (
    <RequestOutcome
      icon={
        display.kind === "pending-elsewhere"
          ? "link"
          : display.outcome === "linked"
            ? "checkmark"
            : display.outcome === "failed"
              ? "xmark"
              : "minus"
      }
      label={display.label}
    />
  );
}

function PendingLinkRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canAnswer = useAtomValue(
    peerLinkEnvironment.answerRequest.permissionAtom(props.environmentId),
  );
  const decline = async () => {
    const input = linkRequestAnswerInput(item, { type: "decline" });
    if (input === null) return;
    setDeclining(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      peerLinkEnvironment.answerRequest,
      { environmentId: props.environmentId, input },
      declineOptions,
    ).finally(() => setDeclining(false));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(linkRequestFailureMessage(squashAtomCommandFailure(result), mNow));
    }
  };

  return (
    <Card>
      <RequestTitle
        title={
          item.url === undefined
            ? m(msg("Link a machine to this environment"))
            : m(msg("Link {target} to this environment", { target: linkDestination(item.url) }))
        }
        detail={item.reason}
      />
      <RequestError message={error} />
      {canAnswer ? (
        <>
          <Button
            label={picksMachine(item) ? m(msg("Choose machine…")) : m(msg("Review link…"))}
            tone="primary"
            fullWidth
            disabled={declining}
            onPress={() => openLinkRequestSheet({ environmentId: props.environmentId, item })}
          />
          <View layout={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <Pressable
              onPress={() => {
                if (!declining) void decline();
              }}
              layout={{ padding: 4 }}
              style={{ opacity: declining ? 0.5 : 1 }}
            >
              <Text fontSize={12} color={theme.muted}>
                {m(msg("Decline", { $context: "verb, refuses the link request" }))}
              </Text>
            </Pressable>
          </View>
        </>
      ) : (
        <RequestNote>
          {m(msg("Only a session that manages access here can answer this."))}
        </RequestNote>
      )}
    </Card>
  );
}

type SheetTarget = { readonly environmentId: EnvironmentId; readonly item: LinkRequestItem };

// One native sheet, reused; `session` tells an answer that lands after a close not to dismiss.
const sheetTargetAtom = Atom.make<(SheetTarget & { readonly session: number }) | null>(null).pipe(
  Atom.keepAlive,
);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

function openLinkRequestSheet(target: SheetTarget) {
  const session = ++sessions;
  appAtomRegistry.set(sheetTargetAtom, { ...target, session });
  // Connect hosts are listed only once something asked for them, so ask on open.
  const discovery = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
  if (discovery.environments.size === 0 && !discovery.refreshing) {
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      reportFailure: false,
    });
  }
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <LinkSheetContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  const title =
    picksMachine(target.item) || target.item.url === undefined
      ? mNow(msg("Link a machine"))
      : mNow(msg("Link {targetName}", { targetName: linkDestination(target.item.url) }));
  uikit().presentSheet(
    sheet,
    title,
    "",
    [],
    () => {},
    () => {},
    () => {
      if (appAtomRegistry.get(sheetTargetAtom)?.session === session) {
        appAtomRegistry.set(sheetTargetAtom, null);
      }
    },
  );
}

function closeLinkRequestSheet(session: number) {
  if (appAtomRegistry.get(sheetTargetAtom)?.session !== session) return;
  appAtomRegistry.set(sheetTargetAtom, null);
  uikit().dismissSheet();
}

function LinkSheetContent() {
  const target = useAtomValue(sheetTargetAtom);
  // Keyed by session: each opening starts with its own choices and an empty code.
  return target === null ? null : (
    <LinkRequestSheet
      key={target.session}
      environmentId={target.environmentId}
      item={target.item}
      onClose={() => closeLinkRequestSheet(target.session)}
    />
  );
}

const NO_PREPARED_CONNECTION = Atom.make(Option.none<unknown>());

/** apps/mobile's useLinkableMachines: the user's other machines, Connect-only ones included. */
function useLinkableMachines(environmentId: EnvironmentId): ReadonlyArray<LinkableMachine> {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const links = useAtomValue(peerLinkEnvironment.list({ environmentId, input: {} }));
  return linkableMachines({
    environments: [...presentations.entries()].map(([id, presentation]) => ({
      ...presentation,
      environmentId: id,
    })),
    threadEnvironmentId: environmentId,
    links: AsyncResult.getOrElse(links, () => null)?.links ?? [],
    connect: discovery.environments,
  });
}

function LinkRequestSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const pickMachine = picksMachine(item);
  const machines = rankMachinesByHint(useLinkableMachines(props.environmentId), item.hint);
  const [choice, setChoice] = useState<string | null>(null);
  const [address, setAddress] = useState(item.url ?? "");
  const [access, setAccess] = useState<AuthMcpClientAccess>(() => linkRequestDefaultAccess(item));
  // A credential: kept out of state, so only whether one is typed re-renders.
  const pairingCode = useRef("");
  const [hasCode, setHasCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mintFailed, setMintFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const selected = choice ?? linkRequestInitialMachine(item, machines);
  const target = linkRequestTarget(item, machines, selected);
  const targetName =
    target.kind === "machine"
      ? target.label
      : item.url === undefined
        ? null
        : linkDestination(item.url);
  const targetId = target.kind === "machine" ? target.environmentId : null;
  const connected = useAtomValue(
    targetId === null
      ? NO_PREPARED_CONNECTION
      : environmentSession.preparedConnectionValueAtom(targetId),
  );
  const mayMint = useEnvironmentScope(targetId, AuthAccessWriteScope);
  const needsAddress =
    target.kind === "address" || (target.kind === "machine" && target.urls.length === 0);
  // This phone mints a code there when it is connected with a session that may create pairing
  // links, and only for its own addresses: anything can answer as that machine at one typed in,
  // so that one gets a code the user fetched.
  const canMint =
    targetId !== null &&
    !needsAddress &&
    Option.isSome(connected) &&
    mayMint &&
    !mintFailed.has(targetId);
  const useExisting = target.kind === "machine" && target.linked;
  const ready =
    target.kind !== "none" &&
    (useExisting || ((!needsAddress || address.trim().length > 0) && (canMint || hasCode)));

  const prepareAnswer = async () => {
    if (target.kind === "none") return null;
    if (target.kind === "machine" && target.linked) {
      return linkRequestAnswerInput(item, {
        type: "use-existing",
        environmentId: target.environmentId,
      });
    }
    let code = pairingCode.current;
    if (canMint && targetId !== null) {
      const minted = await mintPairingCodeOn(targetId, access);
      if (Result.isFailure(minted)) {
        setMintFailed((failed) => new Set(failed).add(targetId));
        setError(linkRequestFailureMessage(minted.failure, mNow));
        return null;
      }
      code = minted.success;
    }
    return linkRequestAnswerInput(item, {
      type: "link",
      target: target.kind === "machine" && target.urls.length > 0 ? target : { url: address },
      access,
      pairingCode: code,
    });
  };

  const submit = async () => {
    if (inFlight.current || target.kind === "none") return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const input = await prepareAnswer();
    const result =
      input === null
        ? null
        : await runAtomCommand(
            appAtomRegistry,
            peerLinkEnvironment.answerRequest,
            { environmentId: props.environmentId, input },
            // The failure cause holds the request, and with it the code; keep it out of the console.
            declineOptions,
          );
    inFlight.current = false;
    setBusy(false);
    if (result === null) return;
    if (result._tag === "Success") {
      pairingCode.current = "";
      props.onClose();
    } else if (!isAtomCommandInterrupted(result)) {
      setError(linkRequestFailureMessage(squashAtomCommandFailure(result), mNow));
    }
  };

  return (
    <ScrollPage
      gap={20}
      paddingTop={20}
      paddingBottom={20}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <View layout={{ gap: 4 }}>
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {m(
            msg(
              "Agents here can then launch, message and wait on threads there. It appears under Authorized clients in that machine's Sharing & access, where it can be revoked.",
            ),
          )}
        </Text>
        {item.url !== undefined && target.kind === "machine" ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={1}>
            {item.url}
          </Text>
        ) : null}
      </View>
      {needsAddress && !useExisting && address.trim() ? (
        <View
          layout={{ gap: 4, padding: 12, borderWidth: 1 }}
          style={{
            background: theme.warningBackground,
            borderColor: theme.warningBorder,
            cornerRadius: 12,
          }}
        >
          <Text fontSize={14} fontWeight="bold" color={theme.warningForeground}>
            {m(msg("Check this address"))}
          </Text>
          <Text fontSize={12} lineHeight={17} color={theme.warningForeground}>
            {m(
              msg(
                "This app cannot confirm it is one of your machines. The pairing code you paste is sent there.",
              ),
            )}
          </Text>
          <Text fontSize={12} lineHeight={17} color={theme.warningForeground}>
            {linkDestination(address)}
          </Text>
        </View>
      ) : null}
      {pickMachine ? (
        <GroupedSection title={m(msg("Machine"))}>
          {[
            ...machines.map((machine) => (
              <MachineRow
                key={machine.environmentId}
                machine={machine}
                selected={selected === machine.environmentId}
                disabled={busy}
                onPress={() => {
                  setChoice(machine.environmentId);
                  setError(null);
                }}
              />
            )),
            <ChoiceRow
              key={ANOTHER_ADDRESS}
              icon="globe"
              title={m(msg("Another address…"))}
              subtitle={m(
                msg("Link a machine this app does not know, by its https or Tailscale address."),
              )}
              selected={selected === ANOTHER_ADDRESS}
              disabled={busy}
              onPress={() => {
                setChoice(ANOTHER_ADDRESS);
                setError(null);
              }}
            />,
          ]}
        </GroupedSection>
      ) : null}
      {needsAddress && item.url === undefined ? (
        <View layout={{ gap: 8 }}>
          <RequestField
            placeholder="https://machine.tailnet.ts.net"
            defaultValue={address}
            editable={!busy}
            onChange={setAddress}
          />
          {target.kind === "machine" ? (
            <RequestNote>
              {m(
                msg(
                  "This app has no address for {label} that another machine can reach. Enter its https or Tailscale address.",
                  { label: target.label },
                ),
              )}
            </RequestNote>
          ) : null}
        </View>
      ) : null}
      {useExisting ? (
        <Text fontSize={14} lineHeight={20} color={theme.muted}>
          {m(
            msg(
              "This environment is already linked to {targetName}. The agent can use that link as it is; change its access in Settings → Environments.",
              { targetName },
            ),
          )}
        </Text>
      ) : target.kind === "none" ? null : (
        <>
          {canMint ? null : (
            <View layout={{ gap: 8 }}>
              <RequestField
                placeholder={m(msg("Paste the code"))}
                editable={!busy}
                onChange={(text) => {
                  pairingCode.current = text;
                  setHasCode(text.trim().length > 0);
                }}
              />
              <RequestNote>
                {targetName === null
                  ? m(
                      msg(
                        "Create a link on a machine: Settings → Sharing & access → Authorized clients → Create link, then paste its code here.",
                      ),
                    )
                  : m(
                      msg(
                        "Create a link on {targetName}: Settings → Sharing & access → Authorized clients → Create link, then paste its code here.",
                        { targetName },
                      ),
                    )}
              </RequestNote>
            </View>
          )}
          <GroupedSection title={m(msg("What agents here may do there"))}>
            {LINK_ACCESS_CHOICES.map((option) => (
              <ChoiceRow
                key={option.access}
                title={m(option.label)}
                subtitle={m(option.description)}
                selected={option.access === access}
                disabled={busy}
                onPress={() => setAccess(option.access)}
              />
            ))}
          </GroupedSection>
          <RequestNote>
            {m(
              msg(
                "An agent here never gets more there than its own mode here either. Threads it starts there cannot change that environment's own threads, projects or settings.",
              ),
            )}
          </RequestNote>
        </>
      )}
      <RequestError message={error} />
      <View layout={{ gap: 8 }}>
        <Button
          label={
            busy
              ? m(msg("Linking…"))
              : useExisting
                ? m(msg("Use this link"))
                : m(msg("Link", { $context: "verb, confirms linking the machine" }))
          }
          tone="primary"
          fullWidth
          disabled={busy || !ready}
          onPress={() => void submit()}
        />
        <Button
          label={m(msg("Cancel"))}
          tone="secondary"
          fullWidth
          disabled={busy}
          onPress={props.onClose}
        />
      </View>
    </ScrollPage>
  );
}

function ChoiceRow(props: {
  readonly icon?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      {props.icon === undefined ? null : (
        <Icon name={props.icon} size={18} color={theme.secondary} />
      )}
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={1}>
          {props.title}
        </Text>
        {props.subtitle === undefined ? null : (
          <Text fontSize={14} color={theme.secondary}>
            {props.subtitle}
          </Text>
        )}
      </View>
      {props.selected ? <Icon name="checkmark" size={17} color={theme.primary} /> : null}
    </Pressable>
  );
}

/** One machine in the sheet's list: its glyph, name, and whether it is linked or reachable. */
function MachineRow(props: {
  readonly machine: LinkableMachine;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const { machine } = props;
  const status = machine.linked
    ? m(msg("Linked"))
    : machine.connected
      ? undefined
      : machine.connectOnly
        ? "T3 Connect"
        : m(msg("Not connected"));
  return (
    <ChoiceRow
      icon={MACHINE_SYMBOLS[machine.machine]}
      title={machine.label}
      {...(status === undefined ? {} : { subtitle: status })}
      selected={props.selected}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}
