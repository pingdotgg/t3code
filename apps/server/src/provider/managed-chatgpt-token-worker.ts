// oxlint-disable effecttsgo/global-timers -- isolated CLI worker; no server runtime is loaded here.
import * as NodeNet from "node:net";

const RESPONSE_BYTES = 64 * 1024;
const COMMAND_TIMEOUT_MS = 80_000;
const failureMessage = "Could not access the managed ChatGPT connection. Reconnect in T3 Code.\n";

const fail = () => {
  process.stderr.write(failureMessage);
  process.exitCode = 1;
};

const args = process.argv.slice(2);
const [endpoint, instanceId, environmentId, profileKey] = args;
if (
  args.length !== 4 ||
  endpoint === undefined ||
  endpoint.length === 0 ||
  instanceId === undefined ||
  instanceId.length === 0 ||
  environmentId === undefined ||
  environmentId.length === 0 ||
  profileKey === undefined ||
  !/^[a-f0-9]{64}$/u.test(profileKey)
) {
  fail();
} else {
  const request = JSON.stringify({ version: 1, instanceId, environmentId, profileKey });
  if (Buffer.byteLength(request) + 1 > 1024) {
    fail();
  } else {
    const socket = NodeNet.createConnection(endpoint);
    let settled = false;
    let bytes = Buffer.alloc(0);
    const finish = (token?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (token === undefined) {
        fail();
      } else {
        process.stdout.write(token);
      }
    };
    const timeout = setTimeout(() => finish(), COMMAND_TIMEOUT_MS);
    socket.on("error", () => finish());
    socket.once("connect", () => socket.write(`${request}\n`));
    socket.once("end", () => finish());
    socket.once("close", () => finish());
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (bytes.length + chunk.length > RESPONSE_BYTES) {
        finish();
        return;
      }
      bytes = Buffer.concat([bytes, chunk]);
      const end = bytes.indexOf(10);
      if (end < 0) return;
      if (end !== bytes.length - 1) {
        finish();
        return;
      }
      try {
        const parsed: unknown = JSON.parse(bytes.subarray(0, end).toString("utf8"));
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          Object.keys(parsed).length === 1 &&
          "token" in parsed &&
          typeof parsed.token === "string" &&
          parsed.token.length > 0
        ) {
          finish(parsed.token);
        } else {
          finish();
        }
      } catch {
        finish();
      }
    });
  }
}
