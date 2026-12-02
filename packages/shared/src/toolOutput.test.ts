import { describe, expect, it } from "vite-plus/test";

import {
  compactDynamicToolOutput,
  compactT3McpToolOutput,
  MAX_TOOL_OUTPUT_IMAGES,
  mcpToolResultOutput,
  SEND_TO_USER_MAX_LENGTH,
  sentMessageFromToolItem,
  toolOutputImages,
  courseOutlineFromToolItem,
  courseOutlineMessageId,
  lessonCardFromToolItem,
  toolOutputIndicatesFailure,
} from "./toolOutput.ts";

describe("compactDynamicToolOutput", () => {
  it("extracts IDs through the MCP result envelopes used by T3 summaries", () => {
    const metadata = { threadId: "thread-1", messageId: "message-1" };
    const json = JSON.stringify({ ...metadata, response: "Private response body" });
    for (const value of [
      { ...metadata, response: "Private response body" },
      { structuredContent: JSON.parse(json), content: "Ignored alternative body" },
      [{ type: "text", text: json }],
      { content: [{ text: { text: json } }], isError: false },
      json,
    ]) {
      expect(compactDynamicToolOutput(value)).toEqual(metadata);
    }
  });

  it("keeps a send_to_user message up to its limit, even in 3-byte characters", () => {
    const longest = "界".repeat(SEND_TO_USER_MAX_LENGTH);
    for (const sentMessage of ["Draft:\n\n> Hi Sam,", longest]) {
      const json = JSON.stringify({ sentMessage, message: "Shown to the user." });
      expect(compactDynamicToolOutput([{ type: "text", text: json }])).toEqual({ sentMessage });
    }
    expect(compactDynamicToolOutput({ sentMessage: `${longest}界` })).toBeUndefined();
    // OpenCode 2 Code Mode reports a script's nested send_to_user call as one `execute` item.
    const output = JSON.stringify({ sentMessage: "Draft", message: "Shown to the user." });
    expect(sentMessageFromToolItem({ toolName: "execute", output })).toBe("Draft");
    expect(compactT3McpToolOutput("t3-code.send_to_user", output)).toEqual({
      sentMessage: "Draft",
    });
    expect(
      compactT3McpToolOutput("t3-code.preview_recording_stop", {
        structuredContent: { id: "thread-rec-1", path: "/tmp/rec.webm" },
      }),
    ).toEqual({ id: "thread-rec-1" });
    expect(
      compactT3McpToolOutput("t3-code.preview_recording_stop", { isError: true, id: "ignored" }),
    ).toEqual({ isError: true });
    expect(compactT3McpToolOutput("other.send_to_user", output)).toBeUndefined();
  });

  it("keeps nested thread identity and scalar task IDs without result bodies", () => {
    const output = {
      thread: { threadId: "thread-1", messages: ["Private message"] },
      taskId: "task-1",
      scheduledTaskId: "scheduled-1",
      status: "failed",
      summary: "A child failed; the tool itself succeeded.",
      unlinked: [{ repository: "acme/app", state: "merged", numbers: [1] }],
      unlinkedCount: 1,
      linkedCount: 2,
    };
    expect(compactDynamicToolOutput(output)).toEqual({
      thread: { threadId: "thread-1" },
      taskId: "task-1",
      scheduledTaskId: "scheduled-1",
      linkedCount: 2,
      unlinkedCount: 1,
    });
    expect(output.thread.messages).toEqual(["Private message"]);
  });

  it("keeps explicit envelope failure while dropping error text and arbitrary output", () => {
    for (const failure of [
      { isError: true },
      { is_error: true },
      { _tag: "OrchestratorMcpFailure" },
      { error: { message: "Private error" } },
    ]) {
      expect(
        compactDynamicToolOutput({
          ...failure,
          structuredContent: { threadId: "thread-1", error: "Private details" },
        }),
      ).toEqual({ isError: true, threadId: "thread-1" });
    }
    expect(compactDynamicToolOutput("Private plain text")).toBeUndefined();
    expect(compactDynamicToolOutput({ result: { body: "Private result" } })).toBeUndefined();
  });

  it("uses the first result data but combines explicit failure flags across content blocks", () => {
    expect(
      compactDynamicToolOutput([
        { text: JSON.stringify({ threadId: "first" }) },
        { text: JSON.stringify({ threadId: "second", isError: true, error: "Private error" }) },
      ]),
    ).toEqual({ threadId: "first", isError: true });
    expect(
      compactDynamicToolOutput([{ text: "{}" }, { text: JSON.stringify({ threadId: "second" }) }]),
    ).toBeUndefined();
  });

  it("keeps complete thread creation batches and rollback markers without row bodies", () => {
    expect(
      compactDynamicToolOutput({
        threads: [
          { threadId: "created", status: "running", messages: ["Private message"] },
          { threadId: "reverted", status: "rolled_back", error: "Private error" },
          { status: "rolled_back" },
        ],
      }),
    ).toEqual({
      threads: [
        { threadId: "created" },
        { threadId: "reverted", status: "rolled_back" },
        { status: "rolled_back" },
      ],
    });
    expect(compactDynamicToolOutput({ threadId: "reverted", status: "rolled_back" })).toEqual({
      threadId: "reverted",
      status: "rolled_back",
    });
    expect(compactDynamicToolOutput({ threads: [] })).toEqual({ threads: [] });
  });

  it("omits incomplete or oversized creation evidence instead of returning a partial count", () => {
    for (const threads of [
      [{ threadId: "known" }, { title: "No confirmed ID" }],
      Array.from({ length: 101 }, (_, index) => ({ threadId: `thread-${index}` })),
      Array.from({ length: 100 }, (_, index) => ({ threadId: `${index}`.padEnd(256, "x") })),
      [{ threadId: "x".repeat(257) }],
    ]) {
      expect(
        compactDynamicToolOutput({
          threadId: "must-not-be-counted-as-one",
          status: "rolled_back",
          taskId: "task-1",
          threads,
        }),
      ).toEqual({ taskId: "task-1" });
    }
    const normalBatch = {
      threads: Array.from({ length: 100 }, (_, index) => ({
        threadId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      })),
    };
    expect(compactDynamicToolOutput(normalBatch)).toEqual(normalBatch);
    expect(
      new TextEncoder().encode(JSON.stringify(compactDynamicToolOutput(normalBatch))).byteLength,
    ).toBeLessThanOrEqual(8_192);
  });

  it("bounds parsing and envelope scanning while preserving an outer failure marker", () => {
    const oversizedJson = JSON.stringify({ threadId: "hidden", body: "😄".repeat(5_000) });
    for (const content of [
      "x".repeat(1_000_000),
      oversizedJson,
      Array.from({ length: 33 }, () => ({ text: JSON.stringify({ threadId: "hidden" }) })),
      { content: { content: { content: { content: { threadId: "too-deep" } } } } },
    ]) {
      expect(compactDynamicToolOutput({ isError: true, content })).toEqual({ isError: true });
    }
    expect(compactDynamicToolOutput({ threadId: "known", body: "x".repeat(1_000_000) })).toEqual({
      threadId: "known",
    });
  });

  it("keeps pull request summary outcomes without private details", () => {
    expect(
      compactDynamicToolOutput({
        number: 42,
        url: "https://github.com/acme/app/pull/42",
        created: false,
        state: "merged",
      }),
    ).toEqual({ created: false, state: "merged" });
    expect(
      compactDynamicToolOutput({
        guides: [
          { number: 1, outcome: "started", detail: null },
          { number: 2, outcome: "failed", detail: "Private error" },
        ],
        checks: [{ name: "external", rerun: false, detail: "Private refusal" }],
      }),
    ).toEqual({
      guides: [{ outcome: "started" }, { outcome: "failed" }],
      checks: [{ rerun: false }],
    });
    expect(
      compactDynamicToolOutput({
        state: "draft",
        guides: [{ outcome: "started" }, { outcome: "unknown" }],
        checks: [{ rerun: true }, { name: "missing-rerun" }],
      }),
    ).toBeUndefined();
  });
});

it("keeps valid quiz cards and drops invalid cards", () => {
  const quizCard = {
    answer: "A",
    explanation: "Why",
    level: "apply",
    question: "Q",
    wrongOptions: [
      { option: "B", wrongIdea: "b" },
      { option: "C", wrongIdea: "c" },
    ],
  };
  expect(compactDynamicToolOutput({ quizCard })).toEqual({ quizCard });
  expect(compactDynamicToolOutput({ quizCard: { ...quizCard, picturesChecked: true } })).toEqual({
    quizCard: { ...quizCard, picturesChecked: true },
  });
  expect(
    compactDynamicToolOutput({ quizCard: { ...quizCard, wrongOptions: [{ option: "B" }] } }),
  ).toBeUndefined();
  expect(lessonCardFromToolItem({ toolName: "quiz_card", output: { quizCard } })).toEqual(quizCard);
  expect(
    lessonCardFromToolItem({ toolName: "mcp__t3-code__quiz_card", output: { quizCard } }),
  ).toEqual(quizCard);
  expect(lessonCardFromToolItem({ toolName: "html_render", output: { quizCard } })).toBeUndefined();
  expect(
    lessonCardFromToolItem({
      toolName: "question_card",
      output: { questionCard: { question: "Q" } },
    }),
  ).toEqual({ question: "Q" });
  expect(
    lessonCardFromToolItem({
      toolName: "question_card",
      output: {
        questionCard: { question: "Speed?", number: { answer: 9.8, tolerance: 0.1, unit: "m/s" } },
      },
    }),
  ).toEqual({ question: "Speed?", number: { answer: 9.8, tolerance: 0.1, unit: "m/s" } });
  expect(
    lessonCardFromToolItem({
      toolName: "question_card",
      output: { questionCard: { question: "___", blanks: [{ answers: ["x"] }] } },
    }),
  ).toEqual({ question: "___", blanks: [{ answers: ["x"] }] });
  const numberCard = { question: "Speed?", number: { answer: 9.8, tolerance: 0.1 } };
  expect(
    lessonCardFromToolItem({
      toolName: "question_card",
      output: { questionCard: { ...numberCard, picturesChecked: true } },
    }),
  ).toEqual({ ...numberCard, picturesChecked: true });
});

describe("courseOutlineFromToolItem", () => {
  it("groups sections and includes attribution", () => {
    const output = {
      structuredContent: {
        title: "8.01SC Classical Mechanics",
        attribution: "MIT OpenCourseWare, 8.01SC Classical Mechanics, CC BY-NC-SA 4.0",
        units: [
          { title: "Video Introduction", section: "Syllabus" },
          { title: "0.1 Vectors vs. Scalars", section: "Review: Vectors" },
          { title: "0.2 Vector Operators", section: "Review: Vectors" },
          { title: "1.1 Kinematics", section: "Week 1: Kinematics" },
        ],
      },
    };

    expect(courseOutlineFromToolItem({ toolName: "mcp__t3-code__course_add", output })).toBe(
      "**8.01SC Classical Mechanics**: 4 units\n\n- Syllabus: unit 1\n- Review: Vectors: units 2–3\n- Week 1: Kinematics: unit 4\n\nMIT OpenCourseWare, 8.01SC Classical Mechanics, CC BY-NC-SA 4.0",
    );
    expect(courseOutlineMessageId("turn-item:course")).toBe("turn-item:course:outline");
  });

  it("returns undefined for other tools and errors", () => {
    const course = {
      title: "Course",
      units: [{ title: "Unit", section: "Section" }],
    };
    expect(courseOutlineFromToolItem({ toolName: "course_read", output: course })).toBeUndefined();
    expect(
      courseOutlineFromToolItem({
        toolName: "course_add",
        output: { isError: true, structuredContent: course },
      }),
    ).toBeUndefined();
  });

  it("caps unsectioned units at 40 lines", () => {
    const units = Array.from({ length: 42 }, (_, index) => ({ title: `Unit ${index}` }));
    const lines = courseOutlineFromToolItem({
      toolName: "course_add",
      output: { title: "Course", units },
    })!.split("\n");
    expect(lines.slice(0, 2)).toEqual(["**Course**: 42 units", ""]);
    expect(lines.at(-1)).toBe("- …and 3 more");
    expect(lines.filter((line) => line.startsWith("- ")).length).toBe(40);
  });
});

describe("toolOutputIndicatesFailure", () => {
  it("preserves the command failure phrases across shells without copying the output", () => {
    for (const text of [
      "FILE NOT FOUND",
      "No files found",
      "ENOENT",
      "No such file or directory",
      "CommandNotFoundException",
      "command not found",
      "Cannot find path 'a' because it does not exist",
      "The term 'example' is not recognized",
      "is not recognized as the name of a cmdlet",
      "A parameter cannot be found that matches parameter name",
      "<exited with exit code 2>",
      "Exited with exit code 1",
      "exit code: 127",
      "clean exit first, then ExIt CoDe: 3",
    ])
      expect(toolOutputIndicatesFailure(text)).toBe(true);
  });

  it("does not mark successful exit codes or incomplete failure phrases", () => {
    for (const text of [
      "Done",
      "exit code: 0",
      "Exited with exit code 0",
      "cannot find path",
      "is not recognized",
      "exit",
      "not found",
      "the path cannot be found",
    ]) {
      expect(toolOutputIndicatesFailure(text)).toBe(false);
    }
  });
});

describe("toolOutputImages", () => {
  const mcpImage = { type: "image", data: "AAAA", mimeType: "image/png" };
  const claudeImage = {
    type: "image",
    source: { type: "base64", media_type: "image/JPEG", data: "BBBB" },
  };
  const text = { type: "text", text: "{}" };

  it("finds images in each place providers store them, in order", () => {
    expect(toolOutputImages({ content: [text, claudeImage, mcpImage] })).toEqual([
      { mimeType: "image/jpeg", data: "BBBB" },
      { mimeType: "image/png", data: "AAAA" },
    ]);
    expect(toolOutputImages([mcpImage])).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(toolOutputImages(mcpImage)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    const structuredContent = { screenshot: { mimeType: "image/png", width: 728, height: 354 } };
    const content = [text, mcpImage];
    const output = mcpToolResultOutput({ content, structuredContent });
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(output).toEqual({ content, structuredContent });
    expect(mcpToolResultOutput({ content: [text], structuredContent })).toBe(structuredContent);
    expect(mcpToolResultOutput({ content })).toBe(content);
    expect(mcpToolResultOutput({ content: [text], structuredContent: {} })).toEqual([text]);
    expect(mcpToolResultOutput({ content: [text], structuredContent: [] })).toEqual([text]);
  });

  it("skips types the server must not serve inline", () => {
    expect(
      toolOutputImages([
        { ...mcpImage, mimeType: "image/svg+xml" },
        { ...mcpImage, mimeType: "text/html" },
        { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      ]),
    ).toEqual([]);
  });

  it("stops after the first few images", () => {
    const images = toolOutputImages(Array.from({ length: 10_000 }, () => mcpImage));
    expect(images).toHaveLength(MAX_TOOL_OUTPUT_IMAGES);
  });
});
