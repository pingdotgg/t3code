import * as Cloudflare from "@alchemy.run/cloudflare";
import { requestAbortHandler } from "./shared.ts";

/**
 * The same Worker without the request signal, which is the default from
 * compatibility date 2026-11-17, so it opts out.
 */
export default class NoSignalWorker extends Cloudflare.Worker<NoSignalWorker>()(
  "RequestAbortNoSignalWorker",
  { main: import.meta.url, compatibility: { flags: ["disable_request_signal"] } },
  requestAbortHandler,
) {}
