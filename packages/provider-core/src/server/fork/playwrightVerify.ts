export const PLAYWRIGHT_VERIFY_LINE =
  "- Web deliverables: for any deliverable that involves a web page or web UI, verify the running page interactively in Playwright before calling it done, unless the current request asks for browser work or names a page or tab (which uses `preview_*` above) or the user explicitly asks to skip browser checks.";

const UPSTREAM_PREVIEW_LINE = /^- Never use `preview_\*` unasked.*$/m;

/** Upstream's sections with the fork's Playwright verification rule added after its preview bullet. */
export const withPlaywrightVerify = (sections: ReadonlyArray<string>): ReadonlyArray<string> =>
  sections.map((section) =>
    section.replace(UPSTREAM_PREVIEW_LINE, (line) => `${line}\n${PLAYWRIGHT_VERIFY_LINE}`),
  );
