import { assert, it } from "@effect/vitest";
import { ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import {
  exportMcpServerSecretValues,
  importMcpServerSecretValues,
  planMcpServerSecrets,
} from "./mcpServerSecrets.ts";

const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const secret = (name: string, value: string) => ({ name, value, sensitive: true });
const http = (token: string) => ({
  transport: {
    type: "http",
    url: "https://notes.example/mcp",
    headers: [secret("Authorization", token), { name: "X-Team", value: "plain", sensitive: false }],
    oauth: { clientId: "mine", clientSecret: { value: `${token}-client`, sensitive: true } },
  },
});

it("moves a server's secrets by variable name into the environment owner's secret names", () => {
  // What saving these settings on the source environment puts in its secret store.
  const saved = planMcpServerSecrets(
    decodeSettings({}),
    decodeSettings({
      mcpServers: {
        notes: http("env-token"),
        local: { transport: { type: "stdio", command: "x", env: [secret("API_KEY", "key")] } },
      },
      projectSettingsOverrides: { project: { mcpServers: { notes: http("project-token") } } },
    }),
  );
  const written = saved.changes.flatMap((change) =>
    change.kind === "write" ? [{ name: change.secretName, value: change.value }] : [],
  );
  const secrets = new Map(written.map(({ name, value }) => [name, value]));

  const notes = exportMcpServerSecretValues(saved.settings, "notes", secrets);
  assert.deepStrictEqual(notes, {
    "header:Authorization": "env-token",
    "oauth:clientSecret": "env-token-client",
  });
  const local = exportMcpServerSecretValues(saved.settings, "local", secrets);
  assert.deepStrictEqual(local, { "env:API_KEY": "key" });

  const environmentOwned = written.filter(({ name }) => name.startsWith("mcp-env-"));
  assert.deepStrictEqual(
    [
      ...importMcpServerSecretValues("notes", notes),
      ...importMcpServerSecretValues("local", local),
    ],
    environmentOwned,
  );
  // A peer's payload can't name a kind of secret this environment doesn't have.
  assert.deepStrictEqual(importMcpServerSecretValues("notes", { "other:x": "v", x: "v" }), []);
});
