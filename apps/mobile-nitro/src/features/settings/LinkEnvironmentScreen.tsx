import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtom, useAtomValue } from "@effect/atom-react";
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
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { useRef, useState } from "react";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { linkDraftAtom } from "../../state/linkDraft.ts";
import {
  mintPairingCodeOn,
  peerLinkEnvironment,
  useLinkableMachines,
} from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentSession,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { DisabledButtonOverlay, MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { accessLabel, LINK_ACCESS_CHOICES } from "../thread/LinkRequestCard.tsx";
import { FieldRow, SettingsPage, ValueRow } from "./controls.tsx";
import { reconnectEnvironment } from "./environmentActions.ts";

const NO_PREPARED_CONNECTION = Atom.make(Option.none<unknown>()).pipe(
  Atom.withLabel("nitro:link-environment:no-prepared-connection"),
);

/**
 * Links an environment to another machine. This app creates the pairing code when it is connected
 * there and may; otherwise the user pastes one, which stays out of state and logs.
 */
export function LinkEnvironmentScreen() {
  const { environmentId } = useRoute().params as SettingsRoutes["LinkEnvironment"];
  const m = useMessages();
  const navigation = useNavigation();
  const [draft, setDraft] = useAtom(linkDraftAtom(environmentId));
  const machines = useLinkableMachines(environmentId);
  const sourceLabel =
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry.target.label ??
    "";
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  // Kept with the target it was pasted for, so it never goes to another machine or address.
  const pairingCode = useRef({ key: "", code: "" });
  const [codedFor, setCodedFor] = useState<string | null>(null);
  // The target the user chose to paste a code for while this app could not create one.
  const [manualFor, setManualFor] = useState<string | null>(null);
  const [mintFailed, setMintFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const target = linkFormTarget(machines, draft);
  const { machine, needsAddress, selected } = target;
  const targetId = machine?.environmentId ?? null;
  const prepared = useAtomValue(
    targetId === null
      ? NO_PREPARED_CONNECTION
      : environmentSession.preparedConnectionValueAtom(targetId),
  );
  const mayMint = useEnvironmentScope(targetId, AuthAccessWriteScope);
  const mintDenied = useEnvironmentScopeDenied(targetId, AuthAccessWriteScope);
  // The code field remounts empty for another target, so a code typed for an earlier one is dropped.
  if (codedFor !== null && codedFor !== target.key) setCodedFor(null);
  const hasCode = codedFor === target.key;
  const pairingInput = {
    machine: machine ?? undefined,
    needsAddress,
    prepared: Option.isSome(prepared),
    access: mayMint ? "granted" : mintDenied ? "denied" : "pending",
    mintFailed: targetId !== null && mintFailed.has(targetId),
    pasted: hasCode,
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
    (canMint || hasCode);
  const update = (patch: Partial<typeof draft>) => {
    setDraft({ ...draft, ...patch });
    setError(null);
  };

  const makeLink = async (): Promise<string | null> => {
    // Links made elsewhere are not pushed, so this asks again.
    if (machine !== null && needsAddress) {
      const links = await executeAtomQuery(
        appAtomRegistry,
        peerLinkEnvironment.list({ environmentId, input: {} }),
        { reportFailure: false, refresh: true },
      );
      if (links._tag === "Failure") {
        return isAtomCommandInterrupted(links)
          ? mNow(msg("The connection dropped before this finished."))
          : linkFailureMessage(squashAtomCommandFailure(links), mNow);
      }
      const problem = typedAddressProblem(links.value.links, machine, draft.address, mNow);
      if (problem !== null) return problem;
    }
    let code = pairingCode.current.key === target.key ? pairingCode.current.code : "";
    if (canMint && targetId !== null) {
      const minted = await mintPairingCodeOn(targetId, draft.access);
      if (Result.isFailure(minted)) {
        setMintFailed((failed) => new Set(failed).add(targetId));
        return linkRequestFailureMessage(minted.failure, mNow);
      }
      code = minted.success;
    }
    const input = linkFormInput(target, draft, code);
    if (input === null) return mNow(msg("Enter an address and a pairing code."));
    const result = await runAtomCommand(
      appAtomRegistry,
      peerLinkEnvironment.link,
      { environmentId, input },
      // The failure cause holds the request, and with it the code; keep it out of the console.
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Success") return null;
    return isAtomCommandInterrupted(result)
      ? mNow(msg("The connection dropped before this finished."))
      : linkFailureMessage(squashAtomCommandFailure(result), mNow);
  };
  const submit = async () => {
    if (inFlight.current || !ready) return;
    dismissKeyboard();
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

  const selectedAccess = LINK_ACCESS_CHOICES.find((choice) => choice.access === draft.access);
  const machineValue =
    machine?.label ??
    (selected === ANOTHER_ADDRESS ? m(msg("Another address…")) : m(msg("Choose a machine")));
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Link an environment")) }}
        confirm={{
          label: m(msg({ context: "verb, links an environment" })`Link`),
          disabled: !ready,
          busyLabel: busy ? m(msg("Linking…")) : undefined,
          onPress: () => void submit(),
        }}
      />
      <SettingsPage>
        <GroupedSection
          key="machine"
          separated
          problem={error ?? undefined}
          footer={
            machine?.linked
              ? m(msg("Already linked. Linking again renews it with the access you pick."))
              : machine !== null && needsAddress
                ? m(
                    msg`Other machines can't reach ${{ label: machine.label }} at its saved address. Enter another.`,
                  )
                : needsAddress && draft.address.trim() !== ""
                  ? m(
                      msg`The code is sent to ${{ destination: linkDestination(draft.address) }}. Check that it's your machine.`,
                    )
                  : m(
                      msg`Agents on ${{ environment: sourceLabel }} can then work with threads there.`,
                    )
          }
        >
          <ValueRow
            key="picker"
            label={m(msg("Machine"))}
            value={machineValue}
            {...(machines.length === 0 ? {} : { chevron: "menu" as const })}
            disabled={busy}
            menu={
              machines.length === 0 ? (
                <DisabledButtonOverlay
                  accessibilityTitle={`${m(msg("Machine"))}, ${machineValue}`}
                />
              ) : (
                <MenuOverlay
                  accessibilityTitle={m(msg("Machine"))}
                  items={[
                    ...machines.map((candidate) => {
                      const status = linkableMachineStatus(candidate, m);
                      return {
                        id: candidate.environmentId,
                        title: candidate.label,
                        ...(status === null ? {} : { subtitle: status }),
                        systemImage: MACHINE_SYMBOLS[candidate.machine],
                        group: "machine",
                        on: candidate.environmentId === selected,
                      };
                    }),
                    {
                      id: ANOTHER_ADDRESS,
                      title: m(msg("Another address…")),
                      group: "address",
                      on: selected === ANOTHER_ADDRESS,
                    },
                  ]}
                  onSelect={(choice) => update({ choice })}
                />
              )
            }
          />
          {needsAddress ? (
            <FieldRow
              key="address"
              label={m(msg("Address"))}
              placeholder="https://box.example.ts.net"
              defaultValue={draft.address}
              verbatim
              disabled={busy}
              // Machines found after typing began must not hide the address being typed.
              onChange={(address) => update({ address, choice: selected })}
            />
          ) : null}
        </GroupedSection>
        {selected === null || canMint ? null : waiting !== null ? (
          <GroupedSection
            key="waiting"
            separated
            footer={[waiting.title, waiting.detail].filter(Boolean).join(" ")}
          >
            {waiting.reconnect && targetId !== null ? (
              <ValueRow
                key="reconnect"
                label={
                  waiting.disabled
                    ? m(msg({ context: "switch an environment on" })`Turn on`)
                    : m(msg("Reconnect"))
                }
                value=""
                disabled={busy}
                onPress={() => reconnectEnvironment(targetId)}
              />
            ) : null}
            <ValueRow
              key="code"
              label={m(msg("Use a pairing code instead"))}
              value=""
              disabled={busy}
              onPress={() => setManualFor(target.key)}
            />
          </GroupedSection>
        ) : (
          <GroupedSection
            key="code"
            footer={
              machine === null
                ? m(msg("Create a pairing link there: Settings → Sharing & access."))
                : m(
                    msg`Create a pairing link on ${{ label: machine.label }}: Settings → Sharing & access.`,
                  )
            }
          >
            <FieldRow
              // A new target starts with an empty field, as its code starts empty.
              key={target.key}
              label={m(msg("Pairing code"))}
              placeholder={m(msg("Paste the code"))}
              defaultValue=""
              verbatim
              disabled={busy}
              onChange={(code) => {
                pairingCode.current = { key: target.key, code };
                setCodedFor(code.trim() === "" ? null : target.key);
                // Machines found meanwhile must not take the form away from this one.
                update({ choice: selected });
              }}
            />
          </GroupedSection>
        )}
        <GroupedSection
          key="access"
          {...(selectedAccess === undefined ? {} : { footer: m(selectedAccess.description) })}
        >
          <ValueRow
            label={m(msg({ context: "access level" })`Access`)}
            value={accessLabel(draft.access, m)}
            chevron="menu"
            disabled={busy}
            menu={
              <MenuOverlay
                accessibilityTitle={m(msg({ context: "access level" })`Access`)}
                items={LINK_ACCESS_CHOICES.map((choice) => ({
                  id: choice.access,
                  title: m(choice.label),
                  subtitle: m(choice.description),
                  group: "access",
                  on: choice.access === draft.access,
                }))}
                onSelect={(id) => {
                  const choice = LINK_ACCESS_CHOICES.find(({ access }) => access === id);
                  if (choice !== undefined) update({ access: choice.access });
                }}
              />
            }
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
