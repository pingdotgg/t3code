// @effect-diagnostics-next-line nodeBuiltinImport:off -- Shells need piped stdin and a tty-less stderr, which spawnSync gives directly.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { withShellIntegration, writeShellIntegration } from "./shellIntegration.ts";

const PROMPT_START = "\u001b]133;A;redraw=1\u0007";
const LAST_LINE_PROMPT_START = "\u001b]133;A;redraw=last\u0007";
const PROMPT_LINE_START = "\u001b]133;P;k=i\u0007";
const INPUT_START = "\u001b]133;I\u0007";
const PATH = process.env.PATH;
const PLATFORM = HostProcess.Platform.defaultValue();

const installed = (shell: string) =>
  PLATFORM !== "win32" && NodeChildProcess.spawnSync(shell, ["-c", "true"]).status === 0;

// The bash on PATH, by its full path, as T3 Code would start it from $SHELL.
const bash = installed("bash")
  ? NodeChildProcess.spawnSync("bash", ["-c", 'command -v "$0"', "bash"], {
      encoding: "utf8",
    }).stdout.trim()
  : "";
const bashMajor =
  bash === ""
    ? 0
    : Number(
        NodeChildProcess.spawnSync(bash, ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" })
          .stdout,
      );
// macOS /bin/bash starts without integration; see bashReadsEnvInPosixMode.
const bashIntegrated = bashMajor >= 4 && (PLATFORM !== "darwin" || bash !== "/bin/bash");

// An interactive shell reading piped commands still prints each prompt to stderr.
const runInteractive = (input: {
  readonly shell: string;
  readonly launch: { readonly args: ReadonlyArray<string>; readonly env: NodeJS.ProcessEnv };
  readonly commands: string;
}) =>
  NodeChildProcess.spawnSync(input.shell, [...input.launch.args, "-i"], {
    env: input.launch.env,
    input: input.commands,
    encoding: "utf8",
  });

const fixture = Effect.fn("shellIntegration.test.fixture")(function* (
  files: Record<string, string>,
  integrationDir = "shell-integration",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shell-integration-" });
  const home = path.join(root, "home");
  for (const [name, contents] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(home, name)), { recursive: true });
    yield* fs.writeFileString(path.join(home, name), contents);
  }
  const paths = yield* writeShellIntegration(path.join(root, integrationDir));
  return { home, paths, path };
});

describe("terminal shell integration", () => {
  it.live.skipIf(!installed("zsh"))(
    "zsh reads the user's startup files from their ZDOTDIR and marks the prompt a theme sets",
    () =>
      Effect.gen(function* () {
        const { home, paths, path } = yield* fixture({
          "zdot/.zshenv": "FROM_ZSHENV=1\n",
          "zdot/.zshrc": "FROM_ZSHRC=1\ntheme() { PS1='themed > '; }\nprecmd_functions+=(theme)\n",
        });
        const zdotdir = path.join(home, "zdot");
        const result = runInteractive({
          shell: "zsh",
          launch: withShellIntegration({
            shell: "zsh",
            shellName: "zsh",
            platform: PLATFORM,
            args: ["-o", "nopromptsp"],
            env: { PATH, HOME: home, ZDOTDIR: zdotdir },
            paths,
          }),
          commands: 'print -r -- "FROM=$FROM_ZSHENV $FROM_ZSHRC $ZDOTDIR"\n',
        });
        // The host's own startup files can print too; look for this test's line.
        expect(result.stdout).toContain(`FROM=1 1 ${zdotdir}\n`);
        expect(result.stderr).toContain(`${PROMPT_START}themed > ${INPUT_START}`);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Host startup files load first and may set a prompt command of their own, so the
  // user's files clear it, as a user's own prompt setup would.
  const bashFixture = fixture({
    ".bash_profile": "unset PROMPT_COMMAND\nFROM=profile\n",
    ".bashrc": "unset PROMPT_COMMAND\nFROM=bashrc\n",
    ".bash_logout": "echo FROM=logout\n",
  });
  const runBash = (input: {
    readonly paths: Parameters<typeof withShellIntegration>[0]["paths"] | null;
    readonly home: string;
    readonly login: boolean;
    readonly commands: string;
  }) => {
    const args = input.login ? ["-l"] : [];
    const env = { PATH, HOME: input.home };
    return runInteractive({
      shell: bash,
      launch:
        input.paths === null
          ? { args, env }
          : withShellIntegration({
              shell: bash,
              shellName: "bash",
              platform: PLATFORM,
              args,
              env,
              paths: input.paths,
            }),
      commands: input.commands,
    });
  };
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const startupLines = (stdout: string) =>
    stdout.split("\n").filter((line) => /^(FROM|LOGIN|POSIX)=/.test(line));

  it.live.skipIf(!bashIntegrated)(
    "bash keeps its login mode and reads the files it would have read",
    () =>
      Effect.gen(function* () {
        const { home, paths } = yield* bashFixture;
        const commands =
          'echo "FROM=$FROM"\n' +
          "shopt -q login_shell && echo LOGIN=on || echo LOGIN=off\n" +
          "shopt -qo posix && echo POSIX=on || echo POSIX=off\n";
        // The host's /etc/profile may change HOME, so bash started without the
        // integration says which files this host's bash reads.
        for (const login of [true, false]) {
          const plain = startupLines(runBash({ paths: null, home, login, commands }).stdout);
          expect(plain).toContain(login ? "LOGIN=on" : "LOGIN=off");
          expect(startupLines(runBash({ paths, home, login, commands }).stdout)).toEqual(plain);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // bash expands ENV, and a T3 home may have a $ in its path.
  it.live.skipIf(!bashIntegrated)(
    "bash finds the integration in a folder with a $ in its name",
    () =>
      Effect.gen(function* () {
        const { home, paths } = yield* fixture(
          { ".bashrc": "unset PROMPT_COMMAND\nFROM=bashrc\n" },
          "t3-$unset",
        );
        const commands = 'echo "FROM=$FROM"\nshopt -qo posix && echo POSIX=on || echo POSIX=off\n';
        expect(startupLines(runBash({ paths, home, login: false, commands }).stdout)).toEqual([
          "FROM=bashrc",
          "POSIX=off",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(!bashIntegrated)("bash marks where the prompt's last line starts", () =>
    Effect.gen(function* () {
      const { home, paths } = yield* bashFixture;
      for (const [login, assignment, drawn] of [
        [false, "PS1='rc> '", `${PROMPT_START}rc> ${INPUT_START}`],
        [
          true,
          "PS1='top\\nlast> '",
          `${PROMPT_START}top\r\n${PROMPT_LINE_START}last> ${INPUT_START}`,
        ],
        // A prompt tool such as Starship sets a prompt with real newlines.
        [
          false,
          "PS1=$'top\\nlast> '",
          `${PROMPT_START}top\n${PROMPT_LINE_START}last> ${INPUT_START}`,
        ],
      ] as const) {
        const { stderr } = runBash({ paths, home, login, commands: `${assignment}\n` });
        expect.soft(stderr, assignment).toContain(drawn);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Every prompt a review found a mark inside. The break before the last line may be
  // part of a command, so the marks stay around the prompt and ask for the last line.
  it.live.skipIf(!bashIntegrated)(
    "bash draws a prompt that runs a command before its last line as it would unmarked",
    () =>
      Effect.gen(function* () {
        const { home, paths } = yield* fixture({
          ".bashrc": "unset PROMPT_COMMAND\nPS1='first> '\n",
        });
        for (const prompt of [
          '$(printf "sub\\nst")> ',
          'q`printf "sub\\nst"`> ',
          '$(printf "%s\\n" foo)> ',
          '$(printf ")%s\\n" foo)> ',
          "$(printf ')%s\\n' foo)> ",
          '$(printf "%s" "$(printf "sub\\nst")")> ',
          '$(case x in x) printf "%s\\n" foo;; esac)> ',
          '$(printf "(%s)" main)\\n> ',
          "$(printf main)\\n:) ",
        ]) {
          // What bash writes after its first prompt: the new prompt, then "exit".
          const afterFirstPrompt = (bashPaths: typeof paths | null) => {
            const { stderr } = runBash({
              paths: bashPaths,
              home,
              login: false,
              commands: `PS1=${quote(prompt)}\n`,
            });
            return stderr.slice(stderr.lastIndexOf("first> ") + "first> ".length);
          };
          // Readline's piped-mode echo and redraws differ by host, so compare the prompt
          // drawn between the marks with the unmarked output instead of whole streams.
          const marked = afterFirstPrompt(paths);
          const start = marked.lastIndexOf(LAST_LINE_PROMPT_START);
          expect.soft(start, prompt).toBeGreaterThanOrEqual(0);
          const rest = marked.slice(start + LAST_LINE_PROMPT_START.length);
          const drawn = rest.slice(0, rest.indexOf(INPUT_START));
          expect.soft(drawn, prompt).toMatch(/(> |:\) )$/);
          expect.soft(drawn, prompt).not.toContain("\u001b]133;");
          expect.soft(afterFirstPrompt(null), prompt).toContain(drawn);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // The hook runs from PROMPT_COMMAND, where a failing status would end a set -e shell.
  it.live.skipIf(!bashIntegrated)("bash marks the prompt of a shell that sets -e", () =>
    Effect.gen(function* () {
      const { home, paths } = yield* fixture({ ".bashrc": "unset PROMPT_COMMAND\nset -e\n" });
      for (const [prompt, drawn] of [
        ["rc> ", `${PROMPT_START}rc> ${INPUT_START}`],
        ["top\\nlast> ", `\r\n${PROMPT_LINE_START}last> ${INPUT_START}`],
        ["$(printf main)\\n> ", `${LAST_LINE_PROMPT_START}main\r\n> ${INPUT_START}`],
      ] as const) {
        const { stdout, stderr } = runBash({
          paths,
          home,
          login: false,
          commands: `PS1=${quote(prompt)}\necho alive\n`,
        });
        expect.soft(stdout, prompt).toContain("alive\n");
        expect.soft(stderr, prompt).toContain(drawn);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("macOS starts /bin/bash and a bare bash as before", () => {
    const paths = { zdotdir: "/t3/zsh", bashRcfile: "/t3/bash/t3code.bash" };
    const env = { HOME: "/home/user" };
    for (const shell of ["/bin/bash", "bash"]) {
      expect(
        withShellIntegration({
          shell,
          shellName: "bash",
          platform: "darwin",
          args: ["-l"],
          env,
          paths,
        }),
      ).toEqual({ args: ["-l"], env });
    }
    expect(
      withShellIntegration({
        shell: "/opt/homebrew/bin/bash",
        shellName: "bash",
        platform: "darwin",
        args: ["-l"],
        env,
        paths,
      }),
    ).toEqual({
      args: ["--posix", "-l"],
      env: {
        HOME: "/home/user",
        ENV: "$T3CODE_BASH_RCFILE",
        T3CODE_BASH_RCFILE: "/t3/bash/t3code.bash",
        T3CODE_BASH_INJECT: "1",
        HISTFILE: "/home/user/.bash_history",
        T3CODE_BASH_UNEXPORT_HISTFILE: "1",
      },
    });
  });
});
