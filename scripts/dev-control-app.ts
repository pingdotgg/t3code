import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { chromium } from "playwright-core";

const APP_NAME = "S3 Code Control Dev";
const APP_ID = "com.alexgodfrey.slop3.controldev";
const ACCOUNT = "alexjamesgodfrey@gmail.com";
const CLERK_API = "https://api.clerk.com/v1";
const CLERK_PUBLISHABLE_KEY = "pk_live_Y2xlcmsuYnBhZnJlZXJlY2VpcHRzLmNvbSQ";
const APP_URL = "t3code://app";
const TIMEOUT_MS = 60_000;

class ControlDevError extends Schema.TaggedError<ControlDevError>()("ControlDevError", {
  message: Schema.String,
}) {}

const fail = (message: string) => new ControlDevError({ message });

const Users = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    primary_email_address_id: Schema.String,
    email_addresses: Schema.Array(
      Schema.Struct({ id: Schema.String, email_address: Schema.String }),
    ),
  }),
);

const Ticket = Schema.Struct({ token: Schema.String });

const createSignInTicket = Effect.fn("devControlApp.createSignInTicket")(function* (
  secretPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const client = yield* HttpClient.HttpClient;
  const secret = yield* fs.readFileString(secretPath).pipe(
    Effect.map((value) => Redacted.make(value.trim())),
    Effect.mapError(() => fail(`Could not read the Clerk secret at ${secretPath}.`)),
  );
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(HttpClientRequest.bearerToken(request, secret)).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(() => fail("The Clerk Backend API could not be reached.")),
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300
          ? response.json.pipe(
              Effect.mapError(() => fail("Clerk returned an unreadable response.")),
            )
          : Effect.fail(fail(`The Clerk Backend API returned HTTP ${response.status}.`)),
      ),
    );
  const users = yield* HttpClientRequest.get(`${CLERK_API}/users`).pipe(
    HttpClientRequest.setUrlParam("email_address", ACCOUNT),
    send,
    Effect.flatMap(Schema.decodeUnknownEffect(Users)),
    Effect.catchTags({
      SchemaError: () => Effect.fail(fail("Clerk returned unexpected user data.")),
    }),
  );
  const user = users.length === 1 ? users[0] : undefined;
  if (
    !user?.email_addresses.some(
      (email) => email.id === user.primary_email_address_id && email.email_address === ACCOUNT,
    )
  ) {
    return yield* fail("Clerk did not return the designated test account.");
  }
  return yield* HttpClientRequest.post(`${CLERK_API}/sign_in_tokens`).pipe(
    HttpClientRequest.bodyJsonUnsafe({ user_id: user.id, expires_in_seconds: 60 }),
    send,
    Effect.flatMap(Schema.decodeUnknownEffect(Ticket)),
    Effect.catchTags({
      SchemaError: () => Effect.fail(fail("Clerk did not return a sign-in ticket.")),
    }),
    Effect.map(({ token }) => Redacted.make(token)),
  );
});

interface AppClerk {
  readonly loaded: boolean;
  readonly publishableKey: string;
  readonly session: unknown;
  readonly user: { readonly primaryEmailAddress: { readonly emailAddress: string } | null } | null;
  readonly client: {
    readonly signIn: {
      create(input: { strategy: "ticket"; ticket: string }): Promise<{
        status: string;
        createdSessionId: string | null;
      }>;
    };
  };
  setActive(input: { session: string }): Promise<void>;
}

const signIn = Effect.fn("devControlApp.signIn")(function* (endpoint: string, secretPath: string) {
  const browser = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => chromium.connectOverCDP(endpoint, { timeout: TIMEOUT_MS }),
      catch: () => fail("Could not connect to the Control Dev app's Chromium debugger."),
    }),
    (browser) =>
      Effect.promise(() => browser.close({ reason: "Sign-in complete" }).catch(() => {})),
  );
  const page = yield* Effect.tryPromise({
    try: async () => {
      const context = browser.contexts()[0];
      if (!context) throw new Error("Missing Electron browser context.");
      const page =
        context.pages()[0] ?? (await context.waitForEvent("page", { timeout: TIMEOUT_MS }));
      await page.waitForURL(`${APP_URL}/**`, { timeout: TIMEOUT_MS });
      await page.waitForFunction(
        () => (globalThis as { Clerk?: AppClerk }).Clerk?.loaded === true,
        undefined,
        { timeout: TIMEOUT_MS },
      );
      return page;
    },
    catch: () => fail("S3 sign-in did not load in Control Dev. Check the app's startup logs."),
  });
  const clerk = yield* Effect.tryPromise({
    try: () =>
      page.evaluate(() => {
        const clerk = (globalThis as { Clerk?: AppClerk }).Clerk;
        if (!clerk) throw new Error("Clerk is unavailable.");
        return {
          publishableKey: clerk.publishableKey,
          email: clerk.user?.primaryEmailAddress?.emailAddress,
          signedIn: clerk.session != null,
        };
      }),
    catch: () => fail("Could not read the Control Dev app's S3 sign-in state."),
  });
  if (clerk.publishableKey !== CLERK_PUBLISHABLE_KEY) {
    return yield* fail(
      "This build points to a different Clerk instance. Run again with --rebuild.",
    );
  }
  if (clerk.signedIn) {
    if (clerk.email !== ACCOUNT)
      return yield* fail("Control Dev is signed in to a different account.");
    return;
  }

  const ticket = yield* createSignInTicket(secretPath);
  yield* Effect.tryPromise({
    try: async () => {
      await page.evaluate(async (ticket) => {
        const clerk = (globalThis as { Clerk?: AppClerk }).Clerk;
        if (!clerk) throw new Error("Clerk is unavailable.");
        const { status, createdSessionId } = await clerk.client.signIn.create({
          strategy: "ticket",
          ticket,
        });
        if (status !== "complete" || !createdSessionId) throw new Error("Sign-in is incomplete.");
        await clerk.setActive({ session: createdSessionId });
      }, Redacted.value(ticket));
      await page.waitForFunction(
        (email) => {
          const clerk = (globalThis as { Clerk?: AppClerk }).Clerk;
          return clerk?.session != null && clerk.user?.primaryEmailAddress?.emailAddress === email;
        },
        ACCOUNT,
        { timeout: TIMEOUT_MS },
      );
    },
    catch: () => fail("Control Dev could not redeem the Clerk sign-in ticket."),
  }).pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT_MS,
      orElse: () => Effect.fail(fail("Control Dev timed out redeeming the Clerk sign-in ticket.")),
    }),
  );
}, Effect.scoped);

const run = Effect.fn("devControlApp.run")(function* ({
  rebuild,
  mockKeychain,
}: {
  rebuild: boolean;
  mockKeychain: boolean;
}) {
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  if (platform !== "darwin" || (arch !== "arm64" && arch !== "x64")) {
    return yield* fail("Control Dev requires macOS on Apple silicon or Intel.");
  }
  const home = yield* HostProcess.HomeDirectory;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
  const repo = path.resolve(import.meta.dirname, "..");
  const output = path.join(repo, "release/control-dev");
  const archDirectory = arch === "arm64" ? "mac-arm64" : "mac";
  const executable = path.join(output, archDirectory, `${APP_NAME}.app/Contents/MacOS/${APP_NAME}`);
  if (rebuild || !(yield* fs.exists(executable))) {
    const build = yield* processes.spawn(
      ChildProcess.make(
        "vp",
        [
          "run",
          "dist:desktop:artifact",
          "--platform",
          "mac",
          "--target",
          "dir",
          "--arch",
          arch,
          "--output-dir",
          output,
        ],
        {
          cwd: repo,
          stdout: "inherit",
          stderr: "inherit",
          extendEnv: true,
          env: {
            T3CODE_DESKTOP_APP_ID: APP_ID,
            T3CODE_DESKTOP_PRODUCT_NAME: APP_NAME,
            T3CODE_CLERK_PUBLISHABLE_KEY: CLERK_PUBLISHABLE_KEY,
            T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
            T3CODE_RELAY_URL: "https://relay.bpafreereceipts.com",
          },
        },
      ),
    );
    const code = yield* build.exitCode;
    if (code !== 0) return yield* fail(`Control Dev build exited with code ${code}.`);
  }
  // A mock keychain can't read what the real one encrypted: it keeps its data apart.
  const root = path.join(home, ".t3-control-dev", mockKeychain ? "agent-mock-keychain" : "agent");
  const profile = path.join(root, "electron");
  const t3Home = path.join(root, "t3");
  const state = path.join(t3Home, "userdata");
  yield* fs.makeDirectory(profile, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(state, { recursive: true, mode: 0o700 });
  // Keep the packaged app's first-launch CLI installation out of the operator's PATH.
  yield* fs.writeFileString(path.join(state, "cli-command-first-launch"), "", { flag: "a" });
  const env = { ...(yield* HostProcess.Environment) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const app = yield* processes.spawn(
    ChildProcess.make(
      executable,
      [
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0",
        // Unattended (an agent, a locked screen): no keychain prompt for a rebuilt app to wait on.
        ...(mockKeychain ? ["--use-mock-keychain"] : []),
      ],
      {
        cwd: repo,
        extendEnv: false,
        env: {
          ...env,
          T3CODE_HOME: t3Home,
          T3CODE_DESKTOP_USER_DATA_DIR: profile,
          T3CODE_DISABLE_AUTO_UPDATE: "true",
          T3CODE_TELEMETRY_ENABLED: "false",
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      },
    ),
  );
  const devtools = yield* Deferred.make<string>();
  yield* app.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\//.exec(
        line,
      )?.[1];
      return port ? Deferred.succeed(devtools, `http://127.0.0.1:${port}`) : Effect.void;
    }),
    Effect.forkScoped,
  );
  const endpoint = yield* Deferred.await(devtools).pipe(
    Effect.raceFirst(
      app.exitCode.pipe(
        Effect.flatMap((code) =>
          Effect.fail(fail(`Control Dev exited before Chromium debugging started (code ${code}).`)),
        ),
      ),
    ),
    Effect.timeoutOrElse({
      duration: TIMEOUT_MS,
      orElse: () =>
        Effect.fail(fail(`Chromium debugging did not start. See ${path.join(state, "logs")}.`)),
    }),
  );
  yield* signIn(endpoint, path.join(home, ".config/slop3-relay/clerk-secret-key-live"));
  yield* Console.log(
    `Signed in to S3 as ${ACCOUNT}\nCDP endpoint: ${endpoint}\nElectron data: ${profile}\nS3 data: ${state}`,
  );
  const code = yield* app.exitCode;
  if (code !== 0) return yield* fail(`Control Dev exited with code ${code}.`);
}, Effect.scoped);

const command = Command.make(
  "dev-control-app",
  {
    rebuild: Flag.Boolean("rebuild").pipe(Flag.withDefault(false)),
    mockKeychain: Flag.Boolean("mock-keychain").pipe(Flag.withDefault(false)),
  },
  run,
).pipe(
  Command.withDescription(
    "Launch the isolated S3 Control Dev app and sign in to the S3 test account.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
