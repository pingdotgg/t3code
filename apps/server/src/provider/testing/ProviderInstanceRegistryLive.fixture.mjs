#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
const requiredCwd = process.env.T3_CLAUDE_REQUIRED_CWD;
if (requiredCwd && process.cwd() !== NodeFS.realpathSync(requiredCwd)) {
  process.stderr.write(`claude: refusing to run outside ${requiredCwd}\n`);
  process.exit(1);
}
if (process.argv.includes("--version")) {
  process.stdout.write("claude 2.1.219\n");
  process.exit(0);
}
const loginMarker = process.env.T3_CLAUDE_LOGIN_MARKER;
const signedOut = loginMarker !== undefined && !NodeFS.existsSync(loginMarker);
if (process.env.T3_CLAUDE_PROBE_LOG)
  NodeFS.appendFileSync(process.env.T3_CLAUDE_PROBE_LOG, "probe\n");
const readCliFlag = (flag) => {
  const prefix = `${flag}=`;
  const equals = process.argv.find((arg) => arg.startsWith(prefix));
  if (equals !== undefined) return equals.slice(prefix.length);
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const cliModel = readCliFlag("--model");
const cliSessionId = readCliFlag("--session-id");
const isTurn = cliModel !== undefined;
const waitGate = async (url, kind) => {
  if (!url) return;
  await fetch(`${url}?kind=${encodeURIComponent(kind)}`).catch(() => {});
};
const readInitModels = () => {
  const modelsFile = process.env.T3_CLAUDE_INIT_MODELS_FILE;
  if (!modelsFile || !NodeFS.existsSync(modelsFile)) return [];
  return JSON.parse(NodeFS.readFileSync(modelsFile, "utf8"));
};
const lines = NodeReadline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "user" && isTurn) {
    const sessionId = message.session_id || cliSessionId || "11111111-1111-4111-8111-111111111111";
    const userUuid = message.uuid;
    const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
    emit({
      type: "system",
      subtype: "init",
      session_id: sessionId,
      model: cliModel,
      tools: [],
      mcp_servers: [],
      permissionMode: "default",
      slash_commands: [],
      apiKeySource: "user",
      uuid: "00000000-0000-4000-8000-000000000001",
    });
    emit({
      type: "assistant",
      message: {
        model: cliModel,
        id: "msg_turn_1",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: `model:${cliModel}` }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
      parent_tool_use_id: null,
      uuid: "00000000-0000-4000-8000-000000000002",
      session_id: sessionId,
      ...(userUuid ? { user_message_uuids: [userUuid] } : {}),
    });
    emit({
      type: "result",
      subtype: "success",
      duration_ms: 1,
      duration_api_ms: 1,
      is_error: false,
      num_turns: 1,
      result: `model:${cliModel}`,
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: {},
      permission_denials: [],
      uuid: "00000000-0000-4000-8000-000000000003",
      session_id: sessionId,
      terminal_reason: "completed",
      ...(userUuid ? { user_message_uuid: userUuid } : {}),
    });
    return;
  }
  if (message.type !== "control_request") return;
  if (message.request?.subtype === "get_usage" && signedOut) {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: { session: {}, rate_limits_available: false, rate_limits: null },
        },
      }) + "\n",
    );
    return;
  }
  if (message.request?.subtype === "get_usage") {
    void waitGate(process.env.T3_CLAUDE_OPTIONAL_GATE_URL, "usage").then(() => {
      const marker = process.env.T3_CLAUDE_RESET_MARKER;
      const usageFailsUntil = process.env.T3_CLAUDE_USAGE_FAILS_UNTIL;
      if (
        (usageFailsUntil && !NodeFS.existsSync(usageFailsUntil)) ||
        (process.env.T3_CLAUDE_USAGE_FAILS_AFTER_CLAIM && marker && NodeFS.existsSync(marker))
      ) {
        process.stdout.write(
          JSON.stringify({
            type: "control_response",
            response: { subtype: "error", request_id: message.request_id, error: "usage failed" },
          }) + "\n",
        );
        return;
      }
      process.stdout.write(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {
              session: {},
              subscription_type: "pro",
              rate_limits_available: true,
              rate_limits: {
                five_hour: {
                  utilization: marker && NodeFS.existsSync(marker) ? 0 : 100,
                  resets_at: null,
                },
              },
            },
          },
        }) + "\n",
      );
    });
    return;
  }
  if (message.request?.subtype === "get_settings" && process.env.T3_CLAUDE_SETTINGS_UNSUPPORTED) {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: message.request_id,
          error: "Unsupported control request subtype: get_settings",
        },
      }) + "\n",
    );
    return;
  }
  if (message.request?.subtype === "get_settings") {
    void waitGate(process.env.T3_CLAUDE_OPTIONAL_GATE_URL, "settings").then(() => {
      const sources = JSON.parse(process.env.T3_CLAUDE_SETTINGS_SOURCES ?? "[]");
      // Like Claude Code, `effective` is the last-writer merge, which hides per-source caps.
      const effective = { modelSettings: {} };
      for (const { settings } of sources) {
        Object.assign(effective, settings, {
          modelSettings: Object.assign(effective.modelSettings, settings.modelSettings),
        });
      }
      process.stdout.write(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: { effective, sources },
          },
        }) + "\n",
      );
    });
    return;
  }
  if (message.request?.subtype === "initialize") {
    const gateUrl = isTurn ? undefined : process.env.T3_CLAUDE_INIT_GATE_URL;
    void waitGate(gateUrl, "initialize").then(() => {
      process.stdout.write(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {
              commands: [],
              agents: [],
              models: readInitModels(),
              output_style: "default",
              available_output_styles: ["default"],
              account: signedOut
                ? { tokenSource: "none", apiProvider: "firstParty" }
                : { email: "test@example.com", subscriptionType: "pro", tokenSource: "oauth" },
            },
          },
        }) + "\n",
      );
    });
    return;
  }
  if (isTurn) {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: message.request_id, response: {} },
      }) + "\n",
    );
  }
});
// Stay alive for control requests only while the parent lives; SDK abort does not await child exit.
const keepAlive = setInterval(() => {}, 1_000);
lines.on("close", () => {
  clearInterval(keepAlive);
  process.exit(0);
});
