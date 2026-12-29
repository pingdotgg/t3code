import { describe, expect, it } from "vite-plus/test";

import { WINDOWS_PLAYER_SCRIPT, wavBytes } from "./WindowsVoicePlayer.ts";

describe("wavBytes", () => {
  it("wraps 16-bit mono PCM in a RIFF header Windows' SoundPlayer reads", () => {
    const wav = wavBytes(Int16Array.from([0, 1000, -1000]), 24_000);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const text = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
    expect(wav.byteLength).toBe(44 + 6);
    expect([text(0), text(8), text(12), text(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    expect(view.getUint32(4, true)).toBe(36 + 6);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint32(28, true)).toBe(48_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(6);
    expect([view.getInt16(46, true), view.getInt16(48, true)]).toEqual([1000, -1000]);
  });
});

describe("WINDOWS_PLAYER_SCRIPT", () => {
  it("plays each path it reads, in order, and deletes the file after", () => {
    expect(WINDOWS_PLAYER_SCRIPT).toContain("System.Media.SoundPlayer");
    expect(WINDOWS_PLAYER_SCRIPT).toContain("PlaySync()");
    expect(WINDOWS_PLAYER_SCRIPT).toContain("Remove-Item -LiteralPath");
  });
});
