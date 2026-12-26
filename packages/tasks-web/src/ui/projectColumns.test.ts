import * as NodeAssert from "node:assert/strict";
import { GTProvider } from "gt-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "vite-plus/test";

import type { ScopedTaskAgent } from "../state/index.ts";
import {
  AllProjectsIcon,
  NoProjectIcon,
  ProjectRowIcon,
} from "../../../../apps/web/src/sidebarProjects/sidebarProjectIcons.tsx";
import { primaryScratchProject } from "../../../../apps/web/src/sidebarProjects/sidebarProjects.logic.ts";
import { AgentTableRow } from "./AgentsView.tsx";
import { ProjectFilterSelect, projectFilterOptions } from "./ProjectFilterSelect.tsx";
import { assertTableRowsOneSize } from "./tableRows.testing.ts";

const favicon = {
  environmentId: "local",
  workspaceRoot: "/repo/cue",
  title: "Cue",
  faviconPath: null,
  projectIcon: { kind: "monogram", text: "UC", color: "pink" },
};
const project = {
  environmentId: "local",
  id: "project-1",
  name: "Cue",
  workspaceRoot: "/repo/cue",
  favicon,
};

test("Agents show the project as an icon, a global agent as All projects, none for one project", () => {
  const agent = (projectId: string | null, projectName: string | null) =>
    ({
      id: `agent-${projectId}`,
      environmentId: "local",
      projectId,
      projectName,
      name: "Reviewer",
      enabled: true,
      startStatuses: ["To Do"],
      startTags: [],
      startRunStatuses: [],
      config: { instructions: "", modelSelection: { instanceId: "p", model: "m" } },
    }) as unknown as ScopedTaskAgent;
  const row = (props: { agent: ScopedTaskAgent; showProject: boolean }) =>
    renderToStaticMarkup(
      createElement(
        GTProvider,
        { locale: "en", translations: {} },
        createElement(
          "table",
          null,
          createElement(
            "tbody",
            null,
            createElement(AgentTableRow, {
              ...props,
              agentProject: props.agent.projectId ? (project as never) : null,
              editable: true,
              saving: false,
              triggerLabel: "To Do",
              modelLabel: "Codex",
              openLabel: "Open worker",
              toggleLabel: "Pause",
              onOpen: () => undefined,
              onToggleEnabled: () => undefined,
            }),
          ),
        ),
      ),
    );

  const projectRow = row({ agent: agent("project-1", "Cue"), showProject: true });
  NodeAssert.match(projectRow, /aria-label="Cue"[^>]*data-project-icon="project"/);
  NodeAssert.match(projectRow, />UC</, "the project's own monogram");
  NodeAssert.doesNotMatch(projectRow, />Cue</, "no project name text");
  NodeAssert.ok(
    projectRow.indexOf("data-project-icon=") < projectRow.indexOf(">Reviewer<"),
    "the project icon is the first column",
  );
  assertTableRowsOneSize(projectRow);

  const globalRow = row({ agent: agent(null, null), showProject: true });
  NodeAssert.match(globalRow, /aria-label="All projects"[^>]*data-project-icon="all"/);
  NodeAssert.match(globalRow, /data-icon="all-projects"/, "the sidebar's All projects icon");

  NodeAssert.doesNotMatch(
    row({ agent: agent("project-1", "Cue"), showProject: false }),
    /data-project-icon=/,
  );
});

test("the project select lists each project once, in the sidebar's order and icons", () => {
  const group = (projectKey: string, displayName: string, text: string) =>
    ({
      ...favicon,
      projectKey,
      displayName,
      title: displayName,
      projectIcon: { kind: "monogram", text, color: "pink" },
      memberProjects: [],
      memberProjectRefs: [],
    }) as never;
  const groups = [
    group("t3code", "pingdotgg/t3code", "T3"),
    group("scratch", "Scratch", "SC"),
    group("cue", "Cue", "UC"),
  ];
  // The select's No project: the sidebar's own pick of the Scratch project.
  const scratch = primaryScratchProject({
    projects: groups as ReadonlyArray<{ projectKey: string }>,
    isScratch: (project) => project.projectKey === "scratch",
    isPrimary: () => true,
  });
  const options = projectFilterOptions({ projectGroups: groups, scratch } as never);
  NodeAssert.deepEqual(
    options.map((option) => option.label),
    ["All projects", "No project", "pingdotgg/t3code", "Cue"],
  );
  NodeAssert.equal(new Set(options.map((option) => option.value)).size, options.length);
  const iconType = (index: number) => (options[index]!.icon as { type: unknown }).type;
  NodeAssert.equal(iconType(0), AllProjectsIcon);
  NodeAssert.equal(iconType(1), NoProjectIcon);
  NodeAssert.equal(iconType(2), ProjectRowIcon);

  // The closed select shows the chosen project's icon; a stale choice falls back to All.
  const trigger = (value: string | null) =>
    renderToStaticMarkup(
      createElement(
        GTProvider,
        { locale: "en", translations: {} },
        createElement(ProjectFilterSelect, {
          projectGroups: groups,
          value,
          onChange: () => undefined,
        }),
      ),
    );
  const chosen = trigger("cue");
  NodeAssert.match(chosen, /aria-label="Filter by project"/);
  NodeAssert.match(chosen, />UC<[\s\S]*>Cue</);
  NodeAssert.match(trigger(null), /data-icon="all-projects"[\s\S]*>All projects</);
  NodeAssert.match(trigger("deleted-project"), />All projects</);
});
