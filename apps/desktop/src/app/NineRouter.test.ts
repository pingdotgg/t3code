import { describe, expect, it } from "vite-plus/test";
import {
  readNineRouterLogsWithDeps,
  runNineRouterWithDeps,
  type NineRouterAdapterDeps,
} from "./NineRouter.ts";

describe("NineRouter launcher adapter", () => {
  it("invokes the native ninerouter-vault binary directly and decodes status and logs", async () => {
    const calls: Array<{
      readonly file: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string;
      readonly windowsHide: boolean;
    }> = [];
    const deps: NineRouterAdapterDeps = {
      launcherBinary: "C:/Users/example/.local/bin/ninerouter-vault.exe",
      vault: "D:/__CODING/personal/__my-vault",
      existsSync: () => true,
      run: async (file, args, options) => {
        calls.push({ file, args, cwd: options.cwd, windowsHide: options.windowsHide });
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              ok: true,
              owned: true,
              installed: true,
              version: "0.6.5",
              port: 929,
              baseUrl: "http://127.0.0.1:929",
              healthy: true,
              authenticated: true,
              running: true,
              apiKeyConfigured: true,
              verified: true,
            }),
          };
        }
        if (args[0] === "logs") {
          return {
            stdout: JSON.stringify({
              ok: true,
              lines: ["[9router] ready on 127.0.0.1:929"],
            }),
          };
        }
        throw new Error(`unexpected command: ${args[0]}`);
      },
    };

    const result = await runNineRouterWithDeps("status", deps);
    expect(result.error).toBeNull();
    expect(result.status?.version).toBe("0.6.5");
    expect(result.status?.running).toBe(true);
    expect(result.status?.healthy).toBe(true);

    const lines = await readNineRouterLogsWithDeps(deps);
    expect(lines).toEqual(["[9router] ready on 127.0.0.1:929"]);
    expect(calls).toEqual([
      {
        file: "C:/Users/example/.local/bin/ninerouter-vault.exe",
        args: ["status", "--vault", "D:/__CODING/personal/__my-vault"],
        cwd: "D:/__CODING/personal/__my-vault",
        windowsHide: true,
      },
      {
        file: "C:/Users/example/.local/bin/ninerouter-vault.exe",
        args: ["logs", "--vault", "D:/__CODING/personal/__my-vault"],
        cwd: "D:/__CODING/personal/__my-vault",
        windowsHide: true,
      },
    ]);
  });

  it("reports unavailable when the native ninerouter-vault binary is missing", async () => {
    let called = false;
    const deps: NineRouterAdapterDeps = {
      launcherBinary: "C:/Users/example/.local/bin/missing-ninerouter-vault.exe",
      vault: "D:/__CODING/personal/__my-vault",
      existsSync: () => false,
      run: async () => {
        called = true;
        return { stdout: "{}" };
      },
    };

    const result = await runNineRouterWithDeps("status", deps);
    expect(result.status).toBeNull();
    expect(result.error).toBe("Vault 9Router launcher is unavailable.");
    expect(called).toBe(false);
  });

  it("surfaces structured stderr errors from ninerouter-vault", async () => {
    const deps: NineRouterAdapterDeps = {
      launcherBinary: "C:/Users/example/.local/bin/ninerouter-vault.exe",
      vault: "D:/__CODING/personal/__my-vault",
      existsSync: () => true,
      run: async () => {
        const err = Object.assign(new Error("Command failed"), {
          stderr: JSON.stringify({ error: "vault path missing" }),
        });
        throw err;
      },
    };

    const result = await runNineRouterWithDeps("status", deps);
    expect(result.status).toBeNull();
    expect(result.error).toBe("vault path missing");
  });
});
