// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/extends-native-error -- runs on its own, without packages.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const MAX_BODY_BYTES = 256 * 1_024;
const REPLAY_WINDOW_SECONDS = 5 * 60;
const HOME = "/home/sandbox";
const PULL_TIMEOUT_MS = 20 * 60_000;
const DOCKER_TIMEOUT_MS = 60_000;

export interface DockerResult {
  readonly ok: boolean;
  readonly stderr: string;
}

/** Runs `docker` with these arguments. A failure is a result, not an error. */
export type Runner = (
  args: ReadonlyArray<string>,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<DockerResult>;

export interface Options {
  readonly secret: string;
  /** Requests for any other org are refused. */
  readonly orgId?: string | undefined;
  readonly defaultImage?: string | undefined;
  readonly network?: string | undefined;
  readonly runner?: Runner;
  readonly fetch?: typeof globalThis.fetch;
  /** In milliseconds. */
  readonly now?: () => number;
  /** Never given a secret. */
  readonly log?: (message: string) => void;
  /** CabriCode waits 10 seconds. What takes longer is reported to the callback. */
  readonly answerAfterMs?: number;
  readonly callbackRetryDelaysMs?: ReadonlyArray<number>;
}

/** An answer other than 200. Its message reaches the org's administrators. */
class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Signatures

export const sign = (secret: string, timestamp: number | string, body: string | Buffer) =>
  `sha256=${NodeCrypto.createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`;

const isSigned = (
  { secret, now = Date.now }: Options,
  { headers }: NodeHttp.IncomingMessage,
  body: Buffer,
) => {
  const timestamp = headers["x-cabricode-timestamp"];
  const signature = headers["x-cabricode-signature-256"];
  if (typeof timestamp !== "string" || typeof signature !== "string") return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now() / 1_000 - Number(timestamp)) > REPLAY_WINDOW_SECONDS) return false;
  const expected = Buffer.from(sign(secret, timestamp, body));
  const given = Buffer.from(signature);
  return given.length === expected.length && NodeCrypto.timingSafeEqual(given, expected);
};

// What a request may hold

type Json = Readonly<Record<string, unknown>>;

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TEXT = /^\P{Cc}+$/u;
const IMAGE =
  /^[a-z0-9][a-z0-9._-]*(?::\d{1,5})?(?:\/[a-z0-9._-]+)*(?::\w[\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
/** No option of git, no name that git refuses, and nothing that a careless script would expand. */
const BRANCH = /^(?![-/.])(?!.*\.\.)[^\s~^:?*[\\\p{Cc}$`;|&<>'"]{1,120}$/u;
const HIDDEN_PATH = /%(?:2e|2f|5c|25|0)/i;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (from: Json, key: string, pattern: RegExp, maxLength: number): string => {
  const value = from[key];
  if (typeof value !== "string" || value.length > maxLength || !pattern.test(value)) {
    throw new Refusal(400, `${key} is missing or not allowed.`);
  }
  return value;
};

const optionalText = (from: Json, key: string, pattern: RegExp, maxLength: number) =>
  from[key] === undefined || from[key] === null ? undefined : text(from, key, pattern, maxLength);

const url = (from: Json, key: string, loopbackHttp = false): string | undefined => {
  const value = optionalText(from, key, TEXT, 2_048);
  if (value === undefined) return undefined;
  const parsed = URL.parse(value);
  const isSafe =
    parsed?.protocol === "https:" ||
    (loopbackHttp &&
      parsed?.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  if (
    !parsed ||
    !isSafe ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    HIDDEN_PATH.test(parsed.pathname)
  ) {
    throw new Refusal(400, `${key} has to be a plain https:// address.`);
  }
  return parsed.href;
};

const optionalNumber = (from: Json, key: string, minimum: number, maximum: number) => {
  const value = from[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !(value >= minimum && value <= maximum)) {
    throw new Refusal(400, `config.${key} has to be from ${minimum} to ${maximum}.`);
  }
  return value;
};

const optionalFlag = (from: Json, key: string) => {
  const value = from[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Refusal(400, `config.${key} has to be true or false.`);
  return value;
};

/** Names that make a shell, the linker, an interpreter, or Docker run or trust something else. */
const REFUSED_ENV =
  /^(?:PATH|HOME|SHELL|ENV|IFS|BASH_ENV|BASH_FUNC.*|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|PS4|LD_.*|DYLD_.*|GCONV_PATH|DOCKER_.*|NODE_(?:OPTIONS|PATH|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED)|PYTHON(?:PATH|HOME|STARTUP)|PERL5?(?:OPT|LIB)|RUBY(?:OPT|LIB)|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|GIT_(?:SSH|SSH_COMMAND|ASKPASS|EXEC_PATH|EXTERNAL_DIFF|CONFIG.*)|CABRICODE_SANDBOX_.*)$/i;

const environment = (from: Json, key: string, names: RegExp): Array<[string, string]> => {
  const values = from[key];
  if (values === undefined || values === null) return [];
  if (!isObject(values)) throw new Refusal(400, `${key} has to be an object.`);
  return Object.entries(values).map(([name, value]) => {
    if (!names.test(name)) throw new Refusal(400, `${key} holds a name that is not allowed.`);
    if (REFUSED_ENV.test(name)) throw new Refusal(400, `${key} must not set ${name}.`);
    // A line break would start another variable, and Docker reads at most 64 KiB of a line.
    if (typeof value !== "string" || value.length > 16_384 || /[\r\n\0]/.test(value)) {
      throw new Refusal(400, `The value of ${name} in ${key} is not allowed.`);
    }
    return [name, value];
  });
};

interface CreateRequest {
  readonly instanceId: string;
  readonly callbackUrl: string | undefined;
  readonly image: string;
  readonly args: ReadonlyArray<string>;
  readonly env: ReadonlyMap<string, string>;
}

const containerName = (instanceId: string) => `cabricode-sbx-${instanceId}`;

export const userVolumeName = (orgId: string, userId: string) =>
  `cabricode-sbx-user-${NodeCrypto.createHash("sha256").update(`${orgId}:${userId}`).digest("hex").slice(0, 16)}`;

const parseCreate = (body: Json, options: Options): CreateRequest => {
  const instanceId = text(body, "instanceId", ID, 128);
  const orgId = text(body, "orgId", ID, 128);
  const userId = text(body, "requestedByUserId", ID, 128);
  const label = text(body, "label", TEXT, 120);
  const repoUrl = url(body, "repoUrl");
  const branch = optionalText(body, "branch", BRANCH, 120);
  const callbackUrl = url(body, "callbackUrl", true);
  const config = body["config"];
  if (!isObject(config)) throw new Refusal(400, "config is missing.");
  const image = optionalText(config, "image", IMAGE, 512) ?? options.defaultImage;
  if (image === undefined) {
    throw new Refusal(400, "The template names no image, and SANDBOX_DEFAULT_IMAGE is not set.");
  }
  // Templates hold `cpuCores` and `memoryGb`.
  const cpus =
    optionalNumber(config, "cpuLimit", 0.01, 256) ??
    optionalNumber(config, "cpuCores", 0.01, 256) ??
    2;
  const memoryMb = Math.round(
    optionalNumber(config, "memoryLimitMb", 64, 4_194_304) ??
      (optionalNumber(config, "memoryGb", 0.0625, 4_096) ?? 4) * 1_024,
  );
  const keepsHome = optionalFlag(config, "persistentUserVolume") !== false;
  const injects = optionalFlag(config, "injectRequesterCredentials") !== false;
  const credentials = environment(body, "providerEnv", /^[A-Z][A-Z0-9_]{1,63}$/);

  return {
    instanceId,
    callbackUrl,
    image,
    env: new Map([
      ...environment(config, "envDefaults", /^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
      ...(injects ? credentials : []),
      ["CABRICODE_SANDBOX_INSTANCE_ID", instanceId],
      ["CABRICODE_SANDBOX_LABEL", label],
      ...(repoUrl === undefined ? [] : [["CABRICODE_SANDBOX_REPO_URL", repoUrl] as const]),
      ...(branch === undefined ? [] : [["CABRICODE_SANDBOX_BRANCH", branch] as const]),
      ...(keepsHome ? [["HOME", HOME] as const] : []),
    ]),
    args: [
      `--name=${containerName(instanceId)}`,
      "--init",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--pids-limit=256",
      `--memory=${memoryMb}m`,
      `--cpus=${cpus}`,
      `--label=cabricode.sandbox.instance_id=${instanceId}`,
      `--label=cabricode.sandbox.org_id=${orgId}`,
      `--label=cabricode.sandbox.user_id=${userId}`,
      ...(options.network === undefined ? [] : [`--network=${options.network}`]),
      ...(keepsHome ? [`--volume=${userVolumeName(orgId, userId)}:${HOME}`] : []),
    ],
  };
};

// Docker

const runDocker: Runner = (args, { timeoutMs, signal }) => {
  const { SANDBOX_WEBHOOK_SECRET: _, ...env } = process.env;
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "docker",
      [...args],
      { env, timeout: timeoutMs, maxBuffer: 1_048_576, ...(signal && { signal }) },
      (error, _stdout, stderr) =>
        resolve({ ok: error === null, stderr: stderr.trim() || (error?.message ?? "") }),
    );
  });
};

/** Hands the variables to `use` as a file that only this user reads and that is gone afterwards. */
const withEnvFile = async <A>(
  env: ReadonlyMap<string, string>,
  use: (path: string) => Promise<A>,
): Promise<A> => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cabricode-sbx-"));
  try {
    const path = NodePath.join(directory, "env");
    const lines = Array.from(env, ([name, value]) => `${name}=${value}\n`);
    await NodeFSP.writeFile(path, lines.join(""), { mode: 0o600, flag: "wx" });
    return await use(path);
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
};

interface Starting {
  readonly controller: AbortController;
  /** Null once it runs, or else what went wrong, in words that the member may read. */
  readonly done: Promise<string | null>;
}

const makeProvisioner = (options: Options) => {
  const {
    secret,
    runner = runDocker,
    fetch = globalThis.fetch,
    now = Date.now,
    log = console.log,
    answerAfterMs = 7_000,
    callbackRetryDelaysMs = [2_000, 15_000],
  } = options;
  const starting = new Map<string, Starting>();
  /** When each sandbox that was asked for or stopped may be forgotten. A restart forgets them all. */
  const handled = new Map<string, number>();
  const remember = (instanceId: string) => {
    for (const [id, until] of handled) if (until < now()) handled.delete(id);
    // Twice, because CabriCode's clock may be that far ahead of this one.
    handled.set(instanceId, now() + 2 * REPLAY_WINDOW_SECONDS * 1_000);
  };
  const docker = (...args: ReadonlyArray<string>) => runner(args, { timeoutMs: DOCKER_TIMEOUT_MS });

  /** Throws when Docker cannot say, so that nobody takes an outage for a sandbox that is gone. */
  const exists = async (name: string) => {
    const { ok, stderr } = await docker("container", "inspect", "--format={{.Id}}", name);
    if (ok) return true;
    if (/no such container/i.test(stderr)) return false;
    log(`docker inspect of ${name} failed: ${stderr}`);
    throw new Refusal(500, "Docker did not answer. See the provisioner's log.");
  };

  /** Leaves the user's volume alone: only `docker volume rm` deletes that. */
  const remove = async (name: string) => {
    const { ok, stderr } = await docker("rm", "-f", name);
    if (ok || /no such container/i.test(stderr)) return;
    log(`docker rm of ${name} failed: ${stderr}`);
    throw new Refusal(500, "The container could not be removed. See the provisioner's log.");
  };

  const start = async (request: CreateRequest, signal: AbortSignal): Promise<string | null> => {
    const name = containerName(request.instanceId);
    try {
      // The same request again. Starting over would fail on the name, and then remove what runs.
      if (await exists(name)) return null;
      // Pulled apart from `docker run`, which would keep the file with the secrets for as long.
      if (!(await docker("image", "inspect", "--format={{.Id}}", request.image)).ok) {
        log(`Pulling ${request.image}`);
        const pulled = await runner(["pull", "--quiet", request.image], {
          timeoutMs: PULL_TIMEOUT_MS,
          signal,
        });
        if (!pulled.ok && !signal.aborted) {
          log(`docker pull of ${request.image} failed: ${pulled.stderr}`);
          return "The sandbox's image could not be pulled.";
        }
      }
      if (signal.aborted) return "The sandbox was stopped before it ran.";
      const ran = await withEnvFile(request.env, (path) =>
        // `-it` keeps an image alive whose command is a shell.
        docker("run", "-dit", "--pull=never", ...request.args, `--env-file=${path}`, request.image),
      );
      if (ran.ok) {
        log(`${name} runs`);
        return null;
      }
      log(`docker run of ${name} failed: ${ran.stderr}`);
      // Docker may have created it all the same, for example when its network is missing.
      await remove(name);
    } catch (error) {
      log(`${name} could not be started: ${error instanceof Error ? error.message : "unknown"}`);
    }
    return "The sandbox's container could not be started.";
  };

  const report = async (callbackUrl: string, instanceId: string, error: string | null) => {
    const externalId = containerName(instanceId);
    const body = JSON.stringify({
      instanceId,
      externalId,
      status: error === null ? "running" : "failed",
      ...(error !== null && { errorMessage: error }),
    });
    for (const delay of [0, ...callbackRetryDelaysMs]) {
      await NodeTimersPromises.setTimeout(delay);
      const timestamp = Math.floor(now() / 1_000);
      const status = await fetch(callbackUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "CabriCode-Sandbox-Provisioner",
          "x-cabricode-timestamp": String(timestamp),
          "x-cabricode-signature-256": sign(secret, timestamp, body),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      }).then(
        async (response) => {
          await response.body?.cancel();
          return response.status;
        },
        () => 0,
      );
      if (status >= 200 && status < 300) return;
      log(`The callback about ${externalId} got ${status === 0 ? "no answer" : `HTTP ${status}`}`);
      // CabriCode has given the sandbox up, and will not ask to stop it.
      if (status === 409) return remove(externalId);
      if (status !== 0 && status < 500) return;
    }
  };

  const create = async (body: Json) => {
    const request = parseCreate(body, options);
    const { instanceId, callbackUrl } = request;
    const externalId = containerName(instanceId);
    if (starting.has(instanceId)) return { externalId, status: "provisioning" };
    if ((handled.get(instanceId) ?? 0) >= now()) {
      if (await exists(externalId)) return { externalId, status: "running" };
      // A copy of the request must not start it again: nobody would ever stop it.
      throw new Refusal(409, "This sandbox has ended already.");
    }
    remember(instanceId);

    const controller = new AbortController();
    const done = start(request, controller.signal).finally(() => starting.delete(instanceId));
    starting.set(instanceId, { controller, done });
    const outcome = await Promise.race([
      done,
      NodeTimersPromises.setTimeout(answerAfterMs, undefined, { ref: false }),
    ]);
    if (outcome === null) return { externalId, status: "running" };
    if (outcome !== undefined) throw new Refusal(500, `${outcome} See the provisioner's log.`);

    void done
      .then((error) =>
        callbackUrl === undefined || controller.signal.aborted
          ? undefined
          : report(callbackUrl, instanceId, error),
      )
      .catch(() => log(`The report about ${externalId} did not finish`));
    return { externalId, status: "provisioning" };
  };

  const stop = async (body: Json) => {
    // `externalId` is not used: the name follows from the sandbox, and no other container may go.
    const instanceId = text(body, "instanceId", ID, 128);
    const name = containerName(instanceId);
    // Before it waits for anything, so that no create slips in, nor one that arrives late.
    remember(instanceId);
    const pending = starting.get(instanceId);
    pending?.controller.abort();
    await pending?.done;
    if (await exists(name)) {
      await remove(name);
      log(`${name} is removed`);
    } else if (!pending) {
      throw new Refusal(404, "There is no such sandbox.");
    }
    return { stopped: true };
  };

  return async (body: unknown): Promise<object> => {
    if (!isObject(body)) throw new Refusal(400, "The body has to be a JSON object.");
    if (options.orgId !== undefined && body["orgId"] !== options.orgId) {
      throw new Refusal(403, "This provisioner serves another organization.");
    }
    if (body["action"] === "create") return create(body);
    if (body["action"] === "stop") return stop(body);
    throw new Refusal(400, "action has to be create or stop.");
  };
};

// HTTP

/** Reads to the end even when it is too much, so that the sender is there to read the answer. */
const readBody = async (request: NodeHttp.IncomingMessage) => {
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) throw new Refusal(413, "The body is too large.");
  return Buffer.concat(chunks);
};

const parseJson = (body: Buffer): unknown => {
  try {
    return JSON.parse(body.toString());
  } catch {
    throw new Refusal(400, "The body is not JSON.");
  }
};

export const createProvisionerServer = (options: Options): NodeHttp.Server => {
  if (!options.secret) throw new Error("SANDBOX_WEBHOOK_SECRET is not set.");
  if (options.orgId !== undefined && !ID.test(options.orgId)) {
    throw new Error("SANDBOX_ORG_ID is not the id of an organization.");
  }
  if (options.defaultImage !== undefined && !IMAGE.test(options.defaultImage)) {
    throw new Error("SANDBOX_DEFAULT_IMAGE is not the name of an image.");
  }
  // `host` and `container:…` would undo the isolation.
  if (
    options.network !== undefined &&
    (!/^[A-Za-z0-9][\w.-]*$/.test(options.network) || options.network === "host")
  ) {
    throw new Error("SANDBOX_NETWORK has to be the name of a Docker network other than host.");
  }
  const { log = console.log } = options;
  const handle = makeProvisioner(options);

  const answer = async (request: NodeHttp.IncomingMessage): Promise<object> => {
    if (request.method === "GET" && request.url === "/health") return { ok: true };
    if (request.method !== "POST") throw new Refusal(404, "Not found.");
    const body = await readBody(request);
    if (!isSigned(options, request, body)) {
      throw new Refusal(401, "The signature or timestamp is not valid.");
    }
    return handle(parseJson(body));
  };

  // A sender that trickles its request is cut off.
  return NodeHttp.createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000 },
    (request, response) => {
      const send = (status: number, body: object) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(body));
      answer(request).then(
        (body) => send(200, body),
        (error: unknown) => {
          if (error instanceof Refusal) {
            // CabriCode may keep the reason from everyone, because the request held credentials.
            if ([400, 403, 409].includes(error.status)) log(`Refused a request: ${error.message}`);
            return send(error.status, { error: error.message });
          }
          if (request.destroyed && !request.complete) return undefined;
          log(`A request failed: ${error instanceof Error ? error.message : "unknown"}`);
          return send(500, { error: "The provisioner failed. See its log." });
        },
      );
    },
  );
};

if (import.meta.main) {
  const { SANDBOX_WEBHOOK_SECRET, SANDBOX_ORG_ID, SANDBOX_DEFAULT_IMAGE, SANDBOX_NETWORK, PORT } =
    process.env;
  const port = Number(PORT || 8787);
  createProvisionerServer({
    secret: SANDBOX_WEBHOOK_SECRET ?? "",
    orgId: SANDBOX_ORG_ID || undefined,
    defaultImage: SANDBOX_DEFAULT_IMAGE || undefined,
    network: SANDBOX_NETWORK || undefined,
  }).listen(port, () => console.log(`Listening on port ${port}`));
}
