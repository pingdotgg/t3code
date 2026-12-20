import { assert, it } from "@effect/vitest";

import { codexDirectivesHtml } from "./codexDirectives.ts";
import { utf16Offsets } from "./wordsSource.ts";

const directives = (markdown: string, html: string) =>
  codexDirectivesHtml(html, markdown, utf16Offsets(markdown));

it("draws Codex directives as apps/web's wordsHast does", () => {
  // Words' HTML for each Markdown source, with source positions and the chat's directives.
  const markdown =
    'See :codex-file-citation[x]{path="/a/b.ts" line_range_start="3"} and :codex-followup[Ask **me**]{prompt="Do it"} then [link :codex-file-citation[y]{path="/c.ts"}](https://x.y)';
  const html =
    '<p>See <span data-directive="codex-file-citation" data-attributes="{&quot;path&quot;:&quot;/a/b.ts&quot;,&quot;line_range_start&quot;:&quot;3&quot;}" data-sourcepos="4-64">x</span> and <span data-directive="codex-followup" data-attributes="{&quot;prompt&quot;:&quot;Do it&quot;}" data-sourcepos="69-112">Ask <strong>me</strong></span> then <a href="https://x.y" data-sourcepos="118-175">link <span data-directive="codex-file-citation" data-attributes="{&quot;path&quot;:&quot;/c.ts&quot;}" data-sourcepos="124-161">y</span></a></p>\n';
  assert.strictEqual(
    directives(markdown, html),
    '<p>See <a href="/a/b.ts#L3">b.ts</a> and <span>Ask <strong>me</strong></span> then <a href="https://x.y" data-sourcepos="118-175">link :codex-file-citation[y]{path="/c.ts"}</a></p>\n',
  );

  const template =
    '::artifact-template[Deck]{artifact_kind="presentation" display_name="Q4 deck" skill_directory="/s" skill_name="artifact-template-deck"}';
  assert.strictEqual(
    directives(
      template,
      '<div data-directive="artifact-template" data-attributes="{&quot;artifact_kind&quot;:&quot;presentation&quot;,&quot;display_name&quot;:&quot;Q4 deck&quot;,&quot;skill_directory&quot;:&quot;/s&quot;,&quot;skill_name&quot;:&quot;artifact-template-deck&quot;}" data-sourcepos="0-135">Deck</div>\n',
    ),
    '<div data-codex-artifact-template="true" data-artifact-kind="presentation" data-display-name="Q4 deck" data-skill-directory="/s" data-skill-name="artifact-template-deck"></div>\n',
  );
  // A template that names no skill, and a follow-up without a prompt, stay as written.
  assert.strictEqual(
    directives(
      '::artifact-template[Deck]{artifact_kind="presentation"}',
      '<div data-directive="artifact-template" data-attributes="{&quot;artifact_kind&quot;:&quot;presentation&quot;}" data-sourcepos="0-55">Deck</div>\n',
    ),
    '<p>::artifact-template[Deck]{artifact_kind="presentation"}</p>\n',
  );
  assert.strictEqual(
    directives(
      "Try :codex-followup[go]",
      '<p>Try <span data-directive="codex-followup" data-attributes="{}" data-sourcepos="4-23">go</span></p>\n',
    ),
    "<p>Try :codex-followup[go]</p>\n",
  );
});

it("leaves raw HTML that copies a directive's attributes alone, as apps/web's wordsHast", () => {
  const raw =
    '<span data-directive="codex-followup" data-attributes="{&quot;prompt&quot;:&quot;p&quot;}" data-sourcepos="0-3">raw</span>';
  assert.strictEqual(directives(raw, `<p>${raw}</p>\n`), `<p>${raw}</p>\n`);
});

it("draws a citation inside a follow-up's label, and the directives after it", () => {
  const markdown =
    ':codex-followup[see :codex-file-citation[x]{path="/a.ts"}]{prompt="p"} and :codex-file-citation[z]{path="/b.ts"}';
  const html =
    '<p><span data-directive="codex-followup" data-attributes="{&quot;prompt&quot;:&quot;p&quot;}" data-sourcepos="0-70">see <span data-directive="codex-file-citation" data-attributes="{&quot;path&quot;:&quot;/a.ts&quot;}" data-sourcepos="20-57">x</span></span> and <span data-directive="codex-file-citation" data-attributes="{&quot;path&quot;:&quot;/b.ts&quot;}" data-sourcepos="75-112">z</span></p>\n';
  assert.strictEqual(
    directives(markdown, html),
    '<p><span>see <a href="/a.ts">a.ts</a></span> and <a href="/b.ts">b.ts</a></p>\n',
  );
});
