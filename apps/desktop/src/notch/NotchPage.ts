// Thread titles come from agents, so they are only ever set through textContent.
const NOTCH_PAGE_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    >
    <meta name="color-scheme" content="dark">
    <style>
      :root {
        --fg: #f1f3f7;
        --muted: #a3a3a3;
        --line: rgb(255 255 255 / 8%);
        --hover: rgb(255 255 255 / 6%);
        --primary: oklch(0.571 0.21 264);
        --approval: rgb(252 211 77 / 0.9);
        --input: rgb(165 180 252 / 0.9);
        --guest: rgb(240 171 252 / 0.9);
        --working: rgb(125 211 252 / 0.8);
        --failed: rgb(252 165 165 / 0.9);
        --plan: rgb(196 181 253 / 0.9);
        --done: rgb(110 231 183 / 0.9);
      }
      html, body {
        margin: 0;
        background: transparent;
        overflow: hidden;
        cursor: default;
        -webkit-user-select: none;
        user-select: none;
        color: var(--fg);
        font: 12px/1.35 -apple-system, BlinkMacSystemFont, "Inter Variable", system-ui, sans-serif;
      }
      #notch {
        position: absolute;
        top: 0;
        left: 0;
        box-sizing: border-box;
        background: #000;
        border-radius: 0 0 14px 14px;
        overflow: hidden;
      }
      #notch.expanded { border-radius: 0 0 20px 20px; }
      .bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 0 16px;
        white-space: nowrap;
      }
      .status { display: inline-flex; align-items: center; gap: 6px; min-width: 0; font-weight: 500; }
      .status .label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
      .count { color: var(--muted); font-variant-numeric: tabular-nums; }
      .tone-approval { color: var(--approval); }
      .tone-input { color: var(--input); }
      .tone-guest { color: var(--guest); }
      .tone-working { color: var(--working); }
      .tone-failed { color: var(--failed); }
      .tone-plan { color: var(--plan); }
      .tone-done { color: var(--done); }
      .body { padding: 2px 16px 14px; animation: in 140ms ease-out; }
      @keyframes in { from { opacity: 0; transform: translateY(-2px); } }
      @media (prefers-reduced-motion: reduce) { .body { animation: none; } }
      .title { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .sub { color: var(--muted); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 12px; }
      button {
        font: inherit;
        font-weight: 500;
        color: var(--fg);
        background: transparent;
        border: 1px solid var(--line);
        border-radius: 6px;
        height: 26px;
        padding: 0 11px;
      }
      button:hover { background: var(--hover); }
      button.primary { background: var(--primary); border-color: transparent; color: #fff; }
      button.primary:hover { filter: brightness(1.1); }
      .rows { margin: 0 -8px; }
      .row { display: flex; align-items: center; gap: 4px; }
      .open {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: 1;
        min-width: 0;
        height: 32px;
        padding: 0 8px;
        border: 0;
        text-align: left;
      }
      .open .status { flex: none; }
      .open .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
      .quiet .t { color: var(--muted); }
      .more { color: var(--muted); padding: 6px 0 0; }
    </style>
  </head>
  <body>
    <div id="notch"></div>
    <script>
      const DISMISSIBLE = new Set(["done", "failed"]);
      const NOTCH_WIDTH = 200;
      const WING_WIDTH = 130;
      // Tighter than the usual 16px so a status like "Pending Approval" fits in the left wing.
      const NOTCHED_BAR_PADDING = 12;
      const root = document.getElementById("notch");
      let current = null;
      let metrics = { barHeight: 32, hasNotch: false };
      let expanded = false;
      let hoverTimer = 0;

      const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      };
      const status = (thread) => {
        const node = el("span", "status tone-" + thread.tone);
        node.title = thread.label;
        node.append(el("span", "dot"), el("span", "label", thread.label));
        return node;
      };
      const act = (type, thread) => {
        window.notch.act({ type, environmentId: thread.environmentId, threadId: thread.threadId });
        setExpanded(false);
      };

      const renderSingle = (body, thread) => {
        body.append(el("div", "title", thread.title));
        if (thread.project) body.append(el("div", "sub", thread.project));
        const actions = el("div", "actions");
        if (DISMISSIBLE.has(thread.tone)) {
          const dismiss = el("button", "", current.labels.dismiss);
          dismiss.addEventListener("click", () => act("dismiss", thread));
          actions.append(dismiss);
        }
        const open = el("button", "primary", current.labels.open);
        open.addEventListener("click", () => act("open", thread));
        actions.append(open);
        body.append(actions);
      };

      const renderList = (body, threads) => {
        const rows = el("div", "rows");
        for (const thread of threads) {
          const row = el("div", thread.tone === "working" ? "row quiet" : "row");
          const open = el("button", "open");
          open.title = thread.project ? thread.title + " · " + thread.project : thread.title;
          open.append(el("span", "t", thread.title), status(thread));
          open.addEventListener("click", () => act("open", thread));
          row.append(open);
          if (DISMISSIBLE.has(thread.tone)) {
            const dismiss = el("button", "", current.labels.dismiss);
            dismiss.addEventListener("click", () => act("dismiss", thread));
            row.append(dismiss);
          }
          rows.append(row);
        }
        body.append(rows);
        if (current.moreCount > 0) body.append(el("div", "more", "+" + current.moreCount));
      };

      const render = () => {
        root.replaceChildren();
        if (current === null || current.threads.length === 0) return;
        const [top] = current.threads;
        const total = current.threads.length + current.moreCount;
        const width = metrics.hasNotch ? NOTCH_WIDTH + 2 * WING_WIDTH : expanded ? 360 : null;
        root.style.width = width === null ? "max-content" : width + "px";
        root.classList.toggle("expanded", expanded);

        const single = current.threads.length === 1;
        const bar = el("div", "bar");
        bar.style.height = metrics.barHeight + "px";
        if (metrics.hasNotch) bar.style.padding = "0 " + NOTCHED_BAR_PADDING + "px";
        // Expanded, each row carries its own status, so the bar would only repeat the first one.
        if (!expanded || single) {
          const label = status(top);
          // The camera housing covers the middle of the bar, so the status has to end inside the left wing.
          if (metrics.hasNotch) label.style.maxWidth = WING_WIDTH - NOTCHED_BAR_PADDING + "px";
          bar.append(label);
        }
        if (!expanded && total > 1) bar.append(el("span", "count", "+" + (total - 1)));
        bar.addEventListener("click", () => setExpanded(!expanded));
        root.append(bar);

        if (!expanded) return;
        const body = el("div", "body");
        if (single) renderSingle(body, top);
        else renderList(body, current.threads);
        root.append(body);
      };

      const setExpanded = (next) => {
        if (expanded === next) return;
        expanded = next;
        render();
      };

      root.addEventListener("mouseenter", () => {
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => setExpanded(true), 120);
      });
      root.addEventListener("mouseleave", () => {
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => setExpanded(false), 350);
      });

      new ResizeObserver(() => {
        const rect = root.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        window.notch.resize({ width: Math.ceil(rect.width), height: Math.ceil(rect.height) });
      }).observe(root);

      window.notch.onState((next) => {
        current = next.state;
        metrics = next.metrics;
        render();
      });
    </script>
  </body>
</html>`;

export const buildNotchPageDataUrl = (): string =>
  `data:text/html;charset=utf-8,${encodeURIComponent(NOTCH_PAGE_HTML)}`;
