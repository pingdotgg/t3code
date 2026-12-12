import { assert, describe, it } from "@effect/vitest";

import { parsePiProcessesWidgetLines } from "./piProcesses.ts";

const SNAPSHOT = "PI_PROCESSES_SNAPSHOT:";
const PROCESS = "PI_PROCESS_JSON:";

const header = (count: number) => `${SNAPSHOT}${JSON.stringify({ version: 1, count })}`;
const processLine = (process: unknown) => `${PROCESS}${JSON.stringify(process)}`;

describe("parsePiProcessesWidgetLines", () => {
  it("rejects missing or versioned-out snapshots", () => {
    assert.isUndefined(parsePiProcessesWidgetLines([], SNAPSHOT, PROCESS));
    assert.isUndefined(
      parsePiProcessesWidgetLines(
        [`${SNAPSHOT}${JSON.stringify({ version: 2, count: 0 })}`],
        SNAPSHOT,
        PROCESS,
      ),
    );
  });

  it("decodes bounded redacted process entries and ignores malformed lines", () => {
    const snapshot = parsePiProcessesWidgetLines(
      [
        header(2),
        processLine({
          id: "proc-1",
          pid: 42,
          command: "npm run dev -- --token=secret-value",
          cwd: "/repo",
          startTime: 1_700_000_000_000,
          status: "running",
          outputTail: [
            { stream: "stdout", text: "one" },
            { stream: "stderr", text: "two" },
            { stream: "stdout", text: "three" },
            { stream: "stderr", text: "four" },
            { stream: "stdout", text: "five" },
          ],
        }),
        `${PROCESS}not json`,
        processLine({ id: "", status: "running" }),
      ],
      SNAPSHOT,
      PROCESS,
    );
    assert.lengthOf(snapshot?.processes ?? [], 1);
    const process = snapshot?.processes[0];
    assert.equal(process?.command, "npm run dev -- --token=[redacted]");
    assert.deepEqual(process?.outputTail, [
      { stream: "stdout", text: "one" },
      { stream: "stderr", text: "two" },
      { stream: "stdout", text: "three" },
      { stream: "stderr", text: "four" },
    ]);
  });

  it("caps output per process so one noisy process does not hide another's tail", () => {
    const snapshot = parsePiProcessesWidgetLines(
      [
        header(2),
        processLine({
          id: "proc-1",
          command: "one",
          status: "running",
          outputTail: [{ stream: "stdout", text: "x".repeat(700) }],
        }),
        processLine({
          id: "proc-2",
          command: "two",
          status: "running",
          outputTail: [{ stream: "stderr", text: "second tail" }],
        }),
      ],
      SNAPSHOT,
      PROCESS,
    );
    assert.equal(snapshot?.processes[0]?.outputTail[0]?.text.length, 240);
    assert.deepEqual(snapshot?.processes[1]?.outputTail, [
      { stream: "stderr", text: "second tail" },
    ]);
  });

  it("caps process count even if the publisher over-produces", () => {
    const lines = [
      header(20),
      ...Array.from({ length: 20 }, (_, index) =>
        processLine({ id: `proc-${index}`, command: `cmd ${index}`, status: "running" }),
      ),
    ];
    assert.lengthOf(parsePiProcessesWidgetLines(lines, SNAPSHOT, PROCESS)?.processes ?? [], 12);
  });
});
