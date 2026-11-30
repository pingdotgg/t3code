/**
 * Self-contained preview of the REAL compiled lib/turnTokenStats.ts module.
 * Input: esbuild output (npx esbuild ...), see FORK_NOTES.md.
 */
import fs from "node:fs";

const compiled = fs.readFileSync(
  "C:/Users/zimuyi/AppData/Local/Temp/opencode/esbuild-check/lib/turnTokenStats.js",
  "utf8",
);
const mod = compiled.replace('"use strict";', "").replace(/^export /gm, "");

const render = `
const turns = [
  { id: "t1", startedAt: "2026-11-30T10:00:00.000Z", completedAt: "2026-11-30T10:00:05.000Z", model: "tokenlink/hy4",
    turnTokenUsage: { usageScope: "main_agent", usageStatus: "complete", hasSubagents: false,
      inputTokens: 1000, outputTokens: 250, cachedInputTokens: 300, reasoningTokens: 50 } },
  { id: "t2", startedAt: "2026-11-30T10:01:00.000Z", completedAt: "2026-11-30T10:01:04.000Z", model: "claude-acp",
    turnTokenUsage: { usageScope: "main_agent", usageStatus: "partial", hasSubagents: true,
      outputTokens: 90, otherUsage: { inputTokens: 400, outputTokens: 80 } } },
  { id: "t3", startedAt: "2026-11-30T10:02:00.000Z", completedAt: "2026-11-30T10:02:03.000Z",
    turnTokenUsage: { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents: false } },
];
const byId = buildTurnTokenStatsById(turns);
let debug = "byId.size=" + byId.size + " | ";
for (const card of document.querySelectorAll("[data-turn-id]")) {
  const stats = byId.get(card.dataset.turnId);
  debug += card.dataset.turnId + "=" + (stats ? formatTurnTokenStats(stats) : "NO-STATS") + " | ";
  if (!stats) continue;
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.dataset.usageStatus = stats.usageStatus;
  badge.textContent = formatTurnTokenStats(stats);
  badge.title = stats.model ? formatTurnTokenStats(stats) + " · " + stats.model : formatTurnTokenStats(stats);
  card.appendChild(badge);
}
document.getElementById("debug").textContent = debug + "badges=" + document.querySelectorAll(".badge").length;
`;

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<style>
  body { font: 13px/1.6 var(--font-sans); padding: 8px; }
  h1 { font-size: 16px; margin: 0 0 6px; }
  p.note { color: var(--muted); font-size: 12px; margin: 0 0 12px; }
  .msg { padding: 10px 14px; margin: 10px 0; border: 1px solid var(--border);
         border-radius: var(--radius); background: var(--card); }
  .msg b { color: var(--primary); }
  .badge { display: block; width: fit-content; margin-top: 8px; padding: 2px 6px;
           border: 1px solid var(--border); border-radius: 6px;
           font: 11px/1.5 var(--font-mono); color: var(--foreground); background: var(--secondary); }
  .badge[data-usage-status="partial"] { color: var(--warning); }
  .badge[data-usage-status="unavailable"] { color: var(--foreground); opacity: .6; }
  #debug { font: 10px/1.4 var(--font-mono); color: var(--foreground); opacity: .6; word-break: break-all; margin-top: 10px; }
</style></head><body>
  <h1>每轮 token 消耗 / tps — 真实源码模块渲染</h1>
  <p class="note">内联的是 apps/web/src/lib/turnTokenStats.ts 经 esbuild 编译后的代码，数据形状与后端 OrchestrationV2ProviderTurn 一致。</p>
  <div class="msg" data-turn-id="t1"><b>assistant</b> — 第 1 轮（complete）</div>
  <div class="msg" data-turn-id="t2"><b>assistant</b> — 第 2 轮（partial）</div>
  <div class="msg" data-turn-id="t3"><b>assistant</b> — 第 3 轮（unavailable）</div>
  <pre id="debug"></pre>
  <script>${mod}</script>
  <script>${render}</script>
</body></html>`;

fs.writeFileSync("scripts/turn-token-stats-demo.html", html);
console.log("wrote scripts/turn-token-stats-demo.html (" + html.length + " chars)");
