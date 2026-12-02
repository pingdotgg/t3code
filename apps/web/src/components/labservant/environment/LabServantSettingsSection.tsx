import type {
  EnvironmentId,
  LabServantAction,
  LabServantEnvironment,
  LabServantToggleName,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FlaskConicalIcon, RepeatIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { RelativeTime } from "../../RelativeTime";
import { Label } from "../../ui/label";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { LaunchButton } from "../LabServantBrowserActions";
import type { LabServantDialog } from "./LabServantDialogs";
import {
  labservantActionState,
  labservantClientName,
  type LabServantMenuContext,
} from "./labservantEnvironment.logic";
import { useLabServantRead } from "./useLabServantCommands";

function Row(props: { readonly label: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-3 py-1">
      <dt className="w-32 shrink-0 text-muted-foreground text-xs">{props.label}</dt>
      <dd className="min-w-0 flex-1 break-all text-xs">{props.children}</dd>
    </div>
  );
}

/** The environment's records, pin, notes, debug tools and lifecycle actions; its Settings tab. */
export function LabServantSettingsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environment: LabServantEnvironment;
  readonly context: LabServantMenuContext;
  readonly canAct: boolean;
  readonly act: (action: LabServantAction) => Promise<unknown>;
  readonly openDialog: (dialog: LabServantDialog) => void;
}) {
  const gt = useGT();
  const env = props.environment;
  const { canRead, read } = useLabServantRead(props.environmentId, true);
  const [toggles, setToggles] = useState<Record<LabServantToggleName, boolean> | null>(null);
  const [notes, setNotes] = useState(env.notes);
  const [notesSeen, setNotesSeen] = useState(env.notes);
  if (notesSeen !== env.notes) {
    setNotesSeen(env.notes);
    setNotes(env.notes);
  }
  const fetchToggles = useEffectEvent((target: string) => read({ _tag: "toggles", target }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the checkout's debug toggles from its .env on the server
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    void fetchToggles(env.id).then((result) => {
      if (active && result !== null) {
        setToggles({ telescope: result.telescope, debugbar: result.debugbar });
      }
    });
    return () => {
      active = false;
    };
  }, [canRead, env.id]);
  const setToggle = async (name: LabServantToggleName, enabled: boolean) => {
    setToggles((current) => (current === null ? current : { ...current, [name]: enabled }));
    await props.act({ _tag: "environment.setToggle", target: env.id, name, enabled });
    // The server writes .env; read back what it holds now, also after a refusal.
    const result = await read({ _tag: "toggles", target: env.id });
    if (result !== null) setToggles({ telescope: result.telescope, debugbar: result.debugbar });
  };

  return (
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col">
        <Row label={<T>Checkout</T>}>
          <span className="font-mono">{env.path}</span>
        </Row>
        {env.siteUrl !== null ? (
          <Row label={<T>Site</T>}>
            <span className="font-mono">{env.siteUrl}</span>
          </Row>
        ) : null}
        <Row label={<T>Application database</T>}>
          <span className="font-mono">{env.database}</span>
        </Row>
        <Row label={<T>Test database</T>}>
          <span className="font-mono">{env.testDatabase}</span>
        </Row>
        <Row label={<T>Client</T>}>
          {env.cloneProfile === "full"
            ? gt("{client} · full copy", { client: labservantClientName(env) })
            : gt("{client} · development copy", { client: labservantClientName(env) })}
        </Row>
        <Row label={<T>Created</T>}>
          <RelativeTime timestamp={env.createdAt} />
        </Row>
      </dl>
      <div className="flex flex-col gap-2">
        <Label>
          <Switch
            size="sm"
            checked={env.pinned}
            disabled={!props.canAct}
            onCheckedChange={(pinned) =>
              void props.act({ _tag: "environment.setMeta", environmentId: env.id, pinned })
            }
          />
          <T>Pin to the top of the list</T>
        </Label>
        {toggles !== null ? (
          <>
            <Label>
              <Switch
                size="sm"
                checked={toggles.telescope}
                disabled={!props.canAct}
                onCheckedChange={(enabled) => void setToggle("telescope", enabled)}
              />
              <T>Telescope: records requests, queries and mail at /telescope</T>
            </Label>
            <Label>
              <Switch
                size="sm"
                checked={toggles.debugbar}
                disabled={!props.canAct}
                onCheckedChange={(enabled) => void setToggle("debugbar", enabled)}
              />
              <T>Debugbar: shows the debug toolbar on every page</T>
            </Label>
          </>
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`labservant-notes-${env.id}`}>
          <T>Notes</T>
        </Label>
        <Textarea
          id={`labservant-notes-${env.id}`}
          size="sm"
          value={notes}
          maxLength={2000}
          disabled={!props.canAct}
          placeholder={gt("What you're doing here, such as the issue you're reproducing")}
          onChange={(event) => setNotes(event.target.value)}
          onBlur={() => {
            if (notes !== env.notes) {
              void props.act({ _tag: "environment.setMeta", environmentId: env.id, notes });
            }
          }}
        />
      </div>
      <div className="flex flex-col gap-2.5 rounded-lg border border-destructive/25 bg-destructive/4 p-3">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-xs font-medium text-foreground">
            <T>Environment lifecycle</T>
          </h3>
          <p className="text-2xs text-muted-foreground">
            <T>Replace client data, reset tests or remove this environment and its databases.</T>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <LaunchButton
            size="xs"
            variant="outline"
            state={labservantActionState("changeClient", props.context)}
            onClick={() => props.openDialog({ kind: "changeClient" })}
          >
            <RepeatIcon />
            <T>Change client…</T>
          </LaunchButton>
          <LaunchButton
            size="xs"
            variant="outline"
            state={labservantActionState("resetTests", props.context)}
            onClick={() => props.openDialog({ kind: "resetTests" })}
          >
            <FlaskConicalIcon />
            <T>Reset test database…</T>
          </LaunchButton>
          <LaunchButton
            size="xs"
            variant="destructive-outline"
            state={labservantActionState("remove", props.context)}
            onClick={() => props.openDialog({ kind: "remove" })}
          >
            <Trash2Icon />
            <T>Remove environment…</T>
          </LaunchButton>
        </div>
      </div>
    </div>
  );
}
