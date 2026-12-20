import { useUiTranslation } from "../../lib/useUiTranslation";
import { useAtomValue } from "@effect/atom-react";
import {
  ANOTHER_ADDRESS,
  type LinkableMachine,
  linkDestination,
  type LinkPairing,
  type LinkPairingInput,
  linkPairing,
  staleLinkChoices,
  linkPairingNotice,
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
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, View, type ColorValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import type { MessageResolver } from "../../i18n/messages";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { sshEnvironments } from "../../state/sshEnvironments";
import {
  useEnvironmentScope,
  useEnvironmentScopeDenied,
  usePreparedConnection,
} from "../../state/session";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { RUNTIME_MODE_CHOICES } from "./thread-settings-options";

/** The same five levels as web's access picker: read-only, then the runtime modes. */
export const LINK_ACCESS_CHOICES: ReadonlyArray<{
  readonly access: AuthMcpClientAccess;
  readonly label: string;
  readonly description: string;
}> = [
  {
    access: "read-only",
    label: msg("Read only"),
    description: msg("Read projects and threads. Cannot start, message or change anything."),
  },
  ...RUNTIME_MODE_CHOICES.map((choice) => ({ ...choice, access: choice.mode })),
];
const accessLabel = (access: AuthMcpClientAccess, resolve: MessageResolver) => {
  const label = LINK_ACCESS_CHOICES.find((choice) => choice.access === access)?.label;
  return label === undefined ? access : resolve(label);
};

const LINK_SYMBOL: AppSymbolName = { ios: "link", android: "desktop_windows" };

/** Whether the agent left the machine for the user to pick. */
const picksMachine = (item: LinkRequestItem) =>
  item.environmentId === undefined && item.url === undefined;

/**
 * Feed card for a link an agent asked the user to make. The user picks the
 * access in a sheet; the pairing code lives only in that sheet's state and
 * the RPC payload, and is never logged, alerted, or persisted.
 */
export function LinkRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "link_request") return null;
  const display = linkRequestDisplay(item, visibility, (access) => accessLabel(access, m), m);
  if (display.kind === "pending") {
    return <PendingLinkRequest environmentId={props.environmentId} item={item} />;
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? LINK_SYMBOL
      : display.outcome === "linked"
        ? "checkmark"
        : display.outcome === "failed"
          ? "xmark"
          : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {display.label}
      </Text>
    </View>
  );
}

function PendingLinkRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
}) {
  const t = useUiTranslation();

  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const [open, setOpen] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useAtomCommand(peerLinkEnvironment.answerRequest, {
    label: "decline link request",
    reportFailure: false,
    reportDefect: false,
  });
  const canAnswer = useAtomValue(
    peerLinkEnvironment.answerRequest.permissionAtom(props.environmentId),
  );
  const decline = async () => {
    const input = linkRequestAnswerInput(item, { type: "decline" });
    if (input === null) return;
    setDeclining(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input }).finally(() =>
      setDeclining(false),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(linkRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          {item.url === undefined
            ? gt`Link a machine to this environment`
            : gt`Link ${{ target: linkDestination(item.url) }} to this environment`}
        </Text>
        {item.reason.trim() ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">{item.reason}</Text>
        ) : null}
      </View>
      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      {canAnswer ? (
        <>
          <Button
            label={picksMachine(item) ? gt`Choose machine…` : gt`Review link…`}
            disabled={declining}
            onPress={() => setOpen(true)}
            tone="primary"
            fullWidth
          />
          <View className="flex-row justify-end">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: declining }}
              disabled={declining}
              hitSlop={8}
              className="px-1 py-1 active:opacity-60 disabled:opacity-50"
              onPress={() => void decline()}
            >
              <Text className="font-sans text-xs text-foreground-muted">{t("Decline")}</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <Text className="font-sans text-xs text-foreground-muted">
          {t("Only a session that manages access here can answer this.")}
        </Text>
      )}
      {open ? (
        <LinkRequestSheet
          environmentId={props.environmentId}
          item={item}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}

function LinkRequestSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly onClose: () => void;
}) {
  const t = useUiTranslation();

  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const insets = useSafeAreaInsets();
  const pickMachine = picksMachine(item);
  const listed = useLinkableMachines(props.environmentId, true);
  const machines = useMemo(() => rankMachinesByHint(listed, item.hint), [listed, item.hint]);
  const [choice, setChoice] = useState<string | null>(null);
  const [address, setAddress] = useState(item.url ?? "");
  const [access, setAccess] = useState<AuthMcpClientAccess>(() => linkRequestDefaultAccess(item));
  // Kept with the target it was pasted for, so it never goes to another machine or address.
  const [pasted, setPasted] = useState({ key: "", code: "" });
  // The target the user chose to paste a code for while this app could not create one.
  const [manualFor, setManualFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mintFailed, setMintFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const answer = useAtomCommand(peerLinkEnvironment.answerRequest, {
    label: "answer link request",
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const linkDirect = useAtomCommand(peerLinkEnvironment.link, {
    label: "link bridged environment",
    reportFailure: false,
    reportDefect: false,
  });
  const selected = choice ?? linkRequestInitialMachine(item, machines);
  const target = linkRequestTarget(item, machines, selected, m);
  const targetName =
    target.kind === "machine"
      ? target.label
      : item.url === undefined
        ? null
        : linkDestination(item.url);
  const targetId = target.kind === "machine" ? target.environmentId : null;
  const prepared = usePreparedConnection(targetId);
  const mayMint = useEnvironmentScope(targetId, AuthAccessWriteScope);
  const mintDenied = useEnvironmentScopeDenied(targetId, AuthAccessWriteScope);
  const needsAddress =
    target.kind === "address" || (target.kind === "machine" && target.urls.length === 0);
  const machine = machines.find((candidate) => candidate.environmentId === targetId);
  const targetKey = `${targetId ?? target.kind}\n${needsAddress ? address.trim() : ""}`;
  const pairingCode = pasted.key === targetKey ? pasted.code : "";
  const failedHere = targetId !== null && mintFailed.has(targetId);
  const pairingInput = {
    machine,
    needsAddress,
    prepared: Option.isSome(prepared),
    access: mayMint ? "granted" : mintDenied ? "denied" : "pending",
    mintFailed: failedHere,
    pasted: pairingCode.trim().length > 0,
    pasteChosen: manualFor === targetKey,
  } satisfies LinkPairingInput;
  const pairing = linkPairing(pairingInput);
  // Dropped during render, keyed off the machine's own state rather than the form shown.
  const stale = staleLinkChoices(pairingInput);
  if (stale.mintFailed) {
    setMintFailed((failed) => new Set([...failed].filter((id) => id !== targetId)));
    setError(null);
  }
  if (stale.pasteChosen) setManualFor(null);
  const mintBridgePeer = useAtomCommand(sshEnvironments.mintBridgePeerPairing, {
    label: "mint ssh bridge peer pairing",
    reportFailure: false,
    reportDefect: false,
  });
  const revokeBridgeToken = useAtomCommand(sshEnvironments.revokeBridgePeerToken, {
    label: "revoke ssh bridge peer token",
    reportFailure: false,
    reportDefect: false,
  });
  const bridgeTarget = machine?.bridge ?? null;
  const mayMintViaBridge = useAtomValue(
    sshEnvironments.mintBridgePeerPairing.permissionAtom(
      bridgeTarget?.viaEnvironmentId ?? null,
      bridgeTarget === null ? undefined : { bridgeId: bridgeTarget.bridgeId, access },
    ),
  );
  const requiresBridgeMint = bridgeTarget !== null && !bridgeTarget.directFromHost && !needsAddress;
  const canMintBridge =
    bridgeTarget !== null &&
    bridgeTarget.viaConnected &&
    !needsAddress &&
    (requiresBridgeMint || !pairingInput.pasted) &&
    mayMintViaBridge;
  const bridgeHostOffline = requiresBridgeMint && !bridgeTarget.viaConnected;
  const bridgeAccessDenied = requiresBridgeMint && bridgeTarget.viaConnected && !mayMintViaBridge;
  const bridgeBlocked = bridgeHostOffline || bridgeAccessDenied;
  const canMint = requiresBridgeMint ? canMintBridge : pairing.kind === "mint" || canMintBridge;
  const waiting =
    !canMintBridge &&
    !bridgeBlocked &&
    (pairing.kind === "checking" || pairing.kind === "unavailable")
      ? pairing
      : null;
  const useExisting = target.kind === "machine" && target.linked;
  const ready =
    target.kind !== "none" &&
    (useExisting ||
      (!bridgeBlocked &&
        (!needsAddress || address.trim().length > 0) &&
        (canMint || pairingCode.trim().length > 0)));

  const prepareAnswer = async () => {
    if (target.kind === "none") return null;
    if (target.kind === "machine" && target.linked) {
      return linkRequestAnswerInput(item, {
        type: "use-existing",
        environmentId: target.environmentId,
      });
    }
    if (canMintBridge && bridgeTarget !== null) {
      const targetUrls =
        target.kind === "machine" && target.urls.length > 0 ? target.urls : [address.trim()];
      const [url, ...alternateUrls] = targetUrls;
      if (!url) return null;
      const minted = await mintBridgePeer({
        environmentId: bridgeTarget.viaEnvironmentId,
        input: {
          bridgeId: bridgeTarget.bridgeId,
          access,
          includeBridgeToken: !bridgeTarget.directFromHost,
        },
      });
      if (minted._tag === "Failure") {
        if (!isAtomCommandInterrupted(minted)) {
          setError(linkRequestFailureMessage(squashAtomCommandFailure(minted), m));
        }
        return null;
      }
      // Establish the link directly first so server-side PeerLinkErrors surface here and trigger
      // immediate bridge token revocation on Host A (PeerLinkRequests.answer swallows PeerLinkError).
      const linked = await linkDirect({
        environmentId: props.environmentId,
        input: {
          url,
          ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
          pairingCode: minted.value.credential,
          ...(minted.value.bridgeToken !== null ? { bridgeToken: minted.value.bridgeToken } : {}),
          access,
          expectedEnvironmentId: minted.value.environmentId,
          expectedLabel: target.kind === "machine" ? target.label : minted.value.label,
        },
      });
      if (linked._tag === "Failure") {
        if (minted.value.bridgeTokenId !== null) {
          void revokeBridgeToken({
            environmentId: bridgeTarget.viaEnvironmentId,
            input: { tokenId: minted.value.bridgeTokenId },
          });
        }
        if (!isAtomCommandInterrupted(linked)) {
          setError(linkRequestFailureMessage(squashAtomCommandFailure(linked), m));
        }
        return null;
      }
      return linkRequestAnswerInput(item, {
        type: "use-existing",
        environmentId: linked.value.environmentId,
      });
    }
    if (requiresBridgeMint) return null;
    let code = pairingCode;
    if (canMint && targetId !== null) {
      const minted = await mintPairingCodeOn(targetId, access, props.environmentId);
      if (Result.isFailure(minted)) {
        setMintFailed((failed) => new Set(failed).add(targetId));
        setError(linkRequestFailureMessage(minted.failure, m));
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
      input === null ? null : await answer({ environmentId: props.environmentId, input });
    inFlight.current = false;
    setBusy(false);
    if (result === null) return;
    if (result._tag === "Success") {
      setPasted({ key: "", code: "" });
      props.onClose();
    } else if (!isAtomCommandInterrupted(result)) {
      setError(linkRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <Sheet
      title={pickMachine || targetName === null ? gt`Link a machine` : gt`Link ${{ targetName }}`}
      onClose={props.onClose}
      // An answer that lands after a close would still link, and would close a reopened sheet.
      dismissDisabled={busy}
    >
      <ScrollView
        nestedScrollEnabled
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        <View className="gap-1">
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            {t(
              "Agents here can then launch, message and wait on threads there. It appears under Authorized clients in that machine's Sharing & access, where it can be revoked.",
            )}
          </Text>
          {item.url !== undefined && target.kind === "machine" ? (
            <Text className="font-sans text-xs text-foreground-muted" numberOfLines={1}>
              {item.url}
            </Text>
          ) : null}
        </View>
        {needsAddress && !useExisting && address.trim() ? (
          <View
            accessibilityRole="alert"
            className="gap-1 rounded-xl border border-warning-border bg-warning p-3"
          >
            <Text className="font-t3-bold text-sm text-warning-foreground">
              {t("Check this address")}
            </Text>
            <Text className="font-sans text-xs leading-snug text-warning-foreground">
              {t(
                "This app cannot confirm it is one of your machines. The pairing code you paste is sent there.",
              )}
            </Text>
            <Text selectable className="font-sans text-xs leading-snug text-warning-foreground">
              {linkDestination(address)}
            </Text>
          </View>
        ) : null}
        {pickMachine ? (
          <SettingsSection title={t("Machine")}>
            {machines.map((machine, index) => (
              <MachineRow
                key={machine.environmentId}
                machine={machine}
                selected={selected === machine.environmentId}
                separated={index > 0}
                disabled={busy}
                onPress={() => {
                  setChoice(machine.environmentId);
                  setError(null);
                }}
              />
            ))}
            <SettingsChoiceRow
              label={t("Another address…")}
              description={t(
                "Link a machine this app does not know, by its https or Tailscale address.",
              )}
              selected={selected === ANOTHER_ADDRESS}
              separated={machines.length > 0}
              disabled={busy}
              onPress={() => {
                setChoice(ANOTHER_ADDRESS);
                setError(null);
              }}
            />
          </SettingsSection>
        ) : null}
        {needsAddress && item.url === undefined ? (
          <View className="gap-2">
            <TextInput
              accessibilityLabel={t("Address")}
              placeholder="https://machine.tailnet.ts.net"
              value={address}
              onChangeText={setAddress}
              editable={!busy}
              autoCorrect={false}
              autoCapitalize="none"
              keyboardType="url"
              spellCheck={false}
            />
            {target.kind === "machine" ? (
              <Text className="font-sans text-xs text-foreground-muted">
                <T>
                  This app has no address for <Var>{target.label}</Var> that another machine can
                  reach. Enter its https or Tailscale address.
                </T>
              </Text>
            ) : null}
          </View>
        ) : null}
        {useExisting ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            {t(
              "This environment is already linked to {machine}. The agent can use that link as it is; change its access in Settings → Environments.",
              { machine: target.label },
            )}
          </Text>
        ) : target.kind === "none" ? null : (
          <>
            {canMint ? null : bridgeBlocked && bridgeTarget !== null ? (
              <Text className="font-sans text-xs text-foreground-muted">
                {bridgeHostOffline
                  ? t("Connect to {host} first to link machines through its SSH bridge.", {
                      host: bridgeTarget.viaLabel,
                    })
                  : t(
                      "Your session on {host} cannot create SSH bridge credentials. Sign in with access management on {host} to link other machines through its bridge.",
                      { host: bridgeTarget.viaLabel },
                    )}
              </Text>
            ) : waiting !== null && machine !== undefined ? (
              <LinkPairingWait
                machine={machine}
                pairing={waiting}
                disabled={busy}
                onUseCode={() => setManualFor(targetKey)}
              />
            ) : (
              <View className="gap-2">
                <TextInput
                  accessibilityLabel={t("Pairing code")}
                  placeholder={t("Paste the code")}
                  value={pairingCode}
                  onChangeText={(code) => setPasted({ key: targetKey, code })}
                  editable={!busy}
                  autoCorrect={false}
                  autoCapitalize="none"
                  autoComplete="one-time-code"
                  textContentType="oneTimeCode"
                  spellCheck={false}
                />
                {pairing.kind === "manual" && pairing.denied ? (
                  <Text className="font-sans text-xs text-foreground-muted">
                    {gt`Your session on ${{ targetName }} cannot create pairing codes.`}
                  </Text>
                ) : null}
                <Text className="font-sans text-xs text-foreground-muted">
                  {targetName === null ? (
                    <T>
                      Create a link on a machine: Settings → Sharing & access → Authorized clients →
                      Create link, then paste its code here.
                    </T>
                  ) : (
                    <T>
                      Create a link on <Var>{targetName}</Var>: Settings → Sharing & access →
                      Authorized clients → Create link, then paste its code here.
                    </T>
                  )}
                </Text>
              </View>
            )}
            <SettingsSection title={gt`What agents here may do there`}>
              {LINK_ACCESS_CHOICES.map((choice, index) => (
                <SettingsChoiceRow
                  key={choice.access}
                  label={m(choice.label)}
                  description={m(choice.description)}
                  selected={choice.access === access}
                  separated={index > 0}
                  disabled={busy}
                  onPress={() => setAccess(choice.access)}
                />
              ))}
            </SettingsSection>
            <Text className="font-sans text-xs text-foreground-muted">
              {t(
                "An agent here never gets more there than its own mode here either. Threads it starts there cannot change that environment's own threads, projects or settings.",
              )}
            </Text>
          </>
        )}
        {error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {error}
          </Text>
        ) : null}
        <Button
          label={
            busy
              ? gt`Linking…`
              : useExisting
                ? gt`Use this link`
                : gt({ context: "verb, confirms linking the machine" })`Link`
          }
          disabled={busy || !ready}
          onPress={() => void submit()}
          tone="primary"
          fullWidth
        />
        <Button
          label={t("Cancel")}
          tone="secondary"
          disabled={busy}
          onPress={props.onClose}
          fullWidth
        />
      </ScrollView>
    </Sheet>
  );
}

/**
 * Shown in place of the pairing code field while this app cannot create the code on a saved
 * machine yet. Reconnect uses the same action as the machine's own connection controls.
 */
function LinkPairingWait(props: {
  readonly machine: LinkableMachine;
  readonly pairing: Extract<LinkPairing, { kind: "checking" | "unavailable" }>;
  readonly disabled: boolean;
  readonly onUseCode: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const retry = useRetryEnvironment();
  const notice = linkPairingNotice(props.pairing, props.machine, m);
  const disabledTarget =
    props.pairing.kind === "unavailable" && props.pairing.reason === "disabled";
  return (
    <View className="gap-2">
      <View
        accessibilityLiveRegion="polite"
        className={
          props.pairing.kind === "unavailable"
            ? "gap-1 rounded-xl border border-warning-border bg-warning p-3"
            : "gap-1 rounded-xl border border-border p-3"
        }
      >
        <Text
          className={
            props.pairing.kind === "unavailable"
              ? "font-t3-bold text-sm text-warning-foreground"
              : "font-t3-bold text-sm text-foreground"
          }
        >
          {notice.title}
        </Text>
        {notice.detail === null ? null : (
          <Text
            className={
              props.pairing.kind === "unavailable"
                ? "font-sans text-xs leading-snug text-warning-foreground"
                : "font-sans text-xs leading-snug text-foreground-muted"
            }
          >
            {notice.detail}
          </Text>
        )}
      </View>
      {notice.reconnect ? (
        <Button
          label={
            disabledTarget ? gt({ context: "switch an environment on" })`Turn on` : gt`Reconnect`
          }
          tone="secondary"
          disabled={props.disabled}
          onPress={() => void retry(props.machine.environmentId)}
          fullWidth
        />
      ) : null}
      <Button
        label={gt`Use a pairing code instead`}
        tone="text"
        disabled={props.disabled}
        onPress={props.onUseCode}
        fullWidth
      />
    </View>
  );
}

/** One machine in the sheet's list: its glyph, name, and whether it is linked or reachable. */
function MachineRow(props: {
  readonly machine: LinkableMachine;
  readonly selected: boolean;
  readonly separated: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { machine } = props;
  const status = machine.linked
    ? gt`Linked`
    : machine.connected
      ? null
      : machine.connectOnly
        ? "T3 Connect"
        : gt`Not connected`;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      className={
        props.separated
          ? "flex-row items-center gap-3 border-t border-border-subtle p-4 active:opacity-70"
          : "flex-row items-center gap-3 p-4 active:opacity-70"
      }
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <EnvironmentMachineSymbol
        kind={machine.machine}
        size={18}
        tintColorClassName="accent-foreground-muted"
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-lg text-foreground android:text-base" numberOfLines={1}>
          {machine.label}
        </Text>
        {status === null ? null : <Text className="text-sm text-foreground-muted">{status}</Text>}
      </View>
      {props.selected ? (
        <SymbolView
          name="checkmark"
          size={18}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="semibold"
        />
      ) : null}
    </Pressable>
  );
}
