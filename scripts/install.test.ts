// @effect-diagnostics nodeBuiltinImport:off - Drives the real shell installer against a local GitHub fixture.
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  cliArchiveFileName,
  cliArchiveTarCommand,
  type CliArchivePlatformKey,
} from "@t3tools/shared/cliRelease";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** The launcher install.sh, `t3 install`, and `t3 update` write; exec by absolute path. */
const launcherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

const allArchiveKeys = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const satisfies ReadonlyArray<CliArchivePlatformKey>;

/** A release as the GitHub Releases API lists it, with names nested in its author and uploaders. */
const githubRelease = (
  version: string,
  archives: ReadonlyArray<CliArchivePlatformKey>,
  overrides: Record<string, unknown> = {},
) => ({
  url: `https://api.github.com/repos/YmSaki/t3codeJP/releases/${version}`,
  tag_name: `v${version}`,
  name: `T3CodeJP v${version}`,
  draft: false,
  prerelease: false,
  author: { login: "github-actions[bot]", name: `t3-${version}-darwin-arm64.tar.gz` },
  assets: ["SHA256SUMS", ...archives.map((key) => cliArchiveFileName(version, key))].map(
    (name) => ({ name, uploader: { login: "github-actions[bot]" }, state: "uploaded" }),
  ),
  body: "Release notes",
  ...overrides,
});

const nightlies = Array.from({ length: 100 }, (_, index) => ({
  tag_name: `v1.2.4-nightly.20261020.${200 - index}`,
}));

const mirrorCases = [
  { name: "without a query", query: "", fragment: "" },
  {
    name: "with encoded query values",
    query: "?fixture=installer&token=a%2Fb%2Bc%3D%26tail/",
    fragment: "",
  },
  {
    name: "with a fragment",
    query: "?fixture=installer&token=a%2Fb%2Bc%3D%26tail/",
    fragment: "#ignored-fragment/",
  },
];

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer home", () => {
  it("installs a relative home from a directory ending in a newline", async () => {
    const temporaryRoot = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-home-")),
    );
    const root = NodePath.join(temporaryRoot, "cwd\n");
    const homeName = "-custom home\\home\n";
    const home = NodePath.join(root, homeName);
    const version = "1.2.3";
    const target = NodePath.join(home, "runtime/versions", version);
    const launcher = NodePath.join(root, "bin/t3");
    try {
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await NodeFSP.writeFile(NodePath.join(target, "t3"), "#!/bin/sh\necho 't3 v1.2.3'\n", {
        mode: 0o755,
      });
      const install = () =>
        NodeChildProcess.spawnSync("sh", [NodePath.resolve(import.meta.dirname, "install.sh")], {
          cwd: root,
          env: {
            ...process.env,
            HOME: root,
            T3CODE_HOME: homeName,
            T3CODE_VERSION: version,
            T3CODE_INSTALL_BIN_DIR: NodePath.dirname(launcher),
            T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:1",
          },
          encoding: "utf8",
        });
      // The second run replaces the launcher the first wrote, newlines in its path and all.
      const first = install();
      expect(first.status, first.stdout + first.stderr).toBe(0);
      const { status, stdout, stderr } = install();
      expect(status, stdout + stderr).toBe(0);
      expect(stderr).toContain(`Installed T3CodeJP ${version}`);
      expect(await NodeFSP.readFile(launcher, "utf8")).toBe(
        launcherScript(NodePath.join(target, "t3")),
      );
      expect(
        NodeChildProcess.execFileSync(launcher, ["--version"], {
          cwd: NodeOS.tmpdir(),
          encoding: "utf8",
        }).trim(),
      ).toBe("t3 v1.2.3");
    } finally {
      await NodeFSP.rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});

// regression: #22490
describe.skipIf(!["linux", "win32"].includes(HostProcess.Platform.defaultValue()))(
  "installer channel lookup",
  () => {
    it.each([
      // regression: #32897
      ["stable", "1.2.4", 1],
      ["nightly", "1.2.4-nightly.20261020.201", 0],
      ["preview", "1.2.4-preview.20261019.50", 0],
    ])("finds %s %s behind other channels and %i HTTP 504s", async (channel, version, failures) => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-index-"));
      const target = NodePath.join(root, "home/runtime/versions", version);
      const requests: string[] = [];
      const server = NodeHttp.createServer((request, response) => {
        if (failures-- > 0) return response.writeHead(504).end();
        const url = new URL(request.url ?? "/", "http://fixture");
        requests.push(request.url ?? "");
        const body =
          url.pathname === "/YmSaki/t3codeJP/releases/latest" &&
          request.headers.accept === "application/json"
            ? { tag_name: "v1.2.3" }
            : url.pathname === "/repos/YmSaki/t3codeJP/releases"
              ? {
                  "1":
                    channel === "nightly"
                      ? nightlies.map((release) => ({
                          tag_name: release.tag_name.replace("nightly", "preview"),
                        }))
                      : nightlies,
                  "2": [
                    { tag_name: `v${version.replace("1.2.4", "1.2.5")}`, draft: true },
                    githubRelease(version, allArchiveKeys, { prerelease: channel !== "stable" }),
                    githubRelease("1.2.3", allArchiveKeys),
                  ],
                }[url.searchParams.get("page") ?? ""]
              : undefined;
        if (body === undefined) response.statusCode = 404;
        // The API pretty-prints and the installer reads it line by line.
        response.end(JSON.stringify(body ?? [], null, 2));
      });
      try {
        // An existing completed install isolates release resolution from archive downloads.
        await NodeFSP.mkdir(target, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const origin = `http://127.0.0.1:${address.port}`;
        const script =
          HostProcess.Platform.defaultValue() === "win32" ? "install.ps1" : "install.sh";
        const source = await NodeFSP.readFile(
          NodePath.resolve(import.meta.dirname, script),
          "utf8",
        );
        const installer = NodePath.join(root, script);
        await NodeFSP.writeFile(
          installer,
          source.replace(/https:\/\/(api\.)?github\.com/g, origin),
        );
        const { code, output } = await new Promise<{ code: number | null; output: string }>(
          (resolve, reject) => {
            const [command, args] =
              script === "install.sh"
                ? ["sh", [installer]]
                : [
                    "powershell.exe",
                    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer],
                  ];
            const child = NodeChildProcess.spawn(command, args, {
              env: {
                ...process.env,
                T3CODE_VERSION: "",
                T3CODE_CHANNEL: channel,
                T3CODE_HOME: NodePath.join(root, "home"),
                T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                // A wrong version must fail here instead of downloading a real release.
                T3CODE_RELEASE_BASE_URL: origin,
              },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          },
        );
        expect(code, output).toBe(0);
        expect(output).toContain(`Installed T3CodeJP ${version}`);
        expect(requests).toEqual([
          "/repos/YmSaki/t3codeJP/releases?per_page=100&page=1",
          "/repos/YmSaki/t3codeJP/releases?per_page=100&page=2",
        ]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

// A Windows-only release ships Windows and the Linux archives Windows embeds for WSL, no macOS one.
describe.skipIf(!["linux", "win32"].includes(HostProcess.Platform.defaultValue()))(
  "installer release for this platform",
  () => {
    const windowsOnly = ["win32-x64", "win32-arm64", "linux-x64", "linux-arm64"] as const;
    const cases =
      HostProcess.Platform.defaultValue() === "win32"
        ? [
            {
              host: `win32-${HostProcess.Architecture.defaultValue()}`,
              version: undefined,
              expected: "1.0.1",
            },
          ]
        : [
            { host: "darwin-arm64", version: undefined, expected: "1.0.0" },
            { host: "linux-x64", version: undefined, expected: "1.0.1" },
            { host: "darwin-arm64", version: "1.0.1", expected: undefined },
          ];
    it.each(cases)("on $host with version $version installs $expected", async (fixture) => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-platform-"));
      const requests: string[] = [];
      const server = NodeHttp.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://fixture");
        requests.push(url.pathname + url.search);
        if (url.pathname === "/repos/YmSaki/t3codeJP/releases") {
          const page =
            url.searchParams.get("page") === "1"
              ? [
                  // A newest release without any CLI archive is skipped on every platform.
                  githubRelease("1.0.2", []),
                  // A tagless object's assets must not carry over to the release after it.
                  { assets: [{ name: cliArchiveFileName("1.0.1", "darwin-arm64") }] },
                  githubRelease("1.0.1", windowsOnly),
                  githubRelease("1.0.0", allArchiveKeys),
                ]
              : [];
          return response.end(JSON.stringify(page, null, 2));
        }
        if (url.pathname === "/v1.0.1/SHA256SUMS") {
          return response.end(
            windowsOnly
              .map((key) => `${"0".repeat(64)}  ${cliArchiveFileName("1.0.1", key)}\n`)
              .join(""),
          );
        }
        response.writeHead(404).end();
      });
      try {
        if (fixture.expected !== undefined) {
          // An existing completed install isolates release resolution from archive downloads.
          const target = NodePath.join(root, "home/runtime/versions", fixture.expected);
          await NodeFSP.mkdir(target, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(target, ".install-complete"),
            `${fixture.expected}\n`,
          );
        }
        // install.sh detects the OS through uname; install.ps1 always runs on this Windows host.
        const tools = NodePath.join(root, "tools");
        await NodeFSP.mkdir(tools);
        const [os, machine] =
          fixture.host === "darwin-arm64" ? ["Darwin", "arm64"] : ["Linux", "x86_64"];
        await NodeFSP.writeFile(
          NodePath.join(tools, "uname"),
          `#!/bin/sh\ncase "$1" in -s) echo ${os} ;; -m) echo ${machine} ;; esac\n`,
          { mode: 0o755 },
        );
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const origin = `http://127.0.0.1:${address.port}`;
        const script =
          HostProcess.Platform.defaultValue() === "win32" ? "install.ps1" : "install.sh";
        const source = await NodeFSP.readFile(
          NodePath.resolve(import.meta.dirname, script),
          "utf8",
        );
        const installer = NodePath.join(root, script);
        await NodeFSP.writeFile(
          installer,
          source.replace(/https:\/\/(api\.)?github\.com/g, origin),
        );
        const [command, args] =
          script === "install.sh"
            ? ["sh", [installer]]
            : ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]];
        // Not spawnSync: the fixture server answers on this process's event loop.
        const { code, output } = await new Promise<{ code: number | null; output: string }>(
          (resolve, reject) => {
            const child = NodeChildProcess.spawn(command, args, {
              env: {
                ...process.env,
                ...(script === "install.sh" ? { PATH: `${tools}:${process.env.PATH ?? ""}` } : {}),
                T3CODE_CHANNEL: "stable",
                T3CODE_VERSION: fixture.version ?? "",
                T3CODE_HOME: NodePath.join(root, "home"),
                T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                T3CODE_RELEASE_BASE_URL: origin,
              },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          },
        );
        if (fixture.expected === undefined) {
          expect(code, output).not.toBe(0);
          expect(output).toContain(
            `t3 ${fixture.version} has no release archive for ${fixture.host}`,
          );
          expect(requests).toEqual([`/v${fixture.version}/SHA256SUMS`]);
        } else {
          expect(code, output).toBe(0);
          expect(output).toContain(`Installed T3CodeJP ${fixture.expected}`);
          expect(requests).toEqual(["/repos/YmSaki/t3codeJP/releases?per_page=100&page=1"]);
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "installer archive download",
  () => {
    it.each(
      [true, false].flatMap((published) => mirrorCases.map((mirror) => ({ ...mirror, published }))),
    )(
      "uses only fork archives $name, published=$published",
      async ({ published, query, fragment }) => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-archive-"));
        const arch = HostProcess.Architecture.defaultValue() === "arm64" ? "arm64" : "x64";
        const stem = `t3-1.2.3-linux-${arch}`;
        const archiveName = `${stem}.tar.gz`;
        const fork = `${query ? "/mirror/releases/download" : "/YmSaki/t3codeJP/releases/download"}/v1.2.3`;
        const upstream = "/pingdotgg/t3code/releases/download/v1.2.3";
        const assets = new Map<string, Buffer | string>();
        const requests: string[] = [];
        const server = NodeHttp.createServer((request, response) => {
          const url = request.url ?? "";
          requests.push(url);
          const body = assets.get(url);
          if (body !== undefined) return response.end(body);
          response.writeHead(404).end();
        });
        try {
          await NodeFSP.mkdir(NodePath.join(root, stem));
          for (const [origin, label] of [
            [upstream, "upstream"],
            [fork, "fork"],
          ] as const) {
            await NodeFSP.writeFile(
              NodePath.join(root, stem, "t3"),
              `#!/bin/sh\n[ "$1" = --version ] && echo "t3 v1.2.3" || echo "${label}"\n`,
              { mode: 0o755 },
            );
            const archive = NodeChildProcess.execFileSync("tar", ["-czf", "-", "-C", root, stem]);
            const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
            const suffix = origin === fork ? query : "";
            assets.set(`${origin}/SHA256SUMS${suffix}`, `${digest}  ${archiveName}\n`);
            if (origin === upstream || published)
              assets.set(`${origin}/${archiveName}${suffix}`, archive);
          }
          const upstreamLauncher = NodePath.join(root, ".local/bin/t3");
          await NodeFSP.mkdir(NodePath.dirname(upstreamLauncher), { recursive: true });
          await NodeFSP.writeFile(upstreamLauncher, "upstream launcher");
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const installer = NodePath.join(root, "install.sh");
          const source = await NodeFSP.readFile(
            NodePath.join(import.meta.dirname, "install.sh"),
            "utf8",
          );
          await NodeFSP.writeFile(
            installer,
            source.replaceAll("https://github.com", `http://127.0.0.1:${address.port}`),
          );
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn("sh", [installer], {
                env: {
                  ...process.env,
                  HOME: root,
                  T3CODE_CHANNEL: "",
                  T3CODE_VERSION: "1.2.3",
                  T3CODE_HOME: "",
                  T3CODE_INSTALL_BIN_DIR: "",
                  T3CODE_RELEASE_BASE_URL: query
                    ? `http://127.0.0.1:${address.port}/mirror/releases/download///${query}${fragment}`
                    : "",
                },
                stdio: ["ignore", "pipe", "pipe"],
              });
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          expect(requests).toEqual([
            `${fork}/SHA256SUMS${query}`,
            `${fork}/${archiveName}${query}`,
          ]);
          expect(await NodeFSP.readFile(upstreamLauncher, "utf8")).toBe("upstream launcher");
          const launcher = NodePath.join(root, ".t3codejp/cli-bin/t3");
          if (published) {
            expect(code, output).toBe(0);
            expect(NodeChildProcess.execFileSync(launcher, ["origin"], { encoding: "utf8" })).toBe(
              "fork\n",
            );
          } else {
            expect(code, output).not.toBe(0);
            expect(output).toContain(`could not download ${archiveName}`);
            await expect(NodeFSP.access(launcher)).rejects.toMatchObject({ code: "ENOENT" });
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")("installer release origin", () => {
  it("fails on a missing fork release even if upstream released the same version", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-origin-"));
    const requests: string[] = [];
    const server = NodeHttp.createServer((request, response) => {
      const path = request.url ?? "";
      requests.push(path);
      if (path.startsWith("/pingdotgg/t3code/releases/download/v1.2.3/")) {
        return response.end("upstream release contents");
      }
      response.writeHead(404).end();
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const installer = NodePath.join(root, "install.ps1");
      const source = await NodeFSP.readFile(
        NodePath.join(import.meta.dirname, "install.ps1"),
        "utf8",
      );
      await NodeFSP.writeFile(
        installer,
        source.replaceAll("https://github.com", `http://127.0.0.1:${address.port}`),
      );
      const { code, output } = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn(
            "powershell.exe",
            ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer],
            {
              env: {
                ...process.env,
                T3CODE_VERSION: "1.2.3",
                T3CODE_HOME: NodePath.join(root, "home"),
                T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                T3CODE_RELEASE_BASE_URL: "",
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        },
      );
      expect(code, output).not.toBe(0);
      expect(requests).toEqual(["/YmSaki/t3codeJP/releases/download/v1.2.3/SHA256SUMS"]);
      expect(output).toContain("has no release archive for");
      expect(output).not.toContain("npm install");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

/** Runs an installer for a version that is already unpacked, so only the t3 command step runs. */
async function installOver(input: {
  readonly script: "install.sh" | "install.ps1";
  readonly home: string;
  readonly binDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const target = NodePath.join(input.home, "runtime", "versions", "1.2.3");
  await NodeFSP.mkdir(target, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), "1.2.3\n");
  const installer = NodePath.resolve(import.meta.dirname, input.script);
  const [command, args] =
    input.script === "install.sh"
      ? ["sh", [installer]]
      : ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]];
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...process.env,
      T3CODE_CHANNEL: "",
      T3CODE_VERSION: "1.2.3",
      T3CODE_HOME: input.home,
      T3CODE_INSTALL_BIN_DIR: input.binDir,
      T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, target };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("install.sh t3 command", () => {
  it("replaces only this home's own launchers and prints a PATH command", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-link-"));
    try {
      const home = NodePath.join(root, "home");
      const binDir = NodePath.join(root, "bin");
      const link = NodePath.join(binDir, "t3");
      await NodeFSP.mkdir(binDir, { recursive: true });

      await NodeFSP.writeFile(link, "#!/bin/sh\necho mine\n");
      const foreign = await installOver({ script: "install.sh", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain(`another t3 is already at ${link}`);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");
      // Not even from inside the versions folder, where `.` would resolve into it.
      const fromVersions = await installOver({
        script: "install.sh",
        home,
        binDir,
        cwd: foreign.target,
      });
      expect(fromVersions.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");

      // A link that only looks like it points into versions (join() would normalize the ..).
      await NodeFSP.rm(link);
      await NodeFSP.mkdir(NodePath.join(home, "other"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(home, "other/t3"), "#!/bin/sh\n");
      await NodeFSP.symlink(`${home}/runtime/versions/../../other/t3`, link);
      const climbing = await installOver({ script: "install.sh", home, binDir });
      expect(climbing.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(`${home}/runtime/versions/../../other/t3`);

      // Only `<version>/t3` counts, not another program inside a version.
      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/helper"), link);
      const sibling = await installOver({ script: "install.sh", home, binDir });
      expect(sibling.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(
        NodePath.join(home, "runtime/versions/1.0.0/helper"),
      );

      // An upgrade over an older version's link, written through a symlinked T3 home.
      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/t3"), link);
      await NodeFSP.symlink(home, NodePath.join(root, "alias"));
      const upgrade = await installOver({
        script: "install.sh",
        home: NodePath.join(root, "alias"),
        binDir,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(root, "alias/runtime/versions/1.2.3/t3")),
      );
      expect(upgrade.output).toContain(
        `printf '\\n%s\\n' 'export PATH="$PATH:$HOME/bin"' >> ~/.zshrc`,
      );

      // Containers and CI often have no SHELL; `set -u` must not stop the installer there.
      const noShell = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, SHELL: undefined, PATH: "/usr/bin:/bin" },
      });
      expect(noShell.code, noShell.output).toBe(0);
      expect(noShell.output).toContain(`Add ${binDir} to your PATH`);

      // Its folder on PATH with a trailing slash is still this t3, not another one.
      const slashed = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, PATH: `${binDir}/:/usr/bin:/bin` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("Run t3 to use T3CodeJP here");

      // A relative folder is made absolute, so the PATH command never follows the working directory.
      const relative = await installOver({
        script: "install.sh",
        home,
        binDir: "bin",
        cwd: root,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(relative.code, relative.output).toBe(0);
      expect(relative.output).toContain(`'export PATH="$PATH:$HOME/bin"'`);

      // A launcher script someone edited is theirs now.
      const edited = `${launcherScript(NodePath.join(home, "runtime/versions/1.2.3/t3"))}# mine\n`;
      await NodeFSP.writeFile(link, edited);
      const overEdited = await installOver({ script: "install.sh", home, binDir });
      expect(overEdited.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(edited);

      await NodeFSP.rm(link);
      await NodeFSP.symlink(NodePath.join(home, "bin/t3"), link);
      const overDesktop = await installOver({
        script: "install.sh",
        home: `${home}//`,
        binDir: `${binDir}/`,
      });
      expect(overDesktop.code, overDesktop.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(home, "runtime/versions/1.2.3/t3")),
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")("install.ps1 t3 command", () => {
  it.each(mirrorCases)(
    "installs and reuses a checked archive $name in a bracketed home",
    async ({ query, fragment }) => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-brackets-"));
      const home = NodePath.join(root, "home[t3]");
      const versions = NodePath.join(home, "runtime", "versions");
      const target = NodePath.join(versions, "1.2.3");
      const sibling = NodePath.join(root, "homet", "runtime", "versions", "1.2.3");
      const binDir = NodePath.join(root, "bin[t3]");
      const stem = `t3-1.2.3-win32-${HostProcess.Architecture.defaultValue()}`;
      const archiveName = `${stem}.zip`;
      const requests: string[] = [];
      let published = false;
      let validChecksum = false;
      const server = NodeHttp.createServer();
      try {
        await NodeFSP.mkdir(NodePath.join(root, stem));
        await NodeFSP.copyFile(process.execPath, NodePath.join(root, stem, "t3.exe"));
        const archivePath = NodePath.join(root, archiveName);
        NodeChildProcess.execFileSync(cliArchiveTarCommand("win32", process.env), [
          "-a",
          "-cf",
          archivePath,
          "-C",
          root,
          stem,
        ]);
        const archive = await NodeFSP.readFile(archivePath);
        const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
        await NodeFSP.mkdir(sibling, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(sibling, ".install-complete"), "other install");
        await NodeFSP.writeFile(NodePath.join(sibling, "t3.exe"), "keep this executable");
        server.on("request", (request, response) => {
          requests.push(request.url ?? "");
          const url = new URL(request.url ?? "/", "http://fixture");
          if (url.search !== query) return response.writeHead(404).end();
          if (!published) return response.writeHead(404).end();
          response.end(
            url.pathname.endsWith("/SHA256SUMS")
              ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
              : archive,
          );
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        const install = () =>
          new Promise<{ code: number | null; output: string }>((resolve, reject) => {
            const child = NodeChildProcess.spawn(
              "powershell.exe",
              [
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                NodePath.join(import.meta.dirname, "install.ps1"),
              ],
              {
                env: {
                  // PowerShell 7's inherited module paths hide Windows PowerShell's modules.
                  ...Object.fromEntries(
                    Object.entries(process.env).filter(
                      ([key]) => key.toUpperCase() !== "PSMODULEPATH",
                    ),
                  ),
                  T3CODE_VERSION: "1.2.3",
                  T3CODE_HOME: home,
                  T3CODE_INSTALL_BIN_DIR: binDir,
                  T3CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}///${query}${fragment}`,
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            child.on("error", reject);
            child.on("close", (code) => resolve({ code, output }));
          });

        const missing = await install();
        expect(missing.code, missing.output).not.toBe(0);
        expect(missing.output).toContain("has no release archive for");
        expect(requests).toEqual([`/v1.2.3/SHA256SUMS${query}`]);
        expect(await NodeFSP.readdir(versions)).toEqual([]);

        published = true;
        const corrupt = await install();
        expect(corrupt.code, corrupt.output).not.toBe(0);
        expect(corrupt.output).toContain("checksum mismatch");
        expect(await NodeFSP.readdir(versions)).toEqual([]);

        validChecksum = true;
        const installed = await install();
        expect(installed.code, installed.output).toBe(0);
        expect(requests.slice(-2)).toEqual([
          `/v1.2.3/SHA256SUMS${query}`,
          `/v1.2.3/${archiveName}${query}`,
        ]);
        expect(await NodeFSP.readFile(NodePath.join(target, ".install-complete"), "utf8")).toBe(
          "1.2.3",
        );
        const command = NodeChildProcess.spawnSync(
          process.env.ComSpec ?? "cmd.exe",
          ["/d", "/s", "/c", `""${NodePath.join(binDir, "t3.cmd")}" --version"`],
          { encoding: "utf8", windowsVerbatimArguments: true, cwd: NodeOS.tmpdir() },
        );
        expect(command.status, command.stdout + command.stderr).toBe(0);
        expect(command.stdout.trim()).toBe(process.version);
        const downloaded = requests.length;
        const reused = await install();
        expect(reused.code, reused.output).toBe(0);
        expect(reused.output).toContain("already downloaded");
        expect(requests).toHaveLength(downloaded);
        expect(await NodeFSP.readdir(versions)).toEqual(["1.2.3"]);
        expect(await NodeFSP.readFile(NodePath.join(sibling, ".install-complete"), "utf8")).toBe(
          "other install",
        );
        expect(await NodeFSP.readFile(NodePath.join(sibling, "t3.exe"), "utf8")).toBe(
          "keep this executable",
        );
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("replaces only its own t3.cmd, also in non-ASCII and bracketed paths", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-ps1-"));
    try {
      // Windows PowerShell 5.1 reads files as ANSI by default and expands wildcards in paths.
      const home = NodePath.join(root, "José[t3]", ".t3");
      const binDir = NodePath.join(root, "bin[t3]");
      const shim = NodePath.join(binDir, "t3.cmd");
      await NodeFSP.mkdir(binDir, { recursive: true });

      const desktopShim = '@echo off\r\n"C:\\Program Files\\T3CodeJP\\T3CodeJP.exe" "x" %*\r\n';
      await NodeFSP.writeFile(shim, desktopShim);
      const foreign = await installOver({ script: "install.ps1", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain("another t3 is already at");
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(desktopShim);

      // A hand-edited wrapper may set its own environment; replacing it would drop that.
      const edited = `@echo off\r\nset "T3CODE_HOME=D:\\other"\r\n"${NodePath.join(home, "runtime", "versions", "1.0.0", "t3.exe")}" %*`;
      await NodeFSP.writeFile(shim, edited, "utf8");
      const wrapper = await installOver({ script: "install.ps1", home, binDir });
      expect(wrapper.code).not.toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(edited);

      const climbing = `@echo off\r\n"${NodePath.join(home, "runtime", "versions")}\\..\\other\\t3.exe" %*`;
      await NodeFSP.writeFile(shim, climbing, "utf8");
      const outside = await installOver({ script: "install.ps1", home, binDir });
      expect(outside.code).not.toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(climbing);

      const older = NodePath.join(home, "runtime", "versions", "1.0.0", "t3.exe");
      await NodeFSP.writeFile(shim, `@echo off\r\n"${older}" %*`, "utf8");
      const upgrade = await installOver({ script: "install.ps1", home, binDir });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toContain(
        NodePath.join(upgrade.target, "t3.exe"),
      );

      const again = await installOver({ script: "install.ps1", home, binDir });
      expect(again.code, again.output).toBe(0);

      const upstream = await NodeFSP.readFile(shim, "utf8");
      const isolated = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { T3CODE_INSTALL_BIN_DIR: "" },
      });
      expect(isolated.code, isolated.output).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(home, "cli-bin", "t3.cmd"), "utf8")).toContain(
        NodePath.join(isolated.target, "t3.exe"),
      );
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(upstream);

      // Another t3 first on PATH still runs, so the installer names this one in full.
      const otherBin = NodePath.join(root, "other");
      await NodeFSP.mkdir(otherBin);
      await NodeFSP.writeFile(NodePath.join(otherBin, "t3.cmd"), "@echo off\r\n");
      // Windows spells it Path; a second PATH key would be ambiguous.
      const pathKey =
        Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
      const shadowed = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { [pathKey]: `${otherBin};${process.env[pathKey] ?? ""}` },
      });
      expect(shadowed.code, shadowed.output).toBe(0);
      expect(shadowed.output).toContain(
        `Another t3 at ${NodePath.join(otherBin, "t3.cmd")} runs first`,
      );

      // Its own folder on PATH with a trailing separator is already on PATH.
      const slashed = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("to use T3CodeJP here");
      // The same when the install folder itself is given with a trailing separator.
      const bothSlashed = await installOver({
        script: "install.ps1",
        home,
        binDir: `${binDir}\\`,
        env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
      });
      expect(bothSlashed.code, bothSlashed.output).toBe(0);
      expect(bothSlashed.output).toContain("to use T3CodeJP here");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer checksum", () => {
  it.each(
    ["home\\data", "home\ndata"].flatMap((homeName) =>
      [true, false].map((validChecksum) => ({ homeName, validChecksum })),
    ),
  )(
    "verifies home $homeName with valid checksum $validChecksum",
    async ({ homeName, validChecksum }) => {
      const availableTools = ["sha256sum", "shasum"].filter(
        (tool) =>
          NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", tool]).status === 0,
      );
      expect(availableTools.length).toBeGreaterThan(0);
      for (const checksumTool of availableTools) {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-checksum-"));
        const home = NodePath.join(root, homeName);
        const version = "1.2.3";
        const stem = `t3-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const server = NodeHttp.createServer();
        try {
          const tools = NodePath.join(root, "tools");
          await NodeFSP.mkdir(tools);
          for (const command of [
            "sh",
            "uname",
            "tar",
            "gzip",
            "cut",
            "curl",
            "grep",
            "mkdir",
            "mktemp",
            "rm",
            "mv",
            "ln",
            "chmod",
            "sed",
            checksumTool,
          ]) {
            const executable = NodeChildProcess.execFileSync(
              "sh",
              ["-c", 'command -v "$1"', "sh", command],
              { encoding: "utf8" },
            ).trim();
            await NodeFSP.symlink(executable, NodePath.join(tools, command));
          }
          await NodeFSP.mkdir(NodePath.join(root, stem));
          await NodeFSP.writeFile(
            NodePath.join(root, stem, "t3"),
            "#!/bin/sh\necho 't3 v1.2.3'\n",
            { mode: 0o755 },
          );
          const archivePath = NodePath.join(root, archiveName);
          NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
          const archive = await NodeFSP.readFile(archivePath);
          const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
          server.on("request", (request, response) => {
            response.end(
              request.url?.endsWith("/SHA256SUMS")
                ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
                : archive,
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    PATH: tools,
                    T3CODE_VERSION: version,
                    T3CODE_HOME: home,
                    T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                    T3CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          const versions = NodePath.join(home, "runtime/versions");
          if (validChecksum) {
            expect(code, `${checksumTool}: ${output}`).toBe(0);
            expect(
              await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
            ).toBe("1.2.3\n");
            expect(
              NodeChildProcess.execFileSync(NodePath.join(root, "bin/t3"), ["--version"], {
                encoding: "utf8",
              }).trim(),
            ).toBe("t3 v1.2.3");
          } else {
            expect(code).not.toBe(0);
            expect(output).toContain("checksum mismatch");
            expect(output).not.toContain("Installed T3CodeJP");
            expect(await NodeFSP.readdir(versions)).toEqual([]);
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    },
  );
});

// regression: #38234
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("concurrent installers", () => {
  it("publishes one runtime without nesting the other install's staging directory", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-concurrent-"));
    const version = "1.2.3";
    const stem = `t3-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
    const archiveName = `${stem}.tar.gz`;
    const target = NodePath.join(root, "home/runtime/versions", version);
    const waiting = new Map<string, NodeHttp.ServerResponse>();
    const server = NodeHttp.createServer();
    try {
      const tools = NodePath.join(root, "tools");
      await NodeFSP.mkdir(tools);
      await NodeFSP.mkdir(NodePath.join(root, stem));
      await NodeFSP.writeFile(NodePath.join(root, stem, "t3"), "#!/bin/sh\necho 't3 v1.2.3'\n", {
        mode: 0o755,
      });
      const archivePath = NodePath.join(root, archiveName);
      NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
      const archive = await NodeFSP.readFile(archivePath);
      const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
      server.on("request", (request, response) => {
        if (request.url?.startsWith("/ready/")) {
          waiting.set(request.url.slice(7), response);
          if (waiting.size === 2) waiting.get("first")!.end("go");
        } else if (request.url === "/published") {
          waiting.get("second")!.end("go");
          response.end("ok");
        } else {
          response.end(
            request.url?.endsWith("/SHA256SUMS") ? `${digest}  ${archiveName}\n` : archive,
          );
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const realMv = NodeChildProcess.execFileSync("sh", ["-c", "command -v mv"], {
        encoding: "utf8",
      }).trim();
      // Hold publication until both installers have removed the destination, then let them rename in order.
      const wrapper = NodePath.join(tools, "mv.mjs");
      await NodeFSP.writeFile(
        wrapper,
        `
import { execFileSync } from 'node:child_process';
await fetch(process.env.T3_TEST_ORIGIN + '/ready/' + process.env.T3_TEST_INSTALLER);
execFileSync(${JSON.stringify(realMv)}, process.argv.slice(2));
if (process.env.T3_TEST_INSTALLER === 'first') await fetch(process.env.T3_TEST_ORIGIN + '/published');
`,
      );
      await NodeFSP.writeFile(
        NodePath.join(tools, "mv"),
        `#!/bin/sh\nexec '${process.execPath}' '${wrapper}' "$@"\n`,
        { mode: 0o755 },
      );
      const install = (id: string) =>
        new Promise<{ code: number | null; output: string }>((resolve, reject) => {
          const child = NodeChildProcess.spawn(
            "sh",
            [NodePath.join(import.meta.dirname, "install.sh")],
            {
              env: {
                ...process.env,
                PATH: `${tools}:${process.env.PATH}`,
                T3CODE_VERSION: version,
                T3CODE_HOME: NodePath.join(root, "home"),
                T3CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin", id),
                T3CODE_RELEASE_BASE_URL: origin,
                T3_TEST_ORIGIN: origin,
                T3_TEST_INSTALLER: id,
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        });
      const results = await Promise.all([install("first"), install("second")]);
      for (const result of results) expect(result.code, result.output).toBe(0);
      expect(
        (await NodeFSP.readdir(target)).filter((name) => name.startsWith(".staging-")),
        "concurrent installs must not leave a nested runtime",
      ).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
