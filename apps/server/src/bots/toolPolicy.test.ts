import { assert, describe, it } from "@effect/vitest";
import { BUILTIN_TOOL_NAMES } from "@anthropic-ai/claude-agent-sdk";
import {
  BOT_SHARED_ALLOW_GLOBS,
  DEFAULT_BOT_ALLOW_GLOBS,
  DEFAULT_BOT_CONFIGURE_TRUHUB,
  DEFAULT_BOT_OWNER_GATEWAY,
} from "@t3tools/contracts/bots";

import {
  botBuiltInTools,
  botMcpServerAllowed,
  BOT_MESSAGE_OWNER_TOOL,
  BOT_OWNER_CONFIGURE_TOOLS,
  BOT_REQUEST_SECRET_TOOL,
  BOT_SEND_TO_USER_TOOL,
  BOT_INSTRUCTIONS_READ_TOOL,
  BOT_CREATE_THREADS_TOOL,
  BOT_OWNER_THREAD_TOOLS,
  BOT_SKILL_PROPOSE_TOOL,
  BOT_THREAD_LAUNCH_TOOL,
  BOT_THREAD_SEND_TOOL,
  botSkillInvocationAllowed,
  botToolAllowed,
  botToolHardNo,
  botTurnToolPolicy,
  claudeDisallowedToolsForBot,
  NEVER_FOR_BOTS,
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

  it("never offers a build extension's tools, which act as the owner", () => {
    assert.isFalse(botToolAllowed(everything, "mcp__t3-code__ext_demo_ping"));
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
    assert.isFalse(botToolAllowed(everything, "mcp__t3-code__t3_workflow"));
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
    assert.isTrue(botToolAllowed(policy, BOT_SEND_TO_USER_TOOL));
    assert.isTrue(botToolAllowed(policy, BOT_MESSAGE_OWNER_TOOL));
    // Asking only shows the owner a secret card, so every bot may, unless denied.
    assert.isTrue(botToolAllowed(policy, BOT_REQUEST_SECRET_TOOL));
    assert.isFalse(botToolAllowed({ ...policy, deny: ["mcp__t3-code__*"] }, BOT_SEND_TO_USER_TOOL));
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

  it("lets every bot read its own standing instructions unless its policy denies it", () => {
    assert.isTrue(
      botToolAllowed({ mcpServers: [], allow: [], deny: [] }, BOT_INSTRUCTIONS_READ_TOOL),
    );
    assert.isFalse(
      botToolAllowed(
        { mcpServers: [], allow: [], deny: [BOT_INSTRUCTIONS_READ_TOOL] },
        BOT_INSTRUCTIONS_READ_TOOL,
      ),
    );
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
    assert.isFalse(botToolAllowed(effective, "mcp__t3-code__t3_workflow"));
    assert.isFalse(botToolAllowed(effective, "mcp__t3-code__t3_mcp_server_update"));
    assert.isFalse(botToolAllowed(effective, "Agent"));
    assert.isTrue(botToolAllowed(effective, "mcp__stripe__list_payments"));
  });
});

describe("full access, the default for a new bot", () => {
  const full = {
    mcpServers: [],
    allow: [...DEFAULT_BOT_ALLOW_GLOBS],
    deny: [],
    ownerGateway: DEFAULT_BOT_OWNER_GATEWAY,
    fullAccessOffer: "not-offered" as const,
  };
  const ownerTurn = botTurnToolPolicy(full, { ownerTurn: true });

  it("gives the owner's turns every built-in tool a normal thread has, but the ones no bot runs", () => {
    const offered = botBuiltInTools(ownerTurn, BUILTIN_TOOL_NAMES);
    assert.includeMembers(offered, ["Bash", "Read", "Write", "Edit", "WebFetch", "WebSearch"]);
    assert.deepStrictEqual(
      BUILTIN_TOOL_NAMES.filter((tool) => !offered.includes(tool)).toSorted(),
      BUILTIN_TOOL_NAMES.filter((tool) => NEVER_FOR_BOTS.has(tool)).toSorted(),
    );
  });

  it("gives the owner's turns T3 Code's tools and the owner's MCP gateway", () => {
    for (const tool of [
      "t3_project_delete",
      "t3_thread_read",
      "pull_request_merge",
      "preview_open",
    ]) {
      assert.isTrue(botToolAllowed(ownerTurn, `mcp__t3-code__${tool}`), tool);
    }
    const effective = withOwnerGateway(ownerTurn, {
      kind: "personal",
      gatewayServers: ["glean", "sheets"],
      ownerTurn: true,
    });
    assert.deepStrictEqual(effective.mcpServers, ["glean", "sheets"]);
    assert.isTrue(botToolAllowed(effective, "mcp__glean__search"));
  });

  it("still refuses every tool no bot may call, and every hard no", () => {
    const t3 = [...NEVER_FOR_BOTS].filter((tool) => tool.startsWith("mcp__t3-code__"));
    assert.includeMembers(t3, [
      "mcp__t3-code__t3_pending_request",
      "mcp__t3-code__t3_bot_kill_switch",
      "mcp__t3-code__t3_messaging_send",
      "mcp__t3-code__t3_workflow",
      "mcp__t3-code__t3_thread_import",
    ]);
    for (const tool of NEVER_FOR_BOTS) assert.isFalse(botToolAllowed(ownerTurn, tool), tool);
    assert.isFalse(botToolAllowed(ownerTurn, "mcp__gusto__run_payroll"));
    assert.isFalse(botToolAllowed(ownerTurn, "mcp__stripe__create_payment_intent"));
  });

  it("keeps the owner's deny globs", () => {
    const narrowed = botTurnToolPolicy({ ...full, deny: ["Bash"] }, { ownerTurn: true });
    assert.isFalse(botToolAllowed(narrowed, "Bash"));
    assert.isTrue(botToolAllowed(narrowed, "Write"));
  });

  it("gives anyone else's turn only what a new bot got before: no shell, no other T3 tools", () => {
    const visitor = botTurnToolPolicy(
      { ...full, deny: ["mcp__t3-code__t3_bot_create"] },
      {
        ownerTurn: false,
      },
    );
    assert.deepStrictEqual(visitor.allow, BOT_SHARED_ALLOW_GLOBS);
    assert.deepStrictEqual(visitor.deny, [
      "mcp__t3-code__t3_bot_create",
      ...BOT_OWNER_THREAD_TOOLS,
    ]);
    for (const tool of ["Bash", "PowerShell", "Monitor", "WebFetch"]) {
      assert.isFalse(botToolAllowed(visitor, tool), tool);
    }
    for (const tool of ["t3_project_delete", "t3_thread_read", "pull_request_merge"]) {
      assert.isFalse(botToolAllowed(visitor, `mcp__t3-code__${tool}`), tool);
    }
    assert.isTrue(botToolAllowed(visitor, "mcp__t3-code__preview_open"));
  });

  it("gives anyone else the bot's own list when full access sits beside one", () => {
    // An older bot that accepted full access keeps what it gave others before.
    const accepted = { ...full, allow: ["*", "Read", "mcp__sheets__*"], mcpServers: ["sheets"] };
    const visitor = botTurnToolPolicy(accepted, { ownerTurn: false });
    assert.deepStrictEqual(visitor.allow, ["Read", "mcp__sheets__*"]);
    assert.isFalse(botToolAllowed(visitor, "Write"));
    assert.isTrue(botToolAllowed(visitor, "mcp__sheets__get_values"));
  });

  it("never reaches a server the turn doesn't attach, wildcard or not", () => {
    assert.isFalse(botToolAllowed(ownerTurn, "mcp__glean__search"));
    assert.isFalse(botToolAllowed({ ...full, allow: ["mcp__glean__*"] }, "mcp__glean__search"));
    assert.isTrue(botToolAllowed({ ...full, mcpServers: ["glean"] }, "mcp__glean__search"));
  });

  it("leaves a narrowed bot's list as its owner wrote it, in any turn", () => {
    const narrow = { mcpServers: [], allow: ["Read", "Bash"], deny: [] };
    // Only the thread-send gate is added: it opens on the owner's own turn alone.
    const asWritten = { ...narrow, deny: [...BOT_OWNER_THREAD_TOOLS] };
    assert.deepStrictEqual(botTurnToolPolicy(narrow, { ownerTurn: false }), asWritten);
    assert.deepStrictEqual(botTurnToolPolicy(narrow, { ownerTurn: true }), asWritten);
    assert.deepStrictEqual(
      botTurnToolPolicy(narrow, { ownerTurn: true, threadSend: true }),
      narrow,
    );
  });
});

describe("configuring The Hub for the owner", () => {
  const t3 = (tool: string) => `mcp__t3-code__${tool}`;
  const able = {
    mcpServers: [],
    allow: [...DEFAULT_BOT_ALLOW_GLOBS],
    deny: [],
    ownerGateway: DEFAULT_BOT_OWNER_GATEWAY,
    configureTruHub: DEFAULT_BOT_CONFIGURE_TRUHUB,
  };
  const configureTools = [...BOT_OWNER_CONFIGURE_TOOLS];

  it("covers the new tools and the ones unblocked for the owner", () => {
    assert.includeMembers(
      configureTools,
      [
        "t3_settings_read",
        "t3_settings_update",
        "t3_connection_start",
        "t3_connection_status",
        "t3_bot_update",
        "t3_keybindings_read",
        "t3_keybinding_upsert",
        "t3_keybinding_remove",
        "t3_mcp_server_update",
        "t3_environment_link",
        "t3_environment_unlink",
        "schedule_task",
        "run_scheduled_task_now",
      ].map(t3),
    );
    for (const tool of configureTools) assert.isFalse(NEVER_FOR_BOTS.has(tool), tool);
  });

  it("allows them on the owner's turns of a bot that has the ability", () => {
    const ownerTurn = botTurnToolPolicy(able, { ownerTurn: true });
    for (const tool of configureTools) assert.isTrue(botToolAllowed(ownerTurn, tool), tool);
  });

  it("refuses them on anyone else's turn, operators included", () => {
    for (const operator of [false, true]) {
      const otherTurn = botTurnToolPolicy(able, { ownerTurn: false, operator });
      for (const tool of configureTools) assert.isFalse(botToolAllowed(otherTurn, tool), tool);
      assert.includeMembers(claudeDisallowedToolsForBot(otherTurn, []), configureTools);
    }
  });

  it("refuses them for a bot without the ability, or made before it existed", () => {
    const { configureTruHub: _omit, ...legacy } = able;
    for (const policy of [legacy, { ...able, configureTruHub: { enabled: false } }]) {
      const ownerTurn = botTurnToolPolicy(policy, { ownerTurn: true });
      for (const tool of configureTools) assert.isFalse(botToolAllowed(ownerTurn, tool), tool);
      assert.includeMembers(claudeDisallowedToolsForBot(ownerTurn, []), configureTools);
    }
  });

  it("keeps the owner's deny globs and narrowed allow lists", () => {
    const ownerTurn = botTurnToolPolicy(
      { ...able, deny: [t3("t3_settings_update")] },
      { ownerTurn: true },
    );
    assert.isFalse(botToolAllowed(ownerTurn, t3("t3_settings_update")));
    assert.isTrue(botToolAllowed(ownerTurn, t3("t3_settings_read")));
    const narrowed = { ...able, allow: [t3("t3_settings_read")] };
    assert.isFalse(botToolAllowed(narrowed, t3("t3_settings_update")));
  });

  it("never lifts the kill switch, Messaging, delegation-free thread tools or a hard no", () => {
    const ownerTurn = botTurnToolPolicy(able, { ownerTurn: true });
    for (const tool of [
      "t3_bot_kill_switch",
      "t3_messaging_send",
      "t3_messaging_read",
      "t3_messaging_contacts",
      "t3_workflow",
      "t3_pending_request",
    ]) {
      assert.isFalse(botToolAllowed(ownerTurn, t3(tool)), tool);
    }
    assert.isFalse(botToolAllowed(ownerTurn, "mcp__gusto__run_payroll"));
    assert.isFalse(botToolAllowed(ownerTurn, "mcp__stripe__create_payment_intent"));
  });
});

describe("a bot sending to its owner's threads", () => {
  const full = {
    mcpServers: [],
    allow: [...DEFAULT_BOT_ALLOW_GLOBS],
    deny: [],
    ownerGateway: DEFAULT_BOT_OWNER_GATEWAY,
    fullAccessOffer: "not-offered" as const,
  };
  const narrow = { mcpServers: [], allow: ["Read"], deny: [] };

  it("is offered only on a turn the owner of a personal bot asked for", () => {
    const owner = botTurnToolPolicy(full, { ownerTurn: true, threadSend: true });
    for (const tool of BOT_OWNER_THREAD_TOOLS) {
      assert.isTrue(botToolAllowed(owner, tool), tool);
      // Even a narrow allow list: the owner asked, and the server checks the rest.
      assert.isTrue(
        botToolAllowed(botTurnToolPolicy(narrow, { ownerTurn: true, threadSend: true }), tool),
        tool,
      );
    }
  });

  it("is hidden and refused on every other turn, the owner's own team-bot turns included", () => {
    for (const turn of [
      { ownerTurn: false },
      { ownerTurn: true },
      { ownerTurn: false, operator: true },
      { ownerTurn: false, threadSend: false },
    ]) {
      const turnPolicy = botTurnToolPolicy(full, turn);
      for (const tool of BOT_OWNER_THREAD_TOOLS) {
        assert.isFalse(botToolAllowed(turnPolicy, tool), `${tool} ${JSON.stringify(turn)}`);
        assert.include(claudeDisallowedToolsForBot(turnPolicy, []), tool);
      }
    }
  });

  it("stays refused when the owner denied it, and keeps attachments closed", () => {
    for (const tool of [BOT_THREAD_SEND_TOOL, BOT_THREAD_LAUNCH_TOOL, BOT_CREATE_THREADS_TOOL]) {
      const denied = { ...full, deny: [tool] };
      assert.isFalse(
        botToolAllowed(botTurnToolPolicy(denied, { ownerTurn: true, threadSend: true }), tool),
        tool,
      );
    }
    const owner = botTurnToolPolicy(full, { ownerTurn: true, threadSend: true });
    assert.isFalse(botToolAllowed(owner, "mcp__t3-code__t3_thread_send_attachments"));
  });
});
