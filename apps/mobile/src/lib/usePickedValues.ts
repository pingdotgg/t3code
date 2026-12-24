import {
  type PickedValues,
  resolvePicked,
  settlePick,
} from "@t3tools/client-runtime/picked-values";
import { useEffect, useRef, useState } from "react";

/** A record's settings as just picked, until it is read again after the save. */
export function usePickedValues<Settings extends object>(record: Settings | null) {
  const [picks, setPicks] = useState<ReadonlyArray<PickedValues<Settings>>>([]);
  const latest = useRef(record);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a save that ends later compares with the record shown by then
  useEffect(() => {
    latest.current = record;
  });
  const lastId = useRef(0);
  const { left, shown } = resolvePicked(picks, record);
  if (left.length !== picks.length) setPicks(left);
  return {
    shown,
    /** Shows the values at once. `save` resolves whether they were saved. */
    pick: async (values: Partial<Settings>, save: () => Promise<boolean>) => {
      const id = ++lastId.current;
      setPicks((current) => [...current, { id, values }]);
      const saved = await save();
      setPicks((current) => settlePick(current, id, saved, latest.current));
    },
  };
}
