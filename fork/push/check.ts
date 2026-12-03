// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off - one line to the sender's socket, and one back.
// Whether Apple takes the key: a notification for a token nobody's phone has, through the running sender. Apple looks at the
// key first, so "400 BadDeviceToken" is a yes. Run as whoever may write to the socket (the zone's server's user), naming it:
//   runuser -u invz-<zone> -- /opt/invz-<zone>/node/bin/node /opt/invz-<zone>/push/check.ts /run/invz-<zone>-push.sock
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

const MEANS: Readonly<Record<string, string>> = {
  "400 BadDeviceToken": "yes: Apple takes the key, for this app",
  "403 InvalidProviderToken": "no: the key, its id or the team is wrong",
  "403 BadEnvironmentKeyInToken": "no: the key is for the sandbox alone",
  "400 TopicDisallowed": "no: the key is another app's",
  "no key": "the sender can't read its files; its journal says which",
  "too many": "asked too often; again in a minute",
};
const to = NodeNet.connect(process.argv[2] ?? "/run/invz-push.sock", () => {
  const token = NodeCrypto.randomBytes(32).toString("hex");
  to.write(
    `${JSON.stringify({ kind: "done", token, host: "production", environment: "check", thread: "check" })}\n`,
  );
});
let said = "";
to.setEncoding("utf8");
to.setTimeout(20_000, () => to.destroy(new Error("no answer")));
to.on("data", (chunk: string) => (said += chunk));
to.on("error", (error: NodeJS.ErrnoException) => {
  console.log(`no sender: ${error.code ?? error.message}`);
  process.exitCode = 1;
});
to.on("close", () => {
  if (said === "") return;
  const why = (JSON.parse(said) as { readonly why?: string }).why ?? "sent";
  console.log(`${why}: ${MEANS[why] ?? "not what was expected"}`);
  process.exitCode = why === "400 BadDeviceToken" ? 0 : 1;
});
