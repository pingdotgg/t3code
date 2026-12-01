import {
  LabServantActionResult,
  LabServantClient,
  LabServantCloneProfile,
  LabServantEnabledSnapshot,
  LabServantEnvironment,
  LabServantError,
  LabServantGitOp,
  LabServantHealthSummary,
  LabServantHostApp,
  LabServantJobDetail,
  LabServantJobSummary,
  LabServantLogEntry,
  LabServantLogFile,
  LabServantBranch,
  LabServantRoutine,
  LabServantSnapshot,
  LabServantTask,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";

/** The `labservant` MCP server's tools. Each maps an `ls-manager` command; handlers are in ./handlers.ts. */

const environment = Schema.String.annotate({
  description: "A city (`ghent`), the full name (`labservant.ghent`) or the environment id.",
});
const target = Schema.String.annotate({
  description: "An environment (city, full name or id), or `source` for the source checkout.",
});
const confirm = Schema.String.annotate({
  description: "The environment's full name, `labservant.<city>`, typed exactly.",
});
const jobResult = Schema.Struct({ job: LabServantJobSummary });

const INSPECT_FIRST =
  "Inspect first: check the branch, uncommitted changes, client and pending migrations before acting.";
const ASYNC =
  "Jobs run in the background: follow with `job_wait`. Only status `done` is success; read a failed job's steps with `job` and `output: true` before retrying.";
const ONE_DATABASE =
  "Each environment has exactly one application database and one test database. Don't create backup copies, snapshots or extra schemas on the shared database server; for a fallback, export only the tables you need with mysqldump to a file outside the repository and delete it when done.";
const DESTRUCTIVE =
  "Destroys data. Use only when the user authorized replacing or deleting it. Pass `confirm` with the full environment name; the user is asked to approve every call.";

const tool = <const Name extends string, P extends Schema.Struct.Fields, S extends Schema.Top>(
  name: Name,
  options: {
    readonly title: string;
    readonly description: string;
    readonly parameters: P;
    readonly success: S;
    readonly readonly?: boolean;
    readonly destructive?: boolean;
  },
) =>
  Tool.make(name, {
    description: options.description,
    // An empty Schema.Struct advertises no `type: "object"`, and MCP clients then reject the server.
    parameters: (Object.keys(options.parameters).length === 0
      ? Tool.EmptyParams
      : Schema.Struct(options.parameters)) as Schema.Struct<P>,
    success: options.success,
    failure: LabServantError,
    failureMode: "return" as const,
    dependencies: [McpInvocationContext.McpInvocationContext],
  })
    .annotate(Tool.Title, options.title)
    .annotate(Tool.Readonly, options.readonly === true)
    .annotate(Tool.Destructive, options.destructive === true);

const LabServantStatusTool = tool("status", {
  title: "LabServant status",
  description: `Whether LabServant is on and set up, the source checkout, every environment and recent jobs. ${INSPECT_FIRST} Leave other checkouts and the original client databases untouched.`,
  parameters: {},
  success: LabServantSnapshot,
  readonly: true,
});

const LabServantEnvironmentsTool = tool("environments", {
  title: "List environments",
  description: "Every LabServant environment with its branch, client, status and health.",
  parameters: {},
  success: Schema.Struct({ environments: LabServantEnabledSnapshot.fields.environments }),
  readonly: true,
});

const LabServantEnvironmentShowTool = tool("environment_show", {
  title: "Show an environment",
  description: `One environment in detail: path, databases, Git state, health and its running job. ${INSPECT_FIRST}`,
  parameters: { environment },
  success: Schema.Struct({ environment: LabServantEnvironment }),
  readonly: true,
});

const LabServantEnvironmentHealthTool = tool("environment_health", {
  title: "Check environment health",
  description:
    "Checks an environment now: pending and unknown migrations, recent errors, .env drift, Vite, database sizes and problems.",
  parameters: { environment: target },
  success: Schema.Struct({ health: LabServantHealthSummary }),
  readonly: true,
});

const LabServantClientsTool = tool("clients", {
  title: "List clients",
  description: "Client databases an environment can copy, with sizes, and the free disk space.",
  parameters: {},
  success: Schema.Struct({
    clients: Schema.Array(LabServantClient),
    freeBytes: Schema.NullOr(Schema.Number),
  }),
  readonly: true,
});

const LabServantBranchesTool = tool("branches", {
  title: "List branches",
  description: "Remote branches, newest first (at most 50). `refresh` fetches from GitHub first.",
  parameters: {
    search: Schema.optional(Schema.String),
    refresh: Schema.optional(Schema.Boolean),
  },
  success: Schema.Struct({ branches: Schema.Array(LabServantBranch) }),
  readonly: true,
});

const LabServantJobsTool = tool("jobs", {
  title: "List jobs",
  description: "Recent and running jobs, optionally for one environment.",
  parameters: {
    environment: Schema.optional(target),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  },
  success: Schema.Struct({ jobs: Schema.Array(LabServantJobSummary) }),
  readonly: true,
});

const LabServantJobTool = tool("job", {
  title: "Show a job",
  description:
    "One job's steps. `output: true` adds each step's last 64 KB of output; read it to see why a job failed.",
  parameters: {
    jobId: Schema.String.annotate({ description: "The id, or its first six or more characters." }),
    output: Schema.optional(Schema.Boolean),
  },
  success: Schema.Struct({ job: LabServantJobDetail }),
  readonly: true,
});

const LabServantJobWaitTool = tool("job_wait", {
  title: "Wait for a job",
  description: `Waits up to \`timeoutSeconds\` (at most 600) for a job to end and returns it. Call again if it is still running. ${ASYNC}`,
  parameters: {
    jobId: Schema.String,
    timeoutSeconds: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
    ),
  },
  success: jobResult,
  readonly: true,
});

const LabServantLogsTool = tool("logs", {
  title: "Read logs",
  description:
    "Laravel and legacy log entries of an environment, newest last. `errors: true` keeps errors only; `file` picks a log under storage/logs or application/logs.",
  parameters: {
    environment: target,
    file: Schema.optional(Schema.String),
    errors: Schema.optional(Schema.Boolean),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  },
  success: Schema.Struct({
    file: Schema.NullOr(Schema.String).annotate({
      description: "The log these entries come from; null when the checkout has none.",
    }),
    files: Schema.Array(LabServantLogFile),
    entries: Schema.Array(LabServantLogEntry),
  }),
  readonly: true,
});

const LabServantTasksTool = tool("tasks", {
  title: "List tasks",
  description: "Common commands `task_run` can start, such as affected tests, Pint and PHPStan.",
  parameters: {},
  success: Schema.Struct({ tasks: Schema.Array(LabServantTask) }),
  readonly: true,
});

const LabServantEnvironmentCreateTool = tool("environment_create", {
  title: "Create an environment",
  description: `Creates \`labservant.<city>\` with its own checkout, site, application database and test database, copied from a client. A branch that doesn't exist on GitHub is created from master. ${ONE_DATABASE} ${ASYNC}`,
  parameters: {
    name: Schema.String.annotate({ description: "A city name such as `haarlem`." }),
    client: Schema.String,
    branch: Schema.optional(Schema.String),
    profile: Schema.optional(LabServantCloneProfile),
    start: Schema.optional(
      Schema.Boolean.annotate({ description: "Start the dev stack when setup finishes." }),
    ),
  },
  success: jobResult,
});

const LabServantSourceUpdateTool = tool("source_update", {
  title: "Update the source checkout",
  description: `Fast-forwards the source checkout's master and migrates its local database. Check the source's configured database with \`status\` first. ${ASYNC}`,
  parameters: {},
  success: jobResult,
});

const LabServantTestTool = tool("test", {
  title: "Run tests",
  description: `Runs tests on the environment's own test database. Give a \`filter\` or a \`path\` (\`tests/…Test.php\`). A named file must exist in that environment's checkout: switch the environment to the branch that has the test (commit and push it first), or check the path. Read the summary's Tests line. ${ASYNC}`,
  parameters: {
    environment: target,
    filter: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
  },
  success: jobResult,
});

const LabServantTestCommitTool = tool("test_commit", {
  title: "Test a commit",
  description: `Tests a commit made in a worktree of the environment's clone (no push needed) while the environment stays on master; refuses unless the checkout is clean on master, so return it with \`git\` op \`master\` first. Never migrates the application database; rebuilds the test database only when the commit's migrations differ; always returns to master. The summary's last line is \`PASS <sha> …\` or \`FAIL <sha> …\`; anything else means the commit could not be tested. Name test files where you can: without files or a filter it runs the full default set. ${ASYNC}`,
  parameters: {
    environment,
    commit: Schema.String,
    files: Schema.optional(Schema.Array(Schema.String)),
    filter: Schema.optional(Schema.String),
  },
  success: jobResult,
});

const LabServantTaskRunTool = tool("task_run", {
  title: "Run a task",
  description: `Starts one of the commands \`tasks\` lists, such as test-tia, tests-changed, pint or stan. ${ASYNC}`,
  parameters: { environment: target, taskId: Schema.String },
  success: jobResult,
});

const LabServantArtisanTool = tool("artisan", {
  title: "Run artisan",
  description: `Runs \`php artisan <args>\` with the exact command name. Data-discarding commands (migrate:fresh, db:wipe, db:seed, …) need \`confirm\` and the user's approval. ${ASYNC}`,
  parameters: {
    environment: target,
    args: Schema.String.annotate({
      description: "Arguments after `php artisan`, split without a shell.",
    }),
    confirm: Schema.optional(confirm),
  },
  success: jobResult,
});

const LabServantComposerTool = tool("composer", {
  title: "Run a composer script",
  description: `Runs one of the project's composer scripts. Scripts that rebuild or wipe a database need \`confirm\` and the user's approval. ${ASYNC}`,
  parameters: {
    environment: target,
    script: Schema.String,
    confirm: Schema.optional(confirm),
  },
  success: jobResult,
});

const LabServantGitTool = tool("git", {
  title: "Git in an environment",
  description: `fetch, pull, merge-master, switch (\`branch\`, \`create\`), checkout (\`ref\`: a branch's latest commit or a SHA, detached, for a browser check) and master (back to master). All refuse uncommitted changes, refresh dependencies and run new migrations on both databases unless \`migrate: false\`. Back to master keeps a branch's migrations in the application database and rebuilds the test database when migrations differ. ${ASYNC}`,
  parameters: {
    environment,
    op: LabServantGitOp,
    branch: Schema.optional(Schema.String),
    ref: Schema.optional(Schema.String),
    create: Schema.optional(Schema.Boolean),
    migrate: Schema.optional(Schema.Boolean),
  },
  success: jobResult,
});

const LabServantEnvironmentMaintainTool = tool("environment_maintain", {
  title: "Maintain an environment",
  description: `migrate (also the test database; if the summary says the test database was NOT migrated, reset it with \`test_database_reset\` before trusting tests), clear-config, dump-autoload, resume (finish an interrupted setup) and stable-database (rename an older suffixed database to the fixed name). ${ASYNC}`,
  parameters: {
    environment: target,
    action: Schema.Literals([...LabServantRoutine.literals, "resume", "stable-database"]),
  },
  success: jobResult,
});

const LabServantDevStackTool = tool("dev_stack", {
  title: "Dev stack",
  description: "Starts, stops or restarts `php artisan dev` for an environment.",
  parameters: { environment, op: Schema.Literals(["start", "stop", "restart"]) },
  success: LabServantActionResult,
});

const LabServantLoginLinkTool = tool("login_link", {
  title: "Login link",
  description:
    "A signed login URL for the environment's admin user. Anonymized data uses the password `string`.",
  parameters: { environment },
  success: Schema.Struct({ url: Schema.String }),
});

export const LabServantOpenDestination = Schema.Literals([
  ...LabServantHostApp.literals,
  "site",
  "login",
]);

const LabServantOpenOnHostTool = tool("open_on_host", {
  title: "Open on the host",
  description:
    "Opens on the server's Mac. Use finder for the checkout, tableplus for its database, site for the linked site or login for a signed login page. The site and login page open in the preferred browser and require an environment.",
  parameters: { environment: target, app: LabServantOpenDestination },
  success: LabServantActionResult,
});

const LabServantJobStopTool = tool("job_stop", {
  title: "Stop a job",
  description: "Stops a test or tool job at once, or a setup job after its current step.",
  parameters: { jobId: Schema.String },
  success: jobResult,
});

const LabServantEnvironmentRemoveTool = tool("environment_remove", {
  title: "Remove an environment",
  description: `Removes the checkout, its site and its databases. ${DESTRUCTIVE} The T3 project stays; tell the user it can be archived.`,
  parameters: { environment, confirm },
  success: jobResult,
  destructive: true,
});

const LabServantTestDatabaseResetTool = tool("test_database_reset", {
  title: "Reset the test database",
  description: `Rebuilds the environment's test database from scratch for its current schema. ${DESTRUCTIVE}`,
  parameters: { environment, confirm },
  success: jobResult,
  destructive: true,
});

const LabServantClientSwitchTool = tool("client_switch", {
  title: "Switch client",
  description: `Replaces the environment's application database with a copy of another client's. ${DESTRUCTIVE}`,
  parameters: {
    environment,
    client: Schema.String,
    profile: Schema.optional(LabServantCloneProfile),
    confirm,
  },
  success: jobResult,
  destructive: true,
});

const LabServantImportTool = tool("import", {
  title: "Import LS Manager state",
  description:
    "Adopts LS Manager's environments and finished jobs. `dryRun` lists what would be imported and any path mismatches. Refuses while LS Manager runs or once LabServant has state.",
  parameters: {
    stateFile: Schema.optional(
      Schema.String.annotate({
        description:
          "LS Manager's state.json. Defaults to the newest version 4 file LabServant finds.",
      }),
    ),
    dryRun: Schema.optional(Schema.Boolean),
  },
  success: LabServantActionResult,
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const LabServantToolkit = Toolkit.make(
  LabServantStatusTool,
  LabServantEnvironmentsTool,
  LabServantEnvironmentShowTool,
  LabServantEnvironmentHealthTool,
  LabServantClientsTool,
  LabServantBranchesTool,
  LabServantJobsTool,
  LabServantJobTool,
  LabServantJobWaitTool,
  LabServantLogsTool,
  LabServantTasksTool,
  LabServantEnvironmentCreateTool,
  LabServantSourceUpdateTool,
  LabServantTestTool,
  LabServantTestCommitTool,
  LabServantTaskRunTool,
  LabServantArtisanTool,
  LabServantComposerTool,
  LabServantGitTool,
  LabServantEnvironmentMaintainTool,
  LabServantDevStackTool,
  LabServantLoginLinkTool,
  LabServantOpenOnHostTool,
  LabServantJobStopTool,
  LabServantEnvironmentRemoveTool,
  LabServantTestDatabaseResetTool,
  LabServantClientSwitchTool,
  LabServantImportTool,
);
