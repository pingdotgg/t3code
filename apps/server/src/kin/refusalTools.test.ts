// @effect-diagnostics nodeBuiltinImport:off - walks the repo's Kin source, not runtime data.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { KinPulseHandleAction, MemoryItemFrontMatter } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { parseSync, type ESTree } from "vite-plus";

import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { MAIL_TOOL } from "./connections/MailProvider.ts";
import { KinLeadToolkit } from "./lead/mcp/tools.ts";
import { SHARED_TOOLS } from "./lead/SharedTools.ts";
import { TASKS_KEY_TOOLS } from "./tasksKey/mcp.ts";
import { ASK_ACTIONS, CardActionInput } from "./widgets/cardPlans.ts";
import { LISTS } from "./work/lists.ts";
import { PRESETS } from "./work/registers.ts";

type Node = ESTree.Node;

function* nodes(value: unknown): Iterable<Node> {
  if (Array.isArray(value)) {
    for (const child of value) yield* nodes(child);
  } else if (typeof value === "object" && value !== null && "type" in value) {
    yield value as Node;
    for (const child of Object.values(value)) yield* nodes(child);
  }
}

const name = (node: Node | null | undefined) =>
  node?.type === "Identifier"
    ? node.name
    : node?.type === "Literal" && typeof node.value === "string"
      ? node.value
      : undefined;

const memberName = (node: Node) =>
  node.type === "MemberExpression" ? name(node.property) : name(node);

const messageOf = (node: ESTree.NewExpression) => {
  const args = node.arguments[0];
  if (args?.type !== "ObjectExpression") return undefined;
  return args.properties.find(
    (prop): prop is ESTree.ObjectProperty =>
      prop.type === "Property" && name(prop.key) === "message",
  )?.value;
};

function messageArgument(node: ESTree.CallExpression, locals: ReadonlyMap<string, Node>) {
  const helper = node.callee.type === "Identifier" ? locals.get(node.callee.name) : undefined;
  if (helper?.type !== "ArrowFunctionExpression" && helper?.type !== "FunctionExpression")
    return undefined;
  const index = helper.params.findIndex((param) => {
    const key = name(param);
    return key === "message" || key === "error";
  });
  return index < 0 ? undefined : node.arguments[index];
}

function* words(
  root: Node,
  locals: ReadonlyMap<string, Node>,
  seen = new Set<Node>(),
): Iterable<readonly [string, number]> {
  if (seen.has(root)) return;
  seen.add(root);
  if (root.type === "Literal" && typeof root.value === "string") yield [root.value, root.start];
  else if (root.type === "TemplateElement" && root.value.cooked != null)
    yield [root.value.cooked, root.start];
  else if (root.type === "Identifier") {
    const value = locals.get(root.name);
    if (value !== undefined) yield* words(value, locals, seen);
  } else if (root.type === "MemberExpression") {
    const object = root.object.type === "Identifier" ? locals.get(root.object.name) : root.object;
    const value = object?.type === "TSAsExpression" ? object.expression : object;
    if (value?.type === "ObjectExpression") {
      for (const prop of value.properties)
        if (prop.type === "Property" && name(prop.key) === name(root.property))
          yield* words(prop.value, locals, seen);
    }
  } else if (root.type === "NewExpression" && memberName(root.callee) === "KinChatError") {
    const message = messageOf(root);
    if (message !== undefined) yield* words(message, locals, seen);
  } else if (root.type === "CallExpression") {
    if (root.callee.type === "MemberExpression" && memberName(root.callee) === "join")
      yield* words(root.callee.object, locals, seen);
    else if (root.callee.type === "Identifier")
      yield* words(messageArgument(root, locals) ?? root.callee, locals, seen);
  } else if (root.type === "ArrowFunctionExpression" || root.type === "FunctionExpression") {
    if (root.body?.type === "BlockStatement") {
      for (const child of nodes(root.body))
        if (child.type === "ReturnStatement" && child.argument != null)
          yield* words(child.argument, locals, seen);
    } else if (root.body !== null) yield* words(root.body, locals, seen);
  } else if (root.type === "ConditionalExpression" || root.type === "LogicalExpression") {
    yield* words(root.type === "ConditionalExpression" ? root.consequent : root.left, locals, seen);
    yield* words(root.type === "ConditionalExpression" ? root.alternate : root.right, locals, seen);
  } else if (root.type === "Property") {
    yield* words(root.value, locals, seen);
  } else if (
    [
      "ArrayExpression",
      "ObjectExpression",
      "TemplateLiteral",
      "TSAsExpression",
      "TSSatisfiesExpression",
      "BinaryExpression",
      "NewExpression",
    ].includes(root.type)
  ) {
    for (const child of Object.values(root)) {
      const immediate = Array.isArray(child) ? child : [child];
      for (const item of immediate) {
        if (typeof item === "object" && item !== null && "type" in item)
          yield* words(item as Node, locals, seen);
      }
    }
  }
}

function parseSource(file: string) {
  const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8");
  const parsed = parseSync(file, source);
  expect(parsed.errors, file).toEqual([]);
  return { source, all: [...nodes(parsed.program)] };
}

function playbookKeys() {
  const { all } = parseSource("work/playbooks.ts");
  const declaration = all.find(
    (node): node is ESTree.VariableDeclarator =>
      node.type === "VariableDeclarator" && name(node.id) === "PLAYBOOK_KEYS",
  );
  const object = declaration?.init;
  const checked = object?.type === "TSSatisfiesExpression" ? object.expression : object;
  const value = checked?.type === "TSAsExpression" ? checked.expression : checked;
  if (value?.type !== "ObjectExpression") throw new Error("Could not find the playbook fields");
  return value.properties.flatMap((prop) => (prop.type === "Property" ? [name(prop.key)] : []));
}

it("every tool or action named by a Kin refusal exists", () => {
  const orchestrator = OrchestratorToolkit.tools;
  const allowed = new Set([
    ...Object.keys(SHARED_TOOLS),
    ...TASKS_KEY_TOOLS,
    orchestrator.task_status.name,
    orchestrator.task_cancel.name,
    orchestrator.delegate_task.name,
    ...Object.values(MAIL_TOOL),
    ...CardActionInput.fields.kind.literals,
    ...Object.values(ASK_ACTIONS),
    ...Object.keys(PRESETS),
    ...Object.values(PRESETS).flatMap(({ fields }) => fields.map(({ key }) => key)),
    ...Object.values(LISTS).flatMap(({ fields }) => fields),
    ...Object.keys(MemoryItemFrontMatter.fields),
    ...playbookKeys(),
    ...KinPulseHandleAction.literals,
    ...KinLeadToolkit.tools.kin_send.parametersSchema.fields.level.literals,
  ]);
  const missing = new Set<string>();
  for (const file of NodeFS.globSync("**/*.ts", {
    cwd: import.meta.dirname,
    // The stand-in's invalid() describes fake GitHub HTTP errors, not Kin refusals.
    exclude: [
      "**/*.test.ts",
      "**/*.testkit.ts",
      "**/*.testHelper.ts",
      "**/__fixtures__/**",
      "github/fakeGitHub.ts",
    ],
  }).sort()) {
    const { source, all } = parseSource(file);
    const locals = new Map<string, Node>();
    for (const node of all)
      if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init != null)
        locals.set(node.id.name, node.init);
    const refusals: Node[] = [];
    for (const node of all) {
      if (
        node.type === "CallExpression" &&
        ["invalid", "refuse"].includes(memberName(node.callee) ?? "")
      ) {
        const message = messageArgument(node, locals) ?? node.arguments[0];
        if (message !== undefined) refusals.push(message);
      } else if (node.type === "NewExpression" && memberName(node.callee) === "KinChatError") {
        const message = messageOf(node);
        if (message !== undefined) refusals.push(message);
      } else if (
        node.type === "ExportNamedDeclaration" &&
        node.declaration?.type === "VariableDeclaration" &&
        node.declaration.kind === "const"
      ) {
        for (const { id, init } of node.declaration.declarations)
          if (
            init != null &&
            /(?:^|_)(?:REFUSALS?|REFUSED|RESULTS?|NEXT|ASKED|DRAFTED|ASK_CLOSED)(?:_|$)|(?:Result|Refusal)$/.test(
              name(id) ?? "",
            )
          )
            refusals.push(init);
      }
    }
    const seen = new Set<Node>();
    for (const refusal of refusals)
      for (const [text, start] of words(refusal, locals, seen))
        for (const [token] of text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g))
          if (!allowed.has(token))
            missing.add(`${file}:${source.slice(0, start).split("\n").length}: ${token}`);
  }
  expect([...missing]).toEqual([]);
});
