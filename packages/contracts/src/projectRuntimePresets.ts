import type { ProjectRuntimeConfig } from "./projectRuntimes.ts";

export interface ProjectRuntimePreset {
  readonly id: string;
  readonly label: string;
  readonly verified: boolean;
  readonly runtime: ProjectRuntimeConfig;
}

const DOCKER_COMPOSE = ["docker", "compose", "--project-directory", "{projectRoot}"] as const;

export const PROJECT_RUNTIME_PRESETS: ReadonlyArray<ProjectRuntimePreset> = [
  {
    id: "dev",
    label: "Devcontainer (dev)",
    verified: true,
    runtime: {
      displayName: "Devcontainer (dev)",
      detect: { paths: [".devcontainer/devcontainer.json", "~/.dev/devcontainers/{name}"] },
      status: {
        args: ["dev", "status", "--json", "--workspace", "{projectRoot}"],
        runningPattern: '"state":\\s*"Running"',
      },
      start: { args: ["dev", "up", "--workspace", "{projectRoot}"], timeoutSeconds: 600 },
      stop: { args: ["dev", "down", "--workspace", "{projectRoot}"] },
      exec: {
        args: ["dev", "exec", "-i", "--workspace", "{projectRoot}", "--"],
        ttyArgs: ["dev", "exec", "-i", "-t", "--workspace", "{projectRoot}", "--"],
        cwd: "inner",
        env: "inner",
        failureExitCode: 125,
      },
      hostAddress: "host.docker.internal",
      pathMap: [],
      routes: { agents: true, terminal: true, git: "all", gitWhenStopped: "host" },
      providerBinaries: { claudeAgent: "claude", codex: "codex" },
      env: {},
      envPassthrough: [],
      panels: [
        {
          id: "usher",
          title: "Build queue",
          args: ["usherd", "status", "--format", "t3-panel"],
          runIn: "host",
          refreshSeconds: 3,
          showInThreadDetails: true,
          actions: {
            cancel: {
              label: "Cancel",
              args: ["usherd", "cancel", "{rowId}", "--note", "Cancelled from T3"],
              runIn: "host",
              confirm: "Cancel {rowLabel}?",
              destructive: true,
            },
          },
        },
      ],
    },
  },
  {
    id: "devcontainer-cli",
    label: "Dev Containers CLI",
    verified: false,
    runtime: {
      displayName: "Dev Containers CLI",
      detect: { paths: [".devcontainer/devcontainer.json", ".devcontainer.json"] },
      status: {
        args: [
          "docker",
          "ps",
          "--filter",
          "label=devcontainer.local_folder={projectRoot}",
          "--format",
          "{{.State}}",
        ],
        runningPattern: "running",
      },
      start: {
        args: ["devcontainer", "up", "--workspace-folder", "{projectRoot}"],
        timeoutSeconds: 600,
      },
      exec: {
        args: ["devcontainer", "exec", "--workspace-folder", "{projectRoot}"],
        ttyArgs: ["devcontainer", "exec", "--workspace-folder", "{projectRoot}"],
      },
      hostAddress: "host.docker.internal",
    },
  },
  {
    id: "docker-compose",
    label: "Docker Compose service",
    verified: false,
    runtime: {
      displayName: "Docker Compose service",
      status: {
        args: [...DOCKER_COMPOSE, "ps", "--format", "{{.State}}", "app"],
        runningPattern: "running",
      },
      start: { args: [...DOCKER_COMPOSE, "up", "-d", "app"] },
      stop: { args: [...DOCKER_COMPOSE, "stop", "app"] },
      exec: {
        args: [...DOCKER_COMPOSE, "exec", "-T", "app"],
        ttyArgs: [...DOCKER_COMPOSE, "exec", "app"],
      },
      hostAddress: "host.docker.internal",
    },
  },
  {
    id: "docker",
    label: "Docker container by name",
    verified: false,
    runtime: {
      displayName: "Docker container by name",
      status: {
        args: ["docker", "inspect", "-f", "{{.State.Running}}", "{name}"],
        runningPattern: "^true",
      },
      start: { args: ["docker", "start", "{name}"] },
      stop: { args: ["docker", "stop", "{name}"] },
      exec: {
        args: ["docker", "exec", "-i", "{name}"],
        ttyArgs: ["docker", "exec", "-i", "-t", "{name}"],
      },
      hostAddress: "host.docker.internal",
    },
  },
];
