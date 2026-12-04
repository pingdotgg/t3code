const assert = require("node:assert/strict");
const test = require("node:test");

const {
  renderComment,
  resolve,
  upsertCommentForCurrentHead,
  validateClientWireBenchmark,
  validateResult,
  validateScenarios,
  validateWireBenchmark,
} = require("./thread-transfer-report.cjs");

function result(overrides = {}) {
  const observed = {
    totalWireBytes: 2_200_000,
    threadSnapshotWireBytes: 1_950_000,
    threadSnapshotDecodedBytes: 9_100_000,
    measuredTurnWebSocketWireBytes: 250_000,
    measuredTurnWebSocketDecodedBytes: 1_150_000,
    measuredTurnWebSocketMessages: 15,
  };
  const ceiling = {
    totalWireBytes: 2_900_000,
    threadSnapshotWireBytes: 2_600_000,
    measuredTurnWebSocketWireBytes: 320_000,
    measuredTurnWebSocketDecodedBytes: 1_550_000,
    measuredTurnWebSocketMessages: 20,
  };
  return {
    schemaVersion: 1,
    scenario: {
      id: "thread-transfer-v1",
      historyTurns: 10,
      historyCommandToolsPerTurn: 5,
      historyMcpResultBytes: 900_000,
      measuredCommandTools: 20,
      measuredMcpResultBytes: 1_100_000,
    },
    providers: {
      codex: { observed: { ...observed, ...overrides }, ceiling },
      claudeAgent: { observed, ceiling },
    },
  };
}

function scenarios(overrides = {}) {
  const rows = [
    {
      phase: "long turn finished, cold open",
      metric: "HTTP decoded",
      unit: "bytes",
      observed: 390_000,
      ceiling: 420_000,
    },
    {
      phase: "idle thread resume",
      metric: "WebSocket messages",
      unit: "count",
      observed: 1,
      ceiling: 1,
    },
  ];
  return {
    schemaVersion: 1,
    providers: { codex: [{ ...rows[0], ...overrides }, rows[1]], claudeAgent: rows },
  };
}

test("validates the fixed artifact schema", () => {
  assert.equal(validateResult(result()).schemaVersion, 1);
  assert.throws(
    () => validateResult({ ...result(), injectedMarkdown: "@everyone" }),
    /unexpected fields/,
  );
  assert.throws(
    () => validateResult(result({ totalWireBytes: "lots" })),
    /non-negative safe integer/,
  );

  assert.equal(validateScenarios(scenarios()).schemaVersion, 1);
  for (const phase of ["@everyone", "[link](https://example.com)", "a | b", "<img>", ""]) {
    assert.throws(() => validateScenarios(scenarios({ phase })), /short plain label/);
  }
  assert.throws(() => validateScenarios(scenarios({ note: "extra" })), /unexpected fields/);
  assert.throws(() => validateScenarios(scenarios({ ceiling: null })), /non-negative safe integer/);
  assert.throws(
    () =>
      validateScenarios(scenarios({ phase: "idle thread resume", metric: "WebSocket messages" })),
    /repeats an earlier row/,
  );
});

test("lists scenario rows that changed or failed above the collapsed table", () => {
  const run = { sha: "abcdef1234", url: "https://example.com/run", conclusion: "success" };
  const render = (currentScenarios, baselineScenarios) =>
    renderComment({
      current: result(),
      baseline: result(),
      currentScenarios,
      baselineScenarios,
      currentRun: run,
      baselineRun: { ...run, matchesBase: true },
    });
  const open = (body) => body.slice(0, body.indexOf("<details>"));

  const unchanged = render(scenarios(), scenarios());
  assert.match(unchanged, /✅ Thread transfer remains within every enforced ceiling/);
  assert.match(open(unchanged), /All 4 scenario measurements match `main`/);
  assert.doesNotMatch(open(unchanged), /long turn finished, cold open/);

  const grown = render(scenarios({ observed: 400_000 }), scenarios());
  assert.match(open(grown), /1 of 4 scenario measurements changed or failed/);
  assert.match(
    open(grown),
    /\| Codex \| `long turn finished, cold open` \| `HTTP decoded` \| 380\.9 KiB \| 390\.6 KiB \| \+9\.8 KiB \(\+2\.6%\) \| 410\.2 KiB \| ✅ \|/,
  );

  const over = render(scenarios({ observed: 430_000, ceiling: 425_000 }), scenarios());
  assert.match(over, /❌ One or more thread transfer ceilings were exceeded/);
  assert.match(
    over,
    /Codex `long turn finished, cold open` `HTTP decoded`: 410\.2 KiB → 415\.0 KiB/,
  );

  // A row `main` does not have is not reported as matching it.
  const added = render(scenarios({ phase: "GH-26" }), scenarios());
  assert.match(open(added), /3 scenario measurements match `main`\. 1 have no `main` baseline\./);
  assert.match(added, /\| Codex \| `GH-26` \|/);

  // A main run from before the scenario file has nothing to compare; a PR run from before it has no section.
  assert.match(open(render(scenarios(), undefined)), /No `main` baseline exists yet/);
  assert.doesNotMatch(render(undefined, scenarios()), /Other scenarios/);
});

test("resolves a fallback PR with a redacted head repo and exact main baseline", async () => {
  const outputs = {};
  const listWorkflowRunArtifacts = () => {};
  // The exact base run sits far past the newest page of main CI runs.
  const mainRuns = Array.from({ length: 1_000 }, (_, index) => ({
    id: 1_000 - index,
    head_sha: index === 900 ? "base-sha" : `main-sha-${index}`,
  }));
  const listWorkflowRuns = async ({ head_sha, per_page }) => ({
    data: {
      workflow_runs: mainRuns
        .filter((run) => head_sha === undefined || run.head_sha === head_sha)
        .slice(0, per_page),
    },
  });
  const listPullRequestsAssociatedWithCommit = () => {};
  const github = {
    paginate: async (method, input) => {
      if (method === listPullRequestsAssociatedWithCommit) {
        return [
          {
            number: 5350,
            state: "open",
            head: { sha: "head-sha", ref: "feature-branch", repo: null },
          },
        ];
      }
      if (method === listWorkflowRunArtifacts) {
        return [
          {
            name: "thread-transfer-results",
            expired: false,
            runId: input.run_id,
          },
        ];
      }
      throw new Error("unexpected pagination call");
    },
    rest: {
      actions: { listWorkflowRunArtifacts, listWorkflowRuns },
      pulls: {
        get: async () => ({
          data: {
            head: { sha: "head-sha" },
            base: { sha: "base-sha", ref: "main" },
          },
        }),
      },
      repos: { listPullRequestsAssociatedWithCommit },
    },
  };
  await resolve({
    github,
    context: {
      repo: { owner: "pingdotgg", repo: "t3code" },
      payload: {
        workflow_run: {
          id: 2,
          event: "pull_request",
          workflow_id: 3,
          head_sha: "head-sha",
          head_branch: "feature-branch",
          head_repository: { full_name: "pingdotgg/t3code" },
          conclusion: "success",
          pull_requests: [],
        },
      },
    },
    core: {
      info: () => {},
      setOutput: (key, value) => {
        outputs[key] = value;
      },
    },
  });

  assert.equal(outputs.publish, "true");
  assert.equal(outputs.pull_number, "5350");
  assert.equal(outputs.pr_artifact, "true");
  assert.equal(outputs.baseline_run_id, "100");
  assert.equal(outputs.baseline_matches_base, "true");
});

test("does not guess when a fallback commit belongs to multiple PRs", async () => {
  const outputs = {};
  const listPullRequestsAssociatedWithCommit = () => {};
  let fetchedPull = false;
  await resolve({
    github: {
      paginate: async (method) => {
        assert.equal(method, listPullRequestsAssociatedWithCommit);
        return [5350, 5351].map((number) => ({
          number,
          state: "open",
          head: {
            sha: "head-sha",
            ref: "feature-branch",
            repo: { full_name: "pingdotgg/t3code" },
          },
        }));
      },
      rest: {
        actions: {},
        pulls: {
          get: async () => {
            fetchedPull = true;
          },
        },
        repos: { listPullRequestsAssociatedWithCommit },
      },
    },
    context: {
      repo: { owner: "pingdotgg", repo: "t3code" },
      payload: {
        workflow_run: {
          id: 2,
          event: "pull_request",
          workflow_id: 3,
          head_sha: "head-sha",
          head_branch: "feature-branch",
          head_repository: { full_name: "pingdotgg/t3code" },
          conclusion: "success",
          pull_requests: [],
        },
      },
    },
    core: {
      info: () => {},
      setOutput: (key, value) => {
        outputs[key] = value;
      },
    },
  });

  assert.equal(outputs.publish, "false");
  assert.equal(fetchedPull, false);
});

test("skips a missing PR commit but preserves other lookup failures", async () => {
  for (const [status, message, shouldSkip] of [
    [422, "No commit found for SHA: old-head", true],
    [422, "Validation Failed", false],
    [403, "API rate limit exceeded", false],
  ]) {
    const outputs = {};
    const error = Object.assign(new Error(message), {
      status,
      response: { data: { message } },
    });
    const run = resolve({
      github: {
        paginate: async () => {
          throw error;
        },
        rest: { repos: { listPullRequestsAssociatedWithCommit: () => {} } },
      },
      context: {
        repo: { owner: "pingdotgg", repo: "t3code" },
        payload: {
          workflow_run: { event: "pull_request", head_sha: "old-head", pull_requests: [] },
        },
      },
      core: {
        info: () => {},
        setOutput: (key, value) => {
          outputs[key] = value;
        },
      },
    });
    if (shouldSkip) {
      await run;
      assert.equal(outputs.publish, "false");
    } else {
      await assert.rejects(run, (caught) => caught === error);
      assert.deepEqual(outputs, {});
    }
  }
});

test("does not report a passing run that skipped the server tests", async () => {
  const outputs = {};
  const listWorkflowRunArtifacts = () => {};
  await resolve({
    github: {
      paginate: async (method) => {
        assert.equal(method, listWorkflowRunArtifacts);
        return [];
      },
      rest: {
        actions: { listWorkflowRunArtifacts },
        pulls: {
          get: async () => ({
            data: { head: { sha: "head-sha" }, base: { sha: "base-sha", ref: "main" } },
          }),
        },
      },
    },
    context: {
      repo: { owner: "pingdotgg", repo: "t3code" },
      payload: {
        workflow_run: {
          id: 2,
          event: "pull_request",
          workflow_id: 3,
          head_sha: "head-sha",
          conclusion: "success",
          pull_requests: [{ number: 5350 }],
        },
      },
    },
    core: {
      info: () => {},
      setOutput: (key, value) => {
        outputs[key] = value;
      },
    },
  });

  assert.equal(outputs.publish, "false");
});

test("does not publish a stale result after the PR head advances", async () => {
  let listedComments = false;
  const info = [];
  const published = await upsertCommentForCurrentHead(
    {
      paginate: async () => {
        listedComments = true;
        return [];
      },
      rest: {
        issues: {
          listComments: () => {},
          createComment: () => {
            throw new Error("must not create a stale comment");
          },
          updateComment: () => {
            throw new Error("must not update a stale comment");
          },
        },
        pulls: {
          get: async () => ({ data: { head: { sha: "new-head-sha" } } }),
        },
      },
    },
    { repo: { owner: "pingdotgg", repo: "t3code" } },
    { info: (message) => info.push(message) },
    5350,
    "old-head-sha",
    "stale body",
  );

  assert.equal(published, false);
  assert.equal(listedComments, false);
  assert.deepEqual(info, ["Skipping stale CI result old-head-sha; PR head is new-head-sha."]);
});

test("preserves a successful result when a same-SHA rerun has no artifact", async () => {
  let updatedComment = false;
  const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const published = await upsertCommentForCurrentHead(
    {
      paginate: async () => [
        {
          id: 1,
          user: { login: "github-actions[bot]" },
          body: `<!-- t3-thread-transfer-report -->\n<!-- t3-thread-transfer-result-sha:${sha} -->`,
        },
      ],
      rest: {
        issues: {
          listComments: () => {},
          createComment: () => {
            updatedComment = true;
          },
          updateComment: () => {
            updatedComment = true;
          },
        },
        pulls: {
          get: async () => ({ data: { head: { sha } } }),
        },
      },
    },
    { repo: { owner: "pingdotgg", repo: "t3code" } },
    { info: () => {} },
    5350,
    sha,
    "missing artifact warning",
    { preserveResultSha: sha },
  );

  assert.equal(published, true);
  assert.equal(updatedComment, false);
});

function wireBenchmark(overrides = {}) {
  const makeMode = (mode, remoteScale) => {
    const scenario = {
      bucket: "active-streaming-ws",
      id: "turn-streaming-chunks",
      label: "WS active turn 50 streaming chunks",
      transport: "ws",
      rxWireBytes: mode === "remote" ? 3_200 + (overrides.remoteRxDelta ?? 0) : 120_000,
      txWireBytes: mode === "remote" ? 600 : 4_500,
      totalWireBytes:
        mode === "remote"
          ? 3_800 + (overrides.remoteWireDelta ?? 0)
          : 124_500 + (overrides.desktopWireDelta ?? 0),
      rxDecodedBytes: 120_000,
      txDecodedBytes: 4_500,
      totalDecodedBytes: 124_500 + (overrides.decodedDelta ?? 0),
      rxMessages: 52,
      txMessages: 52,
      ceiling: {
        totalWireBytes:
          mode === "remote"
            ? (overrides.remoteScenarioWireCeiling ?? 4_600)
            : (overrides.desktopScenarioWireCeiling ?? 136_000),
        totalDecodedBytes: overrides.scenarioDecodedCeiling ?? 136_000,
      },
    };
    const raw = {
      rxWireBytes: scenario.rxWireBytes,
      txWireBytes: scenario.txWireBytes,
      totalWireBytes: scenario.totalWireBytes,
      rxDecodedBytes: scenario.rxDecodedBytes,
      txDecodedBytes: scenario.txDecodedBytes,
      totalDecodedBytes: scenario.totalDecodedBytes,
    };
    const weight = 6;
    const weighted = Object.fromEntries(
      Object.entries(raw).map(([key, value]) => [key, value * weight]),
    );
    return {
      mode,
      buckets: [
        {
          id: "active-streaming-ws",
          label: "Active Streaming and WS Framing",
          weight,
          raw,
          weighted,
          scenarios: [scenario],
        },
      ],
      composite: {
        ...weighted,
        ceiling: {
          totalWireBytes:
            mode === "remote"
              ? (overrides.remoteCompositeCeiling ?? 30_000 * remoteScale)
              : (overrides.desktopCompositeCeiling ?? 850_000),
          totalDecodedBytes: 850_000,
        },
      },
    };
  };
  return {
    schemaVersion: 1,
    modes: {
      remote: makeMode("remote", 1),
      "desktop-local": makeMode("desktop-local", 1),
    },
  };
}

function clientWireBenchmark(overrides = {}) {
  return {
    schemaVersion: 1,
    metrics: [
      {
        id: "lifecycle-subscriptions-on-connect",
        label: "Lifecycle streams opened on connect",
        unit: "count",
        observed: overrides.lifecycleObserved ?? 3,
        ceiling: overrides.lifecycleCeiling ?? 3,
      },
      {
        id: "ws-client-ack-tx-bytes-per-50-chunks",
        label: "Client WS Ack TX bytes per 50 stream chunks",
        unit: "bytes",
        observed: overrides.ackBytesObserved ?? 1_400,
        ceiling: overrides.ackBytesCeiling ?? 1_550,
      },
    ],
  };
}

test("strictly validates wire and client wire benchmark artifacts", () => {
  assert.equal(validateWireBenchmark(wireBenchmark()).schemaVersion, 1);
  assert.throws(
    () => validateWireBenchmark({ ...wireBenchmark(), extra: true }),
    /unexpected fields/,
  );

  const badLabel = wireBenchmark();
  badLabel.modes.remote.buckets[0].scenarios[0].label = "[click](https://evil.example)";
  assert.throws(() => validateWireBenchmark(badLabel), /short plain label/);

  const badId = wireBenchmark();
  badId.modes.remote.buckets[0].scenarios[0].id = "Bad_Id!";
  assert.throws(() => validateWireBenchmark(badId), /short lowercase identifier/);

  const mismatchedBucket = wireBenchmark();
  mismatchedBucket.modes.remote.buckets[0].scenarios[0].bucket = "other-bucket";
  assert.throws(() => validateWireBenchmark(mismatchedBucket), /must match parent bucket id/);

  assert.equal(validateClientWireBenchmark(clientWireBenchmark()).schemaVersion, 1);
  assert.throws(
    () => validateClientWireBenchmark({ ...clientWireBenchmark(), note: "@everyone" }),
    /unexpected fields/,
  );
  const badClient = clientWireBenchmark();
  badClient.metrics[0].label = "@everyone";
  assert.throws(() => validateClientWireBenchmark(badClient), /short plain label/);
  const dupClient = clientWireBenchmark();
  dupClient.metrics.push({ ...dupClient.metrics[0] });
  assert.throws(() => validateClientWireBenchmark(dupClient), /repeats an earlier metric/);
});

test("renders wire transfer and client wire sections and handles jitter, regressions, and client-only PRs", () => {
  const run = { sha: "abcdef1234", url: "https://example.com/run", conclusion: "success" };

  // Small remote compression jitter (+18 B, < 64 B and < 1%) does not spam the open scenario table.
  const jitter = renderComment({
    current: result(),
    baseline: result(),
    currentWire: wireBenchmark({ remoteWireDelta: 18 }),
    baselineWire: wireBenchmark(),
    currentClientWire: clientWireBenchmark(),
    baselineClientWire: clientWireBenchmark(),
    currentRun: run,
    baselineRun: { ...run, matchesBase: true },
  });
  assert.match(jitter, /✅ Thread transfer remains within every enforced ceiling/);
  assert.match(jitter, /### Wire transfer benchmark \(RX \+ TX\)/);
  assert.match(jitter, /All 2 wire scenarios match `main`\./);
  assert.match(jitter, /### Client wire efficiency/);

  // Real regression + ceiling bump surface immediately.
  const regressed = renderComment({
    current: result(),
    baseline: result(),
    currentWire: wireBenchmark({ remoteWireDelta: 1_200, remoteScenarioWireCeiling: 5_200 }),
    baselineWire: wireBenchmark(),
    currentClientWire: clientWireBenchmark({ lifecycleObserved: 4 }),
    baselineClientWire: clientWireBenchmark(),
    currentRun: run,
    baselineRun: { ...run, matchesBase: true },
  });
  assert.match(regressed, /❌ One or more thread transfer ceilings were exceeded/);
  assert.match(regressed, /1 of 2 wire scenarios changed or failed/);
  assert.match(regressed, /Remote `turn-streaming-chunks` wire: 4\.5 KiB → 5\.1 KiB/);

  // Client-only PR (server tests skipped) renders cleanly with no thread-transfer table.
  const clientOnly = renderComment({
    currentClientWire: clientWireBenchmark({ lifecycleObserved: 1 }),
    baselineClientWire: clientWireBenchmark(),
    currentRun: run,
    baselineClientWireRun: { ...run, matchesBase: true },
  });
  assert.match(clientOnly, /✅ Thread transfer remains within every enforced ceiling/);
  assert.match(clientOnly, /### Client wire efficiency/);
  assert.match(clientOnly, /−2 \(−66\.7%\)/);
  assert.doesNotMatch(clientOnly, /\| Provider \| Metric \|/);
});

test("resolves wire and client wire artifacts including client-only PR runs", async () => {
  const outputs = {};
  const listWorkflowRunArtifacts = () => {};
  const listWorkflowRuns = async () => ({
    data: { workflow_runs: [{ id: 100, head_sha: "base-sha" }] },
  });
  await resolve({
    github: {
      paginate: async (method, input) => {
        assert.equal(method, listWorkflowRunArtifacts);
        if (input.run_id === 2) {
          return [{ name: "client-wire-benchmark-results", expired: false }];
        }
        return [
          { name: "thread-transfer-results", expired: false },
          { name: "wire-transfer-benchmark-results", expired: false },
          { name: "client-wire-benchmark-results", expired: false },
        ];
      },
      rest: {
        actions: { listWorkflowRunArtifacts, listWorkflowRuns },
        pulls: {
          get: async () => ({
            data: { head: { sha: "head-sha" }, base: { sha: "base-sha", ref: "main" } },
          }),
        },
      },
    },
    context: {
      repo: { owner: "pingdotgg", repo: "t3code" },
      payload: {
        workflow_run: {
          id: 2,
          event: "pull_request",
          workflow_id: 3,
          head_sha: "head-sha",
          conclusion: "success",
          pull_requests: [{ number: 5350 }],
        },
      },
    },
    core: {
      info: () => {},
      setOutput: (key, value) => {
        outputs[key] = value;
      },
    },
  });

  assert.equal(outputs.publish, "true");
  assert.equal(outputs.pr_artifact, "false");
  assert.equal(outputs.pr_wire_artifact, "false");
  assert.equal(outputs.pr_client_wire_artifact, "true");
  assert.equal(outputs.baseline_client_wire_artifact, "true");
  assert.equal(outputs.baseline_client_wire_run_id, "100");
  assert.equal(outputs.baseline_client_wire_matches_base, "true");
});
