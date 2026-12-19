import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { autoBalanceUpdateMachines, type BannerMachineInput } from "./versionSkew.ts";

const STUDIO = EnvironmentId.make("studio");
const LAPTOP = EnvironmentId.make("laptop");

const machine = (
  environmentId: EnvironmentId,
  serverVersion: string,
  state: BannerMachineInput["state"] = { status: "idle" },
): BannerMachineInput => ({
  environmentId,
  label: environmentId,
  serverVersion,
  selfUpdate: "respawn",
  installation: null,
  desktopAppUpdate: false,
  connected: true,
  canMaintain: true,
  managedPolicy: null,
  state,
});

const none = { session: [], stored: [] };

it("lists the project's machines behind this client, as apps/web's resolveVersionMismatch", () => {
  const listed = autoBalanceUpdateMachines(
    [machine(STUDIO, "0.1.12"), machine(LAPTOP, "0.1.13")],
    [STUDIO, LAPTOP],
    "0.1.13",
    none,
  );
  assert.deepStrictEqual(
    listed.map((entry) => [entry.environmentId, entry.targetVersion, entry.dismissKey]),
    [[STUDIO, "0.1.13", "studio:0.1.13:0.1.12"]],
  );
});

it("a mismatch dismissed in apps/web stays hidden, under its dismissal key", () => {
  assert.deepStrictEqual(
    autoBalanceUpdateMachines([machine(STUDIO, "0.1.12")], [STUDIO], "0.1.13", {
      session: [],
      stored: ["studio:0.1.13:0.1.12"],
    }),
    [],
  );
  // A newer client is a new mismatch, so the notice returns.
  assert.lengthOf(
    autoBalanceUpdateMachines([machine(STUDIO, "0.1.12")], [STUDIO], "0.1.14", {
      session: [],
      stored: ["studio:0.1.13:0.1.12"],
    }),
    1,
  );
});

it("running updates always show; a failed one hides once dismissed this session", () => {
  const failed = machine(STUDIO, "0.1.12", {
    status: "failed",
    targetVersion: "0.1.13",
    message: "boom",
  });
  const [listed] = autoBalanceUpdateMachines([failed], [STUDIO], "0.1.13", none);
  assert.isDefined(listed?.sessionKey);
  assert.deepStrictEqual(
    autoBalanceUpdateMachines([failed], [STUDIO], "0.1.13", {
      session: [listed?.sessionKey ?? ""],
      stored: [],
    }),
    [],
  );
  const running = machine(STUDIO, "0.1.13", {
    status: "running",
    stage: "downloading",
    targetVersion: "0.1.14",
  });
  assert.lengthOf(autoBalanceUpdateMachines([running], [STUDIO], "0.1.13", none), 1);
});
