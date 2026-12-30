import {
  type MemoryScope,
  type RoleModelSelection,
  type RoleModelsConfig,
  type TodoInput,
  type TodoPatch,
} from "../protocol/index.ts";
import { SocietyError, isSocietyError } from "./errors.ts";
import type { SocietyEngine } from "./engine.ts";
import type { UpdateAgentPatch } from "./registry.ts";

/**
 * The desktop's `/api/society/*` surface, as a pure request/response function so the T3 adapter
 * only has to parse HTTP and hand it over.
 *
 * Only `GET` and `POST` are served: that matches T3's existing CORS allow-list for its browser
 * API without touching the server's CORS configuration.
 */

export interface ApiHttpRequest {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly body: unknown;
}

export interface ApiHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
};

function jsonResponse(status: number, value: unknown): ApiHttpResponse {
  return { status, headers: JSON_HEADERS, body: JSON.stringify(value) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bodyRecord(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new SocietyError("invalid_request", "The request body must be a JSON object");
  }
  return body;
}

function requireStringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SocietyError("invalid_request", `\`${key}\` must be a non-empty string`);
  }
  return value;
}

function optionalStringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new SocietyError("invalid_request", `\`${key}\` must be a string`);
  }
  return value;
}

function isRoleModelSelection(value: unknown): value is RoleModelSelection {
  if (!isRecord(value)) return false;
  return typeof value["providerInstanceId"] === "string" && typeof value["model"] === "string";
}

function parseLimit(raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new SocietyError("invalid_request", "`limit` must be a positive number");
  }
  return Math.trunc(value);
}

function parseScope(engine: SocietyEngine, raw: string | null): MemoryScope {
  if (raw === null || raw.length === 0) return "global";
  return engine.resolveMemoryScope(raw);
}

function buildTodoPatch(body: Record<string, unknown>): TodoPatch {
  const patch: TodoPatch = {};
  if (body["title"] !== undefined) {
    if (typeof body["title"] !== "string") {
      throw new SocietyError("invalid_request", "`title` must be a string");
    }
    patch.title = body["title"];
  }
  if (body["body"] !== undefined) {
    if (typeof body["body"] !== "string") {
      throw new SocietyError("invalid_request", "`body` must be a string");
    }
    patch.body = body["body"];
  }
  if (body["project"] !== undefined) {
    const project = body["project"];
    if (project !== null && typeof project !== "string") {
      throw new SocietyError("invalid_request", "`project` must be a string or null");
    }
    patch.project = project;
  }
  if (body["state"] !== undefined) {
    if (body["state"] !== "open" && body["state"] !== "done") {
      throw new SocietyError("invalid_request", "`state` must be open or done");
    }
    patch.state = body["state"];
  }
  if (body["outcome"] !== undefined) {
    if (typeof body["outcome"] !== "string") {
      throw new SocietyError("invalid_request", "`outcome` must be a string");
    }
    patch.outcome = body["outcome"];
  }
  if (body["agent"] !== undefined) {
    const agent = body["agent"];
    if (agent !== null && typeof agent !== "string") {
      throw new SocietyError("invalid_request", "`agent` must be a string or null");
    }
    patch.agent = agent;
  }
  if (typeof body["touch"] === "boolean") patch.touch = body["touch"];
  if (typeof body["ask_master"] === "boolean") patch.ask_master = body["ask_master"];
  if (typeof body["no_finish"] === "boolean") patch.no_finish = body["no_finish"];
  if (body["undo_done"] === true) patch.undo_done = true;
  if (body["undo_assign"] === true) patch.undo_assign = true;
  return patch;
}

async function handleGet(engine: SocietyEngine, req: ApiHttpRequest): Promise<ApiHttpResponse> {
  switch (req.pathname) {
    case "/api/society/state":
      return jsonResponse(200, await engine.getStateSnapshot());

    case "/api/society/todos/feed": {
      const rawIds = req.searchParams.get("ids") ?? "";
      const ids = rawIds
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
      const rawLimit = req.searchParams.get("limit");
      const limit = rawLimit !== null && rawLimit.length > 0 ? parseLimit(rawLimit) : undefined;
      const feeds = engine.todos.feed(ids, limit);
      return jsonResponse(200, { feeds });
    }

    case "/api/society/prompts":
      return jsonResponse(200, { prompts: engine.prompts.list() });

    case "/api/society/prompts/history": {
      const name = req.searchParams.get("name");
      if (name === null || name.length === 0) {
        throw new SocietyError("invalid_request", "Query parameter `name` is required");
      }
      return jsonResponse(200, { changes: engine.prompts.history(name) });
    }

    case "/api/society/memory/tree": {
      const scope = parseScope(engine, req.searchParams.get("scope"));
      return jsonResponse(200, {
        tree: engine.memory.getTree(scope),
        scopes: engine.memory.listScopes(),
      });
    }

    case "/api/society/processes":
      return jsonResponse(200, { processes: await engine.processes.list() });

    default:
      throw new SocietyError("not_found", `No route GET ${req.pathname}`);
  }
}

async function handlePost(engine: SocietyEngine, req: ApiHttpRequest): Promise<ApiHttpResponse> {
  switch (req.pathname) {
    case "/api/society/notifications/dismiss": {
      const body = bodyRecord(req.body);
      const id = optionalStringField(body, "id");
      const threadId = optionalStringField(body, "threadId");
      if (id !== undefined) {
        return jsonResponse(200, { notification: engine.notifications.dismiss(id) });
      }
      if (threadId !== undefined) {
        return jsonResponse(200, { dismissed: engine.notifications.dismissByThread(threadId) });
      }
      throw new SocietyError("invalid_request", "Pass `id` or `threadId`");
    }

    case "/api/society/agents/bootstrap-master":
      return jsonResponse(200, { agent: await engine.registry.ensureMaster() });

    case "/api/society/agents/spawn": {
      const body = bodyRecord(req.body);
      const brief = requireStringField(body, "brief");
      const title = optionalStringField(body, "title");
      const project = body["project"];
      if (project !== undefined && project !== null && typeof project !== "string") {
        throw new SocietyError("invalid_request", "`project` must be a string or null");
      }
      const model = body["model"];
      if (
        model !== undefined &&
        model !== null &&
        typeof model !== "string" &&
        !isRoleModelSelection(model)
      ) {
        throw new SocietyError("invalid_request", "`model` must be a string or a model selection");
      }
      const effort = optionalStringField(body, "effort");
      const workspace = body["workspace"];
      if (workspace !== undefined && workspace !== "root" && workspace !== "worktree") {
        throw new SocietyError("invalid_request", '`workspace` must be "root" or "worktree"');
      }
      const todo = body["todo"];
      if (todo !== undefined && typeof todo !== "string" && typeof todo !== "boolean") {
        throw new SocietyError("invalid_request", "`todo` must be a to-do id or a boolean");
      }
      const notify = body["notify"];
      if (notify !== undefined && typeof notify !== "boolean") {
        throw new SocietyError("invalid_request", "`notify` must be a boolean");
      }
      const result = await engine.spawnSpecialist("human", {
        brief,
        ...(title !== undefined ? { title } : {}),
        ...(project !== undefined ? { project: project as string | null } : {}),
        ...(model !== undefined ? { model: model as string | RoleModelSelection | null } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(todo !== undefined ? { todo: todo as string | boolean } : {}),
        ...(notify !== undefined ? { notify } : {}),
      });
      return jsonResponse(200, {
        agent: engine.registry.summary(result.agent),
        todo: result.todo ? engine.todos.view(result.todo, engine.liveContext()) : null,
      });
    }

    case "/api/society/agents/settle": {
      const body = bodyRecord(req.body);
      const agentRef = requireStringField(body, "agent");
      const settled = typeof body["settled"] === "boolean" ? body["settled"] : true;
      const agent = await engine.registry.settle(agentRef, settled);
      return jsonResponse(200, { agent });
    }

    case "/api/society/agents/stop": {
      const body = bodyRecord(req.body);
      const agent = await engine.registry.stop(requireStringField(body, "agent"));
      return jsonResponse(200, { agent });
    }

    case "/api/society/agents/update": {
      const body = bodyRecord(req.body);
      const agentRef = requireStringField(body, "agent");
      const title = optionalStringField(body, "title");
      const brief = optionalStringField(body, "brief");
      const notify = body["notify"];
      const model = body["model"];
      const effort = optionalStringField(body, "effort");
      let selection: RoleModelSelection | undefined;
      if (isRoleModelSelection(model)) {
        selection = model;
      } else if (typeof model === "string") {
        const resolved = await engine.resolveModelSelection(model, effort);
        if (resolved !== undefined && resolved !== null) selection = resolved;
      } else if (effort !== undefined) {
        const resolved = await engine.resolveModelSelection(undefined, effort);
        if (resolved !== undefined && resolved !== null) selection = resolved;
      }
      const patch: UpdateAgentPatch = {
        ...(title !== undefined ? { title } : {}),
        ...(brief !== undefined ? { brief } : {}),
        ...(typeof notify === "boolean" ? { notifyOwner: notify } : {}),
        ...(selection !== undefined ? { model: selection } : {}),
      };
      const agent = await engine.registry.updateAgent(agentRef, patch);
      return jsonResponse(200, { agent });
    }

    case "/api/society/messages/release": {
      const body = bodyRecord(req.body);
      const message = await engine.mailbox.releaseHeld(requireStringField(body, "id"));
      return jsonResponse(200, { message });
    }

    case "/api/society/messages/cancel": {
      const body = bodyRecord(req.body);
      const message = engine.mailbox.cancelHeld(requireStringField(body, "id"));
      return jsonResponse(200, { message });
    }

    case "/api/society/todos/add": {
      const body = bodyRecord(req.body);
      const project = body["project"];
      if (project !== undefined && project !== null && typeof project !== "string") {
        throw new SocietyError("invalid_request", "`project` must be a string or null");
      }
      const input: TodoInput = {
        title: requireStringField(body, "title"),
        ...(typeof body["body"] === "string" ? { body: body["body"] } : {}),
        ...(project !== undefined ? { project: project as string | null } : {}),
      };
      const todo = engine.todos.add(input, "human");
      return jsonResponse(200, { todo: engine.todos.view(todo, engine.liveContext()) });
    }

    case "/api/society/todos/update": {
      const body = bodyRecord(req.body);
      const id = requireStringField(body, "id");
      const todo = engine.todos.update(id, buildTodoPatch(body), "human");
      return jsonResponse(200, { todo: engine.todos.view(todo, engine.liveContext()) });
    }

    case "/api/society/todos/start": {
      const body = bodyRecord(req.body);
      const id = requireStringField(body, "id");
      const via = body["via"];
      if (via !== undefined && via !== "owner" && via !== "direct") {
        throw new SocietyError("invalid_request", "`via` must be owner or direct");
      }
      const agentRef = optionalStringField(body, "agent");
      const started = await engine.todos.start(
        id,
        {
          ...(via !== undefined ? { via } : {}),
          ...(agentRef !== undefined ? { agent: agentRef } : {}),
        },
        "human",
      );
      return jsonResponse(200, {
        todo: engine.todos.view(started.todo, engine.liveContext()),
        ...(started.agent ? { agent: started.agent } : {}),
        ...(started.message ? { message: started.message } : {}),
      });
    }

    case "/api/society/todos/remove": {
      const body = bodyRecord(req.body);
      return jsonResponse(200, engine.todos.remove(requireStringField(body, "id"), "human"));
    }

    case "/api/society/todos/plan": {
      const body = bodyRecord(req.body);
      const id = requireStringField(body, "id");
      const model = body["model"];
      let selection: RoleModelSelection | null | undefined;
      if (isRoleModelSelection(model)) {
        selection = model;
      } else if (typeof model === "string") {
        const effort = optionalStringField(body, "effort");
        selection = await engine.resolveModelSelection(model, effort);
      } else if (model !== undefined && model !== null) {
        throw new SocietyError("invalid_request", "`model` must be a string or a model selection");
      }
      const planned = await engine.todos.ensurePlanChat(id, selection ?? null);
      return jsonResponse(200, planned);
    }

    case "/api/society/prompts/write": {
      const body = bodyRecord(req.body);
      const name = requireStringField(body, "name");
      const rawText = body["text"];
      if (rawText !== null && (typeof rawText !== "string" || rawText.trim().length === 0)) {
        throw new SocietyError(
          "invalid_request",
          "`text` must be a non-empty string or null to reset",
        );
      }
      const note = optionalStringField(body, "note")?.trim() ?? "";
      const change = engine.prompts.set(name, rawText, "human", note);
      return jsonResponse(200, { name, change, prompt: engine.prompts.get(name) });
    }

    case "/api/society/prompts/restore": {
      const body = bodyRecord(req.body);
      const name = requireStringField(body, "name");
      const changeId = requireStringField(body, "changeId");
      const change = engine.prompts.restore(name, changeId, "human");
      return jsonResponse(200, { name, change, prompt: engine.prompts.get(name) });
    }

    case "/api/society/models/update": {
      const body = bodyRecord(req.body);
      const roleModels = engine.models.updateConfig(body as RoleModelsConfig);
      return jsonResponse(200, { roleModels });
    }

    case "/api/society/memory/zoom": {
      const body = bodyRecord(req.body);
      const nodeId = body["nodeId"];
      if (typeof nodeId !== "number" || !Number.isFinite(nodeId)) {
        throw new SocietyError("invalid_request", "`nodeId` must be a number");
      }
      const depth = body["depth"];
      if (depth !== undefined && (typeof depth !== "number" || !Number.isFinite(depth))) {
        throw new SocietyError("invalid_request", "`depth` must be a number");
      }
      return jsonResponse(200, engine.memory.zoom(Math.trunc(nodeId), depth as number | undefined));
    }

    case "/api/society/memory/search": {
      const body = bodyRecord(req.body);
      const query = requireStringField(body, "query");
      const scopeRaw = optionalStringField(body, "scope");
      const scope = scopeRaw !== undefined ? parseScope(engine, scopeRaw) : undefined;
      const limit = body["limit"];
      if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit))) {
        throw new SocietyError("invalid_request", "`limit` must be a number");
      }
      const hits = engine.memory.search(query, scope, limit as number | undefined);
      return jsonResponse(200, { hits });
    }

    case "/api/society/memory/note": {
      const body = bodyRecord(req.body);
      const text = requireStringField(body, "text");
      const scope = parseScope(engine, optionalStringField(body, "scope") ?? null);
      const leaf = await engine.memory.note(text, "human", scope);
      return jsonResponse(200, { leaf });
    }

    case "/api/society/processes/stop": {
      const body = bodyRecord(req.body);
      const stopped = await engine.processes.stop(requireStringField(body, "id"));
      return jsonResponse(200, stopped);
    }

    default:
      throw new SocietyError("not_found", `No route POST ${req.pathname}`);
  }
}

async function route(engine: SocietyEngine, req: ApiHttpRequest): Promise<ApiHttpResponse> {
  const method = req.method.toUpperCase();
  if (method === "GET") return handleGet(engine, req);
  if (method === "POST") return handlePost(engine, req);
  return {
    status: 405,
    headers: { ...JSON_HEADERS, allow: "GET, POST" },
    body: JSON.stringify({
      error: "invalid_request",
      message: `Method ${req.method} is not allowed; the society API serves GET and POST`,
    }),
  };
}

export async function handleApiRequest(
  engine: SocietyEngine,
  req: ApiHttpRequest,
): Promise<ApiHttpResponse> {
  try {
    return await route(engine, req);
  } catch (error) {
    if (isSocietyError(error)) {
      return jsonResponse(error.statusCode, { error: error.code, message: error.message });
    }
    const message = error instanceof Error ? error.message : String(error);
    return jsonResponse(500, { error: "internal", message });
  }
}
