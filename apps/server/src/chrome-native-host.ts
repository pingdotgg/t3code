// @effect-diagnostics nodeBuiltinImport:off - Chrome starts this relay per extension connection; it loads no server code.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import {
  CHROME_EXTENSION_FOLDER_NAME,
  CHROME_EXTENSION_ORIGIN,
  CHROME_EXTENSION_SECRET_NAME,
  CHROME_EXTENSION_SOCKET_NAME,
  CHROME_EXTENSION_STATE_DIR,
  CHROME_NATIVE_MESSAGE_MAX_BYTES,
} from "@t3tools/shared/chromeExtension";

const args = process.argv.slice(2);
const stateDirIndex = args.indexOf("--state-dir");
const stateDir = stateDirIndex === -1 ? undefined : args[stateDirIndex + 1];
// Chrome passes the calling extension's origin; Windows adds --parent-window.
const origin = args.find((arg) => arg.startsWith("chrome-extension://"));

// Chrome closing the port closes stdout; there is nobody left to tell.
process.stdout.on("error", () => process.exit(0));

const writeMessage = (text: string) => {
  const body = Buffer.from(text, "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
};

const finish = (code: number) => {
  process.stdout.write("", () => process.exit(code));
};

const reportHost = (state: "server_not_running" | "unsupported_origin") => {
  writeMessage(JSON.stringify({ type: "host", state }));
  finish(0);
};

const parseObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/** The build T3 Code keeps in the folder Chrome loads, so a stale running copy can reload into it. */
const reportBundle = (directory: string) => {
  try {
    const manifest = parseObject(
      NodeFS.readFileSync(
        NodePath.join(
          directory,
          CHROME_EXTENSION_STATE_DIR,
          CHROME_EXTENSION_FOLDER_NAME,
          "manifest.json",
        ),
        "utf8",
      ),
    );
    const build = manifest?.version_name ?? manifest?.version;
    if (typeof build === "string" && build !== "") {
      writeMessage(JSON.stringify({ type: "bundle", build }));
    }
  } catch {}
};

const readSecret = (directory: string) => {
  try {
    return NodeFS.readFileSync(
      NodePath.join(directory, "secrets", `${CHROME_EXTENSION_SECRET_NAME}.bin`),
    ).toString("base64url");
  } catch {
    return undefined;
  }
};

const parentArgs = (): ReadonlyArray<string> | undefined => {
  try {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This relay runs without the server's Effect runtime.
    if (process.platform === "linux") {
      return NodeFS.readFileSync(`/proc/${process.ppid}/cmdline`, "utf8").split("\0");
    }
    // ps joins argv with spaces, so a path with spaces stays whole only as the executable.
    const line = NodeChildProcess.execFileSync(
      "/bin/ps",
      ["-o", "args=", "-p", `${process.ppid}`],
      {
        encoding: "utf8",
        timeout: 2_000,
      },
    );
    return [line.trim()];
  } catch {
    return undefined;
  }
};

/** Chrome starts this host from its browser process, whose argv names the app and any custom profile root. */
const browserHost = () => {
  const args = parentArgs();
  if (args === undefined || args.length === 0) return {};
  const joined = args.join(" ");
  const app = /\/([^/]+)\.app\/Contents\/MacOS\//.exec(joined)?.[1];
  const userDataDir =
    args.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length) ??
    /--user-data-dir=(.+?)(?= --|$)/.exec(joined)?.[1];
  return {
    ...(app === undefined ? {} : { app }),
    ...(userDataDir === undefined ? {} : { userDataDir }),
  };
};

const relay = (directory: string, secret: string) => {
  const socket = NodeNet.createConnection(
    NodePath.join(directory, CHROME_EXTENSION_STATE_DIR, CHROME_EXTENSION_SOCKET_NAME),
  );
  let connected = false;
  let helloSent = false;
  socket.setEncoding("utf8");
  socket.on("connect", () => {
    connected = true;
  });
  socket.on("error", () => {
    if (!connected) reportHost("server_not_running");
  });
  socket.on("close", () => {
    if (connected) finish(0);
  });

  let fromServer = "";
  socket.on("data", (chunk: string) => {
    fromServer += chunk;
    let newline = fromServer.indexOf("\n");
    while (newline !== -1) {
      const line = fromServer.slice(0, newline);
      fromServer = fromServer.slice(newline + 1);
      newline = fromServer.indexOf("\n");
      if (Buffer.byteLength(line) <= CHROME_NATIVE_MESSAGE_MAX_BYTES - 4) {
        writeMessage(line);
        continue;
      }
      const id = parseObject(line)?.id;
      if (typeof id === "string") {
        socket.write(
          `${JSON.stringify({
            type: "response",
            id,
            ok: false,
            reason: "failed",
            detail: "The request is too large to send to Chrome.",
          })}\n`,
        );
      }
    }
  });

  // Screenshots arrive in many chunks; join them once a whole message is here.
  let chunks: Buffer[] = [];
  let buffered = 0;
  process.stdin.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    buffered += chunk.length;
    while (buffered >= 4) {
      if (chunks[0]!.length < 4) chunks = [Buffer.concat(chunks)];
      const length = chunks[0]!.readUInt32LE(0);
      if (buffered < 4 + length) return;
      const joined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      const text = joined.subarray(4, 4 + length).toString("utf8");
      const rest = joined.subarray(4 + length);
      chunks = rest.length === 0 ? [] : [rest];
      buffered = rest.length;
      if (helloSent) {
        socket.write(`${text}\n`);
        continue;
      }
      helloSent = true;
      socket.write(`${JSON.stringify({ ...parseObject(text), secret, host: browserHost() })}\n`);
    }
  });
  process.stdin.on("end", () => socket.end());
};

if (origin !== CHROME_EXTENSION_ORIGIN) {
  reportHost("unsupported_origin");
} else {
  if (stateDir !== undefined) reportBundle(stateDir);
  const secret = stateDir === undefined ? undefined : readSecret(stateDir);
  if (stateDir === undefined || secret === undefined) reportHost("server_not_running");
  else relay(stateDir, secret);
}
