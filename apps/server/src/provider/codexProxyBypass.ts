import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

/** Adds loopback to a NO_PROXY list. T3's MCP endpoint is plain HTTP there, bearer token included. */
export const withLoopbackNoProxy = (list: string): string => {
  // curl and Python honor "*" only when it is the whole value.
  if (list.trim() === "*") return list;
  const entries = list.split(",").map((entry) => entry.trim());
  return [
    ...(list === "" ? [] : [list]),
    ...LOOPBACK_HOSTS.filter((host) => !entries.includes(host)),
  ].join(",");
};

// A copied Windows environment keeps its spelling, such as No_Proxy, but loses the lookup that
// ignores case.
const proxyVariable = (environment: NodeJS.ProcessEnv, name: string): string | undefined =>
  environment[name] ||
  environment[name.toLowerCase()] ||
  Object.entries(environment).find(([key, value]) => value && key.toUpperCase() === name)?.[1];

export const configuredNoProxy = (environment: NodeJS.ProcessEnv): string | undefined =>
  proxyVariable(environment, "NO_PROXY");

class WindowsProxyOverrideError extends Schema.TaggedError<WindowsProxyOverrideError>()(
  "WindowsProxyOverrideError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Windows proxy exceptions.";
  }
}

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

const HKEY_CURRENT_USER = -0x7fffffff;
const INTERNET_SETTINGS = String.raw`Software\Microsoft\Windows\CurrentVersion\Internet Settings`;
const RRF_RT_REG_SZ = 0x2;
const RRF_RT_REG_DWORD = 0x10;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;

/** The user's Windows proxy exceptions, `;`-separated; undefined while the system proxy is off. */
const readWindowsProxyOverride = (): string | undefined => {
  const getValue = (requireForKoffi("koffi") as typeof import("koffi"))
    .load("advapi32.dll")
    .func("__stdcall", "RegGetValueW", "int32", [
      "intptr_t",
      "str16",
      "str16",
      "uint32",
      "void *",
      "void *",
      "void *",
    ]);
  const read = (name: string, type: number, size: number): Buffer | undefined => {
    const data = Buffer.alloc(size);
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(size);
    const status: number = getValue(
      HKEY_CURRENT_USER,
      INTERNET_SETTINGS,
      name,
      type,
      null,
      data,
      bytes,
    );
    if (status === ERROR_FILE_NOT_FOUND) return undefined;
    if (status !== ERROR_SUCCESS) throw new Error(`Windows error ${status} reading ${name}`);
    return data.subarray(0, bytes.readUInt32LE());
  };
  if (!read("ProxyEnable", RRF_RT_REG_DWORD, 4)?.readUInt32LE()) return undefined;
  return (
    read("ProxyOverride", RRF_RT_REG_SZ, 64 * 1024)
      ?.toString("utf16le")
      .replaceAll("\0", "") ?? ""
  );
};

export const WindowsProxyOverride = Context.Reference<() => string | undefined>(
  "t3/provider/codexProxyBypass/WindowsProxyOverride",
  {
    defaultValue: () => readWindowsProxyOverride,
  },
);

/**
 * The NO_PROXY a Codex app-server needs to reach T3's MCP endpoint when its environment has none:
 * Codex falls back to the macOS or Windows system proxy. Undefined when it needs none.
 *
 * `forSystemProxy` means shells must not see it: Python ignores the system proxy when NO_PROXY has
 * a value. With proxy variables Python already does, so shells can inherit it.
 */
export const codexAddedNoProxy = Effect.fn("codexAddedNoProxy")(function* (
  environment: NodeJS.ProcessEnv,
) {
  if (configuredNoProxy(environment) !== undefined) return undefined;
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    const readOverride = yield* WindowsProxyOverride;
    const override = yield* Effect.try({
      try: readOverride,
      catch: (cause) => new WindowsProxyOverrideError({ cause }),
    }).pipe(
      Effect.map((value) => ({ value })),
      Effect.catch((error) => Effect.logWarning(error).pipe(Effect.as(undefined))),
    );
    // Codex reads Windows' exceptions only while NO_PROXY is empty, so it must carry them.
    if (override === undefined) return undefined;
    if (override.value !== undefined) {
      const entries = override.value.split(";").map((entry) => entry.trim());
      // The same translation Codex's HTTP client applies.
      return {
        value: withLoopbackNoProxy(entries.filter(Boolean).join(",").replaceAll("*.", "")),
        forSystemProxy: true,
      };
    }
  }
  const hasProxyVariable =
    proxyVariable(environment, "HTTP_PROXY") !== undefined ||
    proxyVariable(environment, "ALL_PROXY") !== undefined;
  return hasProxyVariable || platform === "darwin"
    ? { value: withLoopbackNoProxy(""), forSystemProxy: !hasProxyVariable }
    : undefined;
});
