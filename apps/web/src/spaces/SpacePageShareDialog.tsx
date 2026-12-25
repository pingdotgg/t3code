import { useGT, T, Var } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import {
  SPACE_PAGE_SHARE_TTL_MS,
  SpacePageShareError,
  type SpacePageShareLink,
} from "@t2code/contracts/spacePageShare";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlockId, SpacePageId, SpaceViewId } from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { Link, useRouter } from "@tanstack/react-router";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowMinute } from "~/hooks/useNowMinute";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatExpiresInLabel } from "@t2code/client-runtime/relative-time";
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
import { Switch } from "../components/ui/switch";
import { useSpacesFeatures } from "./pageActions";
import { spacePageShareDialogAtom, type SpacePageShareTarget } from "./spacePageShareDialogState";

const isShareError = Schema.is(SpacePageShareError);

export function SpacePageShareDialogHost() {
  const target = useAtomValue(spacePageShareDialogAtom);
  if (target === null) return null;
  return (
    <SpacePageShareDialog
      key={`${target.environmentId}:${target.pageId}:${target.form?.viewId ?? ""}`}
      target={target}
      onClose={() => appAtomRegistry.set(spacePageShareDialogAtom, null)}
    />
  );
}

function SpacePageShareDialog({
  target,
  onClose,
}: {
  readonly target: SpacePageShareTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();

  const { environmentId, pageId } = target;
  const router = useRouter();
  const environment = useEnvironment(environmentId);
  const enabled = environment?.serverConfig?.settings.spacesPageSharingEnabled === true;
  const formsEnabled =
    environment?.serverConfig?.environment.capabilities.spaces?.features?.databaseChartFormFeed ===
    true;
  const formLinksEnabled = useSpacesFeatures(environmentId).formLinks === true;
  const link = useAtomValue(spacesEnvironment.pageShare(environmentId, pageId));
  const canCreate = useAtomValue(spacesEnvironment.createPageShare.permissionAtom(environmentId));
  const canResponses = useAtomValue(
    spacesEnvironment.setPageShareResponses.permissionAtom(environmentId),
  );
  const canStop = useAtomValue(spacesEnvironment.stopPageShare.permissionAtom(environmentId));
  const createShare = useAtomCommand(spacesEnvironment.createPageShare, { reportFailure: false });
  const stopShare = useAtomCommand(spacesEnvironment.stopPageShare, { reportFailure: false });
  const setResponses = useAtomCommand(spacesEnvironment.setPageShareResponses, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<SpacePageShareError["reason"] | null>(null);
  const connectMissing = problem === "connect_unavailable";

  const run = async (action: "create" | "stop") => {
    setBusy(true);
    setProblem(null);
    const input = { environmentId, input: { pageId } };
    const result = await (action === "create" ? createShare(input) : stopShare(input));
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: action === "create" ? gt`Link created` : gt`Sharing stopped`,
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    if (isShareError(error)) {
      if (error.reason === "disabled" || error.reason === "connect_unavailable")
        setProblem(error.reason);
      else toastManager.add({ type: "error", title: error.message });
      return;
    }
    toastManager.add({ type: "error", title: gt`Could not update the page share.` });
  };

  const toggleResponses = async (acceptResponses: boolean) => {
    setBusy(true);
    const result = await setResponses({ environmentId, input: { pageId, acceptResponses } });
    setBusy(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: isShareError(error) ? error.message : gt`Could not update the page share.`,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Share page</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Anyone with the link can read this page and its sub-pages in a browser, without
              signing in. They see it as it was when they opened it and cannot edit.
            </T>
            {formsEnabled
              ? gt` Turn on Accept responses to let them fill in this page's forms.`
              : ""}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!enabled || problem === "disabled" ? (
            <Notice
              text={gt`Page links are off. Turn on Page links in Settings > Labs to share pages.`}
              action={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onClose();
                    void router.navigate({ to: "/settings/labs" });
                  }}
                >
                  <T>Open Labs settings</T>
                </Button>
              }
            />
          ) : connectMissing ? (
            <Notice
              text={gt`Page links need T2 Connect. Sign in and link this machine, as described in the Remote access guide.`}
              action={
                <Button
                  size="sm"
                  variant="outline"
                  render={<Link to="/settings/access" onClick={onClose} />}
                >
                  <T>Open Sharing &amp; access</T>
                </Button>
              }
            />
          ) : (
            <div className="flex flex-col gap-5">
              {target.form !== undefined && formLinksEnabled ? (
                <FormLinkSection
                  environmentId={environmentId}
                  pageId={pageId}
                  form={target.form}
                  onProblem={setProblem}
                />
              ) : null}
              <section aria-label={gt`Page link`} className="flex flex-col gap-2">
                {target.form !== undefined && formLinksEnabled ? (
                  <h3 className="font-medium text-sm">
                    <T>Page link</T>
                  </h3>
                ) : null}
                {link === undefined ? (
                  <p role="status" className="text-muted-foreground text-sm">
                    <T>Checking for a link…</T>
                  </p>
                ) : link === null ? (
                  <p className="text-muted-foreground text-sm">
                    <T>
                      This page is not shared. A link works for<Var> </Var>
                      <Var>{Math.round(SPACE_PAGE_SHARE_TTL_MS / 86_400_000)}</Var> days.
                    </T>
                  </p>
                ) : (
                  <LinkDetails
                    link={link}
                    responses={
                      formsEnabled
                        ? {
                            disabled: busy || !canResponses,
                            onChange: (on) => void toggleResponses(on),
                          }
                        : null
                    }
                  />
                )}
              </section>
            </div>
          )}
          {!canCreate && enabled ? (
            <p className="mt-3 text-muted-foreground text-xs">
              <T>You have read-only access to this environment, so you cannot change sharing.</T>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {enabled && !connectMissing && problem !== "disabled" ? (
            <>
              {link ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || !canStop}
                  onClick={() => void run("stop")}
                >
                  <T>Stop sharing</T>
                </Button>
              ) : null}
              <Button
                size="sm"
                disabled={busy || !canCreate || link === undefined}
                onClick={() => void run("create")}
              >
                {link ? gt`Create new link` : gt`Create link`}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" onClick={onClose}>
              <T>Close</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Notice({ text, action }: { text: string; action: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <p className="text-sm">{text}</p>
      {action}
    </div>
  );
}

function LinkDetails({
  link,
  responses,
}: {
  link: SpacePageShareLink;
  responses: { readonly disabled: boolean; readonly onChange: (on: boolean) => void } | null;
}) {
  const gt = useGT();

  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("page link"),
  });
  const nowMinute = useNowMinute();
  const expired = link.share.expiresAt.slice(0, 16) <= nowMinute;
  const expires = formatExpiresInLabel(link.share.expiresAt);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Input
          readOnly
          aria-label={gt`Page link`}
          value={link.url}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button size="sm" variant="outline" onClick={() => copyToClipboard(link.url)}>
          {isCopied ? <CheckIcon /> : <CopyIcon />}
          {isCopied ? gt`Copied` : gt`Copy`}
        </Button>
      </div>
      <p className="text-muted-foreground text-xs">
        {expired
          ? gt`This link has expired. Create a new link to share the page again.`
          : gt`${{ expires: String(expires) }}. Creating a new link ends this one.`}
      </p>
      {responses ? (
        <>
          <label className="mt-2 flex items-center justify-between gap-3 text-sm">
            <T>Accept responses</T>
            <Switch
              aria-label={gt`Accept responses`}
              checked={link.share.acceptResponses === true}
              disabled={responses.disabled}
              onCheckedChange={responses.onChange}
            />
          </label>
          <p className="text-muted-foreground text-xs">
            <T>People with the page link can fill in the forms shown on the page.</T>
          </p>
        </>
      ) : null}
    </div>
  );
}

function FormLinkSection({
  environmentId,
  pageId,
  form,
  onProblem,
}: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly form: { readonly blockId: SpaceBlockId; readonly viewId: SpaceViewId };
  readonly onProblem: (reason: SpacePageShareError["reason"]) => void;
}) {
  const gt = useGT();
  const input = { pageId, blockId: form.blockId, viewId: form.viewId };
  const query = useEnvironmentQuery(spacesEnvironment.formLink({ environmentId, input }));
  const canCreate = useAtomValue(spacesEnvironment.createFormLink.permissionAtom(environmentId));
  const canStop = useAtomValue(spacesEnvironment.stopFormLink.permissionAtom(environmentId));
  const createLink = useAtomCommand(spacesEnvironment.createFormLink, { reportFailure: false });
  const stopLink = useAtomCommand(spacesEnvironment.stopFormLink, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("form link"),
  });
  const nowMinute = useNowMinute();
  const [busy, setBusy] = useState(false);
  const current = query.data?.link ?? null;
  const loading = query.data === null && query.error === null;
  const expired = current !== null && current.link.expiresAt.slice(0, 16) <= nowMinute;

  const run = async (action: "create" | "stop") => {
    setBusy(true);
    const result = await (action === "create"
      ? createLink({ environmentId, input })
      : stopLink({ environmentId, input }));
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: action === "create" ? gt`Form link created` : gt`Form link stopped`,
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    if (isShareError(error)) {
      if (error.reason === "disabled" || error.reason === "connect_unavailable")
        onProblem(error.reason);
      else toastManager.add({ type: "error", title: error.message });
      return;
    }
    toastManager.add({ type: "error", title: gt`Could not update the form link.` });
  };

  return (
    <section aria-label={gt`Form link`} className="flex flex-col gap-2">
      <h3 className="font-medium text-sm">
        <T>Form link</T>
      </h3>
      <p className="text-muted-foreground text-xs">
        {gt`Anyone with this link can fill in this form. They can't see the page, its other views or any responses.`}
      </p>
      {loading ? (
        <p role="status" className="text-muted-foreground text-sm">
          <T>Checking for a link…</T>
        </p>
      ) : query.error !== null ? (
        <p role="alert" className="text-destructive-foreground text-sm">
          <T>Could not check the form link.</T>
        </p>
      ) : (
        <>
          {current === null ? null : (
            <>
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  aria-label={gt`Form link`}
                  value={current.url}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button size="sm" variant="outline" onClick={() => copyToClipboard(current.url)}>
                  {isCopied ? <CheckIcon /> : <CopyIcon />}
                  {isCopied ? gt`Copied` : gt`Copy`}
                </Button>
              </div>
              <p className="text-muted-foreground text-xs">
                {expired
                  ? gt`This link has expired. Create a new form link to collect responses again.`
                  : gt`${{ expires: String(formatExpiresInLabel(current.link.expiresAt)) }}. Creating a new link ends this one.`}
              </p>
            </>
          )}
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant={current === null ? "default" : "outline"}
              disabled={busy || !canCreate}
              onClick={() => void run("create")}
            >
              {current === null ? gt`Create form link` : gt`Create new form link`}
            </Button>
            {current === null ? null : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !canStop}
                onClick={() => void run("stop")}
              >
                <T>Stop form link</T>
              </Button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
