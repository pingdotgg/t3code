import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Board from "./MepIssueBoard.ts";
import * as Tracker from "./MepIssueTracker.ts";

const source = { provider: "meituan" as const, scope: "1031008", host: "mep.sankuai.com" };
const row = {
  projectId: { value: "1031008", displayValue: "Test space" },
  id: { value: "1", displayValue: "1" },
  name: { value: "Title", displayValue: "Title" },
  type: { value: "REQUIREMENT", displayValue: "需求" },
  state: { value: "开发中", displayValue: "开发中", extra: { category: "DOING" } },
};
const requiredOutput =
  "本次创建的必填字段清单：\n────────\n  • 标题：未填\n  • 优先级：未填\n  • 技术主R：未填\n────────\n";

describe("MEP issue board", () => {
  it.effect("reads ONES issues by space and resolves a transition name to its native ID", () =>
    Effect.gen(function* () {
      const writes: ReadonlyArray<string>[] = [];
      const tracker = yield* Tracker.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: ({ args }) => {
                if (args[0] === "workitem-update") writes.push(args);
                return Effect.succeed(
                  TestHost.processOutput(
                    JSON.stringify(
                      args[0] === "field-opt"
                        ? [{ value: 20, displayValue: "完成", extra: { category: "DONE" } }]
                        : {
                            ...row,
                            ...(writes.length
                              ? { state: { value: 20, displayValue: "完成" } }
                              : {}),
                            description: { value: null, displayValue: "<p>正文</p>" },
                          },
                    ),
                  ),
                );
              },
            },
          }),
        ),
      );
      const target = { cwd: "/repo", host: source.host, scope: source.scope, key: "1" };
      const detail = yield* tracker.getIssue(target);
      expect(detail).toMatchObject({
        key: "1",
        body: "<p>正文</p>",
        bodyFormat: "html",
        state: { category: "open", name: "开发中" },
      });
      yield* Effect.flip(tracker.setState({ ...target, state: "不存在" }));
      expect(writes).toHaveLength(0);
      yield* tracker.setState({ ...target, state: "完成" });
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain("state=20");
    }),
  );
  it("extracts structured payloads after CLI output and only accepts numbered subtype rows", () => {
    expect(Board.mepIssueJson('Progress\n[\n{"id":1}\n]\n')).toBe('[\n{"id":1}\n]');
    expect(Board.mepIssueJson("No payload")).toBe("");
    expect(
      Board.mepSubtypeOptions(
        "结果数量: 2\n    1. 技术需求        (value: 267596)\n    2. 产品需求   (value: 267605)\ninvalid (value: 1)",
      ),
    ).toEqual([
      { value: "267596", label: "技术需求" },
      { value: "267605", label: "产品需求" },
    ]);
    expect(Board.mepRequiredFields(requiredOutput)).toEqual(["标题", "优先级", "技术主R"]);
    expect(Board.mepRequiredFields("Permission denied")).toEqual([]);
  });
  it.effect("uses a title-free CLI validation attempt for subtype-specific required fields", () =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<string>[] = [];
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                calls.push(input.args);
                if (input.args[0] === "workitem-create") {
                  expect(input.args.slice(-3)).toEqual(["--title", "", "--yes"]);
                  return Effect.succeed({
                    ...TestHost.processOutput(requiredOutput),
                    exitCode: ChildProcessSpawner.ExitCode(1),
                    stderr: "错误：字段配置中未包含标题字段，且未通过 --title 传入标题",
                  });
                }
                return Effect.succeed(
                  TestHost.processOutput(
                    input.args[0] === "filter-options"
                      ? "    1. 技术需求 (value: 267596)"
                      : input.args[0] === "field-opt"
                        ? '[{"value":"me","displayValue":"Me"}]'
                        : JSON.stringify({
                            fields: [
                              {
                                id: 1,
                                name: "优先级",
                                variable: "priority",
                                type: "component_priority",
                                required: false,
                                multiple: false,
                                canEdit: true,
                                scopes: ["REQUIREMENT"],
                                possibleValues: [{ value: 2, displayValue: "中" }],
                              },
                              {
                                id: 2,
                                name: "技术主R",
                                variable: "customField25045",
                                type: "component_container_user",
                                required: true,
                                multiple: true,
                                canEdit: true,
                                scopes: ["REQUIREMENT"],
                                possibleValues: null,
                              },
                              {
                                id: 3,
                                name: "Unrelated",
                                variable: "customField1",
                                type: "text",
                                required: true,
                                multiple: false,
                                canEdit: true,
                                scopes: ["REQUIREMENT"],
                                possibleValues: null,
                              },
                            ],
                          }),
                  ),
                );
              },
            },
          }),
        ),
      );
      const input = {
        cwd: "/repo",
        source,
        projectId: ProjectId.make("p"),
        provider: "meituan" as const,
        type: "REQUIREMENT" as const,
        subtype: "",
      };
      expect((yield* board.metadata(input)).fields).toEqual([]);
      expect(calls.some((args) => args[0] === "workitem-create")).toBe(false);
      const metadata = yield* board.metadata({ ...input, subtype: "267596" });
      expect(metadata.fields.map((field) => field.variable)).toEqual([
        "priority",
        "customField25045",
      ]);
      expect(metadata.fields.every((field) => field.required)).toBe(true);
      expect(calls.find((args) => args[0] === "field-opt")).toContain("--field-id");
      expect(calls.filter((args) => args[0] === "filter-options")).toHaveLength(1);
      // Searching people reuses cached subtypes, required-field probe, and container fields.
      yield* board.metadata({ ...input, subtype: "267596", query: "alice" });
      expect(calls.filter((args) => args[0] === "filter-options")).toHaveLength(1);
      expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(1);
      expect(calls.filter((args) => args[0] === "container-fields")).toHaveLength(1);
      expect(calls.filter((args) => args[0] === "field-opt")).toHaveLength(2);
      // Different working directories must not share cached metadata or option entries.
      yield* board.metadata({ ...input, cwd: "/other-repo", subtype: "267596", query: "alice" });
      expect(calls.filter((args) => args[0] === "filter-options")).toHaveLength(2);
      expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(2);
      expect(calls.filter((args) => args[0] === "container-fields")).toHaveLength(2);
      expect(calls.filter((args) => args[0] === "field-opt")).toHaveLength(3);
    }),
  );
  it.effect(
    "queries team members without an implicit current-user filter and keeps unknown states",
    () =>
      Effect.gen(function* () {
        const calls: ReadonlyArray<string>[] = [];
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  calls.push(input.args);
                  if (input.args.at(-1)?.includes('"IS_NULL"'))
                    return Effect.succeed(
                      TestHost.processOutput("已加载 1 个筛选条件（--cond）\n未找到匹配的工作项\n"),
                    );
                  return Effect.succeed(
                    TestHost.processOutput(
                      JSON.stringify([
                        ...(input.args.includes("full-page")
                          ? Array.from({ length: 18 }, () => row)
                          : []),
                        row,
                        {
                          ...row,
                          id: { value: "2", displayValue: "2" },
                          state: { ...row.state, extra: { category: "FUTURE" } },
                        },
                      ]),
                    ),
                  );
                },
              },
            }),
          ),
        );
        const result = yield* board.search({
          cwd: "/repo",
          source,
          assignee: "teammate",
          query: "",
          page: 2,
        });
        expect(calls[0]).toContain("space-filter");
        expect(calls[0]?.slice(calls[0].indexOf("--page"), calls[0].indexOf("--json"))).toEqual([
          "--page",
          "2",
          "--page-size",
          "20",
        ]);
        expect(calls[0]).not.toContain("workitem-workbench");
        expect(calls[0]?.at(-1)).toContain('"valueList":["teammate"]');
        expect(result.issues.map((issue) => issue.stateCategory)).toEqual(["doing", "other"]);
        expect(result.hasMore).toBe(false);
        yield* board.search({ cwd: "/repo", source, assignee: "all", query: "", page: 1 });
        expect(calls[1]).not.toContain("--cond");
        expect(
          yield* board.search({ cwd: "/repo", source, assignee: "unassigned", query: "", page: 1 }),
        ).toEqual({ issues: [], hasMore: false });
        expect(
          (yield* board.search({
            cwd: "/repo",
            source,
            assignee: "all",
            query: "full-page",
            page: 1,
          })).hasMore,
        ).toBe(true);
      }),
  );
  it.effect("verifies state changes using the state value rather than its display label", () =>
    Effect.gen(function* () {
      let state = "TODO";
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "workitem-update") state = "DOING";
                return Effect.succeed(
                  TestHost.processOutput(
                    input.args[0] === "workitem-detail"
                      ? JSON.stringify({ ...row, state: { value: state, displayValue: "开发中" } })
                      : input.args[0] === "field-opt"
                        ? '[{"value":"DOING","displayValue":"开发中"}]'
                        : "Success",
                  ),
                );
              },
            },
          }),
        ),
      );
      yield* board.setState({ cwd: "/repo", source, id: "1", state: "DOING" });
      expect(state).toBe("DOING");
    }),
  );
  it.effect(
    "refuses stale transitions before invoking a write and never retries ambiguous creation",
    () =>
      Effect.gen(function* () {
        const calls: ReadonlyArray<string>[] = [];
        let rejectCreation = false;
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  calls.push(input.args);
                  if (rejectCreation && input.args[0] === "workitem-create")
                    return Effect.succeed({
                      ...TestHost.processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr:
                        "❌ 发现 1 个字段问题，无法创建工作项：\n • 【缺失必填】「技术主R」未提供值",
                    });
                  return Effect.succeed(
                    TestHost.processOutput(
                      input.args[0] === "workitem-detail"
                        ? JSON.stringify(row)
                        : input.args[0] === "field-opt"
                          ? "[]"
                          : "Success without id",
                    ),
                  );
                },
              },
            }),
          ),
        );
        expect(
          (yield* board.search({
            cwd: "/repo",
            source,
            assignee: "all",
            query: "#1",
            page: 1,
          })).issues.map((issue) => issue.id),
        ).toEqual(["1"]);
        expect(
          (yield* board
            .read({ cwd: "/repo", source: { ...source, scope: "other" }, id: "1" })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-target");
        expect(
          (yield* board
            .setState({ cwd: "/repo", source, id: "1", state: "invalid" })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-state");
        expect(calls.some((args) => args[0] === "workitem-update")).toBe(false);
        const result = yield* board
          .create({
            cwd: "/repo",
            source,
            projectId: ProjectId.make("p"),
            provider: "meituan",
            type: "REQUIREMENT",
            subtype: "267596",
            title: "Title",
            body: "",
            assignees: [],
            fields: {},
          })
          .pipe(Effect.flip);
        expect(result.reason).toBe("outcome-unknown");
        expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(1);
        rejectCreation = true;
        const rejected = yield* board
          .create({
            cwd: "/repo",
            source,
            projectId: ProjectId.make("p"),
            provider: "meituan",
            type: "REQUIREMENT",
            subtype: "267596",
            title: "Title",
            body: "",
            assignees: [],
            fields: {},
          })
          .pipe(Effect.flip);
        expect(rejected).toMatchObject({
          reason: "validation",
          fields: [{ variable: "技术主R", message: "技术主R未提供值" }],
        });
        expect(calls.filter((args) => args[0] === "workitem-create")).toHaveLength(2);
      }),
  );
  it.effect("queries workflow transitions only when the caller needs them", () =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<string>[] = [];
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                calls.push(input.args);
                return Effect.succeed(
                  TestHost.processOutput(
                    input.args[0] === "workitem-create"
                      ? "工作项 ID： 9"
                      : input.args[0] === "field-opt"
                        ? '[{"value":"DONE","displayValue":"完成","extra":{"category":"DONE"}}]'
                        : JSON.stringify(row),
                  ),
                );
              },
            },
          }),
        ),
      );
      const light = yield* board.read({
        cwd: "/repo",
        source,
        id: "1",
        includeTransitions: false,
      });
      expect(light.transitions).toEqual([]);
      expect(calls.some((args) => args[0] === "field-opt")).toBe(false);

      const full = yield* board.read({ cwd: "/repo", source, id: "1" });
      expect(full.transitions).toEqual([{ value: "DONE", label: "完成", category: "DONE" }]);
      expect(calls.filter((args) => args[0] === "field-opt")).toHaveLength(1);

      // A numeric-id search and the post-create verification only return the issue fields.
      calls.length = 0;
      expect(
        (yield* board.search({
          cwd: "/repo",
          source,
          assignee: "all",
          query: "#1",
          page: 1,
        })).issues.map((issue) => issue.id),
      ).toEqual(["1"]);
      const created = yield* board.create({
        cwd: "/repo",
        source,
        projectId: ProjectId.make("p"),
        provider: "meituan",
        type: "REQUIREMENT",
        subtype: "267596",
        title: "Title",
        body: "",
        assignees: [],
        fields: {},
      });
      expect(created.id).toBe("1");
      expect(calls.some((args) => args[0] === "field-opt")).toBe(false);
    }),
  );
  it.effect(
    "retries transient ones2 read failures once, skips permanent/write retries, and records sanitized cause",
    () =>
      Effect.gen(function* () {
        let mode: "transient-recover" | "permanent" | "write-transient" = "transient-recover";
        let detailCalls = 0;
        let updateCalls = 0;
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  if (input.args[0] === "workitem-detail") {
                    detailCalls++;
                    if (mode === "transient-recover" && detailCalls === 1) {
                      return Effect.succeed({
                        ...TestHost.processOutput(""),
                        exitCode: ChildProcessSpawner.ExitCode(1),
                        stderr:
                          "- 正在查询工作项详情...\n✖ 查询工作项详情失败\n网络请求失败，请检查网络连接\n",
                      });
                    }
                    if (mode === "permanent") {
                      return Effect.succeed({
                        ...TestHost.processOutput(""),
                        exitCode: ChildProcessSpawner.ExitCode(1),
                        stderr:
                          "[越权防护] 查询工作项详情失败：无权访问 access_token=secret-value\n",
                      });
                    }
                    return Effect.succeed(TestHost.processOutput(JSON.stringify(row)));
                  }
                  if (input.args[0] === "field-opt") {
                    return Effect.succeed(
                      TestHost.processOutput('[{"value":"DONE","displayValue":"完成"}]'),
                    );
                  }
                  updateCalls++;
                  return Effect.succeed({
                    ...TestHost.processOutput(""),
                    exitCode: ChildProcessSpawner.ExitCode(1),
                    stderr: "网络请求失败，请检查网络连接",
                  });
                },
              },
            }),
          ),
        );

        const detail = yield* board.read({
          cwd: "/repo",
          source,
          id: "1",
          includeTransitions: false,
        });
        expect(detail.id).toBe("1");
        expect(detailCalls).toBe(2);

        mode = "permanent";
        detailCalls = 0;
        const permanent = yield* board
          .read({ cwd: "/repo", source, id: "1", includeTransitions: false })
          .pipe(Effect.flip);
        expect(permanent.reason).toBe("unavailable");
        expect(detailCalls).toBe(1);
        expect(permanent.cause).toBeInstanceOf(Error);
        expect((permanent.cause as Error).message).toContain("ones2 exited with code 1");
        expect((permanent.cause as Error).message).not.toContain("secret-value");

        mode = "write-transient";
        const writeError = yield* board
          .setState({ cwd: "/repo", source, id: "1", state: "DONE" })
          .pipe(Effect.flip);
        expect(writeError.reason).toBe("outcome-unknown");
        expect(updateCalls).toBe(1);
      }),
  );
  it.effect("caches getViewer per cwd for 30 minutes without caching failures", () =>
    Effect.gen(function* () {
      let configCalls = 0;
      let accountOutput = "";
      let configFailed = true;
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "config") {
                  configCalls++;
                  if (configFailed) {
                    return Effect.succeed({
                      ...TestHost.processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(1),
                      stderr: "请先运行 ones2 sso login",
                    });
                  }
                  return Effect.succeed(TestHost.processOutput(accountOutput));
                }
                return Effect.succeed(TestHost.processOutput(JSON.stringify([row])));
              },
            },
          }),
        ),
      );

      const firstError = yield* board.getViewer("/repo").pipe(Effect.flip);
      expect(firstError.reason).toBe("unavailable");
      expect(configCalls).toBe(1);

      configFailed = false;
      accountOutput = "MIS 账号：alice\n";
      expect(yield* board.getViewer("/repo")).toBe("alice");
      expect(configCalls).toBe(2);

      expect(yield* board.getViewer("/repo")).toBe("alice");
      yield* board.search({ cwd: "/repo", source, assignee: "me", query: "", page: 1 });
      expect(configCalls).toBe(2);

      accountOutput = "MIS 账号：bob\n";
      expect(yield* board.getViewer("/other-repo")).toBe("bob");
      expect(configCalls).toBe(3);

      accountOutput = "MIS 账号：alice-updated\n";
      yield* TestClock.adjust("29 minutes");
      expect(yield* board.getViewer("/repo")).toBe("alice");
      expect(configCalls).toBe(3);

      yield* TestClock.adjust("2 minutes");
      expect(yield* board.getViewer("/repo")).toBe("alice-updated");
      expect(configCalls).toBe(4);
    }),
  );

  it.effect(
    "caches issue searches for 30 seconds and invalidates them on create and state changes",
    () =>
      Effect.gen(function* () {
        const spaceFilters: string[] = [];
        const timeouts = new Map<string, number | undefined>();
        let stateValue = "开发中";
        const board = yield* Board.make.pipe(
          Effect.provide(
            TestHost.layer({
              process: {
                run: (input) => {
                  timeouts.set(input.args[0]!, input.timeoutMs);
                  if (input.args[0] === "space-filter") {
                    spaceFilters.push(input.args.join(" "));
                    return Effect.succeed(TestHost.processOutput(JSON.stringify([row])));
                  }
                  if (input.args[0] === "workitem-detail")
                    return Effect.succeed(
                      TestHost.processOutput(
                        JSON.stringify({
                          ...row,
                          state: {
                            value: stateValue,
                            displayValue: stateValue,
                            extra: { category: "DOING" },
                          },
                        }),
                      ),
                    );
                  if (input.args[0] === "field-opt")
                    return Effect.succeed(
                      TestHost.processOutput('[{"value":"DONE","displayValue":"DONE"}]'),
                    );
                  if (input.args[0] === "workitem-update") {
                    stateValue = "DONE";
                    return Effect.succeed(TestHost.processOutput("Success"));
                  }
                  if (input.args[0] === "workitem-create")
                    return Effect.succeed(TestHost.processOutput("工作项 ID： 9"));
                  return Effect.succeed(TestHost.processOutput("Success"));
                },
              },
            }),
          ),
        );
        const input = { cwd: "/repo", source, assignee: "alice", query: "bug", page: 1 };

        const concurrent = yield* Effect.all([board.search(input), board.search(input)], {
          concurrency: "unbounded",
        });
        expect(concurrent.map((result) => result.issues.map((issue) => issue.id))).toEqual([
          ["1"],
          ["1"],
        ]);
        expect(spaceFilters).toHaveLength(1);
        yield* board.search(input);
        expect(spaceFilters).toHaveLength(1);

        yield* board.search({ ...input, query: "other" });
        yield* board.search({ ...input, page: 2 });
        yield* board.search({ ...input, cwd: "/other-repo" });
        expect(spaceFilters).toHaveLength(4);

        yield* TestClock.adjust("31 seconds");
        yield* board.search(input);
        expect(spaceFilters).toHaveLength(5);

        yield* board.setState({ cwd: "/repo", source, id: "1", state: "DONE" });
        yield* board.search(input);
        expect(spaceFilters).toHaveLength(6);

        yield* board.create({
          cwd: "/repo",
          source,
          projectId: ProjectId.make("p"),
          provider: "meituan",
          type: "REQUIREMENT",
          subtype: "267596",
          title: "Title",
          body: "",
          assignees: [],
          fields: {},
        });
        yield* board.search(input);
        expect(spaceFilters).toHaveLength(7);
        expect(timeouts.get("space-filter")).toBe(60_000);
        expect(timeouts.get("workitem-update")).toBe(30_000);
        expect(timeouts.get("workitem-create")).toBe(30_000);
      }),
  );

  it.effect("caches workflow transitions per work item state and refreshes on state change", () =>
    Effect.gen(function* () {
      let currentState = "DOING";
      let transitionQueries = 0;
      const board = yield* Board.make.pipe(
        Effect.provide(
          TestHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "field-opt") {
                  transitionQueries += 1;
                  return Effect.succeed(
                    TestHost.processOutput(
                      JSON.stringify([
                        {
                          value: currentState === "DOING" ? "DONE" : "REOPEN",
                          displayValue: currentState === "DOING" ? "完成" : "重新打开",
                          extra: { category: currentState === "DOING" ? "DONE" : "TODO" },
                        },
                      ]),
                    ),
                  );
                }
                return Effect.succeed(
                  TestHost.processOutput(
                    JSON.stringify({
                      ...row,
                      state: {
                        value: currentState,
                        displayValue: currentState,
                        extra: { category: currentState },
                      },
                    }),
                  ),
                );
              },
            },
          }),
        ),
      );
      const first = yield* board.read({ cwd: "/repo", source, id: "1" });
      const second = yield* board.read({ cwd: "/repo", source, id: "1" });
      expect(first.transitions).toEqual([{ value: "DONE", label: "完成", category: "DONE" }]);
      expect(second.transitions).toEqual(first.transitions);
      expect(transitionQueries).toBe(1);

      currentState = "DONE";
      const afterStateChange = yield* board.read({ cwd: "/repo", source, id: "1" });
      expect(afterStateChange.transitions).toEqual([
        { value: "REOPEN", label: "重新打开", category: "TODO" },
      ]);
      expect(transitionQueries).toBe(2);
    }),
  );
});
