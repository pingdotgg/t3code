import { msg, T, Var, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../../state/query";
import { databasePorts } from "../data/ports";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { useDatabase } from "../shell/context";
import { DatabasePicker, type PickedDatabase } from "./DatabasePicker";
import { OptionSelect } from "./OptionSelect";

export interface RelationChoice {
  readonly target: PickedDatabase;
  readonly limit: "one" | "many";
  /** The twin's name when the relation shows on the target too. */
  readonly twinName: string | null;
}

const LIMITS = [
  { value: "many", label: msg("No limit") },
  { value: "one", label: msg("1 page") },
] as const;

const fold = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

/** The names the target data source already uses; null until they are known. */
function useTargetNames(target: PickedDatabase | null) {
  const { model } = useDatabase();
  const own = model.dataSources.find((source) => source.id === target?.dataSourceId);
  const other = useEnvironmentQuery(
    target === null || own !== undefined
      ? null
      : databasePorts.databaseAtom(model.environmentId, target.databaseId),
  );
  const source = own ?? other.data?.dataSources.find((entry) => entry.id === target?.dataSourceId);
  return source === undefined
    ? null
    : new Set(Object.values(source.properties).map((property) => fold(property.name.trim())));
}

/** Two steps: choose the target data source, then limit and the optional related property. */
export function RelationSetup({ onAdd }: { readonly onAdd: (choice: RelationChoice) => void }) {
  const gt = useGT();

  const { dataSource, model } = useDatabase();
  const [target, setTarget] = useState<PickedDatabase | null>(null);
  const [limit, setLimit] = useState<"one" | "many">("many");
  const [twoWay, setTwoWay] = useState(false);
  const [twinName, setTwinName] = useState<string | null>(null);
  const targetNames = useTargetNames(target);
  if (target === null)
    return (
      <DatabasePicker
        environmentId={model.environmentId}
        spaceId={model.database.spaceId}
        currentDatabaseId={model.database.id}
        onPick={setTarget}
      />
    );
  const shownTwin = twinName ?? dataSource.name;
  // The server numbers a default name itself; only a name the user typed can be refused.
  const taken = twoWay && twinName !== null && targetNames?.has(fold(twinName.trim())) === true;
  return (
    <div className="space-y-2">
      <p className="truncate text-xs text-muted-foreground">
        <T>
          Related to <Var>{target.databaseTitle}</Var>
        </T>
      </p>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span>
          <T>Limit</T>
        </span>
        <OptionSelect
          label={gt`Relation limit`}
          value={limit}
          choices={LIMITS}
          onChange={setLimit}
        />
      </div>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="min-w-0 truncate">
          <T>
            Show on <Var>{target.dataSourceName}</Var>
          </T>
        </span>
        <Switch
          size="sm"
          aria-label={gt`Show on ${{ dataSourceName: String(target.dataSourceName) }}`}
          checked={twoWay}
          onCheckedChange={setTwoWay}
        />
      </div>
      {twoWay ? (
        <Input
          size="compact"
          aria-label={gt`Related property name`}
          aria-invalid={taken}
          value={shownTwin}
          onChange={(event) => setTwinName(event.target.value)}
        />
      ) : null}
      {taken ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          <T>
            <Var>{target.dataSourceName}</Var> already has a property with this name.
          </T>
        </p>
      ) : null}
      <div className="flex gap-1.5">
        <Button variant="ghost" size="xs" onClick={() => setTarget(null)}>
          <T>Back</T>
        </Button>
        <Button
          size="xs"
          disabled={twoWay && (shownTwin.trim() === "" || taken)}
          onClick={() => onAdd({ target, limit, twinName: twoWay ? shownTwin.trim() : null })}
        >
          <T>Add relation</T>
        </Button>
      </div>
    </div>
  );
}
