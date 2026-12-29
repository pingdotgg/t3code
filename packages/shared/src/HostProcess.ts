import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeDgram from "node:dgram";
import * as NodeDns from "node:dns";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous executable probe at process spawn boundaries.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous executable probe at process spawn boundaries.
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";

export const Platform = Context.Reference<NodeJS.Platform>("@t3tools/shared/HostProcess/Platform", {
  defaultValue: () => process.platform,
});

export const Architecture = Context.Reference<NodeJS.Architecture>(
  "@t3tools/shared/HostProcess/Architecture",
  {
    defaultValue: () => process.arch,
  },
);

export const KernelRelease = Context.Reference<string>(
  "@t3tools/shared/HostProcess/KernelRelease",
  {
    defaultValue: () => NodeOS.release(),
  },
);

// Both defaults need the same process report. A failed read can be transient.
let cachedGlibcVersionRuntime: string | undefined;

// Without excludeNetwork, getReport() does a synchronous reverse DNS lookup per open socket.
function readGlibcVersionRuntime(): string | undefined {
  if (cachedGlibcVersionRuntime !== undefined) return cachedGlibcVersionRuntime;
  const report = process.report as (NodeJS.ProcessReport & { excludeNetwork: boolean }) | undefined;
  if (!report) return undefined;
  const excludeNetwork = report.excludeNetwork;
  try {
    report.excludeNetwork = true;
    const header = (report.getReport() as { header?: { glibcVersionRuntime?: unknown } }).header;
    if (typeof header?.glibcVersionRuntime !== "string") return undefined;
    cachedGlibcVersionRuntime = header.glibcVersionRuntime;
    return cachedGlibcVersionRuntime;
  } catch {
    return undefined;
  } finally {
    report.excludeNetwork = excludeNetwork;
  }
}

export const LinuxLibc = Context.Reference<"gnu" | "musl">(
  "@t3tools/shared/HostProcess/LinuxLibc",
  {
    defaultValue: () => (readGlibcVersionRuntime() === undefined ? "musl" : "gnu"),
  },
);

/** The running glibc, such as `2.39`; undefined off glibc. */
export const GlibcVersion = Context.Reference<string | undefined>(
  "@t3tools/shared/HostProcess/GlibcVersion",
  {
    defaultValue: readGlibcVersionRuntime,
  },
);

export const Hostname = Context.Reference<string>("@t3tools/shared/HostProcess/Hostname", {
  defaultValue: () => NodeOS.hostname(),
});

export const Username = Context.Reference<string | null>("@t3tools/shared/HostProcess/Username", {
  defaultValue: () => {
    try {
      return NodeOS.userInfo().username.trim() || null;
    } catch {
      return null;
    }
  },
});

export const HomeDirectory = Context.Reference<string>(
  "@t3tools/shared/HostProcess/HomeDirectory",
  {
    defaultValue: () => NodeOS.homedir(),
  },
);

export const Environment = Context.Reference<NodeJS.ProcessEnv>(
  "@t3tools/shared/HostProcess/Environment",
  {
    defaultValue: () => process.env,
  },
);

export const WorkingDirectory = Context.Reference<string>(
  "@t3tools/shared/HostProcess/WorkingDirectory",
  {
    defaultValue: () => process.cwd(),
  },
);

export const ExecutablePath = Context.Reference<string>(
  "@t3tools/shared/HostProcess/ExecutablePath",
  {
    defaultValue: () => process.execPath,
  },
);

export const Arguments = Context.Reference<ReadonlyArray<string>>(
  "@t3tools/shared/HostProcess/Arguments",
  {
    defaultValue: () => process.argv,
  },
);

/** Original shell command spelling; argv[0] and execPath instead identify the resolved binary. */
export const InvokedAs = Context.Reference<string>("@t3tools/shared/HostProcess/InvokedAs", {
  defaultValue: () => process.argv0,
});

export const IsExecutable = Context.Reference<boolean>("@t3tools/shared/HostProcess/IsExecutable", {
  defaultValue: () => NodeSea.isSea(),
});

export class HostnameLookupError extends Schema.TaggedError<HostnameLookupError>()(
  "HostnameLookupError",
  { hostname: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not resolve ${this.hostname}.`;
  }
}

/** Includes hostname-resolved addresses absent from interfaces, such as Debian's 127.0.1.1 used by Firefox locks. */
export const Addresses = Context.Reference<Effect.Effect<ReadonlySet<string>>>(
  "@t3tools/shared/HostProcess/Addresses",
  {
    // The enclosing operation owns the span for this inline handler.
    defaultValue: Effect.fnUntraced(function* () {
      const interfaces = Object.values(NodeOS.networkInterfaces())
        .flat()
        .flatMap((entry) => (entry ? [entry.address] : []));
      const hostname = NodeOS.hostname();
      const resolved = yield* Effect.tryPromise({
        try: () => NodeDns.promises.lookup(hostname, { all: true }),
        catch: (cause) => new HostnameLookupError({ hostname, cause }),
      }).pipe(
        Effect.map((entries) => entries.map((entry) => entry.address)),
        Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      );
      return new Set([...interfaces, ...resolved]);
    }),
  },
);

/**
 * Addresses on interfaces with no link-layer address: VPN and other tunnels
 * (macOS utun, WireGuard, tun), which no LAN peer reaches.
 */
export const TunnelAddresses = Context.Reference<Effect.Effect<ReadonlySet<string>>>(
  "@t3tools/shared/HostProcess/TunnelAddresses",
  {
    defaultValue: () =>
      Effect.sync(
        () =>
          new Set(
            Object.values(NodeOS.networkInterfaces())
              .flat()
              .flatMap((entry) =>
                entry && entry.mac === "00:00:00:00:00:00" ? [entry.address] : [],
              ),
          ),
      ),
  },
);

export const NetworkInterfaces = Context.Reference<
  () => ReturnType<typeof NodeOS.networkInterfaces>
>("@t3tools/shared/HostProcess/NetworkInterfaces", {
  defaultValue: () => NodeOS.networkInterfaces,
});

// A UDP connect only asks the OS for its route and sends nothing. The target is a documentation
// address, because a DNS server such as 1.1.1.1 can have its own route past a VPN.
const readInternetAddress = Effect.promise(async () => {
  const socket = NodeDgram.createSocket("udp4");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      // Without a route this callback gets the error and no "error" event follows.
      socket.connect(443, "192.0.2.1", (error?: Error) => (error ? reject(error) : resolve()));
    });
    return socket.address().address;
  } finally {
    socket.close();
  }
}).pipe(Effect.catchCause(() => Effect.undefined));

/** The local IPv4 address new internet connections use; undefined offline and on Windows. */
export const InternetAddress = Context.Reference<Effect.Effect<string | undefined>>(
  "@t3tools/shared/HostProcess/InternetAddress",
  {
    // Not tried on Windows yet: the UDP bind may make its firewall ask the user.
    defaultValue: () =>
      Effect.flatMap(isWindows, (windows) => (windows ? Effect.undefined : readInternetAddress)),
  },
);

export const AvailableMemoryBytes = Context.Reference<() => number>(
  "@t3tools/shared/HostProcess/AvailableMemoryBytes",
  { defaultValue: () => process.availableMemory },
);

export const TotalMemoryBytes = Context.Reference<() => number>(
  "@t3tools/shared/HostProcess/TotalMemoryBytes",
  {
    defaultValue: () => NodeOS.totalmem,
  },
);

export const UserId = Context.Reference<number | undefined>("@t3tools/shared/HostProcess/UserId", {
  defaultValue: () => process.getuid?.(),
});

export const isWindows = Effect.map(Platform, (platform) => platform === "win32");

/**
 * On macOS, prefer the bundled `<AppName> Helper.app` (`LSUIElement=true`) for
 * `ELECTRON_RUN_AS_NODE=1` workers so LaunchServices does not spawn duplicate Dock icons.
 */
export function resolveElectronNodeExecutable(
  execPath: string,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = NodeFS.existsSync,
): string {
  if (platform !== "darwin") return execPath;
  const macOsDir = NodePath.dirname(execPath);
  if (NodePath.basename(macOsDir) !== "MacOS") return execPath;
  const contentsDir = NodePath.dirname(macOsDir);
  if (NodePath.basename(contentsDir) !== "Contents") return execPath;
  const appName = NodePath.basename(execPath);
  if (!appName) return execPath;
  const helperName = `${appName} Helper`;
  const helperPath = NodePath.join(
    contentsDir,
    "Frameworks",
    `${helperName}.app`,
    "Contents",
    "MacOS",
    helperName,
  );
  return exists(helperPath) ? helperPath : execPath;
}
