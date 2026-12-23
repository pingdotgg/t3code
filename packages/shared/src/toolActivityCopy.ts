import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  describeDynamicToolTitle,
  searchToolLabelParts,
  type ComputerToolCall,
} from "./toolActivity.ts";

/** @public */
export function dynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
  resolve: M = mSource,
): string | undefined {
  const title = describeDynamicToolTitle(toolName, input, retainedTitle);
  switch (title?.kind) {
    case undefined:
      return undefined;
    case "title":
      return title.title;
    case "computer-use":
      return resolve(msg("Computer use"));
    case "run-javascript":
      return resolve(msg("Run JavaScript"));
    case "skill":
      return resolve(msg`Skill: ${{ name: title.name }}`);
  }
}

/** @public */
export function computerToolCallLabel(
  call: ComputerToolCall,
  running: boolean,
  resolve: M = mSource,
): string {
  const app = call.app?.name;
  switch (call.kind) {
    case "status":
      return resolve(running ? msg("Checking the computer") : msg("Checked the computer"));
    case "snapshot":
      if (app === undefined) {
        return resolve(running ? msg("Looking at the screen") : msg("Looked at the screen"));
      }
      return resolve(running ? msg`Looking at ${{ app }}` : msg`Looked at ${{ app }}`);
    case "act":
      if (call.action === "key" && call.key !== undefined) {
        const key = call.key;
        if (app === undefined) {
          return resolve(running ? msg`Pressing ${{ key }}` : msg`Pressed ${{ key }}`);
        }
        return resolve(
          running ? msg`Pressing ${{ key }} in ${{ app }}` : msg`Pressed ${{ key }} in ${{ app }}`,
        );
      }
      if (app === undefined) {
        return resolve(running ? msg("Using the computer") : msg("Used the computer"));
      }
      switch (call.action) {
        case "click":
          return resolve(running ? msg`Clicking in ${{ app }}` : msg`Clicked in ${{ app }}`);
        case "type":
          return resolve(running ? msg`Typing in ${{ app }}` : msg`Typed in ${{ app }}`);
        case "scroll":
          return resolve(running ? msg`Scrolling in ${{ app }}` : msg`Scrolled in ${{ app }}`);
        default:
          return resolve(running ? msg`Using ${{ app }}` : msg`Used ${{ app }}`);
      }
    case "app":
      if (app === undefined || call.action === "list") {
        return resolve(running ? msg("Listing apps") : msg("Listed apps"));
      }
      if (call.action === "launch") {
        return resolve(running ? msg`Opening ${{ app }}` : msg`Opened ${{ app }}`);
      }
      if (call.action === "focus") {
        return resolve(running ? msg`Switching to ${{ app }}` : msg`Switched to ${{ app }}`);
      }
      return resolve(
        running
          ? msg`Quitting ${{ app }}`
          : msg({ context: "past tense, the agent closed an app" })`Quit ${{ app }}`,
      );
    case "handoff":
      if (call.action === "pause") {
        return resolve(running ? msg("Handing control to you") : msg("Handed control to you"));
      }
      if (call.action === "resume") {
        return resolve(running ? msg("Asking to resume control") : msg("Asked to resume control"));
      }
      return resolve(running ? msg("Checking control") : msg("Checked control"));
  }
}

/** @public */
export function formatSearchToolLabel(
  data: Record<string, unknown> | undefined,
  resolve: M = mSource,
): string | undefined {
  const { query, glob, target } = searchToolLabelParts(data);
  const scope = target ?? glob;
  if (query && scope) return resolve(msg`Searched ${{ query }} in ${{ target: scope }}`);
  if (glob && target) return resolve(msg`Searched files ${{ glob }} in ${{ target }}`);
  if (glob) return resolve(msg`Searched files ${{ glob }}`);
  if (query) return resolve(msg`Searched ${{ query }}`);
  if (target) return resolve(msg`Searched in ${{ target }}`);
  return undefined;
}

/** @public */
export function formatReadToolLabel(path: string, extraCount = 0, resolve: M = mSource): string {
  const trimmed = path.trim();
  if (!trimmed) {
    return extraCount > 0
      ? resolve(msg`Read file +${{ count: extraCount }} more`)
      : resolve(msg("Read file"));
  }
  return extraCount > 0
    ? resolve(msg`Read ${{ path: trimmed }} +${{ count: extraCount }} more`)
    : resolve(msg`Read ${{ path: trimmed }}`);
}
