import {
  type PickedValues,
  pickValues,
  resolvePicked,
  settlePick,
} from "@t3tools/client-runtime/picked-values";
import { useEffect, useRef, useState } from "react";

/** A record's settings as just picked, until it is read again after the save. */
export function usePickedValues<Settings extends object>(record: Settings | null) {
  const [picked, setPicked] = useState<PickedValues<Settings> | null>(null);
  const latest = useRef(record);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a save that ends later compares with the record shown by then
  useEffect(() => {
    latest.current = record;
  });
  const picks = useRef(0);
  const { over, shown } = resolvePicked(picked, record);
  if (over) setPicked(null);
  return {
    shown,
    /** Shows the values at once. `save` resolves whether they were saved. */
    pick: async (values: Partial<Settings>, save: () => Promise<boolean>) => {
      const id = ++picks.current;
      setPicked((current) => pickValues(current, values, id));
      const saved = await save();
      setPicked((current) => settlePick(current, id, saved, latest.current));
    },
  };
}
