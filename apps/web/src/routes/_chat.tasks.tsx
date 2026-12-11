import { createFileRoute } from "@tanstack/react-router";

import { TasksPage, type TasksSearch } from "../components/tasks/TasksPage";

const param = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.slice(0, 200) : undefined;

export const Route = createFileRoute("/_chat/tasks")({
  validateSearch: (raw: Record<string, unknown>): TasksSearch => ({
    env: param(raw.env),
    thread: param(raw.thread),
  }),
  component: TasksPage,
});
