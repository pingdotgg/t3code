// oxlint-disable effecttsgo/global-json-in-effect -- JSON string literals safely embed paths and arguments in generated JavaScript.
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ProcessRunner from "../processRunner.ts";
import { AGENT_DEVICE_VERSION, ARGENT_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { rawAsset } from "../rawAsset.ts";

export const deviceToolMaintenanceScript = rawAsset("device/deviceToolMaintenance.raw.cjs");

class DeviceToolMaintenanceError extends Schema.TaggedError<DeviceToolMaintenanceError>()(
  "DeviceToolMaintenanceError",
  {
    operation: Schema.Literal("prune"),
    tool: Schema.Literals(["hub", "agent", "argent"]),
    exitCode: Schema.NullOr(Schema.Int),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Device tool ${this.operation} failed for ${this.tool} (exit code ${this.exitCode ?? "unknown"}).`;
  }
}

const runMaintenance = Effect.fn("DeviceToolchain.maintenance")(function* (
  nodePath: string,
  script: string,
  operation: "prune",
  tool: PrunedTool,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner.run({
    command: nodePath,
    args: [
      "-e",
      deviceToolMaintenanceScript +
        "\n" +
        script +
        ".catch(error => { console.error(error.message); process.exitCode = 1; });",
    ],
  });
  if (result.code !== 0)
    return yield* new DeviceToolMaintenanceError({
      operation,
      tool,
      exitCode: result.code,
      cause: result,
    });
});

const PRUNED_TOOLS = {
  hub: ["expo-device-hub", DEVICE_HUB_VERSION],
  agent: ["agent-device", AGENT_DEVICE_VERSION],
  argent: ["@swmansion/argent", ARGENT_VERSION],
} as const;
type PrunedTool = keyof typeof PRUNED_TOOLS;

export const pruneLocalDeviceTools = Effect.fn("DeviceToolchain.prune")(function* (
  baseDir: string,
  nodePath: string,
  tool: PrunedTool,
) {
  const path = yield* Path.Path;
  yield* runMaintenance(
    nodePath,
    `pruneTools(${JSON.stringify(path.join(baseDir, "tools"))}, ${JSON.stringify([PRUNED_TOOLS[tool]])}, false)`,
    "prune",
    tool,
  );
});
