import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type SandboxEntry } from "@t3tools/contracts/sandbox";
import * as Option from "effect/Option";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import { CONTROL_PLANE_SANDBOX_HOST, isControlPlaneSandboxHost } from "../../state/sandbox-host";
import {
  EMPTY_NEW_SANDBOX_DRAFT,
  filterSandboxes,
  newSandboxEnsureInput,
  resolveSandboxHost,
  sandboxNameError,
  sandboxSourceLabel,
  sandboxStatusLabel,
  type SandboxHostCandidate,
} from "./sandbox-presentation";

function sandbox(overrides: Partial<SandboxEntry> & Pick<SandboxEntry, "name">): SandboxEntry {
  return {
    profile: "team",
    status: "awake",
    since: null,
    owner: null,
    repo: null,
    branch: null,
    kind: null,
    sshHost: null,
    hasT3Plugin: true,
    hasSshPlugin: false,
    ...overrides,
  };
}

function environment(id: string, label: string, phase = "connected"): SandboxHostCandidate {
  const environmentId = EnvironmentId.make(id);
  return {
    environmentId,
    label,
    connection: { phase },
    entry: {
      target: new RelayConnectionTarget({ environmentId, label }),
      profile: Option.none(),
      enabled: true,
    },
  };
}

describe("resolveSandboxHost", () => {
  const mac = environment("env-mac", "MacBook");
  const box = environment("env-box", "api-fix");
  const sandboxEnvironments = { "env-box": "api-fix" };

  it("asks the control plane directly when one is set, with no environment needed", () => {
    for (const environments of [[], [box, mac]]) {
      const result = resolveSandboxHost({
        environments,
        preferredEnvironmentId: "env-mac",
        sandboxEnvironments,
        controlPlaneUrl: "https://sbx.example.com",
      });
      expect(result.host).toEqual({
        environmentId: CONTROL_PLANE_SANDBOX_HOST,
        label: "sbx.example.com",
        displayLabel: "sbx.example.com",
        displayUrl: "https://sbx.example.com",
        controlPlane: true,
      });
      expect(isControlPlaneSandboxHost(result.host?.environmentId)).toBe(true);
    }
  });

  it("uses a host's server when no control plane is set", () => {
    const result = resolveSandboxHost({
      environments: [mac],
      preferredEnvironmentId: undefined,
      sandboxEnvironments,
      controlPlaneUrl: null,
    });
    expect(result.host).toBe(mac);
    expect(isControlPlaneSandboxHost(result.host?.environmentId)).toBe(false);
  });

  it("prefers a connected machine over a connected sandbox", () => {
    expect(
      resolveSandboxHost({
        environments: [box, mac],
        preferredEnvironmentId: undefined,
        sandboxEnvironments,
      }).host,
    ).toBe(mac);
  });

  it("keeps the chosen host while it is connected, even when it is a sandbox", () => {
    expect(
      resolveSandboxHost({
        environments: [mac, box],
        preferredEnvironmentId: "env-box",
        sandboxEnvironments,
      }).host,
    ).toBe(box);
  });

  it("falls back to a sandbox when no machine is connected", () => {
    const result = resolveSandboxHost({
      environments: [environment("env-mac", "MacBook", "offline"), box],
      preferredEnvironmentId: "env-mac",
      sandboxEnvironments,
    });
    expect(result.host).toBe(box);
    expect(result.candidates).toEqual([box]);
  });

  it("tries the chosen environment first, then machines, then sandboxes", () => {
    const other = environment("env-other", "Mac mini");
    expect(
      resolveSandboxHost({
        environments: [box, mac, other],
        preferredEnvironmentId: "env-other",
        sandboxEnvironments,
      }).candidates,
    ).toEqual([other, mac, box]);
  });

  it("passes over an environment that failed a sandbox request", () => {
    // A sandbox added from the account sheet is not known to be one, and its server has no sandbox API.
    const unknownSandbox = environment("env-unknown", "sbx-e2e");
    expect(
      resolveSandboxHost({
        environments: [unknownSandbox, mac],
        preferredEnvironmentId: undefined,
        sandboxEnvironments: {},
        failed: [unknownSandbox.environmentId],
      }).host,
    ).toBe(mac);
  });

  it("stays on the first environment when every one of them failed", () => {
    expect(
      resolveSandboxHost({
        environments: [mac, box],
        preferredEnvironmentId: undefined,
        sandboxEnvironments,
        failed: [mac.environmentId, box.environmentId],
      }).host,
    ).toBe(mac);
  });

  it("has no host when nothing is connected", () => {
    expect(
      resolveSandboxHost({
        environments: [environment("env-mac", "MacBook", "reconnecting")],
        preferredEnvironmentId: undefined,
        sandboxEnvironments: {},
      }).host,
    ).toBeNull();
  });
});

describe("filterSandboxes", () => {
  const sandboxes = [
    sandbox({ name: "zeta", status: "asleep", repo: "https://github.com/acme/web.git" }),
    sandbox({ name: "beta", status: "awake", branch: "fix/login" }),
    sandbox({ name: "alpha", status: "awake", profile: "gpu" }),
  ];
  const names = (filter: Parameters<typeof filterSandboxes>[0]["filter"], query = "") =>
    filterSandboxes({ sandboxes, filter, query }).map((entry) => entry.name);

  it("lists awake sandboxes first, then by name", () => {
    expect(names("all")).toEqual(["alpha", "beta", "zeta"]);
  });

  it("narrows to one status", () => {
    expect(names("asleep")).toEqual(["zeta"]);
    expect(names("awake")).toEqual(["alpha", "beta"]);
  });

  it("matches every search word against the name, profile, repository and branch", () => {
    expect(names("all", "acme WEB")).toEqual(["zeta"]);
    expect(names("all", "login")).toEqual(["beta"]);
    expect(names("all", "gpu alpha")).toEqual(["alpha"]);
    expect(names("all", "gpu beta")).toEqual([]);
  });

  it("leaves the status list it was given in its order", () => {
    filterSandboxes({ sandboxes, filter: "all", query: "" });
    expect(sandboxes.map((entry) => entry.name)).toEqual(["zeta", "beta", "alpha"]);
  });

  it("ranks sandboxes owned by preferredOwner first, then awake status and name", () => {
    const ownedSandboxes = [
      sandbox({ name: "alex-awake", owner: "alex", status: "awake" }),
      sandbox({ name: "cole-asleep", owner: "cole", status: "asleep" }),
      sandbox({ name: "cole-awake", owner: "cole", status: "awake" }),
    ];
    expect(
      filterSandboxes({
        sandboxes: ownedSandboxes,
        filter: "all",
        query: "",
        preferredOwner: "cole",
      }).map((entry) => entry.name),
    ).toEqual(["cole-awake", "cole-asleep", "alex-awake"]);
  });
});

describe("sandbox labels", () => {
  it("shows the profile, the repository without its host, and the branch", () => {
    expect(
      sandboxSourceLabel(
        sandbox({ name: "a", repo: "https://github.com/acme/web.git", branch: "main" }),
      ),
    ).toBe("team · acme/web · main");
    expect(sandboxSourceLabel(sandbox({ name: "a" }))).toBe("team");
  });

  it("adds how long a sandbox has been in its state when the host says", () => {
    expect(sandboxStatusLabel(sandbox({ name: "a", since: "2h" }), mSource)).toBe("Awake · 2h");
    expect(sandboxStatusLabel(sandbox({ name: "a", status: "asleep" }), mSource)).toBe("Asleep");
  });

  it("explains a name that cannot be used", () => {
    expect(sandboxNameError("api-fix", mSource)).toBeNull();
    expect(sandboxNameError("Api Fix", mSource)).toContain("lowercase");
    expect(sandboxNameError("a".repeat(32), mSource)).toContain("31");
  });
});

describe("newSandboxEnsureInput", () => {
  it("sends only the profile for an untouched form", () => {
    expect(newSandboxEnsureInput(EMPTY_NEW_SANDBOX_DRAFT, "team")).toEqual({
      mode: "new",
      profile: "team",
    });
  });

  it("trims what was typed and leaves out blank fields", () => {
    expect(
      newSandboxEnsureInput(
        {
          profile: "gpu",
          provider: null,
          name: " api-fix ",
          repo: " acme/web ",
          branch: "  ",
        },
        "gpu",
      ),
    ).toEqual({
      mode: "new",
      profile: "gpu",
      name: "api-fix",
      repo: "acme/web",
    });
  });

  it("asks for another provider only when the profile offers it, and not for its own", () => {
    const providers = [{ name: "modal" }, { name: "nitro" }];
    const draft = { ...EMPTY_NEW_SANDBOX_DRAFT, provider: "nitro" };
    expect(newSandboxEnsureInput(draft, "team", providers)).toEqual({
      mode: "new",
      profile: "team",
      provider: "nitro",
    });
    expect(newSandboxEnsureInput({ ...draft, provider: "modal" }, "team", providers)).toEqual({
      mode: "new",
      profile: "team",
    });
    expect(newSandboxEnsureInput({ ...draft, provider: "exe" }, "team", providers)).toEqual({
      mode: "new",
      profile: "team",
    });
  });
});
