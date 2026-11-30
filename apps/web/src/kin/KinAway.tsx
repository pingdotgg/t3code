import { kinNow } from "@t3tools/client-runtime/kin/kinNow";
import {
  KIN_AWAY,
  kinAwayDefault,
  kinAwayLine,
  kinAwayProblem,
} from "@t3tools/client-runtime/kin/kinAway";
import { kinFailureText } from "@t3tools/client-runtime/kin/kinAnswers";
import { KIN_HAND_OVER, kinHandOverChoices } from "@t3tools/client-runtime/kin/kinHandOver";
import { kinWorkAssignees } from "@t3tools/client-runtime/kin/kinWork";
import { KIN_PEOPLE_PICKER } from "@t3tools/client-runtime/kin/kinWorkList";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  KinOrgId,
  KinPersonProfile,
  KinRecordKey,
  KinWorkPrincipal,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { Alert, AlertDescription } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { toastManager } from "../components/ui/toast";
import { useAtomCommand } from "../state/use-atom-command";
import { kinClient } from "./kinClient";
import { useKinFormOpen } from "./kinOverlayParts";
import { KinSettingsField, KinSettingsFormDialog } from "./settings/KinSettingsControls";
import { KinSettingsRow } from "./settings/KinSettingsLayout";
import { KinPeoplePickerList } from "./KinPeoplePicker";
import { useKinWorkDirectory } from "./useKinWork";

/** Away as a profile row: whoever may edit the profile opens it to set a day or say they're back. */
export function KinAwayRow(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly profile: KinPersonProfile;
  readonly mine: boolean;
  readonly mayEdit: boolean;
  /** The settings search id that lands on this row. */
  readonly searchId?: string;
}) {
  const { profile } = props;
  const update = useAtomCommand(kinClient.profileUpdate, { reportFailure: false });
  const [picking, setPicking] = useKinFormOpen();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const line = kinAwayLine(profile, { mine: props.mine, short: true });
  if (line === null && !props.mayEdit) return null;
  const save = async (awayUntil: string | null) => {
    setBusy(true);
    setProblem(null);
    const outcome = await update({
      environmentId: props.environmentId,
      input: { orgId: props.orgId, personId: profile.personId, awayUntil },
    });
    setBusy(false);
    if (AsyncResult.isSuccess(outcome)) return setPicking(false);
    setProblem(kinFailureText(squashAtomCommandFailure(outcome), KIN_AWAY.failed));
  };
  const close = () => {
    setProblem(null);
    setPicking(false);
  };
  return (
    <>
      <KinSettingsRow
        {...(props.searchId === undefined ? {} : { searchId: props.searchId })}
        title={KIN_AWAY.label}
        detail={line ?? KIN_AWAY.notAway}
        {...(props.mayEdit
          ? {
              openLabel: `${KIN_AWAY.label}: ${line ?? KIN_AWAY.notAway}`,
              onOpen: () => setPicking(true),
            }
          : {})}
      />
      {picking ? (
        <KinAwayForm
          profile={profile}
          mine={props.mine}
          busy={busy}
          problem={problem}
          onSave={(day) => void save(day)}
          onBack={line === null ? null : () => void save(null)}
          onClose={close}
        />
      ) : null}
    </>
  );
}

function KinAwayForm(props: {
  readonly profile: KinPersonProfile;
  readonly mine: boolean;
  readonly busy: boolean;
  readonly problem: string | null;
  readonly onSave: (day: string) => void;
  /** Null while they aren't away. */
  readonly onBack: (() => void) | null;
  readonly onClose: () => void;
}) {
  const { profile } = props;
  const [day, setDay] = useState(
    () => profile.awayUntil ?? kinAwayDefault(kinNow(), profile.timeZone),
  );
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <KinSettingsFormDialog
      title={KIN_AWAY.title}
      description={props.mine ? KIN_AWAY.mineHint : KIN_AWAY.theirHint(profile.displayName)}
      submitLabel={KIN_AWAY.setSubmit}
      busy={props.busy}
      problem={problem ?? props.problem}
      secondary={
        props.onBack === null ? undefined : (
          <Button type="button" variant="outline" disabled={props.busy} onClick={props.onBack}>
            {KIN_AWAY.back}
          </Button>
        )
      }
      onSubmit={() => {
        const wrong = kinAwayProblem(day, kinNow(), profile.timeZone);
        setProblem(wrong);
        if (wrong === null) props.onSave(day);
      }}
      onClose={props.onClose}
    >
      <KinSettingsField label={KIN_AWAY.dayLabel}>
        {(ids) => (
          <Input
            id={ids.control}
            type="date"
            value={day}
            onChange={(event) => setDay(event.currentTarget.value)}
          />
        )}
      </KinSettingsField>
    </KinSettingsFormDialog>
  );
}

type Counted = { readonly keys: ReadonlyArray<KinRecordKey> } | { readonly problem: string } | null;

/** What `from` holds open now, read when the dialog is asked for. */
function useKinHandOverCount(environmentId: EnvironmentId, orgId: KinOrgId) {
  const handOver = useAtomCommand(kinClient.workHandOver, { reportFailure: false });
  const [counted, setCounted] = useState<Counted>(null);
  const ask = (from: KinWorkPrincipal) => {
    setCounted(null);
    void handOver({ environmentId, input: { orgId, from, to: from, dryRun: true } }).then(
      (outcome) =>
        setCounted(
          AsyncResult.isSuccess(outcome)
            ? { keys: outcome.value.keys }
            : { problem: kinFailureText(squashAtomCommandFailure(outcome), KIN_HAND_OVER.failed) },
        ),
    );
  };
  return { counted, ask };
}

/**
 * "Give all open tasks to…": counts what `from` holds, asks once whom to, moves them all, and
 * offers Undo, which gives exactly those back.
 */
export function KinHandOverButton(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly from: KinWorkPrincipal;
  /** Null for the viewer's own tasks. */
  readonly fromName: string | null;
  readonly label?: string;
  /** `xs` on a section's title line. */
  readonly size?: "xs" | "sm";
  readonly onDone?: (moved: number) => void;
}) {
  const [open, setOpen] = useKinFormOpen();
  const { counted, ask } = useKinHandOverCount(props.environmentId, props.orgId);
  return (
    <>
      <Button
        size={props.size ?? "sm"}
        variant="outline"
        className="self-start"
        onClick={() => {
          ask(props.from);
          setOpen(true);
        }}
      >
        {props.label ?? (props.fromName === null ? KIN_HAND_OVER.mineAction : KIN_HAND_OVER.action)}
      </Button>
      {open ? (
        <KinHandOverDialog {...props} counted={counted} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function KinHandOverDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly from: KinWorkPrincipal;
  readonly fromName: string | null;
  /** What they hold, once read (`useKinHandOverCount`). */
  readonly counted: Counted;
  readonly onDone?: (moved: number) => void;
  readonly onClose: () => void;
}) {
  const { environmentId, orgId, from } = props;
  const handOver = useAtomCommand(kinClient.workHandOver, { reportFailure: false });
  const directory = useKinWorkDirectory({ environmentId, orgId }, true);
  const assignees = kinWorkAssignees({ ...directory, orgId, current: from });
  // Today's choices, through the one picker: anyone but who holds them now, and nobody invited.
  const open = <T extends { readonly invited?: boolean | undefined }>(rows: ReadonlyArray<T>) =>
    rows.filter((choice) => choice.invited !== true);
  const pickerChoices = {
    leads: open(kinHandOverChoices(assignees.leads, from)),
    people: open(kinHandOverChoices(assignees.people, from)),
  };
  const choices = [...pickerChoices.people, ...pickerChoices.leads];
  const counted = props.counted !== null && "keys" in props.counted ? props.counted : null;
  const [to, setTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setProblem] = useState<string | null>(null);
  const problem =
    failed ?? (props.counted !== null && "problem" in props.counted ? props.counted.problem : null);
  const chosen = choices.find((choice) => choice.key === to) ?? null;
  const count = counted?.keys.length ?? 0;
  const give = async () => {
    if (chosen === null || counted === null || busy) return;
    setBusy(true);
    setProblem(null);
    const outcome = await handOver({
      environmentId,
      input: { orgId, from, to: chosen.principal, keys: counted.keys },
    });
    setBusy(false);
    if (!AsyncResult.isSuccess(outcome))
      return setProblem(kinFailureText(squashAtomCommandFailure(outcome), KIN_HAND_OVER.failed));
    const moved = outcome.value.keys;
    props.onDone?.(moved.length);
    props.onClose();
    const toast = toastManager.add({
      type: "success",
      // Long enough to read who took how many, and undo a move of many tasks.
      timeout: 15_000,
      title: `${KIN_HAND_OVER.done(moved.length, chosen.name)}${KIN_HAND_OVER.kept(outcome.value.kept)}`,
      ...(moved.length === 0
        ? {}
        : {
            actionProps: {
              children: KIN_HAND_OVER.undo,
              onClick: () => {
                toastManager.close(toast);
                void handOver({
                  environmentId,
                  input: { orgId, from: chosen.principal, to: from, keys: moved },
                }).then((back) =>
                  toastManager.add(
                    AsyncResult.isSuccess(back)
                      ? { type: "success", title: KIN_HAND_OVER.undone }
                      : {
                          type: "error",
                          title: kinFailureText(
                            squashAtomCommandFailure(back),
                            KIN_HAND_OVER.failed,
                          ),
                        },
                  ),
                );
              },
            },
          }),
    });
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && props.onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {counted === null
              ? props.fromName === null
                ? KIN_HAND_OVER.mineAction
                : KIN_HAND_OVER.action
              : count === 0
                ? KIN_HAND_OVER.none(props.fromName)
                : KIN_HAND_OVER.title(count, props.fromName)}
          </DialogTitle>
          {count === 0 ? (
            counted === null && problem === null ? (
              <DialogDescription>Counting…</DialogDescription>
            ) : null
          ) : (
            <DialogDescription>{KIN_HAND_OVER.hint}</DialogDescription>
          )}
        </DialogHeader>
        {count === 0 ? null : (
          <DialogPanel>
            <div className="flex max-h-80 flex-col overflow-y-auto">
              <KinPeoplePickerList
                choices={pickerChoices}
                me={directory.names.me}
                agentLine={KIN_PEOPLE_PICKER.agentStarts}
                several={false}
                picked={to}
                disabled={busy}
                onPick={setTo}
              />
            </div>
          </DialogPanel>
        )}
        {problem === null ? null : (
          <DialogPanel>
            <Alert variant="error">
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          </DialogPanel>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={props.onClose}>
            {count === 0 && counted !== null ? "Close" : "Cancel"}
          </Button>
          {count === 0 ? null : (
            <Button disabled={chosen === null || busy} aria-busy={busy} onClick={() => void give()}>
              {busy ? KIN_HAND_OVER.giving : KIN_HAND_OVER.confirm(count)}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
