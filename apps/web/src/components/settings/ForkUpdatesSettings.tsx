import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjects } from "../../state/entities";
import { useKanbanStore } from "../kanban/kanbanStore";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Check = {
  readonly behind: number;
  readonly ahead: number;
  readonly titles: ReadonlyArray<string>;
  readonly conflicts: ReadonlyArray<string>;
};

const RESOLVE_PROMPT = (input: {
  readonly branch: string;
  readonly backupPath: string;
  readonly conflicts: ReadonlyArray<string>;
}) => `This worktree is on ${input.branch}, a merge of upstream T3 Code (upstream/main) into NoeHarness's main.
${
  input.conflicts.length > 0
    ? `The merge stopped on conflicts in:\n${input.conflicts.map((file) => `- ${file}`).join("\n")}\n\nResolve them keeping both NoeHarness's features (its ~/.noeharness data folder, kanban, analytics and update checks off by default, no Claude model imposed) and upstream's changes. For pnpm-lock.yaml take upstream's version and run the install. Then commit the merge.`
    : "The merge went through without conflicts."
}
Then run the typecheck, lint and the tests of the files that changed on both sides, fix what breaks, and tell me what upstream added that matters for daily use. Do not push and do not touch main. The user's data was copied to ${input.backupPath} first.`;

/**
 * NoeHarness is a fork of T3 Code. This brings upstream's changes into its source checkout in
 * steps: look, prepare a merge in a worktree for an agent to finish, then move main forward.
 */
export function ForkUpdatesSection() {
  const gt = useGT();
  const bridge = window.desktopBridge?.forkUpdates;
  const projects = useProjects().filter((project) => project.archivedAt == null);
  const source = useKanbanStore((state) => state.forkSource);
  const update = useKanbanStore((state) => state.forkUpdate);
  const setSource = useKanbanStore((state) => state.setForkSource);
  const setUpdate = useKanbanStore((state) => state.setForkUpdate);
  const handleNewThread = useNewThreadHandler();
  const [busy, setBusy] = useState<"check" | "prepare" | "apply" | "cancel" | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const project =
    projects.find(
      (candidate) =>
        candidate.environmentId === source?.environmentId && candidate.id === source.projectId,
    ) ??
    projects.find((candidate) => /karness|noeharness/iu.test(candidate.workspaceRoot)) ??
    null;
  const repo = project?.workspaceRoot ?? null;

  if (bridge === undefined) {
    return (
      <SettingsSection id="fork-updates" title={gt`T3 Code updates`}>
        <SettingsRow
          title={gt`Get the latest T3 Code changes`}
          description={gt`Available in the desktop app, on the computer that builds NoeHarness.`}
        />
      </SettingsSection>
    );
  }

  const run = async <A,>(
    step: NonNullable<typeof busy>,
    call: () => Promise<
      ({ readonly ok: true } & A) | { readonly ok: false; readonly error: string }
    >,
  ): Promise<A | null> => {
    setBusy(step);
    setError(null);
    setMessage(null);
    const result = await call().catch((cause: unknown) => ({
      ok: false as const,
      error: cause instanceof Error ? cause.message : String(cause),
    }));
    setBusy(null);
    if (!result.ok) {
      setError(result.error);
      return null;
    }
    return result;
  };

  const prepare = async () => {
    if (repo === null || project === null) return;
    const prepared = await run("prepare", () => bridge.prepare(repo));
    if (prepared === null) return;
    setUpdate({
      branch: prepared.branch,
      worktreePath: prepared.worktreePath,
      backupPath: prepared.backupPath,
    });
    void handleNewThread(scopeProjectRef(project.environmentId, project.id), {
      envMode: "worktree",
      branch: prepared.branch,
      worktreePath: prepared.worktreePath,
      prompt: RESOLVE_PROMPT(prepared),
    });
  };

  return (
    <SettingsSection
      id="fork-updates"
      title={gt`T3 Code updates`}
      description={
        <T>
          Brings upstream T3 Code into your NoeHarness source checkout. Main only moves when you
          apply; your data is copied before anything else.
        </T>
      }
    >
      <SettingsRow
        title={gt`Source checkout`}
        description={repo ?? gt`Pick the project that holds NoeHarness's code.`}
        control={
          <Menu>
            <MenuTrigger render={<Button size="sm" variant="outline" />}>
              {project?.title ?? <T>Choose</T>}
            </MenuTrigger>
            <MenuPopup align="end" className="max-h-80">
              {projects.map((candidate) => (
                <MenuItem
                  key={`${candidate.environmentId}:${candidate.id}`}
                  onClick={() =>
                    setSource({ environmentId: candidate.environmentId, projectId: candidate.id })
                  }
                >
                  {candidate.title}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        }
      />
      <SettingsRow
        title={gt`Get the latest T3 Code changes`}
        description={
          update === null ? (
            <T>Check what is new, then prepare a merge for an agent to finish.</T>
          ) : (
            <T>
              Prepared on{" "}
              <span className="font-mono">
                <Var>{update.branch}</Var>
              </span>
              . Apply moves main to it; rebuild the app afterwards.
            </T>
          )
        }
        control={
          <span className="flex flex-wrap justify-end gap-1.5">
            {update === null ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={repo === null || busy !== null}
                  onClick={() =>
                    void run("check", () => bridge.check(repo!)).then((checked) => {
                      if (checked !== null) setCheck(checked);
                    })
                  }
                >
                  {busy === "check" ? <Spinner /> : null}
                  <T>Check</T>
                </Button>
                <Button
                  size="sm"
                  disabled={repo === null || busy !== null || check?.behind === 0}
                  onClick={() => void prepare()}
                >
                  {busy === "prepare" ? <Spinner /> : null}
                  <T>Prepare</T>
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() =>
                    void run("cancel", () => bridge.cancel({ repo: repo!, ...update })).then(
                      (done) => {
                        if (done === null) return;
                        setUpdate(null);
                        setMessage(gt`Cancelled. Main did not move.`);
                      },
                    )
                  }
                >
                  {busy === "cancel" ? <Spinner /> : null}
                  <T>Cancel</T>
                </Button>
                <Button
                  size="sm"
                  disabled={repo === null || busy !== null}
                  onClick={() =>
                    void run("apply", () => bridge.apply(repo!, update.branch)).then((done) => {
                      if (done === null) return;
                      setUpdate(null);
                      setCheck(null);
                      setMessage(
                        gt`Main now holds the update. Rebuild and reinstall the app to run it.`,
                      );
                    })
                  }
                >
                  {busy === "apply" ? <Spinner /> : null}
                  <T>Apply</T>
                </Button>
              </>
            )}
          </span>
        }
      />
      {check !== null || message !== null || error !== null ? (
        <div className="flex flex-col gap-2 px-4 py-3 text-sm">
          {check !== null ? (
            <>
              <p>
                <T>
                  <span className="font-mono">
                    <Var>{check.behind}</Var>
                  </span>{" "}
                  new upstream commits,{" "}
                  <span className="font-mono">
                    <Var>{check.ahead}</Var>
                  </span>{" "}
                  of NoeHarness's own.
                </T>{" "}
                {check.conflicts.length > 0 ? (
                  <T>
                    Expected conflicts:{" "}
                    <span className="font-mono">
                      <Var>{check.conflicts.join(", ")}</Var>
                    </span>
                  </T>
                ) : (
                  <T>No conflict expected.</T>
                )}
              </p>
              {check.titles.length > 0 ? (
                <ul className="max-h-60 overflow-y-auto font-mono text-xs text-muted-foreground">
                  {check.titles.map((title, index) => (
                    // oxlint-disable-next-line react/no-array-index-key -- commit titles repeat
                    <li key={index}>{title}</li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : null}
          {message !== null ? <p className="text-muted-foreground">{message}</p> : null}
          {error !== null ? (
            <p className="text-xs whitespace-pre-wrap text-destructive-foreground">{error}</p>
          ) : null}
        </div>
      ) : null}
    </SettingsSection>
  );
}
