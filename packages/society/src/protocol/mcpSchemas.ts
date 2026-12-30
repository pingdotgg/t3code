/**
 * The `base` MCP server's tool surface: names, descriptions and JSON Schemas for every tool
 * agents can call. The daemon registers these; the desktop and tests read the same list.
 *
 * Everything here is plain data, browser-safe and dependency-free.
 */

export const MCP_SERVER_NAME = "base";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const PROMPT_NAME_ENUM = ["primer", "master", "project", "specialist", "plan"] as const;
const MEMORY_SCOPE_DESCRIPTION =
  "Memory scope: `global` or `project:<slug>`. Defaults to `global`.";

/**
 * Every tool, in the order they are grouped for agents and documentation:
 * society & messaging, memory tree, to-dos, prompts.
 */
export const MCP_TOOLS = [
  {
    name: "list_agents",
    description:
      "List every agent in the live registry: who exists, their kind (master, project or specialist), address, activity and whether they have been settled.",
    inputSchema: {
      type: "object",
      properties: {
        include_settled: {
          type: "boolean",
          description: "Include agents retired with settle (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_agent",
    description:
      "Read an agent's current activity and the final message of its last turn without waking it. Read before you ask an agent for a status update.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "Agent address (master, my-project, my-project/tests) or agt_ id.",
        },
        transcript: {
          type: "boolean",
          description: "Also return the conversation transcript.",
        },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "send",
    description:
      "Send a message to another agent. Agent-to-agent ONLY: the recipient must be an agent address (master, a project, a specialist) or an agt_ id; `human` and `system` are rejected. Use notify_human to reach the user. Delivery never waits for an answer: when you have nothing else to do, end your turn and you are woken when something arrives. When answering a message, pass its id as reply_to. Do not send acknowledgement-only replies.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description:
            "Recipient agent address (master, my-project, my-project/tests) or agt_ id. Never `human`.",
        },
        body: {
          type: "string",
          description: "The message body.",
        },
        reply_to: {
          type: "string",
          description: "Id of the message you are answering.",
        },
      },
      required: ["to", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "notify_human",
    description:
      "Put a short notification in the user's inbox. Bodyless: pass only a kind and a one-line headline (at most 120 characters). Write the full answer once as your normal chat reply; this only points the user at it. Call it when something genuinely needs the user's attention: a decision, a blocker, a finished result, or an answer to something they asked when they may no longer be looking at your chat.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["decision", "blocked", "done", "fyi"],
          description:
            "decision: the user must choose; blocked: work cannot continue; done: a result landed; fyi: worth knowing.",
        },
        headline: {
          type: "string",
          maxLength: 120,
          description: "One line, at most 120 characters, that points the user at your reply.",
        },
      },
      required: ["kind", "headline"],
      additionalProperties: false,
    },
  },
  {
    name: "spawn",
    description:
      "Create a specialist: a persistent agent with its own chat that anyone can message, on any harness or model, optionally in its own git worktree. Put the complete assignment in the brief. You are told once when it goes idle.",
    inputSchema: {
      type: "object",
      properties: {
        brief: {
          type: "string",
          description:
            "The complete assignment: objective, context, scope, constraints, authorization, resources and expected deliverables.",
        },
        title: {
          type: "string",
          description: "A short title for the specialist's chat.",
        },
        project: {
          type: "string",
          description: "Project slug or id the specialist works in.",
        },
        model: {
          type: "string",
          description: "Model for the specialist; the role default when omitted.",
        },
        effort: {
          type: "string",
          description: "Reasoning effort for the specialist.",
        },
        workspace: {
          type: "string",
          enum: ["root", "worktree"],
          description:
            "worktree: isolate the work in its own git worktree; root: work in the project folder.",
        },
        todo: {
          type: ["string", "boolean"],
          description:
            "Id of the to-do this work is for; true links a new to-do; false for a helper that is not a task of its own.",
        },
        notify: {
          type: "boolean",
          description: "Whether you are told when it goes idle (default true).",
        },
      },
      required: ["brief"],
      additionalProperties: false,
    },
  },
  {
    name: "watch",
    description: "Watch an agent you did not spawn: you are told once when it next goes idle.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "Agent address or agt_ id to watch.",
        },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "update_agent",
    description:
      "Change an agent's title, model or reasoning effort, or whether its owner is notified when it goes idle.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "Agent address or agt_ id.",
        },
        title: {
          type: "string",
          description: "New title.",
        },
        model: {
          type: "string",
          description: "New model.",
        },
        effort: {
          type: "string",
          description: "New reasoning effort.",
        },
        notify: {
          type: "boolean",
          description: "Whether its owner is told when it goes idle.",
        },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "stop",
    description:
      "Interrupt an agent's current work. The agent stays alive and can be messaged again.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "Agent address or agt_ id.",
        },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "settle",
    description:
      "Retire a specialist: it is moved into T3's native Settled drawer and stops taking new work. Its chat and history are kept and can still be read. Alias: archive.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "Agent address or agt_ id.",
        },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },
  {
    name: "archive",
    description:
      "Alias for settle: retire a specialist into T3's native Settled drawer. Its chat and history are kept and can still be read.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "Agent address or agt_ id.",
        },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  },

  {
    name: "memory_zoom",
    description:
      "Zoom into one node of the shared binary-tree memory: the node, its leaf when it is a leaf, and its child nodes.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: {
          type: "integer",
          description: "Id of the memory node to zoom into.",
        },
        depth: {
          type: "integer",
          description: "How many levels beneath the node to expand (default 1, max 8).",
        },
        scope: {
          type: "string",
          description: MEMORY_SCOPE_DESCRIPTION,
        },
      },
      required: ["node_id"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_view",
    description:
      "Show the shared binary-tree memory for a scope: its top-level roots, counts and bounded rendered outline. Leaves are notes; each parent summarises the span beneath it.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          description: MEMORY_SCOPE_DESCRIPTION,
        },
        max_tokens: {
          type: "integer",
          description: "Approximate token budget for the rendered outline (default 1500).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_search",
    description: "Search the shared binary-tree memory for notes matching a query.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "What to search for.",
        },
        scope: {
          type: "string",
          description: MEMORY_SCOPE_DESCRIPTION,
        },
        limit: {
          type: "integer",
          description: "Maximum hits to return.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_note",
    description:
      "Add a note as a new leaf of the shared binary-tree memory. Note durable facts, decisions and outcomes once; do not narrate every step.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The note to remember.",
        },
        scope: {
          type: "string",
          description: MEMORY_SCOPE_DESCRIPTION,
        },
        source_type: {
          type: "string",
          description:
            "Where the note came from: message, turn, inter_agent, pr_merge, todo_done, note or system.",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },

  {
    name: "add_todo",
    description:
      "Add a to-do to the user's board. It is not started until someone starts it. Name its project when you know it.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "What should be done, in one line.",
        },
        body: {
          type: "string",
          description: "Notes for whoever starts it.",
        },
        project: {
          type: ["string", "null"],
          description:
            "Project slug or id; null for no project on purpose; omitted to let the master place it.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "list_todos",
    description: "List to-dos on the board, optionally filtered by project, unassigned or state.",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          enum: ["open", "active", "done", "all"],
          description: "Which to-dos to list. Default: open and active.",
        },
        project: {
          type: "string",
          description: "Only to-dos in this project, by slug or id.",
        },
        unassigned: {
          type: "boolean",
          description: "Only to-dos with no project.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "update_todo",
    description:
      "Edit a to-do: change its title, notes or project, link or unlink its agent, mark it done with a one-line outcome, or reopen it.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The to-do id.",
        },
        title: {
          type: "string",
          description: "New title.",
        },
        body: {
          type: "string",
          description: "New notes.",
        },
        project: {
          type: ["string", "null"],
          description: "Project slug or id to move it to; null for no project on purpose.",
        },
        state: {
          type: "string",
          enum: ["open", "done"],
          description: "done when the work has landed; open puts it back or reopens it.",
        },
        outcome: {
          type: "string",
          description: "One line on how it finished, with state done.",
        },
        agent: {
          type: ["string", "null"],
          description: "Link the agent working on it (which makes it active), or null to unlink.",
        },
        touch: {
          type: "boolean",
          description: "true brings it to the front, as if just acted on.",
        },
        ask_master: {
          type: "boolean",
          description: "true asks the master to choose its project.",
        },
        no_finish: {
          type: "boolean",
          description: "Mark done without notifying an agent.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "start_todo",
    description:
      "Start a to-do. Without agent it hands the to-do to whoever normally starts work there; with agent it links that agent and sends nothing; via direct creates a task agent for it at once.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The to-do id.",
        },
        via: {
          type: "string",
          enum: ["owner", "direct"],
          description:
            "owner (default): hand it to the project agent or the master; direct: create a task agent at once.",
        },
        agent: {
          type: "string",
          description: "The agent doing it, often yourself: links it and sends nothing.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "remove_todo",
    description: "Delete a to-do from the board.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The to-do id.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },

  {
    name: "read_prompt",
    description:
      "Read one of the built-in prompts (primer, master, project, specialist, plan) as agents receive it, with its title, scope and latest change.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          enum: PROMPT_NAME_ENUM,
          description: "The prompt's name.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "write_prompt",
    description:
      "Replace a prompt's whole text with a lasting change, with a short note saying what changed and why. Read it with read_prompt first.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          enum: PROMPT_NAME_ENUM,
          description: "The prompt's name.",
        },
        text: {
          type: "string",
          description: "The prompt's complete new text.",
        },
        note: {
          type: "string",
          description: "A short note on what changed and why.",
        },
      },
      required: ["name", "text", "note"],
      additionalProperties: false,
    },
  },
] as const satisfies readonly McpToolDefinition[];

/** Every tool name, as a literal union derived from {@link MCP_TOOLS}. */
export type ToolName = (typeof MCP_TOOLS)[number]["name"];
