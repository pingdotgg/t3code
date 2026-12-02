import { makeThreadOpenLedger } from "@t3tools/client-runtime/state/thread-search";

/** This client's own thread opens, shared by the palette, recents and the visit tracker. */
export const threadOpens = makeThreadOpenLedger();
