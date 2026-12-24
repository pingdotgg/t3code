import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MuseCompanyAction, MuseCompanyGrant } from "@t3tools/contracts/muse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { museEnvironment } from "~/state/muse";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Switch } from "../ui/switch";

type Target = { environmentId: EnvironmentId; projectId: ProjectId };

export function MuseCompanySection(props: Target) {
  const permitted = useAtomValue(museEnvironment.changeCompany.permissionAtom(props.environmentId));
  return permitted ? <MuseAccess key={props.projectId} {...props} /> : null;
}

function MuseAccess({ environmentId, projectId }: Target) {
  const gt = useGT();
  const query = museEnvironment.company({ environmentId, input: { projectId } });
  const result = useAtomValue(query);
  const access = AsyncResult.getOrElse(result, () => null);
  const change = useAtomCommand(museEnvironment.changeCompany);
  const [saving, setSaving] = useState(false);
  if (result._tag === "Failure")
    return (
      <Button
        variant="outline"
        size="sm"
        onClick={() => appAtomRegistry.refresh(query)}
      >{gt`Refresh Muse access`}</Button>
    );
  if (!access) return null;
  const busy = saving || result.waiting;
  const apply = async (input: MuseCompanyAction) => {
    if (busy) return;
    setSaving(true);
    await change({ environmentId, input }).finally(() => setSaving(false));
  };
  const configure = (mode: MuseCompanyGrant["mode"], files: boolean) =>
    void apply({ _tag: "configure", projectId, mode, files, revision: access.revision });
  const enabled = access.mode !== "off";
  return (
    <section aria-labelledby="muse-company" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 id="muse-company" className="text-sm font-medium text-muted-foreground">
          <T>Muse Personal Assistant</T>
        </h2>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Refresh Muse access`}
          disabled={busy}
          onClick={() => appAtomRegistry.refresh(query)}
        >
          <RefreshIcon refreshing={result.waiting} />
        </Button>
      </div>
      <div className="divide-y divide-border/60 rounded-lg border border-border/70">
        <div className="flex items-center justify-between gap-4 p-3">
          <div className="space-y-1">
            <div className="text-sm font-medium">
              <T>Allow all company agents to use Muse</T>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Requests use your personal account. Muse may remember details across chats. Replies
                go straight to the requesting thread unless you require review.
              </T>
            </p>
          </div>
          <Switch
            aria-label={gt`Company access to Muse`}
            checked={enabled}
            disabled={busy}
            onCheckedChange={(on) => configure(on ? "automatic" : "off", false)}
          />
        </div>
        {enabled ? (
          <>
            <div className="flex items-center justify-between gap-4 p-3 text-sm">
              <T>Review replies before sharing</T>
              <Switch
                aria-label={gt`Review Muse replies`}
                checked={access.mode === "review"}
                disabled={busy}
                onCheckedChange={(on) => configure(on ? "review" : "automatic", access.files)}
              />
            </div>
            <div className="flex items-center justify-between gap-4 p-3 text-sm">
              <T>Allow this company to send attached files to Muse</T>
              <Switch
                aria-label={gt`Share files with Muse`}
                checked={access.files}
                disabled={busy}
                onCheckedChange={(on) => configure(access.mode, on)}
              />
            </div>
          </>
        ) : null}
        {access.active > 0 ? (
          <p className="p-3 text-xs text-muted-foreground">
            <T>
              Active requests affected by revoking access: <Var>{access.active}</Var>
            </T>
          </p>
        ) : null}
        {access.reviews.map((review) => (
          <div key={review.id} className="flex flex-col gap-2 p-3">
            <h3 className="text-sm font-medium">
              <T>
                Private reply for <Var>{review.title}</Var>
              </T>
            </h3>
            <p className="max-h-64 overflow-auto text-sm whitespace-pre-wrap break-words">
              {review.text}
            </p>
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void apply({ _tag: "decide", projectId, reviewId: review.id, share: true })
                }
              >
                <T>Share reply</T>
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void apply({ _tag: "decide", projectId, reviewId: review.id, share: false })
                }
              >
                <T>Decline</T>
              </Button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
