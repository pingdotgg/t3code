import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

import { mcpCommand } from "./mcp.ts";

const generate = (url: string, output: string) =>
  Command.runWith(mcpCommand, { version: "0.0.0" })([
    "codex-plugin",
    "--url",
    url,
    "--output",
    output,
  ]);

it.layer(NodeServices.layer)("Codex plugin setup", (it) => {
  it.effect("writes a named plugin bound to the literal URL and preserves existing output", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const local = path.join(root, "Codex plugin local");
      const remote = path.join(root, "Codex plugin remote");
      const localUrl = "http://127.0.0.1:3773/mcp";
      const remoteUrl = "https://rion.example.test/mcp";
      yield* generate(localUrl, local);
      yield* generate(remoteUrl, remote);

      function manifest(directory: string, file: string) {
        return fs.readFileString(path.join(directory, file)).pipe(Effect.map(JSON.parse));
      }
      const marketplace = yield* manifest(local, ".agents/plugins/marketplace.json");
      expect(marketplace).toEqual({
        name: "t3codejp-local",
        plugins: [{ name: "t3codejp", source: { source: "local", path: "./t3codejp" } }],
      });
      expect(yield* manifest(local, "t3codejp/.codex-plugin/plugin.json")).toMatchObject({
        name: "t3codejp",
        interface: { displayName: "T3CodeJP" },
        mcpServers: "./.mcp.json",
      });

      yield* generate(remoteUrl, local).pipe(Effect.flip);
      expect(yield* manifest(local, "t3codejp/.mcp.json")).toEqual({
        mcpServers: { t3codejp: { url: localUrl } },
      });
      expect(yield* manifest(remote, "t3codejp/.mcp.json")).toEqual({
        mcpServers: { t3codejp: { url: remoteUrl } },
      });
    }),
  );

  it.effect("rejects invalid MCP URLs without writing the directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const output = path.join(yield* fs.makeTempDirectoryScoped(), "unused");
      for (const url of [
        "${T3_MCP_URL}",
        "https://${T3_MCP_HOST}/mcp",
        "https://$T3_MCP_HOST/mcp",
        "https://{environment-address}/mcp",
        "http://192.168.1.10/mcp",
        "https://rion.example.test/connect-agent",
        "https://user:secret@rion.example.test/mcp",
        "https://rion.example.test/mcp?token=secret",
        "https://rion.example.test/mcp#token=secret",
      ]) {
        const error = yield* generate(url, output).pipe(Effect.flip);
        expect(error.message).toContain("Use the environment's HTTPS or loopback HTTP /mcp URL");
        expect(error.message).not.toContain("secret");
      }
      expect(yield* fs.exists(output)).toBe(false);
    }),
  );
});
