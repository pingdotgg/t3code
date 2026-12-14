import * as NodeEvents from "node:events";

import { describe, expect, it } from "vite-plus/test";

import {
  attachConsoleStdin,
  interactiveStdin,
  type ConsoleStdinIo,
  type ConsoleStdinStream,
} from "./consoleStdin.ts";

class StubTtyReadStream extends NodeEvents.EventEmitter implements ConsoleStdinStream {
  readonly isTTY = true;
  readonly _readableState = { reading: true };
  readonly readStops: Array<true> = [];
  readonly _handle: { reading: boolean; readStop: () => void } = {
    reading: true,
    readStop: () => {
      this.readStops.push(true);
    },
  };
}

function makeFixture(overrides?: Partial<ConsoleStdinIo>) {
  const env: NodeJS.ProcessEnv = { T3CODE_DESKTOP_CLI_LAUNCHER: "1" };
  let opened = 0;
  let attachedStdin: ConsoleStdinStream | undefined;
  const io: ConsoleStdinIo = {
    platform: () => "win32",
    env,
    fstatSync: () => ({ isCharacterDevice: () => true }),
    openSync: () => {
      opened += 1;
      return 42;
    },
    closeSync: () => {},
    isatty: (fd) => fd !== 0,
    createReadStream: () => new StubTtyReadStream(),
    setStdin: (stdin) => {
      attachedStdin = stdin;
    },
    ...overrides,
  };
  return {
    io,
    env,
    openedCount: () => opened,
    attachedStdin: () => attachedStdin,
  };
}

describe("attachConsoleStdin", () => {
  it("reopens the console when Node replaces missing Windows stdin with NUL", () => {
    const fixture = makeFixture();

    expect(attachConsoleStdin(fixture.io)).toBe(42);
    expect(fixture.attachedStdin()?.isTTY).toBe(true);
    expect(interactiveStdin()).toBe(42);
    expect(fixture.env.T3CODE_DESKTOP_CLI_LAUNCHER).toBeUndefined();
  });

  it("preserves redirected pipe input", () => {
    const fixture = makeFixture({
      fstatSync: () => ({ isCharacterDevice: () => false }),
    });

    expect(attachConsoleStdin(fixture.io)).toBeUndefined();
    expect(fixture.attachedStdin()).toBeUndefined();
    expect(interactiveStdin()).toBe("inherit");
    expect(fixture.openedCount()).toBe(0);
  });

  it.each(["console input", "non-Windows"] as const)("leaves %s alone", (scenario) => {
    const fixture = makeFixture(
      scenario === "console input" ? { isatty: () => true } : { platform: () => "darwin" },
    );

    expect(attachConsoleStdin(fixture.io)).toBeUndefined();
    expect(interactiveStdin()).toBe("inherit");
    expect(fixture.openedCount()).toBe(0);
    expect(fixture.env.T3CODE_DESKTOP_CLI_LAUNCHER).toBeUndefined();
  });
});
