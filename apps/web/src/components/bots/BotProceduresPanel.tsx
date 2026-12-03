import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  type BotId,
  type OrchestrationV2ThreadShell,
  type SavedProcedureRecord,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

const reportFailure = (title: string, error: unknown) => {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description:
        error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error),
    }),
  );
};

function KindBadge(props: { readonly kind: SavedProcedureRecord["kind"] }) {
  return (
    <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium">
      {props.kind === "skill" ? <T>Skill</T> : <T>Routine</T>}
    </span>
  );
}

export interface ProcedureSaveDraft {
  readonly botId: string;
  readonly kind: "skill" | "routine";
  readonly name: string;
  readonly description: string;
  readonly sourceThreadId: string;
  readonly inputs: ReadonlyArray<string>;
  readonly criteria: ReadonlyArray<string>;
  readonly stepsMarkdown: string;
}

export function BotProceduresPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly procedures: ReadonlyArray<SavedProcedureRecord>;
  readonly bots: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly canOperate: boolean;
  readonly busyId: string | null;
  readonly onUndo: (procedureId: string) => void;
  readonly onSave: (draft: ProcedureSaveDraft) => void;
}) {
  const { environmentId, procedures, bots, shells, canOperate, busyId, onUndo, onSave } = props;
  const gt = useGT();
  const [formOpen, setFormOpen] = useState(false);
  const [botId, setBotId] = useState("");
  const [kind, setKind] = useState<"skill" | "routine">("skill");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [sourceThreadId, setSourceThreadId] = useState("");
  const [inputsText, setInputsText] = useState("");
  const [criteriaText, setCriteriaText] = useState("");
  const [stepsMarkdown, setStepsMarkdown] = useState("");

  const splitLines = (value: string): Array<string> =>
    value
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

  const canSubmit =
    botId.trim().length > 0 &&
    name.trim().length > 0 &&
    description.trim().length > 0 &&
    sourceThreadId.trim().length > 0 &&
    stepsMarkdown.trim().length > 0 &&
    canOperate;

  const submit = () => {
    if (!canSubmit) return;
    onSave({
      botId: botId.trim(),
      kind,
      name: name.trim(),
      description: description.trim(),
      sourceThreadId: sourceThreadId.trim(),
      inputs: splitLines(inputsText),
      criteria: splitLines(criteriaText),
      stepsMarkdown: stepsMarkdown.trim(),
    });
    setFormOpen(false);
  };

  return (
    <section aria-label={gt("Saved procedures")} className="mb-4 rounded-xl border p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">
          <T>Saved procedures</T>
        </h2>
        <Button size="sm" variant="outline" onClick={() => setFormOpen((open) => !open)}>
          <T>Save run as procedure</T>
        </Button>
      </div>
      <p className="mb-3 text-2xs text-muted-foreground">
        <T>
          Saving never escalates permissions: routines start disabled and reuse the bot's own
          approval mode.
        </T>
      </p>
      {formOpen ? (
        <div className="mb-4 flex flex-col gap-2 rounded-lg border p-3">
          <label className="flex flex-col gap-1 text-2xs">
            <span className="font-medium">
              <T>Bot</T>
            </span>
            <select
              className="rounded-md border bg-background px-2 py-1"
              value={botId}
              onChange={(event) => {
                setBotId(event.target.value);
                setSourceThreadId("");
              }}
            >
              <option value="">{gt("Pick a bot")}</option>
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-2xs">
            <span className="font-medium">
              <T>Kind</T>
            </span>
            <select
              className="rounded-md border bg-background px-2 py-1"
              value={kind}
              onChange={(event) => setKind(event.target.value === "routine" ? "routine" : "skill")}
            >
              <option value="skill">{gt("Reusable skill")}</option>
              <option value="routine">{gt("Reusable routine")}</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-2xs">
            <span className="font-medium">
              <T>Name</T>
            </span>
            <input
              className="rounded-md border bg-background px-2 py-1"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="release-checklist"
            />
          </label>
          <label className="flex flex-col gap-1 text-2xs">
            <span className="font-medium">
              <T>Description</T>
            </span>
            <input
              className="rounded-md border bg-background px-2 py-1"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-2xs">
            <span className="font-medium">
              <T>Source thread</T>
            </span>
            <select
              className="rounded-md border bg-background px-2 py-1"
              value={sourceThreadId}
              disabled={botId === ""}
              onChange={(event) => setSourceThreadId(event.target.value)}
            >
              <option value="">{gt("Pick the thread the run happened in")}</option>
              {shells
                .filter((shell) => (shell.tags ?? []).includes(`bot:${botId}`))
                .map((shell) => (
                  <option key={shell.id} value={shell.id}>
                    {shell.title}
                  </option>
                ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-2xs">
            <span className="font-medium">
              <T>Inputs (one per line)</T>
            </span>
            <textarea
              className="rounded-md border bg-background px-2 py-1"
              rows={2}
              value={inputsText}
              onChange={(event) => setInputsText(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-2xs">
            <span className="font-medium">
              <T>Verification criteria (one per line)</T>
            </span>
            <textarea
              className="rounded-md border bg-background px-2 py-1"
              rows={2}
              value={criteriaText}
              onChange={(event) => setCriteriaText(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-2xs">
            <span className="font-medium">
              <T>Steps (markdown)</T>
            </span>
            <textarea
              className="rounded-md border bg-background px-2 py-1"
              rows={4}
              value={stepsMarkdown}
              onChange={(event) => setStepsMarkdown(event.target.value)}
            />
          </label>
          <div>
            <Button size="sm" disabled={!canSubmit} onClick={submit}>
              <T>Save procedure</T>
            </Button>
          </div>
        </div>
      ) : null}
      {procedures.length === 0 ? (
        <p className="text-2xs text-muted-foreground">
          <T>No saved procedures yet</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {procedures.map((procedure) => (
            <li key={procedure.id} className="rounded-lg border p-3">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <KindBadge kind={procedure.kind} />
                <span className="text-sm font-medium">{procedure.name}</span>
                {procedure.kind === "routine" ? (
                  <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium">
                    <T>Disabled draft</T>
                  </span>
                ) : null}
                {procedure.skillName !== undefined ? (
                  <span className="font-mono text-2xs text-muted-foreground">
                    {procedure.skillName}
                  </span>
                ) : null}
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId: procedure.sourceThreadId }}
                  className="rounded-sm text-2xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {gt("Source thread {threadId}", { threadId: procedure.sourceThreadId })}
                </Link>
              </div>
              <p className="mb-2 text-2xs text-muted-foreground">{procedure.description}</p>
              <Button
                size="sm"
                variant="outline"
                disabled={!canOperate || busyId === procedure.id}
                onClick={() => onUndo(procedure.id)}
              >
                <T>Undo</T>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function BotProceduresLoader(props: {
  readonly environmentId: EnvironmentId;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const messages = useMessages();
  const proceduresQuery = useEnvironmentQuery(
    serverEnvironment.botProceduresLive({ environmentId, input: {} }),
    messages,
  );
  const botsQuery = useEnvironmentQuery(
    serverEnvironment.botsLive({ environmentId, input: {} }),
    messages,
  );
  const save = useAtomCommand(serverEnvironment.saveBotProcedure, {
    label: "save bot procedure",
  });
  const undo = useAtomCommand(serverEnvironment.undoBotProcedure, {
    label: "undo bot procedure",
  });
  const canOperate = useAtomValue(serverEnvironment.saveBotProcedure.permissionAtom(environmentId));
  const [busyId, setBusyId] = useState<string | null>(null);

  const runUndo = async (procedureId: string) => {
    if (busyId !== null) return;
    setBusyId(procedureId);
    const result = await undo({ environmentId, input: { procedureId: procedureId as never } });
    if (result._tag === "Failure") {
      reportFailure(gt("Could not undo the procedure."), squashAtomCommandFailure(result));
    }
    setBusyId(null);
  };

  const runSave = (draft: ProcedureSaveDraft) => {
    void save({
      environmentId,
      input: {
        botId: draft.botId as BotId,
        kind: draft.kind,
        name: draft.name as never,
        description: draft.description as never,
        sourceThreadId: draft.sourceThreadId as never,
        inputs: [...draft.inputs],
        criteria: [...draft.criteria],
        stepsMarkdown: draft.stepsMarkdown as never,
      },
    }).then((result) => {
      // Save can legitimately refuse now (foreign or missing source thread, an
      // unfinished run) — silent failure would read as a lost click.
      if (result._tag === "Failure") {
        reportFailure(gt("Could not save the procedure."), squashAtomCommandFailure(result));
      }
    });
  };

  return (
    <BotProceduresPanel
      environmentId={environmentId}
      procedures={proceduresQuery.data?.procedures ?? []}
      bots={(botsQuery.data?.bots ?? []).map((bot) => ({ id: bot.id, name: bot.name }))}
      shells={props.shells}
      canOperate={canOperate}
      busyId={busyId}
      onUndo={(procedureId) => void runUndo(procedureId)}
      onSave={runSave}
    />
  );
}

export function BotProceduresGate(props: {
  readonly environmentId: EnvironmentId;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
}) {
  const enabled = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.botSaveProcedureEnabled,
  );
  if (!enabled) return null;
  return <BotProceduresLoader {...props} />;
}
