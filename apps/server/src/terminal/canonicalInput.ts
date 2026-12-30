import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

// Where `struct termios` keeps c_lflag and which bit is ICANON. Both differ per kernel, so only
// layouts checked against a real terminal are listed.
const localFlags = new Map([
  ["linux-x64", { offset: 12, icanon: 0x2 }],
  ["linux-arm64", { offset: 12, icanon: 0x2 }],
  ["darwin-x64", { offset: 24, icanon: 0x100 }],
  ["darwin-arm64", { offset: 24, icanon: 0x100 }],
]);
// Room to spare: the structs above take 60 bytes on Linux and 72 on macOS.
const TERMIOS_BYTES = 256;

/**
 * Reads whether the kernel still line-buffers a terminal's input from its PTY master descriptor.
 * `undefined` means this host cannot tell, so the caller has to ask `stty`.
 */
export function makeCanonicalInputReader(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  loadKoffi: () => Pick<typeof import("koffi"), "load"> = () => requireForKoffi("koffi"),
) {
  const flags = localFlags.get(`${platform}-${architecture}`);
  if (flags === undefined) return () => undefined;
  const termios = Buffer.alloc(TERMIOS_BYTES);
  const bind = () => {
    try {
      return loadKoffi().load(null).func("tcgetattr", "int", ["int", "void *"]);
    } catch {
      return null;
    }
  };
  let tcgetattr: ReturnType<typeof bind> | undefined;
  return (fd: number) => {
    if (tcgetattr === undefined) tcgetattr = bind();
    if (tcgetattr === null || tcgetattr(fd, termios) !== 0) return undefined;
    return (termios.readUInt32LE(flags.offset) & flags.icanon) !== 0;
  };
}
