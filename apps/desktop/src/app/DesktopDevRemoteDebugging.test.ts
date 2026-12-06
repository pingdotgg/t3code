import { assert, describe, it } from "@effect/vitest";

import {
  configureDevRemoteDebuggingSwitches,
  resolveDevRemoteDebuggingArgs,
  resolveDevRemoteDebuggingPort,
} from "./DesktopDevRemoteDebugging.ts";

function makeCommandLine(initialSwitches: ReadonlyArray<string> = []) {
  const switches = new Set(initialSwitches);
  const appended: Array<[string, string | undefined]> = [];
  return {
    appended,
    commandLine: {
      hasSwitch: (name: string) => switches.has(name),
      appendSwitch: (name: string, value?: string) => {
        switches.add(name);
        appended.push([name, value]);
      },
    },
  };
}

describe("DesktopDevRemoteDebugging", () => {
  describe("resolveDevRemoteDebuggingPort", () => {
    it.each([undefined, "", "   ", "0", " 0 "])(
      "defaults to ephemeral port 0 for %j",
      (rawValue) => {
        assert.equal(resolveDevRemoteDebuggingPort(rawValue), 0);
      },
    );

    it.each([
      { rawValue: "1", expected: 1 },
      { rawValue: "9222", expected: 9222 },
      { rawValue: " 9229 ", expected: 9229 },
      { rawValue: "65535", expected: 65535 },
    ])("accepts valid fixed port $rawValue", ({ rawValue, expected }) => {
      assert.equal(resolveDevRemoteDebuggingPort(rawValue), expected);
    });

    it.each([
      "off",
      "OFF",
      " false ",
      "disabled",
      "NONE",
      "-1",
      "65536",
      "00",
      "09222",
      "9222.5",
      "9222abc",
      "true",
      "garbage",
    ])("disables remote debugging for %j", (rawValue) => {
      assert.isNull(resolveDevRemoteDebuggingPort(rawValue));
    });
  });

  describe("resolveDevRemoteDebuggingArgs", () => {
    it("returns loopback ephemeral args in dev when the env override is unset", () => {
      assert.deepEqual(
        resolveDevRemoteDebuggingArgs({ VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" }),
        ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
      );
    });

    it("returns loopback fixed-port args when T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT is set", () => {
      assert.deepEqual(
        resolveDevRemoteDebuggingArgs({
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
          T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT: "9222",
        }),
        ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9222"],
      );
    });

    it.each([
      { label: "non-dev environment", env: {} },
      { label: "blank VITE_DEV_SERVER_URL", env: { VITE_DEV_SERVER_URL: "   " } },
      {
        label: "opt-out value",
        env: {
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
          T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT: "off",
        },
      },
      {
        label: "invalid port",
        env: {
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
          T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT: "99999",
        },
      },
    ])("returns no args for $label", ({ env }) => {
      assert.deepEqual(resolveDevRemoteDebuggingArgs(env), []);
    });
  });

  describe("configureDevRemoteDebuggingSwitches", () => {
    const devEnv = { VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" };

    it("applies loopback address and ephemeral port for unpackaged dev launches", () => {
      const { commandLine, appended } = makeCommandLine();
      const port = configureDevRemoteDebuggingSwitches({
        isPackaged: false,
        env: devEnv,
        commandLine,
      });

      assert.equal(port, 0);
      assert.deepEqual(appended, [
        ["remote-debugging-address", "127.0.0.1"],
        ["remote-debugging-port", "0"],
      ]);
    });

    it("never enables remote debugging for packaged builds even with dev env vars", () => {
      const { commandLine, appended } = makeCommandLine();
      const port = configureDevRemoteDebuggingSwitches({
        isPackaged: true,
        env: { ...devEnv, T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT: "9222" },
        commandLine,
      });

      assert.isNull(port);
      assert.deepEqual(appended, []);
    });

    it("never enables remote debugging for unpackaged production launches", () => {
      const { commandLine, appended } = makeCommandLine();
      const port = configureDevRemoteDebuggingSwitches({
        isPackaged: false,
        env: { T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT: "9222" },
        commandLine,
      });

      assert.isNull(port);
      assert.deepEqual(appended, []);
    });

    it("respects an explicit --remote-debugging-port CLI switch without duplicating flags", () => {
      const { commandLine, appended } = makeCommandLine(["remote-debugging-port"]);
      const port = configureDevRemoteDebuggingSwitches({
        isPackaged: false,
        env: { ...devEnv, T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT: "9222" },
        commandLine,
      });

      assert.isNull(port);
      assert.deepEqual(appended, []);
    });

    it("preserves an explicit --remote-debugging-address CLI switch while applying the port", () => {
      const { commandLine, appended } = makeCommandLine(["remote-debugging-address"]);
      const port = configureDevRemoteDebuggingSwitches({
        isPackaged: false,
        env: devEnv,
        commandLine,
      });

      assert.equal(port, 0);
      assert.deepEqual(appended, [["remote-debugging-port", "0"]]);
    });

    it("applies a fixed port from T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT", () => {
      const { commandLine, appended } = makeCommandLine();
      const port = configureDevRemoteDebuggingSwitches({
        isPackaged: false,
        env: { ...devEnv, T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT: "9333" },
        commandLine,
      });

      assert.equal(port, 9333);
      assert.deepEqual(appended, [
        ["remote-debugging-address", "127.0.0.1"],
        ["remote-debugging-port", "9333"],
      ]);
    });

    it.each(["off", "false", "disabled", "none", "invalid"])(
      "skips switches when T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT is %j",
      (value) => {
        const { commandLine, appended } = makeCommandLine();
        const port = configureDevRemoteDebuggingSwitches({
          isPackaged: false,
          env: { ...devEnv, T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT: value },
          commandLine,
        });

        assert.isNull(port);
        assert.deepEqual(appended, []);
      },
    );
  });
});
