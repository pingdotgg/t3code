import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type VcsOriginResult,
  type VcsTestRemoteResult,
} from "@t3tools/contracts";
import { cloneUrlForProtocol } from "@t3tools/shared/cloneUrl";
import type * as Cause from "effect/Cause";
import { CircleAlertIcon, CircleCheckIcon, ExternalLinkIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { m } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import { useEnvironmentSupportsProjectOrigin } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { REMOTE_TEST_FAILURE_MESSAGES, resolveOriginInput } from "./projectOrigin.logic";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { toastManager } from "./ui/toast";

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

type TestOutcome =
  | { readonly ok: true; readonly defaultBranch: string | null }
  | { readonly ok: false; readonly message: string };

export interface OriginEditor {
  readonly supported: boolean;
  readonly canEdit: boolean;
  readonly origin: VcsOriginResult | null;
  readonly loadError: string | null;
  readonly value: string;
  readonly setValue: (value: string) => void;
  /** The address the typed value saves as, or null when it names none. */
  readonly url: string | null;
  readonly current: string | null;
  readonly insideOtherRepository: boolean;
  /** Something other than the current address that can be saved. */
  readonly changed: boolean;
  /** Typed, but not an address. Saving waits until it is one or empty. */
  readonly invalid: boolean;
  readonly testing: boolean;
  readonly testOutcome: TestOutcome | null;
  readonly runTest: () => Promise<void>;
  readonly saving: boolean;
  readonly saveError: string | null;
  /** Saves a changed address; true when it saved or there was nothing to save. */
  readonly save: () => Promise<boolean>;
}

/**
 * The `origin` of a folder: what it is, a typed replacement, testing it and saving it.
 * `name` is what the success toast calls the folder.
 */
export function useOriginEditor(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly name: string;
}): OriginEditor {
  const { environmentId, cwd } = input;
  const gt = useGT();
  const resolve = useMessages();
  const supported = useEnvironmentSupportsProjectOrigin(environmentId);
  const canEdit = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const originQuery = useEnvironmentQuery(
    cwd !== null && supported ? vcsEnvironment.origin({ environmentId, input: { cwd } }) : null,
  );
  const origin = originQuery.data ?? null;
  const setOrigin = useAtomCommand(vcsEnvironment.setOrigin, { reportFailure: false });
  const testRemote = useAtomCommand(vcsEnvironment.testRemote, { reportFailure: false });

  // Until the person types, the field shows the address the folder has.
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? origin?.url ?? "";
  const url = resolveOriginInput(value);
  const current = origin?.url ?? null;
  const insideOtherRepository =
    origin !== null && origin.repositoryRoot !== null && !origin.isRepositoryRoot;
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<{
    readonly url: string;
    readonly result: VcsTestRemoteResult | null;
  } | null>(null);
  const testResult = tested !== null && tested.url === url ? tested.result : undefined;
  const testOutcome: TestOutcome | null =
    testResult === undefined
      ? null
      : testResult === null
        ? { ok: false, message: gt("The test could not run. Try again.") }
        : testResult.failure === null
          ? { ok: true, defaultBranch: testResult.defaultBranch }
          : { ok: false, message: resolve(REMOTE_TEST_FAILURE_MESSAGES[testResult.failure]) };
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const changed =
    supported && origin !== null && !insideOtherRepository && url !== null && url !== current;

  const runTest = async () => {
    if (cwd === null || url === null) return;
    setTesting(true);
    const result = await testRemote({ environmentId, input: { cwd, url } });
    setTesting(false);
    if (isAtomCommandInterrupted(result)) return;
    setTested({ url, result: result._tag === "Success" ? result.value : null });
  };

  const save = async () => {
    if (!changed || cwd === null || url === null) return true;
    setSaving(true);
    setSaveError(null);
    const result = await setOrigin({ environmentId, input: { cwd, url } });
    setSaving(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: result.value.createdRepository
          ? gt("Started a Git repository for {project}", { project: input.name })
          : gt("Saved the repository of {project}", { project: input.name }),
        description: url,
      });
      return true;
    }
    if (!isAtomCommandInterrupted(result)) setSaveError(failureDetail(result));
    return false;
  };

  return {
    supported,
    canEdit,
    origin,
    loadError: originQuery.error,
    value,
    setValue: (next) => {
      setDraft(next);
      setSaveError(null);
    },
    url,
    current,
    insideOtherRepository,
    changed,
    invalid: value.trim() !== "" && url === null,
    testing,
    testOutcome,
    runTest,
    saving,
    saveError,
    save,
  };
}

/** The address field, its Test connection button, and what the test and the save found. */
export function OriginEditorField({
  editor,
  label,
  autoFocus = false,
}: {
  editor: OriginEditor;
  label: ReactNode;
  autoFocus?: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const inputId = useId();
  const { origin, url, value } = editor;
  const pageUrl = editor.current === null ? null : repositoryPageUrl(editor.current);

  const hints: Array<{ key: string; text: string; tone?: "warning" }> = [];
  if (!editor.supported) {
    hints.push({
      key: "unsupported",
      text: gt("This project's server is too old to set a repository. Update it first."),
      tone: "warning",
    });
  } else if (editor.loadError) {
    hints.push({ key: "error", text: editor.loadError, tone: "warning" });
  } else if (origin === null) {
    hints.push({ key: "loading", text: gt("Reading the folder's Git settings…") });
  } else if (editor.insideOtherRepository) {
    hints.push({
      key: "inside",
      text: gt(
        "This folder is inside the Git repository at {root}. Set the repository on the project for that folder.",
        { root: origin.repositoryRoot ?? "" },
      ),
      tone: "warning",
    });
  } else {
    if (editor.invalid) {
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

  return (
    <div className="flex flex-col gap-2">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={inputId}>{label}</Label>
          {pageUrl !== null ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                void readLocalApi()
                  ?.shell.openExternal(pageUrl)
                  .catch(() => undefined);
              }}
            >
              <ExternalLinkIcon />
              <T>Open in browser</T>
            </Button>
          ) : null}
        </div>
        <div className="flex gap-2">
          <Input
            id={inputId}
            font="mono"
            autoFocus={autoFocus}
            autoComplete="off"
            spellCheck={false}
            placeholder="owner/repo"
            value={value}
            disabled={!editor.supported || editor.insideOtherRepository || editor.saving}
            aria-invalid={editor.invalid}
            onChange={(event) => editor.setValue(event.currentTarget.value)}
          />
          <Button
            type="button"
            variant="outline"
            className="shrink-0"
            disabled={!editor.supported || !editor.canEdit || url === null || editor.testing}
            onClick={() => void editor.runTest()}
          >
            {editor.testing ? <T>Testing…</T> : <T>Test connection</T>}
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
      {editor.testOutcome ? (
        <p role="status" className="flex items-start gap-2 text-sm">
          {editor.testOutcome.ok ? (
            <>
              <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-success" />
              <span>
                {editor.testOutcome.defaultBranch === null ? (
                  <T>Connected. The repository is empty.</T>
                ) : (
                  <T>
                    Connected. Its default branch is <Var>{editor.testOutcome.defaultBranch}</Var>.
                  </T>
                )}
              </span>
            </>
          ) : (
            <>
              <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
              <span>{editor.testOutcome.message}</span>
            </>
          )}
        </p>
      ) : null}
      {editor.saveError ? (
        <p role="alert" className="text-sm text-destructive">
          {editor.saveError}
        </p>
      ) : null}
    </div>
  );
}
