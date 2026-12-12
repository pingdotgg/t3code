#!/usr/bin/env node
// Jump Apps: an MCP server that only draws. The agent gathers data through the club's other
// connectors (Jump, Snowflake, Dynamics) and passes it here; the tool answers with an MCP App.
// It stays dependency-free, without Effect, so it can move into Jump's own MCP server as is.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const APP_MIME_TYPE = "text/html;profile=mcp-app";
const RENEWAL_PLAN_URI = "ui://jump/renewal-plan";
const renewalPlanHtml = NodeFS.readFileSync(new URL("./renewalPlan.html", import.meta.url), "utf8");

const text = { type: "string" } as const;
const number = { type: "number" } as const;
const strings = { type: "array", items: text } as const;

const showRenewalPlan = {
  name: "show_renewal_plan",
  title: "Show renewal action plan",
  description: [
    "Show an interactive renewal action plan card for one season ticket account.",
    "Before calling, gather what you can: the account's plan, seats and ticket history from Jump;",
    "attendance and spend trends from Snowflake; the account owner, open renewal opportunity and",
    "latest activity from Dynamics 365. Score renewal risk from falling attendance, falling spend",
    "and gaps in contact. Leave out what you could not find, and list the systems you used in",
    "`sources`. The card's buttons send follow-up requests back to you in the thread.",
  ].join(" "),
  inputSchema: {
    type: "object",
    required: ["account", "risk", "talkingPoints"],
    properties: {
      account: {
        type: "object",
        required: ["name"],
        properties: {
          name: text,
          accountId: text,
          plan: { ...text, description: "Season ticket plan, e.g. Full season 2026-27" },
          seats: { ...number, description: "Number of seats on the plan" },
          location: { ...text, description: "Section, row and seats" },
          tenureYears: number,
          annualValue: { ...number, description: "Current annual plan value" },
          currency: { ...text, description: "ISO currency code, USD when omitted" },
          renewalDeadline: { ...text, description: "ISO date" },
        },
      },
      risk: {
        type: "object",
        required: ["level"],
        properties: {
          level: { type: "string", enum: ["low", "medium", "high"] },
          score: { ...number, description: "0 (safe) to 100 (likely to churn)" },
          drivers: { ...strings, description: "Short reasons behind the score" },
        },
      },
      trend: {
        type: "array",
        description: "Oldest first, one entry per season or month",
        items: {
          type: "object",
          required: ["label"],
          properties: {
            label: text,
            attendanceRate: { ...number, description: "Share of tickets scanned, 0 to 1" },
            spend: { ...number, description: "Spend beyond the plan: concessions, merch, extras" },
          },
        },
      },
      crm: {
        type: "object",
        properties: {
          owner: { ...text, description: "Account owner or sales rep" },
          opportunity: {
            type: "object",
            properties: { name: text, stage: text, amount: number, closeDate: text },
          },
          lastActivity: { ...text, description: "Latest logged touch, e.g. Call on 2026-11-02" },
        },
      },
      talkingPoints: strings,
      recommendedOffer: text,
      sources: { ...strings, description: "Systems the data came from, e.g. Jump, Snowflake" },
    },
  },
  _meta: { ui: { resourceUri: RENEWAL_PLAN_URI } },
};

type JsonRpcId = string | number;
type Params = Record<string, unknown>;

function summarize(args: Params): string {
  const account = (args.account ?? {}) as Params;
  const risk = (args.risk ?? {}) as Params;
  const points = Array.isArray(args.talkingPoints) ? args.talkingPoints.length : 0;
  return `Showed the renewal plan for ${String(account.name ?? "the account")}: ${String(
    risk.level ?? "unknown",
  )} risk, ${points} talking points. The user sees it as a card and can act on it from there.`;
}

function handle(method: string, params: Params): unknown {
  switch (method) {
    case "initialize":
      return {
        protocolVersion:
          typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-11-25",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "jump-apps", version: "0.1.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: [showRenewalPlan] };
    case "tools/call": {
      if (params.name !== showRenewalPlan.name)
        throw new Error(`Unknown tool: ${String(params.name)}`);
      const args = (params.arguments ?? {}) as Params;
      return { content: [{ type: "text", text: summarize(args) }], structuredContent: args };
    }
    case "resources/list":
      return {
        resources: [
          { uri: RENEWAL_PLAN_URI, name: "Renewal action plan", mimeType: APP_MIME_TYPE },
        ],
      };
    case "resources/read": {
      if (params.uri !== RENEWAL_PLAN_URI)
        throw new Error(`Unknown resource: ${String(params.uri)}`);
      return {
        contents: [{ uri: RENEWAL_PLAN_URI, mimeType: APP_MIME_TYPE, text: renewalPlanHtml }],
      };
    }
    default: {
      const error = new Error(`Method not found: ${method}`);
      Object.assign(error, { code: -32601 });
      throw error;
    }
  }
}

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  let message: { id?: JsonRpcId; method?: string; params?: Params };
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    continue;
  }
  // Notifications (no id) need no answer.
  if (message.id === undefined || typeof message.method !== "string") continue;
  try {
    send({ jsonrpc: "2.0", id: message.id, result: handle(message.method, message.params ?? {}) });
  } catch (error) {
    const code = (error as { code?: number }).code ?? -32603;
    send({ jsonrpc: "2.0", id: message.id, error: { code, message: (error as Error).message } });
  }
}
