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
function wireBenchmark(overrides = {}) {
  const makeMode = (mode, remoteScale) => {
    const rxWireBytes =
      mode === "remote"
        ? 3_200 + (overrides.remoteWireDelta ?? 0)
        : 120_000 + (overrides.uncompressedWireDelta ?? 0);
    const txWireBytes = mode === "remote" ? 600 : 4_500;
    const rxDecodedBytes = 120_000 + (overrides.decodedDelta ?? 0);
    const txDecodedBytes = 4_500;
    const scenario = {
      bucket: "active-streaming-ws",
      id: "turn-streaming-chunks",
      label: "WS active turn 50 streaming chunks",
      transport: "ws",
      rxWireBytes,
      txWireBytes,
      totalWireBytes: rxWireBytes + txWireBytes,
      rxDecodedBytes,
      txDecodedBytes,
      totalDecodedBytes: rxDecodedBytes + txDecodedBytes,
      rxMessages: 52,
      txMessages: 52,
      ceiling: {
        totalWireBytes:
          mode === "remote"
            ? (overrides.remoteScenarioWireCeiling ?? 4_600)
            : (overrides.uncompressedScenarioWireCeiling ?? 136_000),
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
              : (overrides.uncompressedCompositeCeiling ?? 850_000),
          totalDecodedBytes: 850_000,
        },
      },
    };
  };
  return {
    schemaVersion: 1,
    modes: {
      remote: makeMode("remote", 1),
      uncompressed: makeMode("uncompressed", 1),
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
        id: "ws-client-ack-payload-bytes-per-50-chunks",
        label: "Client WS Ack payload bytes per 50 stream chunks",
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

  const emptyBuckets = wireBenchmark();
  emptyBuckets.modes.remote.buckets = [];
  assert.throws(() => validateWireBenchmark(emptyBuckets), /must list 1 to/);

  const badAggregate = wireBenchmark();
  badAggregate.modes.remote.composite.totalWireBytes += 1;
  assert.throws(() => validateWireBenchmark(badAggregate), /does not match weighted bucket sum/);

  const mismatchedModes = wireBenchmark();
  mismatchedModes.modes.uncompressed.buckets[0].scenarios[0].id = "other-scenario";
  assert.throws(() => validateWireBenchmark(mismatchedModes), /identical scenario ids/);

  assert.equal(validateClientWireBenchmark(clientWireBenchmark()).schemaVersion, 1);
  assert.throws(
    () => validateClientWireBenchmark({ ...clientWireBenchmark(), note: "@everyone" }),
    /unexpected fields/,
  );
  assert.throws(
    () => validateClientWireBenchmark({ schemaVersion: 1, metrics: [] }),
    /must list 1 to/,
  );
  const badClient = clientWireBenchmark();
  badClient.metrics[0].label = "@everyone";
  assert.throws(() => validateClientWireBenchmark(badClient), /short plain label/);
  const dupClient = clientWireBenchmark();
  dupClient.metrics.push({ ...dupClient.metrics[0] });
  assert.throws(() => validateClientWireBenchmark(dupClient), /repeats an earlier metric/);
});

test("renders wire transfer and client wire sections and handles jitter, regressions, per-section baselines, and partial runs", () => {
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
    baselineWireRun: { ...run, matchesBase: true },
    baselineClientWireRun: { ...run, matchesBase: true },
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

  // Different baselines per section render distinct links and section-specific fallback notice.
  const splitBaselines = renderComment({
    current: result(),
    baseline: result(),
    currentWire: wireBenchmark(),
    baselineWire: wireBenchmark(),
    currentClientWire: clientWireBenchmark(),
    baselineClientWire: clientWireBenchmark(),
    currentRun: run,
    baselineRun: { sha: "1111111aaa", url: "https://example.com/run/1", matchesBase: true },
    baselineWireRun: { sha: "2222222bbb", url: "https://example.com/run/2", matchesBase: false },
    baselineClientWireRun: {
      sha: "3333333ccc",
      url: "https://example.com/run/3",
      matchesBase: false,
    },
  });
  assert.match(splitBaselines, /Thread baseline: \[`1111111`\]/);
  assert.match(splitBaselines, /Wire baseline: \[`2222222`\]/);
  assert.match(splitBaselines, /Client wire baseline: \[`3333333`\]/);
  assert.match(splitBaselines, /Wire and Client wire baseline uses the latest successful `main`/);

  // Client-only PR (server tests skipped) uses accurate heading/status with no thread-transfer table.
  const clientOnly = renderComment({
    currentClientWire: clientWireBenchmark({ lifecycleObserved: 1 }),
    baselineClientWire: clientWireBenchmark(),
    currentRun: run,
    baselineClientWireRun: { ...run, matchesBase: true },
  });
  assert.match(clientOnly, /## Wire transfer impact/);
  assert.match(clientOnly, /✅ Client wire efficiency remains within every enforced ceiling/);
  assert.match(clientOnly, /### Client wire efficiency/);
  assert.match(clientOnly, /−2 \(−66\.7%\)/);
  assert.doesNotMatch(clientOnly, /\| Provider \| Metric \|/);

  // Partial failed CI run never shows an all-green banner.
  const partialFailure = renderComment({
    currentClientWire: clientWireBenchmark(),
    baselineClientWire: clientWireBenchmark(),
    currentRun: { ...run, conclusion: "failure" },
    baselineClientWireRun: { ...run, matchesBase: true },
  });
  assert.match(partialFailure, /⚠️ Measured suites are within their ceilings, but CI failed/);
  assert.match(partialFailure, /Partial CI result.*missing thread transfer, wire benchmark/);
});

test("resolves wire and client wire artifacts without selecting unused server baselines on client-only runs", async () => {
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
  assert.equal(outputs.baseline_artifact, "false");
  assert.equal(outputs.baseline_wire_artifact, "false");
  assert.equal(outputs.baseline_client_wire_artifact, "true");
  assert.equal(outputs.baseline_client_wire_run_id, "100");
  assert.equal(outputs.baseline_client_wire_matches_base, "true");
});

test("preserves a fuller same-SHA comment when a partial rerun produces fewer artifacts", async () => {
  let updated = false;
  const sha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  await upsertCommentForCurrentHead(
    {
      paginate: async () => [
        {
          id: 9,
          user: { login: "github-actions[bot]" },
          body: `<!-- t3-thread-transfer-report -->\n<!-- t3-thread-transfer-result-sha:${sha} -->\n<!-- t3-thread-transfer-coverage:${sha}:111 -->`,
        },
      ],
      rest: {
        issues: {
          listComments: () => {},
          createComment: () => {
            updated = true;
          },
          updateComment: () => {
            updated = true;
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
    "partial body",
    {
      incomingSha: sha,
      incomingCoverage: { thread: false, wire: false, client: true },
    },
  );
  assert.equal(updated, false);
});
