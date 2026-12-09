import { issueWebViewLiteral } from "@t3tools/client-runtime/issue-editor-web-view";
import { canRenderIssueTableGrid, type IssueRichBlock } from "@t3tools/contracts";
import { issueMarkdownHtml } from "@t3tools/shared/issueMarkdownHtml";

export interface IssueBodyLabels {
  readonly details: string;
  readonly image: string;
  readonly loading: string;
  readonly unavailable: string;
}

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const BODY_STYLE = `
  * { box-sizing: border-box }
  body { margin: 0; color: var(--foreground); font: 15px/1.5 system-ui; overflow-wrap: anywhere; }
  main > :first-child { margin-top: 0; }
  main > :last-child { margin-bottom: 0; }
  p, blockquote, dl, ul, ol, .table, details, figure, pre { margin: 0.7em 0; }
  ul, ol { padding-inline-start: 1.6em; }
  blockquote { border-inline-start: 2px solid var(--line); padding-inline-start: 0.75em; }
  details { border: 1px solid var(--line); border-radius: 8px; padding: 0.5em 0.75em; }
  summary { font-weight: 600; }
  pre { padding: 0.5em; white-space: pre-wrap; background: var(--card); border-radius: 6px; }
  a { color: var(--link); }
  img { display: block; max-width: 100%; max-height: 340px; border-radius: 8px; }
  figure > span { color: var(--muted); }
  .table { overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; }
  table { width: 100%; border-collapse: collapse; }
  td, th { min-width: 8rem; border: 1px solid var(--line); padding: 0.4em 0.6em; vertical-align: top; }
  th { background: var(--card); font-weight: 600; text-align: start; }
  td > :first-child, th > :first-child { margin-top: 0; }
  td > :last-child, th > :last-child { margin-bottom: 0; }
`;

const BODY_SCRIPT = String.raw`
  const main = document.querySelector("main");
  const send = (message) => window.ReactNativeWebView.postMessage(JSON.stringify(message));
  const figures = new Map();
  const observed = new IntersectionObserver((entries) => {
    entries.forEach(({ target, isIntersecting }) => {
      if (!isIntersecting) return;
      observed.unobserve(target);
      send({ image: target.dataset.attachment });
    });
  });
  main.querySelectorAll("figure[data-attachment]").forEach((figure) => {
    const id = figure.dataset.attachment;
    const matches = figures.get(id) || [];
    matches.push(figure);
    figures.set(id, matches);
    observed.observe(figure);
  });
  window.t3IssueBody = {
    setImage: (id, uri) => {
      (figures.get(id) || []).forEach((figure) => {
        const label = document.createElement("span");
        label.textContent = configuration.unavailable;
        if (uri === null) {
          figure.replaceChildren(label);
          return;
        }
        const image = document.createElement("img");
        image.alt = figure.dataset.alt;
        image.addEventListener("error", () => figure.replaceChildren(label), { once: true });
        image.src = uri;
        figure.replaceChildren(image);
      });
    },
    setColors: (colors) => {
      Object.entries(colors).forEach(([key, color]) => document.documentElement.style.setProperty("--" + key, color));
    },
  };
  t3IssueBody.setColors(configuration.colors);
  main.addEventListener("click", (event) => {
    const anchor = event.target.closest("a");
    if (!anchor) return;
    event.preventDefault();
    const href = anchor.getAttribute("href");
    if (href) send({ link: href });
  });
  new ResizeObserver(() => send({ height: main.offsetHeight })).observe(main);
`;

export function issueRichBodyDocument(
  blocks: ReadonlyArray<IssueRichBlock>,
  labels: IssueBodyLabels,
  colors: Readonly<Record<string, string>>,
) {
  const attachments = new Set<string>();
  function render(body: ReadonlyArray<IssueRichBlock>): string {
    return body
      .map((block): string => {
        switch (block.kind) {
          case "markdown":
            return issueMarkdownHtml(block.text);
          case "expand":
            return `<details><summary>${escape(block.title || labels.details)}</summary>${render(block.blocks)}</details>`;
          case "quote":
            return `<blockquote>${render(block.blocks)}</blockquote>`;
          case "list": {
            const items = block.items
              .map((item, index) => {
                if (block.start === null) return `<li>${render(item)}</li>`;
                // Render the full integer even when HTML's start attribute would clamp it.
                return `<li style="list-style:none"><span>${BigInt(block.start) + BigInt(index)}.</span> ${render(item)}</li>`;
              })
              .join("");
            return block.start === null ? `<ul>${items}</ul>` : `<ol>${items}</ol>`;
          }
          case "image":
            if (!/^\d{1,32}$/u.test(block.attachmentId))
              return `<p>${escape(labels.unavailable)}</p>`;
            attachments.add(block.attachmentId);
            return `<figure data-attachment="${block.attachmentId}" data-alt="${escape(block.alt || labels.image)}"><span>${escape(labels.loading)}</span></figure>`;
          case "table":
            if (!canRenderIssueTableGrid(block)) {
              return render(block.rows.flatMap((row) => row.flatMap((cell) => cell.blocks)));
            }
            return `<div class="table"><table><tbody>${block.rows
              .map(
                (row) =>
                  `<tr>${row
                    .map((cell) => {
                      const tag = cell.header ? "th" : "td";
                      const colspan = Math.max(1, Math.floor(cell.colSpan));
                      const rowspan = Math.max(1, Math.floor(cell.rowSpan));
                      return `<${tag} colspan="${colspan}" rowspan="${rowspan}">${render(cell.blocks)}</${tag}>`;
                    })
                    .join("")}</tr>`,
              )
              .join("")}</tbody></table></div>`;
        }
      })
      .join("");
  }
  return {
    source: {
      html: `<!doctype html><html><head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-t3-issue'; base-uri 'none'; form-action 'none'">
        <style>${BODY_STYLE}</style></head><body><main>${render(blocks)}</main>
        <script nonce="t3-issue">const configuration = ${issueWebViewLiteral({ colors, unavailable: labels.unavailable })};${BODY_SCRIPT}</script>
        </body></html>`,
    },
    attachments,
  };
}
