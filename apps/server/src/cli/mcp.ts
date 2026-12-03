import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { PRODUCT_NAME, PRODUCT_SLUG } from "@t3tools/shared/productIdentity";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { MCP_HTTP_PATH } from "../httpCors.ts";

const pluginName = PRODUCT_SLUG;
const marketplaceName = `${pluginName}-local`;

function codexPluginFiles(url: string) {
  const manifests = {
    ".agents/plugins/marketplace.json": {
      name: marketplaceName,
      plugins: [{ name: pluginName, source: { source: "local", path: `./${pluginName}` } }],
    },
    [`${pluginName}/.codex-plugin/plugin.json`]: {
      name: pluginName,
      version: "1.0.0",
      description: `Connect Codex to a ${PRODUCT_NAME} environment.`,
      interface: { displayName: PRODUCT_NAME },
      mcpServers: "./.mcp.json",
    },
    [`${pluginName}/.mcp.json`]: { mcpServers: { [pluginName]: { url } } },
  };
  return Object.entries(manifests).map(([name, contents]) => ({
    name,
    contents: `${JSON.stringify(contents, null, 2)}\n`,
  }));
}

const codexPluginCommand = Command.make("codex-plugin", {
  url: Flag.String("url").pipe(Flag.withDescription("The selected environment's MCP URL.")),
  output: Flag.String("output").pipe(Flag.withDescription("A new local marketplace directory.")),
}).pipe(
  Command.withDescription(`Generate a local Codex plugin for one ${PRODUCT_NAME} MCP endpoint.`),
  Command.withHandler(({ url: input, output }) =>
    Effect.gen(function* () {
      const url = URL.parse(input);
      if (
        url === null ||
        /[${}]/u.test(url.hostname) ||
        (url.protocol !== "https:" &&
          !(url.protocol === "http:" && isLocalLoopbackHost(url.hostname))) ||
        url.href !== `${url.origin}${MCP_HTTP_PATH}`
      ) {
        return yield* new CliError.UserError({
          cause:
            "Use the environment's HTTPS or loopback HTTP /mcp URL, without credentials, a query, or a fragment.",
        });
      }

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const destination = path.resolve(output);
      yield* Effect.acquireUseRelease(
        fs.makeDirectory(destination),
        () =>
          Effect.forEach(
            codexPluginFiles(url.href),
            ({ name, contents }) =>
              Effect.gen(function* () {
                const file = path.join(destination, name);
                yield* fs.makeDirectory(path.dirname(file), { recursive: true });
                yield* fs.writeFileString(file, contents);
              }),
            { discard: true },
          ),
        (_, exit) =>
          exit._tag === "Failure"
            ? fs.remove(destination, { recursive: true, force: true }).pipe(Effect.ignore)
            : Effect.void,
      );
      yield* Console.log(`Created a Codex marketplace at ${destination}`);
    }),
  ),
);

export const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Set up outside agents to connect over MCP."),
  Command.withSubcommands([codexPluginCommand]),
);
