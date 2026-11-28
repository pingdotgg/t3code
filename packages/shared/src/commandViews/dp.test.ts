// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { parseCommandView, summarizeCommandExecution } from "./registry.ts";

const fixtureText = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const digestOutput = fixtureText("dp-pair-digest.json");
const digestFixture = JSON.parse(digestOutput);
const initiativeOutput = fixtureText("dp-initiative-show.json");
const initiativeFixture = JSON.parse(initiativeOutput);

const DIGEST_COMMAND = "dp pair digest example-pair --json";
const INITIATIVE_COMMAND = "dp initiative show example-initiative --json";

const succeeded = (command: string, output: string) =>
  summarizeCommandExecution({ command, output, exitCode: 0, running: false });

describe("dp pair digest", () => {
  it("reads the captured digest's facts the summary relies on", () => {
    expect(digestFixture.sections.spend).toEqual(["spend: $187.29 / $920.00"]);
    expect(digestFixture.flags[0]).toBe("status-stale-4327m");
  });

  it("summarizes spend against the ceiling in whole dollars and the first flag", () => {
    expect(succeeded(DIGEST_COMMAND, digestOutput)).toEqual({
      view: "dp.pair.digest",
      subject: "example-pair",
      chips: [
        { fact: "spendUsd", count: 187, total: 920 },
        { fact: "flag", value: "status-stale-4327m", tone: "warning" },
      ],
    });
  });

  it("rounds spend to the nearest dollar", () => {
    const output = JSON.stringify({
      ...digestFixture,
      sections: { ...digestFixture.sections, spend: ["spend: $1,187.50 / $2,000.49"] },
    });
    expect(succeeded(DIGEST_COMMAND, output)?.chips[0]).toEqual({
      fact: "spendUsd",
      count: 1188,
      total: 2000,
    });
  });

  it.each([
    ["no flags", { flags: [] }],
    ["null flags", { flags: null }],
  ])("leaves out the flag chip with %s", (_case, patch) => {
    const output = JSON.stringify({ ...digestFixture, ...patch });
    expect(succeeded(DIGEST_COMMAND, output)?.chips).toEqual([
      { fact: "spendUsd", count: 187, total: 920 },
    ]);
  });

  it.each([
    ["missing", null],
    ["unreadable", ["spend: unknown"]],
  ])("leaves out the spend chip when the spend line is %s", (_case, spend) => {
    const output = JSON.stringify({
      ...digestFixture,
      sections: { ...digestFixture.sections, spend },
    });
    expect(succeeded(DIGEST_COMMAND, output)?.chips).toEqual([
      { fact: "flag", value: "status-stale-4327m", tone: "warning" },
    ]);
  });

  it("parses the captured digest into its view", () => {
    const view = parseCommandView(DIGEST_COMMAND, digestOutput);
    expect(view).toMatchObject({
      view: "dp.pair.digest",
      state: digestFixture.state,
      mode: digestFixture.mode,
      flags: digestFixture.flags,
      spend: { spentUsd: 187.29, ceilingUsd: 920 },
    });
    expect(view?.view === "dp.pair.digest" && view.sections).toContainEqual({
      name: "roles",
      lines: digestFixture.sections.roles,
    });
    expect(
      view?.view === "dp.pair.digest" &&
        view.sections.some((section) => section.name === "project"),
    ).toBe(false);
  });

  it("does not read a digest error as a digest", () => {
    expect(
      parseCommandView(DIGEST_COMMAND, fixtureText("dp-pair-digest-error.json")),
    ).toBeUndefined();
  });

  it("has no subject without a slug", () => {
    expect(succeeded("dp pair digest --json", digestOutput)?.subject).toBeUndefined();
  });

  it("does not match other pair subcommands", () => {
    expect(succeeded("dp pair status example-pair --json", digestOutput)).toBeUndefined();
  });
});

describe("dp initiative show", () => {
  it("reads the captured initiative's facts the view relies on", () => {
    expect(initiativeFixture.parts).toHaveLength(5);
    expect(initiativeFixture.waves).toHaveLength(3);
    expect(
      initiativeFixture.parts.some((part: { status: string }) => part.status === "merged"),
    ).toBe(false);
    expect(initiativeFixture.waves.some((wave: { closed: boolean }) => wave.closed)).toBe(false);
  });

  it("returns a view whose part count and merged count equal the fixture's", () => {
    expect(parseCommandView(INITIATIVE_COMMAND, initiativeOutput)).toMatchObject({
      view: "dp.initiative.show",
      slug: initiativeFixture.initiative.slug,
      title: initiativeFixture.initiative.title,
      closed: false,
      partCount: 5,
      mergedPartCount: 0,
      waveCount: 3,
      currentWave: 1,
    });
  });

  it("summarizes the current wave and merged parts", () => {
    expect(succeeded(INITIATIVE_COMMAND, initiativeOutput)).toEqual({
      view: "dp.initiative.show",
      subject: "example-initiative",
      chips: [
        { fact: "wave", count: 1, total: 3 },
        { fact: "mergedParts", count: 0, total: 5 },
      ],
    });
  });

  it("counts merged parts and moves past closed waves", () => {
    const output = JSON.stringify({
      ...initiativeFixture,
      parts: initiativeFixture.parts.map((part: { wave: number }) =>
        part.wave === 1 ? { ...part, status: "merged" } : part,
      ),
      waves: initiativeFixture.waves.map((wave: { number: number }) =>
        wave.number === 1 ? { ...wave, closed: true } : wave,
      ),
    });
    expect(parseCommandView(INITIATIVE_COMMAND, output)).toMatchObject({
      mergedPartCount: 2,
      currentWave: 2,
    });
    expect(succeeded(INITIATIVE_COMMAND, output)?.chips).toEqual([
      { fact: "wave", count: 2, total: 3 },
      { fact: "mergedParts", count: 2, total: 5 },
    ]);
  });

  it("shows the last wave once every wave has closed", () => {
    const output = JSON.stringify({
      ...initiativeFixture,
      waves: initiativeFixture.waves.map((wave: object) => ({ ...wave, closed: true })),
    });
    expect(succeeded(INITIATIVE_COMMAND, output)?.chips[0]).toEqual({
      fact: "wave",
      count: 3,
      total: 3,
    });
  });

  it("gives no chips for an initiative with no waves or parts", () => {
    const output = JSON.stringify({ ...initiativeFixture, parts: null, waves: null });
    expect(parseCommandView(INITIATIVE_COMMAND, output)).toMatchObject({
      partCount: 0,
      mergedPartCount: 0,
      waveCount: 0,
      currentWave: undefined,
    });
    expect(succeeded(INITIATIVE_COMMAND, output)?.chips).toEqual([]);
  });

  it("takes the subject from the output when the command names no initiative", () => {
    expect(succeeded("dp initiative show --json", initiativeOutput)?.subject).toBe(
      initiativeFixture.initiative.slug,
    );
  });

  it("keeps the command's slug as the subject while running", () => {
    expect(
      summarizeCommandExecution({
        command: "bash -lc 'dp initiative show example-initiative --json'",
        output: undefined,
        exitCode: undefined,
        running: true,
      }),
    ).toEqual({ view: "dp.initiative.show", subject: "example-initiative", chips: [] });
  });
});
