import type { KinRecord } from "@t3tools/contracts";

/**
 * Whether an entry counts as owed, mirroring the host's `owesIn` that the card and Money home use:
 * not Paid, not void, and not an Invoices draft. Pinned to it in the server's money test, so this
 * module imports nothing that runs.
 */
export const kinRecordOwes = (item: Pick<KinRecord, "list" | "state">) =>
  item.state !== "done" &&
  item.state !== "dropped" &&
  !(item.list === "invoices" && item.state === "open");
