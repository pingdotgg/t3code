import { describe, expect, it } from "vite-plus/test";

import { extractFenceTitle } from "./markdownFenceTitle.ts";

describe("extractFenceTitle", () => {
  it.each([
    ['title="src/a.ts"', "src/a.ts"],
    ["app.py", "app.py"],
    ["{1-3}", null],
    ['title="   " app.ts', "app.ts"],
    ["title=' ' file=src/main.ts", "src/main.ts"],
    ['title="" app.ts', "app.ts"],
    ['title="My file"', "My file"],
    ["./src/index.ts", "./src/index.ts"],
    ["../../package.json", "../../package.json"],
    ["/home/me/app/src/index.ts", "/home/me/app/src/index.ts"],
    ["/Users/me/app/package.json {1,3}", "/Users/me/app/package.json"],
    ["src/日本語.ts", "src/日本語.ts"],
    ["docs/cafe\u0301.md", "docs/cafe\u0301.md"],
    [".gitignore", ".gitignore"],
    ["./.npmrc {2}", "./.npmrc"],
    ["~/.zshrc", "~/.zshrc"],
    ["~/.config/app/settings.json", "~/.config/app/settings.json"],
    [".github/workflows/ci.yml", ".github/workflows/ci.yml"],
    [".NET app.cs", "app.cs"],
    ["(auth)/[slug]/page.tsx", "(auth)/[slug]/page.tsx"],
    ["[[...slug]].tsx", "[[...slug]].tsx"],
    ["+page.svelte", "+page.svelte"],
    ["$postId.tsx", "$postId.tsx"],
    ["(Next.js 15) [Node.js 22] +1.5 $1.5M app/page.tsx", "app/page.tsx"],
    ["... metadata", null],
    ["C:\\repo\\src\\App.tsx {1,3}", "C:\\repo\\src\\App.tsx"],
    ["src/app.ts:12-20", "src/app.ts:12-20"],
    ["example.com:8080 src/app.ts:12", "src/app.ts:12"],
    ["key:12 12:30 127.0.0.1:3000 v1.2:3 {12:20} https://example.com/file.js:12", null],
  ])("labels %j as %j", (meta, title) => {
    expect(extractFenceTitle(meta)).toBe(title);
  });
});
