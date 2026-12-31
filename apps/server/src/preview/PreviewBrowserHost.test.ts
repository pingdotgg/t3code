import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";

// What `ldd` printed for the pinned headless shell in a bare debian:trixie-slim container.
const LDD_IN_BARE_DEBIAN = `\tlinux-vdso.so.1 (0x00007ffd2d1f8000)
\tlibdl.so.2 => /lib/x86_64-linux-gnu/libdl.so.2 (0x00007f0c1b6a1000)
\tlibglib-2.0.so.0 => not found
\tlibnss3.so => not found
\tlibX11.so.6 => not found
\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f0c1b4c0000)
`;

const LOADER_ERROR =
  "chrome-headless-shell: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file: No such file or directory";

const hostReporting = (output: { readonly version: string; readonly ldd: string }) => {
  const commands: Array<string> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { command: name, args } = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      };
      commands.push([name, ...args].join(" "));
      const text = name === "ldd" ? output.ldd : output.version;
      const code = ChildProcessSpawner.ExitCode(text === LOADER_ERROR ? 127 : 0);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.make(new TextEncoder().encode(text)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, commands };
};

const diagnose = (input: {
  platform: NodeJS.Platform;
  output: string;
  ldd: string;
  version?: string;
  uid?: number;
  profile?: boolean;
}) => {
  const { spawner, commands } = hostReporting({
    ldd: input.ldd,
    version: input.version ?? LOADER_ERROR,
  });
  return PreviewBrowserHost.diagnoseLaunchFailure({
    executable: "/home/me/.t3/tools/chrome-headless-shell/linux64/154/chrome-headless-shell",
    output: input.output,
    setupCommand: "sudo t3 browser setup",
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readFileString: () => Effect.succeed("1\n"),
        exists: (path) =>
          Effect.succeed(path === PreviewBrowserHost.DEFAULT_PROFILE.path && !!input.profile),
      }),
    ),
    Effect.provideService(HostProcess.Platform, input.platform),
    Effect.provideService(HostProcess.UserId, input.uid ?? 1000),
    Effect.map((error) => ({ error, commands })),
  );
};

describe("diagnoseLaunchFailure", () => {
  it.effect("offers setup when AppArmor restricts user namespaces and the profile is missing", () =>
    Effect.gen(function* () {
      const { error } = yield* diagnose({
        platform: "linux",
        // Chrome's own abort on Ubuntu 26.04 with unprivileged user namespaces restricted.
        output: PreviewBrowserHost.NO_SANDBOX_SIGNATURE,
        ldd: "",
      });
      expect(error).toBeInstanceOf(PreviewBrowserHost.PreviewBrowserSandboxError);
      expect(error?.message).toContain("Run `sudo t3 browser setup` on the host");
    }),
  );

  it.effect("distinguishes host policy from a missing profile and running as root", () =>
    Effect.gen(function* () {
      const failure = {
        platform: "linux",
        output: PreviewBrowserHost.NO_SANDBOX_SIGNATURE,
        profile: true,
        ldd: "",
      } as const;
      const { error } = yield* diagnose(failure);
      expect(error).toBeInstanceOf(PreviewBrowserHost.PreviewBrowserSandboxError);
      expect(error?.message).toContain("container's host");
      expect(error?.message).not.toContain("browser setup");
      const root = yield* diagnose({ ...failure, uid: 0 });
      expect(root.error).toBeInstanceOf(PreviewBrowserHost.PreviewBrowserRootError);
    }),
  );

  it.effect("skips ldd when the browser can print its version", () =>
    Effect.gen(function* () {
      const { error, commands } = yield* diagnose({
        platform: "linux",
        output: "",
        version: "Chromium 159.0.8154.112",
        ldd: LDD_IN_BARE_DEBIAN,
      });
      expect(error).toBeUndefined();
      expect(commands).toEqual([expect.stringMatching(/ --version$/)]);
    }),
  );

  it.effect("names every library the loader cannot find", () =>
    Effect.gen(function* () {
      const { error } = yield* diagnose({
        platform: "linux",
        output: "error while loading shared libraries: libglib-2.0.so.0",
        ldd: LDD_IN_BARE_DEBIAN,
      });
      expect(error).toMatchObject({
        _tag: "PreviewBrowserLibrariesError",
        libraries: ["libglib-2.0.so.0", "libnss3.so", "libX11.so.6"],
      });
      expect(error?.message).toContain("Run `sudo t3 browser setup` on the host");
    }),
  );
});
