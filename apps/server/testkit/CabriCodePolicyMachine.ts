/** A machine that reads a hosted policy with the code its server starts with. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  readManagedPolicy,
  readManagedPolicyFile,
  type RegistryKey,
  resolveRemotePolicy,
  WINDOWS_POLICY_KEY,
  WindowsRegistry,
} from "@t3tools/shared/managedPolicyFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Path from "effect/Path";

import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";

type Download = (url: URL) => Promise<{ readonly status: number; readonly text: string }>;

const check = (document: ManagedPolicyDocument) => ManagedPolicy.fromDocument("remote", document);

/** What a file that regedit wrote sets, in the one form the cloud uses. */
const readRegFile = (contents: string): RegistryKey => {
  const [header, , key, value, ...rest] = contents.split("\r\n");
  const data = /^"Policy"="((?:[^"\\]|\\["\\])*)"$/u.exec(value ?? "")?.[1];
  if (
    header !== "Windows Registry Editor Version 5.00" ||
    key !== `[${WINDOWS_POLICY_KEY.replace("HKLM", "HKEY_LOCAL_MACHINE")}]` ||
    data === undefined ||
    rest.some((line) => line !== "")
  ) {
    throw new Error(`Not a registry file: ${contents}`);
  }
  return {
    values: [{ name: "Policy", type: "REG_SZ", data: data.replace(/\\(["\\])/gu, "$1") }],
    subkeys: [],
  };
};

/** Keeps its last good copy between starts, in a home folder of its own. */
export const makePolicyMachine = async (download: Download) => {
  const layerHome = Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "cabricode-policy-",
      });
    }),
  );
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      layerHome,
      NodeCrypto.layer,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.promise(() => download(url)).pipe(
            Effect.map(({ status, text }) =>
              HttpClientResponse.fromWeb(request, new Response(text, { status })),
            ),
          ),
        ),
      ),
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  );
  /** What `cabricode policy show` prints of it. */
  const loaded = Effect.fnUntraced(function* (found: {
    readonly source: string;
    readonly document: ManagedPolicyDocument;
  }) {
    const policy = yield* ManagedPolicy.fromDocument(found.source, found.document);
    const { fingerprint } = (yield* ManagedPolicy.loadedPolicy(policy))!;
    const { document, summary, settings } = policy;
    return { document: document!, summary, settings, fingerprint };
  });
  return {
    /** Starts with this policy file. Rejects where the server would not start. */
    start: (policyJson: string) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const file = path.join(yield* HostProcess.HomeDirectory, "policy.json");
          yield* fs.writeFileString(file, policyJson);
          const document = (yield* readManagedPolicyFile(file))!;
          return yield* loaded(yield* resolveRemotePolicy({ source: file, document }, check, true));
        }),
      ),
    /** Starts with what this file puts into the registry of a Windows machine. */
    startOnWindows: (regFile: string) =>
      runtime.runPromise(
        readManagedPolicy("win32", [], check).pipe(
          Effect.flatMap((found) => loaded(found!)),
          Effect.provideService(WindowsRegistry, {
            readMachineKey: () => Effect.succeed(readRegFile(regFile)),
          }),
        ),
      ),
    stop: () => runtime.dispose(),
  };
};
