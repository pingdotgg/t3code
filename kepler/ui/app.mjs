const $ = (s) => document.querySelector(s);
const token = location.hash.slice(1) || sessionStorage.getItem("kepler");
if (token) {
  sessionStorage.setItem("kepler", token);
  history.replaceState(null, "", "/");
}
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[x],
  );
let state,
  study,
  view = "Review",
  group = "introduced",
  busy = false;
const latest = () => study.sources.at(-1);
const revision = () => study.sources.length;
const active = () =>
  study.runs.find((r) => r.remote && ["running", "paused", "waiting", "queued"].includes(r.status));
const button = (text, action, cls = "") =>
  `<button type="button" class="${cls}" data-action="${action}">${text}</button>`;
const tag = (text, warn = false) => `<span class="tag ${warn ? "amber" : ""}">${esc(text)}</span>`;
const labels = {
  fixed: "Corrected",
  introduced: "New errors",
  persistent: "Still incorrect",
  correct: "Still correct",
};
async function api(action, fields = {}) {
  const res = await fetch("/api", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ id: study?.id, version: study?.version, action, ...fields }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
function notice(msg = "") {
  const n = $("#modal").open ? $("#err") : $("#notice");
  n.textContent = msg;
  n.hidden = !msg;
}
function box(title, inner, buttons) {
  $("#box").innerHTML =
    `<h2>${title}</h2>${inner}<div id="err" role="alert" hidden></div><div class="row">${button("Cancel", "close")}${buttons}</div>`;
  $("#modal").showModal();
}
function notes() {
  return study.runs
    .slice()
    .reverse()
    .map(
      (run) => `<section class="panel">
   <div class="spread"><h3>${esc(run.mode)} · v${run.revision}</h3>${tag(run.status, ["simulated", "partial", "failed", "unknown"].includes(run.status))}</div>
   ${run.revision !== revision() ? '<p class="warning">Evidence changed. These readings belong to an earlier revision.</p>' : ""}
   ${run.routes?.map((t, i) => `<p class="hint">${esc(t.role)} · ${esc(t.instanceId)} / ${esc(t.model)} ${esc(run.tasks?.[i]?.status)}</p>`).join("") || ""}
   ${run.remote ? `<small>Host run ${esc(run.remote)}</small>` : ""}
   ${run.message ? `<p class="warning">${esc(run.message)}</p>` : ""}
   ${active() === run ? `<p>Refresh to check progress. Use the agent host for permissions and paused tasks.</p><div class="row">${button("Refresh", "sync")}${button("Stop run", "stop")}</div>` : ""}
   ${(run.results || [])
     .map((r) => {
       if (r.error) return `<p class="warning">${esc(r.role)} · ${esc(r.error)}</p>`;
       const quote = r.quote?.trim();
       const evidence = study.sources[run.revision - 1].text;
       const offset = quote ? evidence.indexOf(quote) : -1;
       const found = offset >= 0;
       return `<div class="note"><h3>${esc(r.role)}</h3><p>${esc(r.claim)}</p>
       ${quote ? `<blockquote>${esc(quote)}</blockquote>${tag(found ? "Exact text located" : "Quote missing from source", !found)}${found ? `<details><summary>Inspect in source · v${run.revision}</summary><pre>${esc(evidence.slice(Math.max(0, offset - 100), offset))}<mark>${esc(quote)}</mark>${esc(evidence.slice(offset + quote.length, offset + quote.length + 100))}</pre></details>` : ""}` : tag("No source quote", true)}
       <p class="hint">${esc(r.limitation)}</p></div>`;
     })
     .join("")}</section>`,
    )
    .join("");
}
function review() {
  const stats = latest().counts;
  const changed = study.draftSource && study.draftSource !== revision();
  const decision = study.decisions.at(-1);
  const status =
    decision?.revision === revision()
      ? decision.action === "hold"
        ? "On hold"
        : "Draft saved"
      : "Needs review";
  const delta = stats?.reduction;
  return `<div class="grid"><section>
  ${changed ? '<p class="warning">The evidence changed. Review the current result before updating your draft.</p>' : ""}
  <section class="panel"><div class="spread"><div class="eyebrow">${stats ? "Local calculation" : "Research brief"}</div>${tag(status, status !== "Draft saved")}</div>
  ${
    stats
      ? `<div class="sentence">Errors went from ${stats.before} to ${stats.after} in ${stats.n} paired cases. ${delta === null ? "Relative change is undefined." : delta === 0 ? "There was no net change." : `That’s a <strong>${Math.abs(delta)}% ${delta > 0 ? "decrease" : "increase"}</strong>.`}</div>
  <p class="hint">${stats.corrected === null ? "No initial errors." : `${stats.corrected}% of the initial errors were corrected.`} The net change also includes ${stats.groups.introduced.length} new errors.</p>`
      : `<blockquote>${esc(latest().text.slice(0, 320))}${latest().text.length > 320 ? "…" : ""}</blockquote>`
  }
  <div class="row">${button(stats ? "Review wording" : "Write draft", "Draft", "primary")}${button("Hold", "hold")}${button("Ask agents", "Agents")}</div></section>
  <h2>Agent readings</h2>${notes() || '<p class="hint">No readings yet. Assign this question to one or two agents in the Agents tab.</p>'}
  </section><section>
  <div class="panel soft"><div class="spread"><h3>Source evidence</h3>${tag("v" + revision())}</div>
  ${
    stats
      ? `<div class="divider"></div>${Object.entries(labels)
          .map(
            ([k, v]) =>
              `<button data-action="group-${k}" aria-pressed="${group === k}" class="data toggle">${v}<b>${stats.groups[k].length} ›</b></button>`,
          )
          .join("")}
  <div class="divider"></div><small>${labels[group]} · case IDs</small>
  <div class="ids scroll">${esc(stats.groups[group].join(" · ") || "None")}</div>`
      : `<p>${latest().text.length} characters</p>`
  }
  ${button("Inspect source →", "Evidence")}</div>
  <p class="hint">${stats ? "Counts are recomputed from the paired rows. " : ""}A quote match only establishes that the text occurs in the source. Check whether it supports the claim.</p>
  </section></div>`;
}
function evidence() {
  return `<div class="grid"><section><h2>Source · v${revision()}</h2>
   <p class="hint">${latest().kind === "paired" ? "One row per case. 1 means incorrect and 0 means correct." : "Plain text · full input for the selected agents."} Saving a change preserves prior revisions.</p>
   <textarea aria-label="Source text" id="source" rows="14" class="ids" spellcheck="false">${esc(latest().text)}</textarea>
   <div class="row">${button("Save new revision", "revise", "primary")}${button("Download source", "sourceFile")}</div></section>
   <section><h2>Version history</h2>${study.sources
     .map(
       (s, i) =>
         `<details><summary>v${i + 1} · ${s.counts ? s.counts.n + " pairs" : s.text.length + " characters"} · ${s.sha256.slice(0, 8)}</summary><pre>${esc(s.text)}</pre></details>`,
     )
     .reverse()
     .join("")}
   <div class="divider"></div>${button("Delete study", "delete")}</section></div>`;
}
let providers;
const chosen = (i) => providers?.find((p) => p.instanceId === $("#instance" + i).value);
const time = (iso) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const connection = (p) =>
  p.blocked ||
  (p.warning ? "Check host" : p.auth === "authenticated" ? "Signed in" : "Login unknown");
function usage(p, model) {
  const limits = p.limits;
  if (!limits) return "<small>Usage limits unavailable</small>";
  const windows = limits.windows.filter(
    (w) => !model || !w.modelIds?.length || w.modelIds.includes(model),
  );
  const warnings = [
    limits.needsUsageAccess && "Usage access required in host settings.",
    limits.zeroSpendCap && "Zero spending cap reported.",
    limits.unavailable && "Usage unavailable. Any displayed values are historical.",
    !windows.length && "No usage window reported for this selection.",
  ].filter(Boolean);
  return `<div class="quota">${windows
    .map((w) => {
      const scope = [...(w.providerIds || []), ...(w.modelIds || [])].join(" · ");
      const past = w.resetsAt && Date.parse(w.resetsAt) <= Date.now();
      return `<div class="spread"><small>${esc(w.label)}</small>${tag(w.usedPercent + "% used", w.usedPercent >= 90)}</div>
      <progress aria-label="${esc(w.label)} used" max="100" value="${Number(w.usedPercent)}"></progress>
      ${scope ? `<small>${esc(scope)}</small>` : ""}
      ${w.resetsAt ? `<small>${past ? "Reset time passed · " : "Resets "}${time(w.resetsAt)}</small>` : ""}
      ${w.overageAllowed ? '<small class="caution">Overage may cost extra.</small>' : ""}`;
    })
    .join("")}
    ${warnings.map((t) => `<small class="caution">${t}</small>`).join("")}
    <small>Cached · ${time(limits.checkedAt)}</small></div>`;
}
function providerPanel() {
  const entries = (providers || [])
    .slice()
    .sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked));
  const setup = entries.filter((p) => p.blocked);
  const item = (
    p,
  ) => `<div class="provider"><div class="spread"><strong>${esc(p.instanceId)}</strong>${tag(connection(p), !!p.blocked || p.warning || p.auth !== "authenticated")}</div>
    <small>${esc(p.driver)} · ${p.models.length} listed · ${time(p.checkedAt)}</small>
    ${p.endpoint ? `<small class="caution">Endpoint · ${esc(p.endpoint)}</small>` : ""}
    ${p.blocked ? "" : usage(p)}</div>`;
  return `<section class="panel soft"><div class="spread"><h3>Providers</h3>${button("Reload list", "reloadProviders")}</div>
    ${
      !providers
        ? "<p>Reading the local host…</p>"
        : entries.some((p) => !p.blocked)
          ? entries
              .filter((p) => !p.blocked)
              .map(item)
              .join("")
          : "<p>No available providers. Check settings in the host, then reload the list.</p>"
    }
    ${setup.length ? `<details><summary>Needs setup (${setup.length})</summary>${setup.map(item).join("")}</details>` : ""}
    <div class="divider"></div>
    ${button("Print setup link", "pair")}
    <p class="hint">Open the one-time link in the Kepler terminal. Go to Settings → Providers to connect an account.</p>
    <small>Usage is cached by the host. Check the provider for current billing and shared quotas.</small></section>`;
}
function setModels(i) {
  const p = chosen(i);
  const picker = $("#model" + i);
  picker.disabled = !p;
  picker.innerHTML =
    '<option value="">Select a model</option>' +
    (p?.models
      .map(
        (m) =>
          `<option value="${esc(m.slug)}" ${m.blocked ? "disabled" : ""}>${esc(m.name)}${m.name === m.slug ? "" : " · " + esc(m.slug)}${m.blocked ? " (unavailable)" : ""}</option>`,
      )
      .join("") || "") +
    (p?.custom ? '<option value=":manual">Enter model ID…</option>' : "");
  $("#manual" + i).value = "";
  $("#custom" + i).hidden = true;
}
function team() {
  const task = (i) => `<div id="route${i}" class="team">
   ${
     state.agents
       ? `<label>Agent ${i + 1} · Provider<select id="instance${i}"><option value="">Select a provider</option>${(
           providers || []
         )
           .filter((p) => !p.blocked)
           .map(
             (p) =>
               `<option value="${esc(p.instanceId)}">${esc(p.instanceId)} · ${connection(p)}</option>`,
           )
           .join("")}</select></label>
   <label>Model<select id="model${i}" disabled><option value="">Select a model</option></select></label>
   <label id="custom${i}" hidden>Unlisted model ID<input id="manual${i}" maxlength="128"></label>`
       : `<label>Agent ${i + 1} · Instance ID<input id="instance${i}" value="${i === 0 ? "codex" : "claudeAgent"}"></label>
    <label>Model ID<input placeholder="From agent settings" id="model${i}"></label>`
   }
   </div>`;
  return `<div class="grid"><section>
  <h2>Assign the question</h2>
  ${state.agents ? "" : '<p class="warning">Local mode. To connect agents, restart with <code>node kepler/start.mjs --agents</code> after building the host.</p>'}
  <label>Approach<select id="strategy"><option>Ask</option><option>Compare</option><option>Split</option></select></label>
  <small id="explain">One reader answers using the source.</small>
  ${task(0)}${task(1)}
  <div class="row">${button("Preview assignment", "preview", "primary")}</div>
  <p class="hint">The same account can fill both roles. Separate threads do not guarantee blinding.</p>
  <div class="panel"><div class="spread"><h3>Study assignments</h3><span class="tag" id="used">${used()} / ${study.assignmentLimit ?? "no limit"}</span></div>
  <p class="hint">Ask uses one assignment. Compare and Split use two. Failed or cancelled launches count. This limit cannot cap charges or retries.</p>
  ${button("Set limit", "setLimit")}</div>
  <h2>Runs</h2>${notes() || '<p class="hint">No assignments yet.</p>'}</section>
  <section>${state.agents ? providerPanel() : '<section class="panel soft"><h3>Plan a run</h3><p>Try different assignments locally. No provider will receive your study.</p></section>'}</section></div>`;
}
const used = () => study.runs.reduce((n, r) => n + (r.routes?.length || 0), 0);
async function loadProviders() {
  providers = undefined;
  render();
  try {
    providers = await api("providers");
  } catch {
    providers = [];
    notice("Could not read the agent host. Check its settings and reload the list.");
  }
  render();
}
function draft() {
  const old = study.draftSource && study.draftSource !== revision();
  return `<div class="grid"><section><h2>Working draft</h2>
  ${old ? `<p class="warning">Your saved draft used v${study.draftSource}. Reconcile it with v${revision()} before saving.</p>` : ""}
  <textarea aria-label="Working draft" id="draft" maxlength="20000">${esc(study.draft || latest().counts?.sentence || "")}</textarea>
  <div class="row">${button("Save draft for v" + revision(), "saveDraft", "primary")}${button("Leave open", "hold")}</div>
  ${latest().counts ? `<div class="divider"></div><h3>Recalculated wording</h3><p>${esc(latest().counts.sentence)}</p>${button("Use this wording", "use")}` : ""}</section>
  <section><h2>Decisions</h2>${
    study.decisions
      .slice()
      .reverse()
      .map(
        (d) =>
          `<details><summary>${d.action === "draft" ? "Draft saved" : "Held"} · v${d.revision}</summary><small>${esc(d.at)}</small><p>${esc(d.text)}</p></details>`,
      )
      .join("") || '<p class="hint">Save a draft or hold a result to record a decision.</p>'
  }</section></div>`;
}
const tabs = { Review: review, Evidence: evidence, Agents: team, Draft: draft };
function render() {
  $("#mode").textContent = state.agents ? "Agent host enabled" : "Local only";
  $("#studies").innerHTML = state.studies
    .map(
      (s) =>
        `<button data-action="load-${s.id}" aria-current="${study?.id === s.id}">${esc(s.title)}</button>`,
    )
    .join("");
  $("#studyName").textContent = study?.title || "Research workspace";
  $("#download").hidden = !study;
  if (!study) {
    $("#page").innerHTML =
      "<h1>Start a study</h1><p>Open the synthetic sample or bring a research question and source.</p>";
    return;
  }
  $("#page").innerHTML =
    `<div class="row">${study.sample ? tag("Synthetic sample", true) : tag("Local study")}<small>Source v${revision()} · ${latest().counts ? "Paired CSV" : "Text"}</small></div>
    <h1>${esc(study.question)}</h1><div class="tabs">${Object.keys(tabs)
      .map((t) => `<button data-action="${t}" aria-pressed="${t === view}">${t}</button>`)
      .join("")}</div>${tabs[view]()}`;
  if (view === "Agents") $("#route1").hidden = true;
}
async function refresh(id) {
  state = await api("list");
  const next = id || state.studies[0]?.id;
  study = next ? await api("get", { id: next }) : null;
  group = "introduced";
  view = "Review";
  render();
}
function download(name, data) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([data], { type: "text/plain;charset=utf-8" }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
let pending;
function preview() {
  const mode = $("#strategy").value;
  const roles =
    mode === "Ask"
      ? ["Reader"]
      : mode === "Compare"
        ? ["Reader A", "Reader B"]
        : ["Analyst", "Critic"];
  const routes = roles.map((_, i) => {
    const instanceId = $("#instance" + i).value.trim();
    const id = $("#model" + i).value.trim();
    const model = state.agents && id === ":manual" ? $("#manual" + i).value.trim() : id;
    if (!instanceId || !model) throw new Error("Choose a provider and model for each reader.");
    return { instanceId, model, revision: chosen(i)?.revision };
  });
  const total = used() + roles.length;
  if (state.agents && study.assignmentLimit != null && total > study.assignmentLimit)
    throw new Error("This run exceeds the study assignment limit. Check the limit in Agents.");
  pending = { mode, routes, confirm: true };
  const details = routes
    .map((r, i) => {
      const p = chosen(i);
      const unlisted = p && !p.models.some((m) => m.slug === r.model);
      return `<div class="provider"><strong>${roles[i]}</strong> · ${esc(r.instanceId)} / ${esc(r.model)}
      ${
        p
          ? `<small>${connection(p)} · ${esc(p.driver)}</small>${p.endpoint ? `<small class="caution">Endpoint · ${esc(p.endpoint)}</small>` : ""}
      ${unlisted ? '<small class="caution">Model ID entered manually. Confirm support in the host.</small>' : ""}
      ${r.model === "default" ? '<small class="caution">The provider will choose the underlying model.</small>' : ""}
      ${usage(p, r.model)}`
          : ""
      }</div>`;
    })
    .join("");
  box(
    "Review before sending",
    `<small>${mode} · Source v${revision()} · ${roles.length} assignment${roles.length === 1 ? "" : "s"}${state.agents ? " · Study total after launch " + total + " / " + (study.assignmentLimit ?? "no limit") : ""}</small>${details}
    <p>${esc(study.question)}</p><pre>${esc(latest().text)}</pre>
    <p class="warning">Each selected provider will receive this question and the full source with the role instructions. Usage, retries and API charges may apply. Only use public or synthetic inputs. Supervised threads may have other tools and file access.</p>
    ${state.agents ? '<label><input id="consent" type="checkbox">I approve these destinations and usage.</label>' : "<p>Local preview only. Agent access is off.</p>"}`,
    state.agents ? button("Start run", "run", "primary") : "",
  );
}
async function act(a) {
  notice();
  if (a === "close") return $("#modal").close();
  if (a === "new")
    return box(
      "New study",
      `<label>Title<input id="name" maxlength="120"></label>
    <label>Research question<textarea id="question" maxlength="2000"></textarea></label>
    <label>Source type<select id="kind"><option value="text">Plain text</option><option value="paired">Paired CSV</option></select></label>
    <small>Use public or synthetic material. Paired CSV requires id,initialError,finalError and 0/1 flags.</small>
    <label>Choose a text or CSV file<input type="file" id="file" accept=".csv,.txt,.md"></label>
    <label>Or paste the source<textarea id="input" maxlength="40000"></textarea></label>`,
      button("Create study", "create", "primary"),
    );
  if (a === "sample" || a === "create") {
    const s = await api(
      a,
      a === "sample"
        ? {}
        : {
            title: $("#name").value,
            question: $("#question").value,
            kind: $("#kind").value,
            text: $("#input").value,
          },
    );
    $("#modal").close();
    return refresh(s.id);
  }
  if (a.startsWith("load-")) return refresh(a.slice(5));
  if (a === "delete")
    return box(
      "Delete local study?",
      "<p>This removes the study, draft and revisions from Kepler. Host history, exported copies and provider records are separate.</p>",
      button("Delete study", "remove"),
    );
  if (a === "remove") {
    await api(a);
    $("#modal").close();
    return refresh();
  }
  if (a === "download")
    return box(
      "Export saved work",
      "<p>Markdown contains your saved draft and reading notes. JSON includes the full sources, draft history, agent outputs and run identifiers. Only share after review.</p>",
      button("Markdown", "md") + button("Study JSON", "json", "primary"),
    );
  if (a === "md" || a === "json") {
    const { study: s, markdown } = await api("export");
    download("kepler-" + s.id + "." + a, a === "md" ? markdown : JSON.stringify(s, null, 2));
    return $("#modal").close();
  }
  if (a === "sourceFile")
    return download("source-v" + revision() + (latest().counts ? ".csv" : ".txt"), latest().text);
  if (a === "use") {
    $("#draft").value = latest().counts.sentence;
    return;
  }
  if (a === "setLimit")
    return box(
      "Set study limit",
      '<label>Maximum total assignments<input id="cap" type="number" min="0" max="10000" step="1" value="' +
        (study.assignmentLimit ?? "") +
        '"></label><p class="hint">Leave blank for no limit. Set zero to pause all new assignments. Existing runs will continue.</p>',
      button("Save limit", "saveLimit", "primary"),
    );
  if (a === "saveLimit") {
    const field = $("#cap");
    if (!field.checkValidity()) throw new Error("Enter a whole number between 0 and 10,000.");
    study = await api("limit", { limit: field.value === "" ? null : field.valueAsNumber });
    $("#modal").close();
    $("#used").textContent = used() + " / " + (study.assignmentLimit ?? "no limit");
    return;
  }
  if (a === "pair") {
    notice("Preparing setup link…");
    await api("pair");
    return notice(
      "Open the one-time pairing URL printed in your Kepler terminal. Keep it private.",
    );
  }
  if (a === "reloadProviders" || (state.agents && a === "Agents")) {
    view = "Agents";
    return loadProviders();
  }
  if (a === "preview") return preview();
  if (Object.hasOwn(tabs, a)) view = a;
  else if (a.startsWith("group-")) group = a.slice(6);
  else if (a === "run") {
    if (!$("#consent").checked) throw new Error("Confirm the destinations and usage first.");
    notice("Starting supervised tasks…");
    study = await api(a, pending);
    $("#modal").close();
    view = "Review";
  } else if (a === "sync" || a === "stop") {
    notice("Checking the host…");
    study = await api(a, { runId: active().id });
    notice();
    view = "Review";
  } else if (["revise", "saveDraft", "hold"].includes(a)) {
    study = await api(a === "saveDraft" ? "draft" : a, {
      text: $("#draft")?.value || $("#source")?.value || "",
    });
    view = "Review";
    notice(
      a === "revise"
        ? "Evidence updated. Previous decisions remain linked to the earlier source."
        : a === "hold"
          ? "Review left open."
          : "Working draft saved.",
    );
  }
  render();
}
document.addEventListener("click", async (e) => {
  const target = e.target.closest("button");
  if (!target || busy) return;
  const action = target.dataset.action || target.id;
  const editor = $("#draft") || $("#source");
  if (
    editor &&
    editor.value !== editor.defaultValue &&
    (Object.hasOwn(tabs, action) ||
      action.startsWith("load-") ||
      ["new", "sample", "hold", "use"].includes(action)) &&
    !confirm("Discard unsaved edits?")
  )
    return;
  busy = true;
  try {
    await act(action);
  } catch (error) {
    notice(error.message);
  } finally {
    busy = false;
  }
});
document.addEventListener("change", async (e) => {
  if (state.agents && /^instance[01]$/.test(e.target.id)) setModels(e.target.id.at(-1));
  if (state.agents && /^model[01]$/.test(e.target.id))
    $("#custom" + e.target.id.at(-1)).hidden = e.target.value !== ":manual";
  if (e.target.id === "strategy") {
    const mode = e.target.value;
    $("#route1").hidden = mode === "Ask";
    $("#explain").textContent = {
      Ask: "One reader answers using the source.",
      Compare: "Two fresh threads receive the same question and source.",
      Split: "An analyst assesses the evidence and a critic looks for objections.",
    }[mode];
  }
  if (e.target.id === "file") {
    const f = e.target.files[0];
    if (!f) return;
    const dest = $("#input");
    dest.value = "";
    if (f.size > 160000) return notice("Choose a smaller source.");
    try {
      const t = await f.text();
      if (t.length > 40000) throw new Error("Maximum 40,000 characters.");
      if (e.target.files[0] === f) dest.value = t;
      notice();
    } catch (err) {
      notice(err.message);
    }
  }
});
refresh().catch((e) => {
  notice(e.message);
  $("#page").textContent = "";
});
