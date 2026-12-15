import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_BOT_OWNER_GATEWAY } from "@t3tools/contracts";

import {
  botBuiltInTools,
  botMcpServerAllowed,
  BOT_MESSAGE_OWNER_TOOL,
  BOT_REQUEST_SECRET_TOOL,
  BOT_SKILL_PROPOSE_TOOL,
  botSkillInvocationAllowed,
  botToolAllowed,
  botToolHardNo,
  claudeDisallowedToolsForBot,
  withOwnerGateway,
} from "./toolPolicy.ts";

const policy = {
  mcpServers: ["trusphere"],
  allow: ["Read", "Grep", "mcp__trusphere__tickets_*", "mcp__t3-code__t3_thread_read"],
  deny: ["mcp__trusphere__tickets_delete"],
};

describe("botToolHardNo", () => {
  const everything = { mcpServers: ["bamboohr", "trusphere", "stripe"], allow: ["*"], deny: [] };

  it.each([
    "mcp__bamboohr__get_employee",
    "mcp__BambooHR__listTimeOff",
    "mcp__trusphere__hiring_list_jobs",
    "mcp__ops__run_payroll",
    "mcp__ops__getSalaryBands",
    "mcp__stripe__create_payment_intent",
    "mcp__stripe__payments_create",
    "mcp__billing__pay-invoice",
    "mcp__expensify__approveExpense",
    "mcp__docusign__sign_contract",
  ])("refuses %s even when every tool is allowed", (tool) => {
    assert.isTrue(botToolHardNo(tool));
    assert.isFalse(botToolAllowed(everything, tool));
  });

  it.each([
    "mcp__trusphere__tickets_get",
    "mcp__trusphere__assets_transfer",
    "mcp__trusphere__erp_get_customer_order",
    "mcp__stripe__list_payments",
    "mcp__t3-code__t3_bot_list",
    "Bash",
  ])("leaves %s to the bot's policy", (tool) => {
    assert.isFalse(botToolHardNo(tool));
    assert.isTrue(botToolAllowed(everything, tool));
  });

  it("is not lifted by naming the tool in allow", () => {
    const tool = "mcp__bamboohr__get_employee";
    assert.isFalse(botToolAllowed({ mcpServers: ["bamboohr"], allow: [tool], deny: [] }, tool));
  });
});

describe("botToolAllowed", () => {
  it("denies a tool no allow glob matches, so new tools start denied", () => {
    assert.isFalse(botToolAllowed(policy, "Bash"));
    assert.isFalse(botToolAllowed(policy, "mcp__trusphere__people_list"));
  });

  it("allows a tool an allow glob matches", () => {
    assert.isTrue(botToolAllowed(policy, "Read"));
    assert.isTrue(botToolAllowed(policy, "mcp__trusphere__tickets_get"));
  });

  it("lets a deny glob win over an allow glob", () => {
    assert.isFalse(botToolAllowed(policy, "mcp__trusphere__tickets_delete"));
  });

  it("matches the whole name, not a prefix", () => {
    assert.isFalse(botToolAllowed(policy, "ReadNotebook"));
  });

  it("never allows tools that spawn work outside the bot thread", () => {
    const everything = { mcpServers: [], allow: ["*"], deny: [] };
    assert.isFalse(botToolAllowed(everything, "Agent"));
    assert.isFalse(botToolAllowed(everything, "Task"));
    assert.isFalse(botToolAllowed(everything, "mcp__t3-code__t3_thread_launch"));
    assert.isFalse(botToolAllowed(everything, "mcp__t3-code__schedule_task"));
    assert.isFalse(botToolAllowed(everything, "mcp__t3-code__t3_bot_kill_switch"));
    assert.isTrue(botToolAllowed(everything, "Write"));
  });

  it("runs delegate_task only when the owner allows it, since its helper inherits the fence", () => {
    const delegate = "mcp__t3-code__delegate_task";
    assert.isFalse(botToolAllowed(policy, delegate));
    assert.isTrue(botToolAllowed({ mcpServers: [], allow: [delegate], deny: [] }, delegate));
    assert.isTrue(
      botToolAllowed({ mcpServers: [], allow: ["mcp__t3-code__*"], deny: [] }, delegate),
    );
    assert.isFalse(
      botToolAllowed({ mcpServers: [], allow: ["mcp__t3-code__*"], deny: [delegate] }, delegate),
    );
  });

  it("ties destination discovery to delegation while keeping explicit denies and link management closed", () => {
    const delegate = "mcp__t3-code__delegate_task";
    for (const name of ["t3_project_list", "t3_environment_links"]) {
      const tool = "mcp__t3-code__" + name;
      assert.isFalse(botToolAllowed(policy, tool));
      assert.isFalse(botToolAllowed({ ...policy, allow: [tool] }, tool));
      assert.isTrue(botToolAllowed({ ...policy, allow: [delegate] }, tool));
      assert.isFalse(botToolAllowed({ ...policy, allow: ["*"], deny: [tool] }, tool));
      assert.isFalse(botToolAllowed({ ...policy, allow: ["*"], deny: [delegate] }, tool));
    }
    for (const name of ["t3_environment_link", "t3_environment_unlink", "t3_thread_handoff"]) {
      assert.isFalse(botToolAllowed({ ...policy, allow: ["*"] }, "mcp__t3-code__" + name));
    }
  });

  it("treats glob metacharacters other than * literally", () => {
    const dotted = { mcpServers: [], allow: ["a.b"], deny: [] };
    assert.isTrue(botToolAllowed(dotted, "a.b"));
    assert.isFalse(botToolAllowed(dotted, "axb"));
  });

  it("lets every bot message its owner unless a deny glob matches", () => {
    assert.isTrue(botToolAllowed(policy, BOT_MESSAGE_OWNER_TOOL));
    // Asking only shows the owner a secret card, so every bot may, unless denied.
    assert.isTrue(botToolAllowed(policy, BOT_REQUEST_SECRET_TOOL));
    assert.isFalse(
      botToolAllowed({ ...policy, deny: ["mcp__t3-code__*"] }, BOT_REQUEST_SECRET_TOOL),
    );
    assert.isFalse(
      botToolAllowed({ ...policy, deny: ["mcp__t3-code__*"] }, BOT_MESSAGE_OWNER_TOOL),
    );
  });
});

describe("botMcpServerAllowed", () => {
  it("attaches only the policy's servers", () => {
    assert.isTrue(botMcpServerAllowed(policy, "trusphere"));
    assert.isFalse(botMcpServerAllowed(policy, "github"));
  });
});

describe("Claude options for a bot", () => {
  it("offers only the built-in tools the policy allows", () => {
    assert.deepStrictEqual(botBuiltInTools(policy, ["Bash", "Read", "Grep", "Agent", "Write"]), [
      "Read",
      "Grep",
    ]);
  });

  it("drops whole MCP servers and exact denied tools from the model's context", () => {
    const disallowed = claudeDisallowedToolsForBot(policy, ["trusphere", "github", "t3-code"]);
    assert.include(disallowed, "mcp__github");
    assert.include(disallowed, "mcp__trusphere__tickets_delete");
    assert.notInclude(disallowed, "mcp__trusphere");
    assert.notInclude(disallowed, "mcp__t3-code");
  });
});

describe("bot skills", () => {
  it("lets every bot propose a skill, since a proposal waits for the owner", () => {
    assert.isTrue(botToolAllowed({ mcpServers: [], allow: [], deny: [] }, BOT_SKILL_PROPOSE_TOOL));
  });

  it("runs only the bot's own loaded skills through the Skill tool", () => {
    const names = ["weekly-report"];
    assert.isTrue(botSkillInvocationAllowed(names, { skill: "bot-skills:weekly-report" }));
    assert.isTrue(botSkillInvocationAllowed(names, { skill: "weekly-report" }));
    assert.isFalse(botSkillInvocationAllowed(names, { skill: "bot-skills:other" }));
    assert.isFalse(botSkillInvocationAllowed(names, { skill: "init" }));
    assert.isFalse(botSkillInvocationAllowed(names, {}));
  });
});

describe("withOwnerGateway", () => {
  const gatewayServers = ["mempalace", "tailscale", "sheets", "trusphere", "glean", "t3-code"];
  /** A bot made since the setting existed: it stores the default. */
  const plain = {
    mcpServers: [],
    allow: ["Read"],
    deny: [],
    ownerGateway: DEFAULT_BOT_OWNER_GATEWAY,
  };
  const owner = { kind: "personal" as const, gatewayServers, ownerTurn: true };

  it("leaves a bot made before the setting existed exactly as it was", () => {
    const legacy = { mcpServers: ["sheets"], allow: ["Read", "mcp__sheets__get_values"], deny: [] };
    assert.deepStrictEqual(withOwnerGateway(legacy, owner), legacy);
    assert.deepStrictEqual(withOwnerGateway(legacy, { ...owner, ownerTurn: false }), legacy);
  });

  it("inherits nothing after the owner turned the offer down", () => {
    const dismissed = {
      ...plain,
      ownerGateway: { inherit: false, exclude: [], shareWithOthers: false, offerDismissed: true },
    };
    assert.deepStrictEqual(withOwnerGateway(dismissed, owner), dismissed);
  });

  it("gives a default bot every gateway server, with all of its tools", () => {
    const effective = withOwnerGateway(plain, owner);
    assert.deepStrictEqual(effective.mcpServers, [
      "mempalace",
      "tailscale",
      "sheets",
      "trusphere",
      "glean",
    ]);
    assert.isTrue(botMcpServerAllowed(effective, "trusphere"));
    assert.isTrue(botToolAllowed(effective, "mcp__trusphere__people_get_user"));
    assert.isTrue(botToolAllowed(effective, "mcp__glean__search"));
    assert.deepStrictEqual(claudeDisallowedToolsForBot(effective, gatewayServers), [
      ...claudeDisallowedToolsForBot(plain, []),
    ]);
  });

  it("follows the gateway: a server added later is inherited too", () => {
    const later = withOwnerGateway(plain, {
      ...owner,
      gatewayServers: [...gatewayServers, "jira"],
    });
    assert.include(later.mcpServers, "jira");
    assert.isTrue(botToolAllowed(later, "mcp__jira__search_issues"));
  });

  it("never widens T3's own server or a reserved gateway name", () => {
    const effective = withOwnerGateway(plain, { ...owner, reserved: ["trusphere"] });
    assert.notInclude(effective.mcpServers, "t3-code");
    assert.notInclude(effective.mcpServers, "trusphere");
    assert.isFalse(botToolAllowed(effective, "mcp__t3-code__t3_thread_read"));
    assert.isFalse(botToolAllowed(effective, "mcp__trusphere__people_get_user"));
  });

  it("keeps an explicitly denied server denied", () => {
    const effective = withOwnerGateway(
      { ...plain, deny: ["mcp__tailscale__*", "mcp__sheets__update_values"] },
      owner,
    );
    assert.notInclude(effective.mcpServers, "tailscale");
    assert.isFalse(botToolAllowed(effective, "mcp__tailscale__list_devices"));
    assert.include(claudeDisallowedToolsForBot(effective, gatewayServers), "mcp__tailscale");
    assert.include(effective.mcpServers, "sheets");
    assert.isTrue(botToolAllowed(effective, "mcp__sheets__get_values"));
    assert.isFalse(botToolAllowed(effective, "mcp__sheets__update_values"));
  });

  it("leaves out excluded servers, and keeps a server's explicit allow rules narrow", () => {
    const effective = withOwnerGateway(
      {
        mcpServers: ["sheets"],
        allow: ["mcp__sheets__get_values"],
        deny: [],
        ownerGateway: { inherit: true, exclude: ["glean"], shareWithOthers: false },
      },
      owner,
    );
    assert.notInclude(effective.mcpServers, "glean");
    assert.isFalse(botToolAllowed(effective, "mcp__glean__search"));
    assert.isTrue(botToolAllowed(effective, "mcp__sheets__get_values"));
    assert.isFalse(botToolAllowed(effective, "mcp__sheets__update_values"));
    assert.isTrue(botToolAllowed(effective, "mcp__mempalace__mempalace_search"));
  });

  it("inherits nothing when the bot opted out", () => {
    const policy = {
      ...plain,
      ownerGateway: { inherit: false, exclude: [], shareWithOthers: true },
    };
    assert.deepStrictEqual(withOwnerGateway(policy, owner), policy);
  });

  it("gives someone else's turn none of the owner's servers unless the owner shares them", () => {
    const stranger = { ...owner, ownerTurn: false };
    const fenced = withOwnerGateway(plain, stranger);
    assert.deepStrictEqual(fenced, plain);
    assert.isFalse(botToolAllowed(fenced, "mcp__tailscale__list_devices"));
    const shared = withOwnerGateway(
      { ...plain, ownerGateway: { inherit: true, exclude: [], shareWithOthers: true } },
      stranger,
    );
    assert.isTrue(botToolAllowed(shared, "mcp__tailscale__list_devices"));
  });

  it("gives a team bot no local servers, as before", () => {
    assert.deepStrictEqual(withOwnerGateway(plain, { ...owner, kind: "team" }), plain);
  });

  it("keeps the never-for-bots tools and hard nos blocked", () => {
    const effective = withOwnerGateway(plain, {
      ...owner,
      gatewayServers: [...gatewayServers, "gusto", "stripe"],
    });
    assert.isFalse(botToolAllowed(effective, "mcp__gusto__list_employees"));
    assert.isFalse(botToolAllowed(effective, "mcp__stripe__create_payment_intent"));
    assert.isFalse(botToolAllowed(effective, "mcp__t3-code__t3_thread_launch"));
    assert.isFalse(botToolAllowed(effective, "mcp__t3-code__t3_mcp_server_update"));
    assert.isFalse(botToolAllowed(effective, "Agent"));
    assert.isTrue(botToolAllowed(effective, "mcp__stripe__list_payments"));
  });
});
