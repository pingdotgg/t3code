import { expect, it } from "vite-plus/test";
import { sanitizeIssueEditorHtml } from "./issueEditor.ts";

it("opens Jira editor HTML without loading arbitrary elements, attributes, or link protocols", () => {
  expect(
    sanitizeIssueEditorHtml(
      '<p onclick="bad()">Safe<img src="https://elsewhere.invalid/pixel" onerror="bad()"></p>' +
        '<iframe src="/"></iframe><a href="java&#x09;script:bad()">Unsafe link</a>' +
        '<p><strike><b>Old price</b></strike> <span style="text-decoration-line: line-through">Old plan</span> <span>Current plan</span></p>' +
        "<details open><summary>Summary</summary><p>Content</p></details>",
    ),
  ).toBe(
    '<p>Safe</p><a>Unsafe link</a><p><s><b>Old price</b></s> <s>Old plan</s> Current plan</p><details open=""><summary>Summary</summary><p>Content</p></details>',
  );
});

it("keeps valid Jira list starts through HTML sanitization", () => {
  expect(
    sanitizeIssueEditorHtml(
      '<ol start="0"></ol><ol start="1000000"></ol><ol start="9007199254740992"></ol>',
    ),
  ).toBe('<ol start="0"></ol><ol start="1000000"></ol><ol></ol>');
});
