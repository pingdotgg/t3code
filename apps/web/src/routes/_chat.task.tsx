import { createFileRoute } from "@tanstack/react-router";

import { TaskPage, type TaskSearch } from "../components/tasks/TaskPage";

const param = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.slice(0, 200) : "";

export const Route = createFileRoute("/_chat/task")({
  validateSearch: (raw: Record<string, unknown>): TaskSearch => ({
    env: param(raw.env),
    thread: param(raw.thread),
  }),
  component: TaskPage,
});
