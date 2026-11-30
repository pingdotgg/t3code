import {
  KIN_PROJECT_PEOPLE,
  KIN_PROJECT_LEAD,
  KIN_PROJECTS,
  kinProjectPeopleChoices,
  kinProjectPeopleFold,
  type KinProjectPageView,
} from "@t3tools/client-runtime/kin/kinWorkClients";
import { kinWorkSend, type KinWorkFormProblem } from "@t3tools/client-runtime/kin/kinWorkForms";
import { kinWorkPrincipalKey, type KinWorkNames } from "@t3tools/client-runtime/kin/kinWork";
import { kinPeoplePickerChoices } from "@t3tools/client-runtime/kin/kinWorkList";
import type { KinPerson, KinWorkPrincipal } from "@t3tools/contracts";
import { ChevronDownIcon, ChevronUpIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "../components/ui/sheet";
import { useAtomCommand } from "../state/use-atom-command";
import { KinAvatar } from "./KinAvatar";
import { KinPeoplePickerList } from "./KinPeoplePicker";
import { KinWorkProblem, KinWorkSection } from "./KinWorkParts";
import { kinClient } from "./kinClient";
import { kinHostConnected } from "./useKinHost";
import type { KinWorkTarget } from "./useKinWork";

/**
 * Who is on a project, as its page shows them; the owner, a co-owner and its lead put people and
 * agents on it and take them off (the host's `can.people`).
 */
export function KinProjectPeopleSection(
  props: KinWorkTarget & {
    readonly view: KinProjectPageView;
    readonly people: ReadonlyArray<KinPerson> | null;
    readonly names: KinWorkNames;
    /** How many show before "Show N more people". */
    readonly shown: number;
    /** Opens the lead picker from the lead's row; null for whoever can't change it. */
    readonly onChangeLead: (() => void) | null;
    readonly onChanged: () => void;
  },
) {
  const { environmentId, orgId, view } = props;
  const send = useAtomCommand(kinClient.workProjectPeople, { reportFailure: false });
  const [adding, setAdding] = useState(false);
  const [allShown, setAllShown] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<KinWorkFormProblem | null>(null);
  const changes = view.changesPeople && view.closed === null;
  if (view.people.length === 0 && !changes) return null;
  const change = async (input: {
    readonly add?: ReadonlyArray<KinWorkPrincipal>;
    readonly remove?: ReadonlyArray<KinWorkPrincipal>;
  }) => {
    if (busy) return false;
    setBusy(true);
    setProblem(null);
    const outcome = await kinWorkSend({
      online: () => kinHostConnected(environmentId),
      send: () => send({ environmentId, input: { orgId, key: view.key, ...input } }),
      noun: "project",
      name: view.name,
      own: view.key,
    });
    setBusy(false);
    if (outcome.ok) props.onChanged();
    else setProblem(outcome.problem);
    return outcome.ok;
  };
  const fold = kinProjectPeopleFold(view.people, props.shown, allShown);
  return (
    <KinWorkSection
      title={
        view.people.length === 0
          ? KIN_PROJECTS.people
          : `${KIN_PROJECTS.people} · ${view.people.length.toLocaleString()}`
      }
    >
      {view.people.length === 0 ? (
        <p className="text-sm text-muted-foreground">{KIN_PROJECT_PEOPLE.none}</p>
      ) : (
        <ul className="flex flex-col">
          {fold.rows.map((row) =>
            removing === row.key ? (
              <li
                key={row.key}
                className="flex flex-col gap-2 rounded-md border border-border px-3 py-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-medium text-foreground">
                    {KIN_PROJECT_PEOPLE.removeAsk(row.name)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {KIN_PROJECT_PEOPLE.removeDetail}
                  </span>
                </div>
                <div className="flex justify-end gap-2">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setRemoving(null)}
                  >
                    {KIN_PROJECT_PEOPLE.cancel}
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={busy}
                    aria-busy={busy}
                    onClick={async () => {
                      if (await change({ remove: [row.who] })) setRemoving(null);
                    }}
                  >
                    {KIN_PROJECT_PEOPLE.remove(row.name)}
                  </Button>
                </div>
              </li>
            ) : (
              <li key={row.key} className="flex min-h-9 min-w-0 items-center gap-2">
                <KinAvatar avatar={row.avatar} size="sm" />
                <span className="min-w-0 flex-1 truncate text-sm text-foreground">{row.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {row.line}
                </span>
                {row.lead && props.onChangeLead !== null ? (
                  <Button size="xs" variant="outline" disabled={busy} onClick={props.onChangeLead}>
                    {KIN_PROJECT_LEAD.change}
                  </Button>
                ) : null}
                {changes && row.member ? (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={busy}
                    aria-label={KIN_PROJECT_PEOPLE.remove(row.name)}
                    title={KIN_PROJECT_PEOPLE.remove(row.name)}
                    onClick={() => setRemoving(row.key)}
                  >
                    <XIcon />
                  </Button>
                ) : null}
              </li>
            ),
          )}
        </ul>
      )}
      {fold.toggle === null && !changes ? null : (
        <div className="flex flex-col items-start">
          {fold.toggle === null ? null : (
            <Button
              size="xs"
              variant="ghost"
              aria-expanded={allShown}
              onClick={() => setAllShown(!allShown)}
            >
              {allShown ? <ChevronUpIcon /> : <ChevronDownIcon />}
              {fold.toggle}
            </Button>
          )}
          {changes ? (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => setAdding(true)}>
              <PlusIcon />
              {KIN_PROJECT_PEOPLE.add}
            </Button>
          ) : null}
        </div>
      )}
      {problem === null ? null : <KinWorkProblem problem={problem} />}
      {adding ? (
        <KinProjectPeopleSheet
          title={KIN_PROJECT_PEOPLE.add}
          private={view.privacy.private}
          people={props.people}
          names={props.names}
          on={view.people}
          busy={busy}
          onSave={async (add) => {
            if (await change({ add })) setAdding(false);
          }}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </KinWorkSection>
  );
}

/** Teammates and agents to put on a project, ticked in the one people picker. */
export function KinProjectPeoplePicker(props: {
  readonly people: ReadonlyArray<KinPerson> | null;
  readonly names: KinWorkNames;
  readonly on: Parameters<typeof kinProjectPeopleChoices>[0]["on"];
  readonly picked: ReadonlyArray<KinWorkPrincipal>;
  readonly disabled?: boolean;
  readonly onChange: (picked: ReadonlyArray<KinWorkPrincipal>) => void;
}) {
  const rows = kinProjectPeopleChoices({
    people: props.people,
    names: props.names,
    on: props.on,
  });
  if (rows.length === 0)
    return <p className="text-sm text-muted-foreground">{KIN_PROJECT_PEOPLE.nobodyLeft}</p>;
  return (
    <KinPeoplePickerList
      choices={kinPeoplePickerChoices(rows)}
      me={props.names.me}
      agentLine={null}
      several
      picked={props.picked.map(kinWorkPrincipalKey)}
      {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
      onPick={(keys) =>
        props.onChange(rows.filter((row) => keys.includes(row.key)).map((row) => row.who))
      }
    />
  );
}

function KinProjectPeopleSheet(props: {
  readonly title: string;
  readonly private: boolean;
  readonly people: ReadonlyArray<KinPerson> | null;
  readonly names: KinWorkNames;
  readonly on: Parameters<typeof kinProjectPeopleChoices>[0]["on"];
  readonly busy: boolean;
  readonly onSave: (add: ReadonlyArray<KinWorkPrincipal>) => Promise<void>;
  readonly onClose: () => void;
}) {
  const [picked, setPicked] = useState<ReadonlyArray<KinWorkPrincipal>>([]);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onClose();
      }}
    >
      <SheetPopup side="right">
        <SheetHeader>
          <SheetTitle>{props.title}</SheetTitle>
          <SheetDescription>
            {props.private ? KIN_PROJECT_PEOPLE.privateDetail : KIN_PROJECT_PEOPLE.detail}
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pb-6">
          <KinProjectPeoplePicker
            people={props.people}
            names={props.names}
            on={props.on}
            picked={picked}
            disabled={props.busy}
            onChange={setPicked}
          />
        </div>
        <div className="flex justify-end gap-2 border-t border-border px-6 py-4">
          <Button variant="outline" disabled={props.busy} onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            disabled={props.busy || picked.length === 0}
            aria-busy={props.busy}
            onClick={() => void props.onSave(picked)}
          >
            {picked.length === 0
              ? KIN_PROJECT_PEOPLE.save
              : KIN_PROJECT_PEOPLE.addCount(picked.length)}
          </Button>
        </div>
      </SheetPopup>
    </Sheet>
  );
}
