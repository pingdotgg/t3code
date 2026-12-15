import * as Cloudflare from "@alchemy.run/cloudflare";
import { moveWorker } from "./worker.ts";

/** The move Worker at layout 1, its model kept in the EU. */
export default class DomainMoveEuV1Worker extends Cloudflare.Worker<DomainMoveEuV1Worker>()(
  "DomainMoveEuWorker",
  { main: import.meta.url },
  moveWorker("v1", 1, { jurisdiction: "eu" }),
) {}
