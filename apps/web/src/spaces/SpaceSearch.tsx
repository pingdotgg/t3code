import { RegistryContext } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useContext, useEffect, useState } from "react";
import { SearchIcon } from "lucide-react";
import * as Cause from "effect/Cause";
import { runAtomCommand } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceId, SpaceSearchResult } from "@t2code/contracts/spaces";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/ui/input-group";
import { useEnvironment } from "../state/environments";
import { useDebouncedValue } from "../state/queries";
import { spacesEnvironment } from "../state/spaces";
import type { SpaceLibraryRow } from "./useSpacePageLibrary";

const SEARCH_DEBOUNCE_MS = 200;
const MAX_QUERY_LENGTH = 254;
const MAX_TERMS = 8;

export function SpaceSearchBox({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const gt = useGT();
  return (
    <InputGroup className="max-w-sm">
      <InputGroupAddon>
        <SearchIcon />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        aria-label={gt`Search pages`}
        placeholder={gt`Search pages`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value) {
            event.preventDefault();
            onChange("");
          }
        }}
      />
    </InputGroup>
  );
}

type SpaceSearchStatus = "idle" | "searching" | "ready" | "invalid" | "building" | "failed";

/** One row per page, carrying the first matching snippet. */
const pageRows = (result: SpaceSearchResult, spaceTitle: string | undefined) => {
  const rows = new Map<string, SpaceLibraryRow>();
  for (const hit of result.items)
    if (!rows.has(hit.page.id))
      rows.set(hit.page.id, {
        page: hit.page,
        snippet: hit.snippet,
        ...(spaceTitle ? { spaceTitle } : {}),
      });
  return [...rows.values()];
};

const tooLong = (query: string) =>
  query.length > MAX_QUERY_LENGTH || query.split(/\s+/u).length > MAX_TERMS;

/** Searches while the person types: a settled query is sent once, and only its latest answer is shown. */
export function useSpaceSearch(input: {
  environmentId: EnvironmentId;
  query: string;
  spaceId?: SpaceId;
  spaceTitle?: string;
}) {
  const { environmentId, spaceId, spaceTitle } = input;
  const registry = useContext(RegistryContext);
  const maxRows =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.limits.search
      ?.maxRows ?? 20;
  const query = useDebouncedValue(input.query.trim(), SEARCH_DEBOUNCE_MS);
  const key = JSON.stringify([environmentId, spaceId ?? null, query]);
  const [answer, setAnswer] = useState<{
    key: string;
    status: "ready" | "building" | "failed";
    rows: ReadonlyArray<SpaceLibraryRow>;
  } | null>(null);
  const searchable = query !== "" && !tooLong(query);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- sends the settled query to the server and keeps only its latest answer
  useEffect(() => {
    if (!searchable) return;
    let current = true;
    void runAtomCommand(
      registry,
      spacesEnvironment.search,
      {
        environmentId,
        input: {
          environmentId,
          query,
          limit: Math.min(20, maxRows),
          prefix: true,
          ...(spaceId ? { spaceId } : {}),
        },
      },
      { reportFailure: false },
    ).then((result) => {
      if (!current) return;
      if (result._tag === "Success")
        return setAnswer({ key, status: "ready", rows: pageRows(result.value, spaceTitle) });
      const error = Cause.squash(result.cause);
      const building =
        typeof error === "object" &&
        error !== null &&
        "reason" in error &&
        error.reason === "building";
      setAnswer({ key, status: building ? "building" : "failed", rows: [] });
    });
    return () => {
      current = false;
    };
  }, [registry, environmentId, spaceId, spaceTitle, query, maxRows, key, searchable]);
  const typing = input.query.trim() !== query;
  const status: SpaceSearchStatus =
    input.query.trim() === ""
      ? "idle"
      : tooLong(input.query.trim())
        ? "invalid"
        : typing || answer?.key !== key
          ? "searching"
          : answer.status;
  return { status, rows: answer?.rows ?? null };
}
