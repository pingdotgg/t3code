import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type SandboxEntry } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import { CONTROL_PLANE_SANDBOX_HOST, isControlPlaneSandboxHost } from "../../state/sandbox-host";
import {
  EMPTY_NEW_SANDBOX_DRAFT,
  filterSandboxes,
  newSandboxEnsureInput,
  projectSandboxImageInput,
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
    expect(sandboxStatusLabel(sandbox({ name: "a", since: "2h" }), m)).toBe("Awake · 2h");
    expect(sandboxStatusLabel(sandbox({ name: "a", status: "asleep" }), m)).toBe("Asleep");
  });

  it("explains a name that cannot be used", () => {
    expect(sandboxNameError("api-fix", m)).toBeNull();
    expect(sandboxNameError("Api Fix", m)).toContain("lowercase");
    expect(sandboxNameError("a".repeat(64), m)).toContain("63");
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
          baseImage: "node:24",
        },
        "gpu",
      ),
    ).toEqual({
      mode: "new",
      profile: "gpu",
      name: "api-fix",
      repo: "acme/web",
      baseImage: "node:24",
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

describe("projectSandboxImageInput", () => {
  it("adds nothing for a project with no sandbox image settings", () => {
    expect(projectSandboxImageInput(null)).toEqual({});
    expect(projectSandboxImageInput({ sandboxBaseImage: "  ", sandboxImageCommands: [] })).toEqual(
      {},
    );
  });

  it("sends the base image with its build commands", () => {
    expect(
      projectSandboxImageInput({
        sandboxBaseImage: " node:24 ",
        sandboxBaseImagePrebuilt: false,
        sandboxImageCommands: ["RUN apt-get update", "  "],
      }),
    ).toEqual({ baseImage: "node:24", imageCommands: ["RUN apt-get update"] });
  });

  it("leaves the build commands out for an image that is already built", () => {
    expect(
      projectSandboxImageInput({
        sandboxBaseImage: "im-123",
        sandboxBaseImagePrebuilt: true,
        sandboxImageCommands: ["RUN apt-get update"],
      }),
    ).toEqual({ baseImage: "im-123", baseImagePrebuilt: true });
  });

  it("ignores the already-built switch when no image is set", () => {
    expect(
      projectSandboxImageInput({ sandboxBaseImage: null, sandboxBaseImagePrebuilt: true }),
    ).toEqual({});
  });
});
