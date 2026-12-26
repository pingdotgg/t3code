import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import {
  spaceDriveErrorMessage,
  spaceDriveImportReasonMessage,
  type SpaceDriveImportCompleted,
} from "@t2code/client-runtime/state/spaces";
import type {
  SpaceDriveImportEvent,
  SpaceDriveImportFileResult,
  SpaceId,
} from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { readLocalApi } from "~/localApi";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { spacesEnvironment, useSpacesDriveAccess } from "~/state/spaces";
import { useAtomCommand } from "~/state/use-atom-command";
import type { SpaceDriveImportTarget } from "./spaceDriveImport";

type Authorization = Extract<SpaceDriveImportEvent, { type: "authorization" }>;
type Progress = Extract<SpaceDriveImportEvent, { type: "progress" }>;
type Stage =
  | { readonly name: "setup" }
  | { readonly name: "starting" }
  | { readonly name: "waiting"; readonly authorization: Authorization }
  | { readonly name: "importing"; readonly progress: Progress }
  | { readonly name: "done"; readonly completed: SpaceDriveImportCompleted };

export default function SpaceDriveImportDialog({
  target,
  onClose,
}: {
  readonly target: SpaceDriveImportTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolveCopy = useMessages();
  const navigate = useNavigate();
  const { environmentId } = target;
  const status = useEnvironmentQuery(
    spacesEnvironment.drive.status({ environmentId, input: { environmentId } }),
  );
  const catalog = useEnvironmentQuery(
    spacesEnvironment.list({ environmentId, input: { environmentId } }),
  );
  const spaceId = target.spaceId ?? catalog.data?.defaultSpaceId;
  const spaceTitle = catalog.data?.items.find((space) => space.id === spaceId)?.title;
  const environmentName = useEnvironment(environmentId)?.label;
  const { canManage } = useSpacesDriveAccess(environmentId);
  const importFiles = useAtomCommand(spacesEnvironment.drive.importFiles, { reportFailure: false });
  const submitCallback = useAtomCommand(spacesEnvironment.drive.submitCallback, {
    reportFailure: false,
  });
  const [keepInSync, setKeepInSync] = useState(true);
  const [stage, setStage] = useState<Stage>({ name: "setup" });
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  const running =
    stage.name === "starting" || stage.name === "waiting" || stage.name === "importing";
  const needsSetup = status.data !== null && (!status.data.enabled || !status.data.appConfigured);
  // Without the manage scope the server takes only accounts that are already connected.
  const usableAccounts = canManage
    ? null
    : (status.data?.accounts.map((account) => account.label).join(", ") ?? null);
  const noUsableAccount = usableAccounts === "";
  // Labs has no Google app form without the manage scope.
  const appNeedsManager = status.data?.enabled === true && needsSetup && !canManage;

  const start = async (into: SpaceId) => {
    const controller = new AbortController();
    abort.current = controller;
    setError(null);
    setStage({ name: "starting" });
    const result = await importFiles(
      {
        environmentId,
        input: {
          environmentId,
          spaceId: into,
          keepInSync,
          onEvent: (event) => {
            if (event.type === "authorization") setStage({ name: "waiting", authorization: event });
            else if (event.type === "progress") setStage({ name: "importing", progress: event });
          },
        },
      },
      { signal: controller.signal },
    );
    if (result._tag === "Success") {
      setStage({ name: "done", completed: result.value });
      return;
    }
    // Cancel closes the dialog itself.
    if (controller.signal.aborted) return;
    setStage({ name: "setup" });
    if (!isAtomCommandInterrupted(result))
      setError(spaceDriveErrorMessage(squashAtomCommandFailure(result), resolveCopy));
  };

  const cancel = () => {
    abort.current?.abort();
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !running && onClose()}>
      {/* Closing would not stop a running import; Cancel does. */}
      <DialogPopup className="max-w-lg" showCloseButton={!running}>
        <DialogHeader>
          <DialogTitle>
            <T>Import from Google Drive</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Google Docs become pages. PDFs, images and videos are copied once. You pick the files
              on Google's site.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3 text-sm">
            {appNeedsManager ? (
              <p>
                <T>
                  Someone with permission to manage providers has to add a Google app before you can
                  use Google Drive.
                </T>
              </p>
            ) : needsSetup ? (
              <div className="flex flex-col items-start gap-2">
                <p>
                  {status.data?.enabled === false ? (
                    <T>Google Drive is turned off. Turn it on in Settings, under Labs.</T>
                  ) : (
                    <T>Add your own Google app in Settings, under Labs, to use Google Drive.</T>
                  )}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onClose();
                    void navigate({ to: "/settings/labs" });
                  }}
                >
                  <T>Open Labs settings</T>
                </Button>
              </div>
            ) : stage.name === "setup" ? (
              <>
                {spaceTitle === undefined || environmentName === undefined ? null : (
                  <p>
                    <T>
                      Files go to <Var>{spaceTitle}</Var> on <Var>{environmentName}</Var>.
                    </T>
                  </p>
                )}
                {status.error !== null ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <p role="alert" className="text-destructive-foreground">
                      {spaceDriveErrorMessage(status.failure, resolveCopy)}
                    </p>
                    <Button size="xs" variant="outline" onClick={status.refresh}>
                      <T>Try again</T>
                    </Button>
                  </div>
                ) : status.data === null ? (
                  <p role="status" className="text-muted-foreground">
                    <T>Checking Google Drive…</T>
                  </p>
                ) : null}
                {noUsableAccount ? (
                  <p role="alert">
                    <T>
                      No Google account is connected. Connecting one needs permission to manage
                      providers, which your connection does not have.
                    </T>
                  </p>
                ) : usableAccounts !== null ? (
                  <p>
                    <T>
                      Sign in with an account that is already connected: <Var>{usableAccounts}</Var>
                      . Connecting another needs permission to manage providers.
                    </T>
                  </p>
                ) : null}
                <label className="flex items-center justify-between gap-3">
                  <span>
                    <T>Keep Google Docs in sync</T>
                  </span>
                  <Switch checked={keepInSync} onCheckedChange={setKeepInSync} />
                </label>
                <p className="text-muted-foreground text-xs">
                  <T>
                    Anyone with the link to a shared page can read its content, including changes
                    synced from Google.
                  </T>
                </p>
              </>
            ) : stage.name === "starting" ? (
              <p role="status" className="text-muted-foreground">
                <T>Contacting Google…</T>
              </p>
            ) : stage.name === "waiting" ? (
              <WaitingForGoogle
                authorization={stage.authorization}
                submit={async (callbackUrl) => {
                  const result = await submitCallback({
                    environmentId,
                    input: {
                      environmentId,
                      attemptId: stage.authorization.attemptId,
                      callbackUrl,
                    },
                  });
                  return result._tag === "Success" || isAtomCommandInterrupted(result)
                    ? null
                    : spaceDriveErrorMessage(squashAtomCommandFailure(result), resolveCopy);
                }}
              />
            ) : stage.name === "importing" ? (
              <div role="status" className="flex flex-col gap-1">
                <p>
                  <T>
                    Importing file <Var>{stage.progress.index + 1}</Var> of{" "}
                    <Var>{stage.progress.total}</Var>
                  </T>
                </p>
                <p dir="auto" className="truncate text-muted-foreground">
                  {stage.progress.name}
                </p>
              </div>
            ) : stage.completed.results.length === 0 ? (
              <p role="status">
                <T>No files were picked.</T>
              </p>
            ) : (
              <ul aria-label={gt`Import results`} className="flex flex-col gap-2">
                {stage.completed.results.map((file) => (
                  <ResultRow
                    key={file.fileId}
                    target={target}
                    spaceId={spaceId}
                    file={file}
                    onOpen={onClose}
                  />
                ))}
              </ul>
            )}
            {error === null ? null : (
              <p role="alert" className="text-destructive-foreground">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          {stage.name === "done" ? (
            <Button onClick={onClose}>
              <T>Done</T>
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={cancel}>
                <T>Cancel</T>
              </Button>
              {stage.name === "setup" && !needsSetup ? (
                <Button
                  disabled={status.data === null || spaceId === undefined || noUsableAccount}
                  onClick={() => spaceId !== undefined && void start(spaceId)}
                >
                  <T>Choose files</T>
                </Button>
              ) : null}
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function WaitingForGoogle({
  authorization,
  submit,
}: {
  readonly authorization: Authorization;
  /** Resolves with what went wrong, or null. */
  readonly submit: (callbackUrl: string) => Promise<string | null>;
}) {
  const gt = useGT();
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openGoogle = () => {
    setError(null);
    const failed = () => setError(gt`Couldn't open Google. Allow pop-ups and try again.`);
    const api = readLocalApi();
    if (!api) return failed();
    void api.shell.openExternal(authorization.authorizationUrl).catch(failed);
  };

  const send = async () => {
    if (busy || address.trim() === "") return;
    setBusy(true);
    setError(null);
    setError(await submit(address.trim()));
    setBusy(false);
  };

  return (
    <>
      <p role="status">
        <T>Sign in to Google and pick your files. Waiting for Google…</T>
      </p>
      <Button className="self-start" onClick={openGoogle}>
        <T>Open Google</T>
      </Button>
      <p className="text-muted-foreground text-xs">
        <T>
          If the page Google sends you to doesn't load, copy its address from the browser and paste
          it here.
        </T>
      </p>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <Input
          dir="ltr"
          aria-label={gt`Address from the browser`}
          placeholder={gt`Address from the browser`}
          autoComplete="off"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
        />
        <Button type="submit" variant="outline" disabled={busy || address.trim() === ""}>
          <T>Continue</T>
        </Button>
      </form>
      {error === null ? null : (
        <p role="alert" className="text-destructive-foreground">
          {error}
        </p>
      )}
    </>
  );
}

function ResultRow({
  target,
  spaceId,
  file,
  onOpen,
}: {
  readonly target: SpaceDriveImportTarget;
  readonly spaceId: SpaceId | undefined;
  readonly file: SpaceDriveImportFileResult;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const resolveCopy = useMessages();
  const outcome =
    file.reason !== undefined
      ? spaceDriveImportReasonMessage(file.reason, resolveCopy)
      : file.linked
        ? gt`Imported and kept in sync`
        : file.outcome === "copied"
          ? gt`Copied`
          : file.outcome === "imported"
            ? gt`Imported`
            : file.outcome === "skipped"
              ? gt`Skipped`
              : gt`Failed`;
  const omitted = file.omittedImages ?? 0;
  return (
    <li className="flex flex-col">
      {file.pageId !== undefined && spaceId !== undefined ? (
        // The page route moves to the page's own space when it lives elsewhere.
        <Link
          to="/spaces/$environmentId/$spaceId/$pageId"
          params={{ environmentId: target.environmentId, spaceId, pageId: file.pageId }}
          onClick={onOpen}
          dir="auto"
          className="truncate font-medium underline"
        >
          {file.name}
        </Link>
      ) : (
        <span dir="auto" className="truncate font-medium">
          {file.name}
        </span>
      )}
      <span
        className={
          file.outcome === "failed"
            ? "text-destructive-foreground text-xs"
            : "text-muted-foreground text-xs"
        }
      >
        {outcome}
      </span>
      {omitted > 0 ? (
        <span className="text-muted-foreground text-xs">
          {gt`${plural(
            { omitted },
            {
              one: part`${{ omitted }} image could not be copied`,
              other: part`${{ omitted }} images could not be copied`,
            },
          )}`}
        </span>
      ) : null}
    </li>
  );
}
