import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EMPTY_LINK_DRAFT,
  linkableMachineStatus,
  linkFailureMessage,
  linkFormInput,
  linkFormTarget,
  typedAddressProblem,
} from "@t3tools/client-runtime/link-form";
import {
  ANOTHER_ADDRESS,
  linkDestination,
  linkPairing,
  type LinkPairingInput,
  linkPairingNotice,
  linkRequestFailureMessage,
  staleLinkChoices,
} from "@t3tools/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  ENVIRONMENT_MACHINE_SYMBOLS,
  EnvironmentMachineSymbol,
} from "../../components/EnvironmentMachineSymbol";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { linkDraftAtom } from "../../state/linkDraft";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { environmentPresentations } from "../../state/presentation";
import {
  useEnvironmentScope,
  useEnvironmentScopeDenied,
  usePreparedConnection,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { accessLabel, LINK_ACCESS_CHOICES } from "../threads/LinkRequestCard";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

/**
 * Links an environment to another machine. This app creates the pairing code when it is connected
 * there and may; otherwise the user pastes one, which lives only in this page's state.
 */
export function SettingsLinkEnvironmentRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const retry = useRetryEnvironment();
  const [draft, setDraft] = useAtom(linkDraftAtom(environmentId));
  const machines = useLinkableMachines(environmentId, true);
  const sourceLabel =
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry.target.label ??
    "";
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const link = useAtomCommand(peerLinkEnvironment.link, {
    label: "link environment",
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const readLinks = useAtomQueryRunner(peerLinkEnvironment.list, {
    reportFailure: false,
    refresh: true,
  });
  const [pasted, setPasted] = useState({ key: "", code: "" });
  // The target the user chose to paste a code for while this app could not create one.
  const [manualFor, setManualFor] = useState<string | null>(null);
  const [mintFailed, setMintFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const target = linkFormTarget(machines, draft);
  const { machine, needsAddress, selected } = target;
  const targetId = machine?.environmentId ?? null;
  const prepared = usePreparedConnection(targetId);
  const mayMint = useEnvironmentScope(targetId, AuthAccessWriteScope);
  const mintDenied = useEnvironmentScopeDenied(targetId, AuthAccessWriteScope);
  const pairingCode = pasted.key === target.key ? pasted.code : "";
  const pairingInput = {
    machine: machine ?? undefined,
    needsAddress,
    prepared: Option.isSome(prepared),
    access: mayMint ? "granted" : mintDenied ? "denied" : "pending",
    mintFailed: targetId !== null && mintFailed.has(targetId),
    pasted: pairingCode.trim() !== "",
    pasteChosen: manualFor === target.key,
  } satisfies LinkPairingInput;
  const pairing = linkPairing(pairingInput);
  const stale = staleLinkChoices(pairingInput);
  if (stale.mintFailed) {
    setMintFailed((failed) => new Set([...failed].filter((id) => id !== targetId)));
  }
  if (stale.pasteChosen) setManualFor(null);
  const canMint = pairing.kind === "mint";
  const waiting =
    machine !== null && (pairing.kind === "checking" || pairing.kind === "unavailable")
      ? { ...linkPairingNotice(pairing, machine, m), disabled: machine.saved?.enabled === false }
      : null;
  const ready =
    canLink &&
    selected !== null &&
    (!needsAddress || draft.address.trim() !== "") &&
    (canMint || pairingCode.trim() !== "");
  const update = (patch: Partial<typeof draft>) => {
    setDraft({ ...draft, ...patch });
    setError(null);
  };

  const submit = async () => {
    if (inFlight.current || !ready) return;
    Keyboard.dismiss();
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const failure = await makeLink();
    inFlight.current = false;
    setBusy(false);
    if (failure === null) {
      // The form may be open again with newer choices by now.
      setDraft((current) => (current === draft ? EMPTY_LINK_DRAFT : current));
      if (navigation.isFocused()) navigation.goBack();
    } else setError(failure);
  };
  const makeLink = async (): Promise<string | null> => {
    // Links made elsewhere are not pushed, so this asks again.
    if (machine !== null && needsAddress) {
      const links = await readLinks({ environmentId, input: {} });
      if (links._tag === "Failure") {
        return isAtomCommandInterrupted(links)
          ? gt`The connection dropped before this finished.`
          : linkFailureMessage(squashAtomCommandFailure(links), m);
      }
      const problem = typedAddressProblem(links.value.links, machine, draft.address, m);
      if (problem !== null) return problem;
    }
    let code = pairingCode;
    if (canMint && targetId !== null) {
      const minted = await mintPairingCodeOn(targetId, draft.access);
      if (Result.isFailure(minted)) {
        setMintFailed((failed) => new Set(failed).add(targetId));
        return linkRequestFailureMessage(minted.failure, m);
      }
      code = minted.success;
    }
    const input = linkFormInput(target, draft, code);
    if (input === null) return gt`Enter an address and a pairing code.`;
    const result = await link({ environmentId, input });
    if (result._tag === "Success") return null;
    return isAtomCommandInterrupted(result)
      ? gt`The connection dropped before this finished.`
      : linkFailureMessage(squashAtomCommandFailure(result), m);
  };

  const selectedAccess = LINK_ACCESS_CHOICES.find((choice) => choice.access === draft.access);
  return (
    <SettingsScreen
      title={gt`Link an environment`}
      confirm={{
        label: gt({ context: "verb, links an environment" })`Link`,
        disabled: !ready,
        loading: busy,
        onPress: () => void submit(),
      }}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          separated
          problem={error ?? undefined}
          footer={
            machine?.linked
              ? gt`Already linked. Linking again renews it with the access you pick.`
              : machine !== null && needsAddress
                ? gt`Other machines can't reach ${{ label: machine.label }} at its saved address. Enter another.`
                : needsAddress && draft.address.trim() !== ""
                  ? gt`The code is sent to ${{ destination: linkDestination(draft.address) }}. Check that it's your machine.`
                  : gt`Agents on ${{ environment: sourceLabel }} can then work with threads there.`
          }
        >
          <SettingsSelectRow
            label={gt`Machine`}
            value={
              machine?.label ??
              (selected === ANOTHER_ADDRESS ? gt`Another address…` : gt`Choose a machine`)
            }
            valueIcon={
              machine === null ? undefined : (
                <EnvironmentMachineSymbol
                  kind={machine.machine}
                  size={18}
                  tintColorClassName="accent-foreground-muted"
                />
              )
            }
            actions={
              busy || machines.length === 0
                ? []
                : [
                    ...machines.map((candidate) => ({
                      id: candidate.environmentId,
                      title: candidate.label,
                      subtitle: linkableMachineStatus(candidate, m) ?? undefined,
                      image: ENVIRONMENT_MACHINE_SYMBOLS[candidate.machine],
                      state: candidate.environmentId === selected ? ("on" as const) : undefined,
                    })),
                    {
                      id: ANOTHER_ADDRESS,
                      title: gt`Another address…`,
                      state: selected === ANOTHER_ADDRESS ? ("on" as const) : undefined,
                    },
                  ]
            }
            onSelect={(choice) => update({ choice })}
          />
          {needsAddress ? (
            <ListInputRow
              label={gt`Address`}
              keyboard="url"
              value={draft.address}
              // Machines found after typing began must not hide the address being typed.
              onChangeText={(address) => update({ address, choice: selected })}
              placeholder="https://box.example.ts.net"
              disabled={busy}
            />
          ) : null}
        </SettingsSection>
        {selected === null || canMint ? null : waiting !== null ? (
          <SettingsSection footer={[waiting.title, waiting.detail].filter(Boolean).join(" ")}>
            {waiting.reconnect && targetId !== null ? (
              <ListActionRow
                label={
                  waiting.disabled
                    ? gt({ context: "switch an environment on" })`Turn on`
                    : gt`Reconnect`
                }
                disabled={busy}
                onPress={() => void retry(targetId)}
              />
            ) : null}
            <ListActionRow
              label={gt`Use a pairing code instead`}
              disabled={busy}
              onPress={() => setManualFor(target.key)}
            />
          </SettingsSection>
        ) : (
          <SettingsSection
            footer={
              machine === null
                ? gt`Create a pairing link there: Settings → Sharing & access.`
                : gt`Create a pairing link on ${{ label: machine.label }}: Settings → Sharing & access.`
            }
          >
            <ListInputRow
              label={gt`Pairing code`}
              keyboard="verbatim"
              value={pairingCode}
              onChangeText={(code) => {
                setPasted({ key: target.key, code });
                // Machines found meanwhile must not take the form away from this one.
                update({ choice: selected });
              }}
              placeholder={gt`Paste the code`}
              disabled={busy}
            />
          </SettingsSection>
        )}
        <SettingsSection
          footer={selectedAccess === undefined ? undefined : m(selectedAccess.description)}
        >
          <SettingsSelectRow
            label={gt({ context: "access level" })`Access`}
            value={accessLabel(draft.access, m)}
            actions={
              busy
                ? []
                : LINK_ACCESS_CHOICES.map((choice) => ({
                    id: choice.access,
                    title: m(choice.label),
                    subtitle: m(choice.description),
                    state: choice.access === draft.access ? ("on" as const) : undefined,
                  }))
            }
            onSelect={(id) => {
              const choice = LINK_ACCESS_CHOICES.find(({ access }) => access === id);
              if (choice) update({ access: choice.access });
            }}
          />
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
