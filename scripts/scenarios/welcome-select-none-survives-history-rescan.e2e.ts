import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { environmentId, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Welcome keeps every project unselected after Select none and a rescan",
  WEB,
  async ({ t3, app, screen }) => {
    const origin = app.baseUrl ?? "";
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectory({ prefix: "welcome-" });
        const random = yield* SecureRandom.SecureRandom;
        const codexProject = path.join(root, "Codex demo");
        const piProject = path.join(root, "Pi demo");
        for (const cwd of [codexProject, piProject]) {
          yield* fs.makeDirectory(cwd);
          yield* run("git", ["init", "--quiet"], { cwd });
        }

        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const codexHome = path.join(root, "codex");
        const codexSessions = path.join(
          codexHome,
          "sessions",
          ...timestamp.slice(0, 10).split("-"),
        );
        const piSessions = path.join(root, "pi-sessions");
        yield* fs.makeDirectory(codexSessions, { recursive: true });
        yield* fs.makeDirectory(piSessions);
        const jsonl = (records: ReadonlyArray<object>) =>
          records.map((record) => JSON.stringify(record)).join("\n") + "\n";
        for (let index = 0; index < 3; index += 1) {
          yield* fs.writeFileString(
            path.join(codexSessions, `rollout-demo-${index}.jsonl`),
            jsonl([
              { type: "session_meta", payload: { id: yield* random.uuidV4(), cwd: codexProject } },
              {
                type: "event_msg",
                timestamp,
                payload: { type: "user_message", message: "Review this demo" },
              },
            ]),
          );
          yield* fs.writeFileString(
            path.join(piSessions, `demo-${index}.jsonl`),
            jsonl([
              {
                type: "session",
                version: 3,
                id: yield* random.uuidV4(),
                timestamp,
                cwd: piProject,
              },
              {
                type: "message",
                id: "a1",
                parentId: null,
                timestamp,
                message: { role: "user", content: "Review this demo" },
              },
            ]),
          );
        }

        const client = yield* rpcClient(T3_HOME, origin);
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("codex"),
            instance: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { homePath: codexHome },
            },
          },
        });
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("pi"),
            instance: {
              driver: ProviderDriverKind.make("pi"),
              enabled: false,
              environment: [
                { name: "PI_CODING_AGENT_SESSION_DIR", value: piSessions, sensitive: false },
              ],
            },
          },
        });

        const id = yield* environmentId(origin);
        yield* Effect.promise(async () => {
          await t3.open(`/welcome#projects:${id}`);
          await screen.getByText("1 of 1 selected", { exact: true }).waitFor();
          await screen.getByRole("button", "Select none", { exact: true }).tap();
          await screen.getByText("0 of 1 selected", { exact: true }).waitFor();
          await screen.getByRole("button", "Add more agents", { exact: true }).tap();
          await screen.getByRole("button", "Turn on: Pi", { exact: true }).tap();
          await screen.getByRole("checkbox", /^Pi demo/).waitFor();
          await app.screenshot("welcome-selection-after-rescan");
          await expect(screen.getByText(/^\d of 2 selected$/)).toHaveText("0 of 2 selected");
        });
      }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
    );
  },
);
