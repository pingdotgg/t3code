import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  type ScopedProjectRef,
  type VcsTestRemoteResult,
} from "@t3tools/contracts";
import { cloneUrlForProtocol } from "@t3tools/shared/cloneUrl";
import { CircleAlertIcon, CircleCheckIcon, ExternalLinkIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";
import type * as Cause from "effect/Cause";
import { create } from "zustand";

import { m } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import {
  readEnvironmentSupportsProjectOrigin,
  readProject,
  subscribeProject,
  useEnvironmentSupportsProjectOrigin,
  useProject,
} from "../state/entities";
import { readPrimaryEnvironmentId, usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { environmentServerConfigsAtom } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import {
  type OriginMember,
  pickProjectOriginTarget,
  REMOTE_TEST_FAILURE_MESSAGES,
  resolveOriginInput,
} from "./projectOrigin.logic";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { toastManager } from "./ui/toast";

const useRequest = create<{ projectRef: ScopedProjectRef | null; session: number }>(() => ({
  projectRef: null,
  session: 0,
}));

let endRequestWithProject: (() => void) | null = null;

/** Opens the dialog that shows and changes where a project's folder pushes and pulls. */
export function openProjectOrigin(projectRef: ScopedProjectRef) {
  if (readProject(projectRef) === null) return;
  endRequestWithProject?.();
  // A project removed while the dialog is open takes the dialog with it.
  endRequestWithProject = subscribeProject(projectRef, (project) => {
    if (project === null) close();
  });
  useRequest.setState((state) => ({ projectRef, session: state.session + 1 }));
}

function close() {
  endRequestWithProject?.();
  endRequestWithProject = null;
  useRequest.setState({ projectRef: null });
}

export function projectOriginTarget(members: ReadonlyArray<OriginMember>): ScopedProjectRef | null {
  return pickProjectOriginTarget(
    members,
    readEnvironmentSupportsProjectOrigin,
    readPrimaryEnvironmentId(),
  );
}

export function useProjectOriginTarget(
  members: ReadonlyArray<OriginMember>,
): ScopedProjectRef | null {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return pickProjectOriginTarget(
    members,
    (environmentId) =>
      configs.get(environmentId)?.environment.capabilities.projectOriginSetting === true,
    primaryEnvironmentId,
  );
}

export function ProjectOriginDialogHost() {
  const projectRef = useRequest((state) => state.projectRef);
  const session = useRequest((state) => state.session);
  return projectRef ? <ProjectOriginDialog key={session} projectRef={projectRef} /> : null;
}

function failureDetail(result: { readonly cause: Cause.Cause<unknown> }): string {
  const failure = squashAtomCommandFailure(result);
  // A Git failure's `detail` is the sentence for people; its message adds the operation and path.
  if (typeof failure === "object" && failure !== null && "detail" in failure) {
    const detail = (failure as { readonly detail: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
  }
  return failure instanceof Error && failure.message.trim() !== ""
    ? failure.message
    : m(msg("An error occurred."));
}

/** The repository's page for an address a browser can follow, such as one on GitHub. */
function repositoryPageUrl(url: string): string | null {
  return cloneUrlForProtocol(url, "https")?.replace(/\.git$/, "") ?? null;
}

function ProjectOriginDialog({ projectRef }: { projectRef: ScopedProjectRef }) {
  const gt = useGT();
  const resolve = useMessages();
  const inputId = useId();
  const project = useProject(projectRef);
  const environmentId = projectRef.environmentId;
  const supported = useEnvironmentSupportsProjectOrigin(environmentId);
  const canEdit = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const cwd = project?.workspaceRoot ?? null;
  const originQuery = useEnvironmentQuery(
    cwd !== null && supported ? vcsEnvironment.origin({ environmentId, input: { cwd } }) : null,
  );
  const origin = originQuery.data;
  const setOrigin = useAtomCommand(vcsEnvironment.setOrigin, { reportFailure: false });
  const testRemote = useAtomCommand(vcsEnvironment.testRemote, { reportFailure: false });

  // Until the person types, the field shows the address the folder has.
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? origin?.url ?? "";
  const url = resolveOriginInput(value);
  const current = origin?.url ?? null;
  const insideOtherRepository =
    origin != null && origin.repositoryRoot !== null && !origin.isRepositoryRoot;
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<{
    readonly url: string;
    readonly result: VcsTestRemoteResult | null;
  } | null>(null);
  const testResult = tested !== null && tested.url === url ? tested.result : undefined;
  const testOutcome:
    | { readonly ok: true; readonly defaultBranch: string | null }
    | { readonly ok: false; readonly message: string }
    | null =
    testResult === undefined
      ? null
      : testResult === null
        ? { ok: false, message: gt("The test could not run. Try again.") }
        : testResult.failure === null
          ? { ok: true, defaultBranch: testResult.defaultBranch }
          : { ok: false, message: resolve(REMOTE_TEST_FAILURE_MESSAGES[testResult.failure]) };
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const pageUrl = current === null ? null : repositoryPageUrl(current);

  const runTest = async () => {
    if (cwd === null || url === null) return;
    setTesting(true);
    const result = await testRemote({ environmentId, input: { cwd, url } });
    setTesting(false);
    if (isAtomCommandInterrupted(result)) return;
    setTested({ url, result: result._tag === "Success" ? result.value : null });
  };

  const save = async () => {
    if (cwd === null || url === null || saving) return;
    if (url === current) {
      close();
      return;
    }
    setSaving(true);
    setSaveError(null);
    const result = await setOrigin({ environmentId, input: { cwd, url } });
    setSaving(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: result.value.createdRepository
          ? gt("Started a Git repository for {project}", { project: project?.title ?? "" })
          : gt("Saved the repository of {project}", { project: project?.title ?? "" }),
        description: url,
      });
      close();
      return;
    }
    if (!isAtomCommandInterrupted(result)) setSaveError(failureDetail(result));
  };

  const openPage = () => {
    if (pageUrl === null) return;
    void readLocalApi()
      ?.shell.openExternal(pageUrl)
      .catch(() => undefined);
  };

  const hints: Array<{ key: string; text: string; tone?: "warning" }> = [];
  if (!supported) {
    hints.push({
      key: "unsupported",
      text: gt("This project's server is too old to set a repository. Update it first."),
      tone: "warning",
    });
  } else if (originQuery.error) {
    hints.push({ key: "error", text: originQuery.error, tone: "warning" });
  } else if (origin == null) {
    hints.push({ key: "loading", text: gt("Reading the folder's Git settings…") });
  } else if (insideOtherRepository) {
    hints.push({
      key: "inside",
      text: gt(
        "This folder is inside the Git repository at {root}. Set the repository on the project for that folder.",
        { root: origin.repositoryRoot ?? "" },
      ),
      tone: "warning",
    });
  } else {
    if (value.trim() !== "" && url === null) {
      hints.push({
        key: "invalid",
        text: resolve(REMOTE_TEST_FAILURE_MESSAGES["invalid-address"]),
        tone: "warning",
      });
    } else if (url !== null && url !== value.trim()) {
      hints.push({ key: "expanded", text: gt("Saves as {url}", { url }) });
    }
    if (origin.repositoryRoot === null) {
      hints.push({
        key: "no-repository",
        text: gt("This folder is not a Git repository yet. Saving starts one here."),
      });
    }
  }

  const canSave =
    supported && canEdit && origin != null && !insideOtherRepository && url !== null && !saving;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="w-full sm:w-[34rem]">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>GitHub repository</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Where <Var>{project?.title ?? ""}</Var> pushes and pulls: the folder's origin
                remote. Any Git host works.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="space-y-1.5">
                <Label htmlFor={inputId}>
                  <T>Address</T>
                </Label>
                <div className="flex gap-2">
                  <Input
                    id={inputId}
                    font="mono"
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="owner/repo"
                    value={value}
                    disabled={!supported || insideOtherRepository}
                    aria-invalid={value.trim() !== "" && url === null}
                    onChange={(event) => {
                      setDraft(event.currentTarget.value);
                      setSaveError(null);
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="shrink-0"
                    disabled={!supported || !canEdit || url === null || testing}
                    onClick={() => void runTest()}
                  >
                    {testing ? <T>Testing…</T> : <T>Test connection</T>}
                  </Button>
                </div>
                {hints.map((hint) => (
                  <p
                    key={hint.key}
                    className={
                      hint.tone === "warning"
                        ? "text-xs text-warning-foreground"
                        : "text-xs text-muted-foreground"
                    }
                  >
                    {hint.text}
                  </p>
                ))}
              </div>
              {testOutcome ? (
                <p role="status" className="flex items-start gap-2 text-sm">
                  {testOutcome.ok ? (
                    <>
                      <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-success" />
                      <span>
                        {testOutcome.defaultBranch === null ? (
                          <T>Connected. The repository is empty.</T>
                        ) : (
                          <T>
                            Connected. Its default branch is <Var>{testOutcome.defaultBranch}</Var>.
                          </T>
                        )}
                      </span>
                    </>
                  ) : (
                    <>
                      <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
                      <span>{testOutcome.message}</span>
                    </>
                  )}
                </p>
              ) : null}
              {saveError ? (
                <p role="alert" className="text-sm text-destructive">
                  {saveError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            {pageUrl !== null ? (
              <Button type="button" variant="ghost" className="sm:me-auto" onClick={openPage}>
                <ExternalLinkIcon />
                <T>Open in browser</T>
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSave}>
              {saving ? <T>Saving…</T> : <T>Save</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
