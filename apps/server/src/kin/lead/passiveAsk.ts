/** These ask outcomes may join a turn in their lane, but must never start one. */
export const passiveAsk = (alias: string) => `COALESCE(${alias}.tag = 'deferral.due'
  AND json_extract(${alias}.json, '$.subject.type') = 'ask'
  AND (json_extract(${alias}.json, '$.subject.receipt') = 1
    OR json_extract(${alias}.json, '$.subject.ending') IN ('withdrawn', 'replaced')), 0)`;
