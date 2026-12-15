import type { TeamRelayPeopleCandidates } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { TriangleAlertIcon, XIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  addAccessPerson,
  removeAccessPerson,
  setAccessLevel,
  type BotDraft,
} from "./botEditor.logic";

/**
 * Who a team bot serves: everyone in the org, or only the people listed here. Operators drive it
 * like its owner for their turn; Unattended writes lets their turns stop asking before each write.
 */
export function BotAccessList({
  candidates,
  candidatesFailed,
  draft,
  set,
  canOperate,
}: {
  /** People who can be listed, from Team Relay; null while loading. */
  readonly candidates: TeamRelayPeopleCandidates["people"] | null;
  readonly candidatesFailed: boolean;
  readonly draft: BotDraft;
  readonly set: (patch: Partial<BotDraft>) => void;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const access = draft.access;
  const listed = access.mode === "listed";
  const unlisted = (candidates ?? []).filter(
    (person) => !access.people.some((listedPerson) => listedPerson.personId === person.id),
  );

  return (
    <div className="space-y-4 px-3 py-3.5 sm:px-4">
      <div className="space-y-2">
        <h3 className="text-sm font-medium text-foreground">
          <T>Who can use this bot</T>
        </h3>
        <ToggleGroup
          aria-label={gt`Who can use this bot`}
          disabled={!canOperate}
          value={[access.mode]}
          onValueChange={(next) => {
            const mode = next[0];
            if (mode === "everyone" || mode === "listed") set({ access: { ...access, mode } });
          }}
        >
          <ToggleGroupItem value="everyone">
            <T>Everyone in the org</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="listed">
            <T>Only people I list</T>
          </ToggleGroupItem>
        </ToggleGroup>
        <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
          {listed ? (
            <T>
              Anyone else who messages it gets one polite refusal, and each try is logged. You are
              always an operator.
            </T>
          ) : (
            <T>Anyone in the org can message it. Only you can use the shell.</T>
          )}
        </p>
      </div>

      {listed ? (
        <div className="space-y-2">
          {access.people.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>Nobody else is listed yet.</T>
            </p>
          ) : (
            <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
              {access.people.map((person) => (
                <li key={person.personId} className="flex items-center gap-3 px-3 py-2">
                  <span className="min-w-0 flex-1 truncate text-sm">{person.displayName}</span>
                  <ToggleGroup
                    aria-label={gt`Access level for ${{ name: person.displayName }}`}
                    disabled={!canOperate}
                    value={[person.level]}
                    onValueChange={(next) => {
                      const level = next[0];
                      if (level === "user" || level === "operator") {
                        set({ access: setAccessLevel(access, person.personId, level) });
                      }
                    }}
                  >
                    <ToggleGroupItem value="user">
                      <T>User</T>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="operator">
                      <T>Operator</T>
                    </ToggleGroupItem>
                  </ToggleGroup>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={!canOperate}
                    aria-label={gt`Remove ${{ name: person.displayName }}`}
                    onClick={() => set({ access: removeAccessPerson(access, person.personId) })}
                  >
                    <XIcon aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <Select
            disabled={!canOperate || unlisted.length === 0}
            value=""
            onValueChange={(id) => {
              const person = unlisted.find((candidate) => candidate.id === id);
              if (person !== undefined) set({ access: addAccessPerson(access, person) });
            }}
          >
            <SelectTrigger aria-label={gt`Add a person`}>
              <SelectValue
                placeholder={
                  candidatesFailed ? gt`Couldn't load people from Team Relay` : gt`Add a person`
                }
              />
            </SelectTrigger>
            <SelectPopup>
              {unlisted.map((person) => (
                <SelectItem key={person.id} value={person.id} label={person.displayName}>
                  <span className="block truncate">{person.displayName}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
            <T>
              Users get the same limits as anyone but you: no shell, and their own notes only.
              Operators get what you get in their turns: the shell and the bot's shared notes. They
              can propose routine changes, which you approve. They can run any command this
              computer's account can, so list only people you'd give that.
            </T>
          </p>
        </div>
      ) : null}

      <label className="flex items-start justify-between gap-4">
        <span className="min-w-0 space-y-1">
          <span className="block text-sm text-foreground">
            <T>Unattended writes</T>
          </span>
          <span className="flex max-w-2xl items-start gap-1.5 text-pretty text-xs leading-normal text-muted-foreground">
            <TriangleAlertIcon
              aria-hidden
              className="mt-0.5 size-3.5 shrink-0 text-warning-foreground"
            />
            <T>
              When off, the bot asks an operator before every write and command in their turns. When
              on, it runs them in the bot's own mode without asking, so a mistake, or instructions
              hidden in what it reads, takes effect before anyone sees it.
            </T>
          </span>
        </span>
        <Switch
          checked={access.unattendedWrites}
          disabled={!canOperate}
          onCheckedChange={(checked) =>
            set({ access: { ...access, unattendedWrites: Boolean(checked) } })
          }
          aria-label={gt`Unattended writes`}
        />
      </label>
    </div>
  );
}
