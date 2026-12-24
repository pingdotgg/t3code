// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verify ownership and read the same non-following file descriptor.
import * as NodeFSP from "node:fs/promises";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      url: Schema.String,
      key: Schema.String.check(Schema.isPattern(/^[!-~]+$/)),
    }),
  ),
  { onExcessProperty: "error" },
);

const invalid = "Check the Grok Bot webhook URL, key and owner-only config file on the T4 host.";
const unknown =
  "Grok Bot webhook delivery is uncertain. Check the routine history before requesting pickup manually.";

async function readConfig(path: string, uid: number) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
  const handle = await NodeFSP.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== uid ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 8192
    ) {
      throw new Error(invalid);
    }
    const { url, key } = decode(await handle.readFile("utf8"));
    const target = new URL(url);
    if (
      target.protocol !== "https:" ||
      target.port ||
      target.username ||
      target.password ||
      target.search ||
      target.hash ||
      target.pathname === "/" ||
      !/(^|\.)(grok\.com|x\.ai)$/.test(target.hostname)
    )
      throw new Error(invalid);
    return { target, key };
  } finally {
    await handle.close();
  }
}

function denied(status: number) {
  if (status === 429)
    return "Grok Bot reached a routine limit. Wait for the limit to reset and request pickup manually.";
  if (status === 401 || status === 403)
    return "Grok Bot rejected the webhook. Check the current key and whether the routine is paused.";
  return "Grok Bot did not accept the webhook. Check the URL and key, resume the routine if paused and request pickup manually.";
}

export const makeGrokWake = Effect.fn("GrokWake.make")(function* (file: string) {
  const uid = yield* HostProcess.UserId;
  const path = yield* Path.Path;
  const fetch = yield* FetchHttpClient.Fetch;
  const send = Effect.gen(function* () {
    if (uid === undefined || !path.isAbsolute(file)) return yield* Effect.fail(invalid);
    const { target, key } = yield* Effect.tryPromise({
      try: () => readConfig(file, uid),
      catch: () => invalid,
    });
    // The routine has its own instructions. The authenticated MCP inbox is the only task channel.
    const status = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(target, {
          method: "POST",
          redirect: "manual",
          credentials: "omit",
          signal,
          headers: { Authorization: "Bearer " + key },
        });
        await response.body?.cancel().catch(() => undefined);
        return response.status;
      },
      catch: () => unknown,
    }).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(unknown) }));
    if (status !== 200) return yield* Effect.fail(denied(status));
    return "Waiting for Grok Bot";
  });
  return {
    instanceId: ProviderInstanceId.make("grokBot"),
    send,
    collected: "Grok Bot picked up the task.",
  };
});
