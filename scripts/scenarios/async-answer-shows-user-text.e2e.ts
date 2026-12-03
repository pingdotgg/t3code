// @effect-diagnostics nodeBuiltinImport:off -- The scenario starts a local Codex protocol fixture.
import * as NodePath from "node:path";
import {
  CommandId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const fixture = NodePath.resolve(
  import.meta.dirname,
  "../../apps/server/src/orchestration-v2/testkit/fixtures/plan_questions/codex_transcript.ndjson",
);
const CODEX = `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("codex-cli 0.170.0"); process.exit(0); }
const records = readFileSync(${JSON.stringify(fixture)}, "utf8").trim().split("\\n").map(JSON.parse);
const response = (method) => {
  const sent = records.find(r=>r.type === "expect_outbound" && r.frame.method === method);
  return records.find(r=>r.type === "emit_inbound" && r.frame.id === sent?.frame.id && r.frame.result)?.frame.result;
};
const started = response("thread/start");
const thread = { ...started.thread, cwd: process.cwd() };
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let turns = 0;
for await (const line of createInterface({input:process.stdin})) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) continue;
  let result = {};
  if (method === "initialize") result = response(method);
  else if (method === "config/read") result = {config:{},origins:{}};
  else if (method === "account/read") result = {account:{type:"apiKey"},requiresOpenaiAuth:false};
  else if (method === "skills/list") result = {data:[]};
  else if (method === "thread/unsubscribe") result = {status:"unsubscribed"};
  else if (method === "model/list") result = {data:[{id:"fixture",model:"gpt-6-luna",displayName:"Fixture",description:"Recorded question",hidden:false,isDefault:true,defaultReasoningEffort:"low",supportedReasoningEfforts:[{reasoningEffort:"low",description:"Low"}]}],nextCursor:null};
  else if (method === "thread/start" || method === "thread/resume") { if(params.cwd) process.chdir(params.cwd); result = {...started,thread:{...thread,cwd:process.cwd()},cwd:process.cwd()}; }
  else if (method === "thread/read") result = {thread};
  else if (method === "turn/start") {
    turns++;
    const turn = {id:"fixture-turn-"+turns,items:[],itemsView:"summary",status:"inProgress",error:null};
    send({id,result:{turn}});
    send({method:"turn/started",params:{threadId:thread.id,turn}});
    const item = turns === 1
      ? {type:"agentMessage",id:"fixture-question",text:"Which package manager?",phase:"final_answer",memoryCitation:null,delivery:"async",questions:[{title:"Which package manager?",options:["pnpm","npm"]}]}
      : {type:"agentMessage",id:"fixture-reply-"+turns,text:"Received your answer.",phase:"final_answer",memoryCitation:null,delivery:null,questions:null};
    if (turns > 1) writeFileSync("received-answer.json",JSON.stringify(params.input));
    send({method:"item/started",params:{threadId:thread.id,turnId:turn.id,item,startedAtMs:Date.now()}});
    send({method:"item/completed",params:{threadId:thread.id,turnId:turn.id,item,completedAtMs:Date.now(),contentTokenCount:null}});
    send({method:"turn/completed",params:{threadId:thread.id,turn:{...turn,items:[item],status:"completed"}}});
    continue;
  }
  send({id,result});
}
`;

test(
  "An async question reply keeps its user's text separate from provider context",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("async-answer");
    const binaryPath = writeFakeCli({
      directory: NodePath.join(project, "bin"),
      name: "codex-question",
      source: CODEX,
    });
    const threadId = ThreadId.make("10000000-0000-4000-8000-000000000001");
    const instanceId = ProviderInstanceId.make("scenarioCodex");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              displayName: "Codex fixture",
              enabled: true,
              config: { binaryPath },
            },
          },
        });
        const snapshot = yield* client["orchestration.getArchivedShellSnapshot"]({});
        const projectId = snapshot.projects.find((entry) => entry.workspaceRoot === project)?.id;
        if (!projectId) throw new Error("Scenario project was not found");
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.create",
          commandId: CommandId.make("scenario-async-create"),
          threadId,
          projectId,
          title: "Async answer",
          createdBy: "user",
          creationSource: "web",
          modelSelection: { instanceId, model: "gpt-6-luna" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: project,
        });
        yield* client["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("scenario-async-start"),
          threadId,
          messageId: MessageId.make("scenario-start"),
          text: "Ask which package manager to use",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "queue_after_active" },
        });
      }).pipe(Effect.scoped),
    );
    await t3.open({ threadId });
    const composer = browser.locator('[data-chat-composer-form="true"]');
    await browser.locator("[data-pending-user-input-toggle]").waitFor();
    await composer.getByRole("textbox").fill("pnpm");
    await composer.getByRole("button", "Submit", { exact: true }).tap();
    const answer = browser.locator(
      '[data-message-id^="async-answer:"] [data-user-message-body="true"]',
    );
    await answer.waitFor();
    await app.screenshot("async-answer");
    await expect(answer).toHaveText("pnpm");
    await screen.getByText("Received your answer.", { exact: true }).waitFor();
    const received = await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.readFileString(NodePath.join(project, "received-answer.json")),
      ),
    );
    expect(received).toContain("Which package manager?\\npnpm");
  },
);
