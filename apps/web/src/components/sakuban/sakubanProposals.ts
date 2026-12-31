import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const DECLINED_KEY = "t3code:sakuban:declined-proposals";
const DECLINED_LIMIT = 500;
const DeclinedProposals = Schema.Array(Schema.String);
const NONE_DECLINED: ReadonlyArray<string> = [];

export function useDeclinedProposals(): {
  readonly declined: ReadonlySet<string>;
  readonly decline: (id: string) => void;
  readonly restore: (ids: ReadonlyArray<string>) => void;
} {
  const [stored, setStored] = useLocalStorage(DECLINED_KEY, NONE_DECLINED, DeclinedProposals);
  return {
    declined: new Set(stored),
    decline: (id) =>
      setStored((current) =>
        [...current.filter((entry) => entry !== id), id].slice(-DECLINED_LIMIT),
      ),
    restore: (ids) => setStored((current) => current.filter((entry) => !ids.includes(entry))),
  };
}
