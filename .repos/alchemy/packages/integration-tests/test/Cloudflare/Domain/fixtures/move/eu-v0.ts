import * as Cloudflare from "@alchemy.run/cloudflare";
import { moveWorker } from "./worker.ts";

/** The move Worker at layout 0, its model kept in the EU. */
export default class DomainMoveEuV0Worker extends Cloudflare.Worker<DomainMoveEuV0Worker>()(
  "DomainMoveEuWorker",
  { main: import.meta.url },
  moveWorker("v0", 0, { jurisdiction: "eu" }),
) {}
