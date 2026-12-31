import * as Function from "effect/Function";
import { useAtomValue } from "@effect/atom-react";
import {
  ANOTHER_ADDRESS,
  type LinkableMachine,
  linkRequestAnswerInput,
  linkRequestDefaultAccess,
  linkRequestDisplay,
  linkRequestFailureMessage,
  linkRequestInitialMachine,
  type LinkRequestItem,
  type LinkPairingInput,
  linkPairing,
  staleLinkChoices,
  linkRequestTarget,
  linkRequestTargetName,
  rankMachinesByHint,
} from "@t3tools/client-runtime/link-request";
import { typedAddressProblem } from "@t3tools/client-runtime/link-form";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { textDirection } from "~/textDirection";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, LinkIcon, MinusIcon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import {
  useEnvironmentScope,
  useEnvironmentScopeDenied,
  usePreparedConnection,
} from "../../state/session";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { LinkAccessPicker } from "../settings/LinkAccessPicker";
import {
  LinkAddressWarning,
  LinkMachineBadge,
  LinkPairingWait,
} from "../settings/LinkMachineSelect";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { WorkLogRow } from "./WorkLog";

/** Whether the agent left the machine for the user to pick. */
const picksMachine = (item: LinkRequestItem) =>
  item.environmentId === undefined && item.url === undefined;

/**
 * Inline card for a link an agent asked the user to make. The user picks the
 * access in a dialog; the pairing code lives only in that dialog's state and
 * the RPC payload, and is never logged, toasted, or persisted.
 */
export function LinkRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = linkRequestDisplay(
    item,
    props.visibility,
    (access: AuthMcpClientAccess) => messages(accessConfig[access].label),
    messages,
  );
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LinkIcon
        : display.outcome === "linked"
          ? CheckIcon
          : display.outcome === "failed"
            ? XIcon
            : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={display.label}
      />
    );
  }
  return <PendingLinkRequest environmentId={props.environmentId} item={item} />;
}

function PendingLinkRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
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
  const target = linkRequestTargetName(item, messages);

  const decline = async () => {
    const input = linkRequestAnswerInput(item, { type: "decline" });
    if (input === null) return;
    setDeclining(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input }).finally(() =>
      setDeclining(false),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Function.pipe(
        squashAtomCommandFailure(result),
        (failure) => linkRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  return (
    <div
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-medium text-foreground">
          {item.url === undefined
            ? gt`Link a machine to this environment`
            : gt`Link ${{ target }} to this environment`}
        </p>
        {item.reason.trim() ? (
          <p dir={textDirection(item.reason)} className="text-sm text-muted-foreground">
            {item.reason}
          </p>
        ) : null}
      </div>
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {canAnswer ? (
        <div className="flex min-w-0 items-center justify-end gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={declining}
            onClick={() => void decline()}
          >
            <T>Decline</T>
          </Button>
          <Button type="button" size="xs" disabled={declining} onClick={() => setOpen(true)}>
            {picksMachine(item) ? gt`Choose machine…` : gt`Review link…`}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Only a session that manages access here can answer this.</T>
        </p>
      )}
      <LinkRequestDialog
        environmentId={props.environmentId}
        item={item}
        open={open}
        onOpenChange={setOpen}
      />
    </div>
  );
}

/** The dialog's steps: where to link, then what agents may do there. */
type LinkStep = "machine" | "access";

function LinkRequestDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const pickMachine = picksMachine(item);
  const listed = useLinkableMachines(props.environmentId, props.open);
  const machines = rankMachinesByHint(listed, item.hint);
  // The same shared list `useLinkableMachines` reads `linked` from.
  const knownLinks = useEnvironmentQuery(
    props.open ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} }) : null,
  );
  // Null until the user picks; until then the hint's best match is picked.
  const [choice, setChoice] = useState<string | null>(null);
  const [address, setAddress] = useState(item.url ?? "");
  const [access, setAccess] = useState<AuthMcpClientAccess>(() => linkRequestDefaultAccess(item));
  // Kept with the target it was pasted for, so it never goes to another machine or address.
  const [pasted, setPasted] = useState({ key: "", code: "" });
  // The target the user chose to paste a code for while this app could not create one.
  const [manualFor, setManualFor] = useState<string | null>(null);
  const [step, setStep] = useState<LinkStep>("machine");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Machines whose minting already failed, so the dialog asks for a code instead.
  const [mintFailed, setMintFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  // Enter then a click can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  // The offer last tapped. The link list can change under the card at any time, and a tap meant for
  // one offer must not answer another, so on a different one the next tap only accepts it.
  const [accepted, setAccepted] = useState<string | null>(null);
  const answer = useAtomCommand(peerLinkEnvironment.answerRequest, {
    label: "answer link request",
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const readLinks = useAtomQueryRunner(peerLinkEnvironment.list, {
    reportFailure: false,
    refresh: true,
  });
  const selected = choice ?? linkRequestInitialMachine(item, machines);
  const target = linkRequestTarget(
    item,
    machines,
    selected,
    knownLinks.data?.links ?? [],
    messages,
  );
  const targetName =
    target.kind === "machine" ? target.label : linkRequestTargetName(item, messages);
  // Without a catalog entry or an address, the name is the generic "a machine".
  const unnamed =
    item.url === undefined &&
    !(
      target.kind === "machine" &&
      machines.some((machine) => machine.environmentId === target.environmentId)
    );
  const targetId = target.kind === "machine" ? target.environmentId : null;
  const offer = target.kind === "machine" ? `${targetId} ${target.linked}` : target.kind;
  const changed = accepted !== null && accepted !== offer;
  // Forgotten once another offer shows, so changing back needs a new look too.
  if (changed && accepted !== "") setAccepted("");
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
  const canMint = pairing.kind === "mint";
  const waiting = pairing.kind === "checking" || pairing.kind === "unavailable" ? pairing : null;
  const useExisting = target.kind === "machine" && target.linked;
  // An address the agent gave is already filled in; only one the user must type is asked for.
  const asksAddress = needsAddress && item.url === undefined && !useExisting;
  // A named machine with an address it answers at has nothing to choose before access.
  const steps: ReadonlyArray<LinkStep> =
    pickMachine || asksAddress ? ["machine", "access"] : ["access"];
  const current: LinkStep = steps.includes(step) ? step : "access";
  const machineReady =
    target.kind !== "none" && (useExisting || !needsAddress || address.trim().length > 0);
  const ready = machineReady && (useExisting || canMint || pairingCode.trim().length > 0);

  const reset = () => {
    setChoice(null);
    setAddress(item.url ?? "");
    setAccess(linkRequestDefaultAccess(item));
    setPasted({ key: "", code: "" });
    setManualFor(null);
    setMintFailed(new Set());
    setAccepted(null);
    setStep("machine");
    setError(null);
  };

  // Every close resets, so a reopened dialog never shows the last answer or its pairing code.
  const close = () => {
    props.onOpenChange(false);
    reset();
  };

  // Settles to the answer to send, an error to show, or nothing to do.
  const prepareAnswer = async () => {
    if (target.kind === "none") return null;
    // Naming the machine lets the server move its link, which a typed address must not do. Links
    // changed elsewhere are not pushed, so this asks again; what changed is shown before it is sent.
    if (target.kind === "machine" && (needsAddress || target.linked)) {
      const links = await readLinks({ environmentId: props.environmentId, input: {} });
      if (links._tag === "Failure") {
        if (!isAtomCommandInterrupted(links)) {
          setError(linkRequestFailureMessage(squashAtomCommandFailure(links), messages));
        }
        return null;
      }
      const current = linkRequestTarget(item, machines, selected, links.value.links);
      if (current.kind === "machine" && current.linked !== target.linked) return null;
      if (target.linked) {
        return linkRequestAnswerInput(item, {
          type: "use-existing",
          environmentId: target.environmentId,
        });
      }
      const problem = typedAddressProblem(links.value.links, target, address, messages);
      if (problem !== null) {
        setError(problem);
        return null;
      }
    }
    let code = pairingCode;
    if (canMint && targetId !== null) {
      const minted = await mintPairingCodeOn(targetId, access);
      if (Result.isFailure(minted)) {
        setMintFailed((failed) => new Set(failed).add(targetId));
        setError(linkRequestFailureMessage(minted.failure, messages));
        return null;
      }
      code = minted.success;
    }
    return linkRequestAnswerInput(item, {
      type: "link",
      target:
        target.kind === "address"
          ? { url: address }
          : needsAddress
            ? { ...target, urls: [address.trim()] }
            : target,
      access,
      pairingCode: code,
    });
  };

  const submit = async () => {
    if (inFlight.current) return;
    setAccepted(offer);
    if (changed || target.kind === "none") return;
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
      // The card switches to its answered row once the item updates.
      close();
    } else if (!isAtomCommandInterrupted(result)) {
      Function.pipe(
        squashAtomCommandFailure(result),
        (failure) => linkRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  // The machine step ends the dialog when the machine is linked here already.
  const finishesHere = !changed && (current === "access" || useExisting);

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        // An answer that lands after a close would still link, and would close a reopened dialog.
        if (!next && busy) return;
        if (next) props.onOpenChange(true);
        else close();
      }}
    >
      <WizardPopup>
        <WizardHeader
          title={pickMachine || unnamed ? gt`Link a machine` : gt`Link ${{ targetName }}`}
          description={gt`Agents here can then launch, message and wait on threads there. Revoke it in that machine's Sharing & access.`}
        >
          {steps.length > 1 && !useExisting ? (
            <WizardSteps
              steps={[
                gt({ context: "wizard step title" })`Machine`,
                gt({ context: "wizard step title" })`Access`,
              ]}
              currentStep={steps.indexOf(current)}
              summaries={[target.kind === "none" ? null : targetName, null]}
              showSummaries
              isStepDisabled={(index) => busy || (index === 1 && !machineReady)}
              onStepChange={(index) => {
                const next = steps[index];
                if (next !== undefined) setStep(next);
              }}
            />
          ) : null}
        </WizardHeader>
        <WizardPanel holdHeight={busy}>
          <form
            id={formId}
            className="space-y-4"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              if (finishesHere) void submit();
              else if (machineReady) {
                setStep("access");
                setAccepted(offer);
              }
            }}
          >
            {current === "machine" ? (
              <>
                {pickMachine ? (
                  <MachinePicker
                    machines={machines}
                    value={selected}
                    disabled={busy}
                    onChange={(next) => {
                      setChoice(next);
                      setAccepted(null);
                      setError(null);
                    }}
                  />
                ) : null}
                {asksAddress ? (
                  <label className="block space-y-1.5">
                    <span className="block text-xs font-medium text-foreground">
                      <T>Address</T>
                    </span>
                    <Input
                      value={address}
                      onChange={(event) => setAddress(event.target.value)}
                      placeholder="https://machine.tailnet.ts.net"
                      disabled={busy}
                      nativeInput
                      spellCheck={false}
                    />
                    {target.kind === "machine" ? (
                      <span className="block text-xs text-muted-foreground">
                        {unnamed ? (
                          <T>
                            This app has no address for a machine that another machine can reach.
                            Enter its https or Tailscale address.
                          </T>
                        ) : (
                          <T>
                            This app has no address for <Var>{target.label}</Var> that another
                            machine can reach. Enter its https or Tailscale address.
                          </T>
                        )}
                      </span>
                    ) : null}
                  </label>
                ) : null}
                {/* Reconnecting may find an address, so it is offered before one is asked for. */}
                {asksAddress && !machineReady && waiting !== null && machine !== undefined ? (
                  <LinkPairingWait machine={machine} pairing={waiting} disabled={busy} />
                ) : null}
              </>
            ) : (
              <>
                {item.url !== undefined && target.kind === "machine" ? (
                  <p className="truncate text-xs text-muted-foreground">{item.url}</p>
                ) : null}
                {useExisting ? null : (
                  <>
                    {needsAddress ? <LinkAddressWarning address={address} /> : null}
                    {canMint ? null : waiting !== null && machine !== undefined ? (
                      <LinkPairingWait
                        machine={machine}
                        pairing={waiting}
                        disabled={busy}
                        onUseCode={() => setManualFor(targetKey)}
                      />
                    ) : (
                      <label className="block space-y-1.5">
                        <span className="block text-xs font-medium text-foreground">
                          <T>Pairing code</T>
                        </span>
                        <Input
                          data-broadcast-field
                          value={pairingCode}
                          onChange={(event) =>
                            setPasted({ key: targetKey, code: event.target.value })
                          }
                          placeholder={gt`Paste the code`}
                          disabled={busy}
                          autoComplete="one-time-code"
                          nativeInput
                          spellCheck={false}
                        />
                        {pairing.kind === "manual" && pairing.denied ? (
                          <span className="block text-xs text-muted-foreground">
                            <T>
                              Your session on <Var>{targetName}</Var> cannot create pairing codes.
                            </T>
                          </span>
                        ) : null}
                        <span className="block text-xs text-muted-foreground">
                          {unnamed ? (
                            <T>
                              Create a link on a machine: Settings → Sharing & access → Clients →
                              Create link, then paste its code here.
                            </T>
                          ) : (
                            <T>
                              Create a link on <Var>{targetName}</Var>: Settings → Sharing & access
                              → Clients → Create link, then paste its code here.
                            </T>
                          )}
                        </span>
                      </label>
                    )}
                    <LinkAccessPicker value={access} onChange={setAccess} disabled={busy} />
                  </>
                )}
              </>
            )}
            {useExisting ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  This environment is already linked to <Var>{targetName}</Var>. The agent can use
                  that link as it is; change its access in Settings → Environments.
                </T>
              </p>
            ) : null}
            {error !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </WizardPanel>
        <WizardFooter>
          {current === "access" && steps.length > 1 ? (
            <Button
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => {
                setStep("machine");
                setError(null);
              }}
            >
              <T>Back</T>
            </Button>
          ) : (
            <Button variant="outline" type="button" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
          )}
          <Button
            form={formId}
            type="submit"
            disabled={busy || (finishesHere ? !ready : !machineReady)}
          >
            {busy
              ? gt`Linking…`
              : !finishesHere
                ? gt`Continue`
                : useExisting
                  ? gt`Use this link`
                  : gt({ context: "verb, button that links two machines" })`Link`}
          </Button>
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

/** The user's other machines, best match for the agent's hint first, then an address. */
function MachinePicker(props: {
  readonly machines: ReadonlyArray<LinkableMachine>;
  readonly value: string | null;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const labelId = useId();
  return (
    <div className="space-y-2">
      <span id={labelId} className="block text-xs font-medium">
        {gt({ context: "label for a list of machines to choose from" })`Machine`}
      </span>
      <RadioGroup
        aria-labelledby={labelId}
        value={props.value}
        disabled={props.disabled}
        onValueChange={(next) => props.onChange(next as string)}
      >
        {props.machines.map((machine) => (
          <label
            key={machine.environmentId}
            className="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm"
          >
            <Radio value={machine.environmentId} />
            <EnvironmentMachineIcon
              kind={machine.machine}
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span dir="auto" className="min-w-0 flex-1 truncate font-medium">
              {machine.label}
            </span>
            <LinkMachineBadge machine={machine} />
          </label>
        ))}
        <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm">
          <Radio value={ANOTHER_ADDRESS} />
          <span className="min-w-0 flex-1 font-medium">
            <T>Another address…</T>
          </span>
        </label>
      </RadioGroup>
    </div>
  );
}
