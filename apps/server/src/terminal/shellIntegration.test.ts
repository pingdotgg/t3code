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
const [bashMajor = 0, bashMinor = 0] =
  bash === ""
    ? []
    : NodeChildProcess.spawnSync(bash, ["-c", "echo ${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"], {
        encoding: "utf8",
      })
        .stdout.trim()
        .split(" ")
        .map(Number);
// macOS /bin/bash starts without integration; see bashReadsEnvInPosixMode.
const bashIntegrated = bashMajor >= 4 && (PLATFORM !== "darwin" || bash !== "/bin/bash");
// From 5.3 bash hands the hook the prompt it is about to draw.
const bashRenders = bashIntegrated && (bashMajor > 5 || (bashMajor === 5 && bashMinor >= 3));
// bash before 5.3 marks its prompt by PS1's text. A later bash does too once told to.
const MARK_BY_TEXT = "PROMPT_COMMAND=__t3code_mark_prompt\n";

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

  it.live.skipIf(!bashIntegrated)(
    "bash before 5.3 marks where the last line starts in the prompt's text",
    () =>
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
          const commands = `${MARK_BY_TEXT}${assignment}\n`;
          expect
            .soft(runBash({ paths, home, login, commands }).stderr, assignment)
            .toContain(drawn);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Every prompt a review found a mark inside, and one whose command prints the break.
  const PROMPTS_THAT_RUN_COMMANDS = [
    '$(printf "sub\\nst")> ',
    'q`printf "sub\\nst"`> ',
    '$(printf "%s\\n" foo)> ',
    '$(printf ")%s\\n" foo)> ',
    "$(printf ')%s\\n' foo)> ",
    '$(printf "%s" "$(printf "sub\\nst")")> ',
    '$(case x in x) printf "%s\\n" foo;; esac)> ',
    '$(printf "(%s)" main)\\n> ',
    "$(printf main)\\n:) ",
    "$(echo main; echo x) > ",
  ];
  const promptFixture = fixture({ ".bashrc": "unset PROMPT_COMMAND\nPS1='first> '\n" });
  // Readline's piped-mode echo and redraws differ by host, so these tests read the
  // last prompt drawn between its marks instead of comparing whole streams.
  const lastPromptDrawn = (stderr: string, start: string) => {
    const rest = stderr.slice(stderr.lastIndexOf(start) + start.length);
    return stderr.includes(start) ? rest.slice(0, rest.indexOf(INPUT_START)) : null;
  };
  const drawPrompt = (input: {
    readonly paths: Parameters<typeof withShellIntegration>[0]["paths"] | null;
    readonly home: string;
    readonly commands: string;
  }) => runBash({ ...input, login: false }).stderr;

  // By its text alone, the break before such a prompt's last line may be part of a
  // command. The marks stay around the prompt and ask for the last line.
  it.live.skipIf(!bashIntegrated)(
    "bash before 5.3 draws a prompt that runs a command as it would unmarked",
    () =>
      Effect.gen(function* () {
        const { home, paths } = yield* promptFixture;
        for (const prompt of PROMPTS_THAT_RUN_COMMANDS.filter((text) => text.includes("\\n"))) {
          const commands = `PS1=${quote(prompt)}\n`;
          const drawn = lastPromptDrawn(
            drawPrompt({ paths, home, commands: `${MARK_BY_TEXT}${commands}` }),
            LAST_LINE_PROMPT_START,
          );
          expect.soft(drawn, prompt).toMatch(/(> |:\) )$/);
          expect.soft(drawn, prompt).not.toContain("\u001b]133;");
          expect.soft(drawPrompt({ paths: null, home, commands }), prompt).toContain(drawn);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(!bashRenders)(
    "bash 5.3 marks the last line of the prompt it draws, whatever printed the break",
    () =>
      Effect.gen(function* () {
        const { home, paths } = yield* promptFixture;
        for (const prompt of [...PROMPTS_THAT_RUN_COMMANDS, "rc> ", "top\\nlast> "]) {
          const commands = `PS1=${quote(prompt)}\n`;
          const marked = lastPromptDrawn(drawPrompt({ paths, home, commands }), PROMPT_START);
          expect.soft(marked?.split(PROMPT_LINE_START), prompt).toHaveLength(2);
          const drawn = marked?.replace(PROMPT_LINE_START, "") ?? "";
          expect.soft(drawn, prompt).toMatch(/(> |:\) )$/);
          expect.soft(drawn, prompt).not.toContain("\u001b]133;");
          expect.soft(drawPrompt({ paths: null, home, commands }), prompt).toContain(drawn);
          // The mark sits where the last line of that prompt starts.
          expect.soft(marked?.indexOf(PROMPT_LINE_START), prompt).toBe(drawn.lastIndexOf("\n") + 1);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // While the user types, PS1 names the text bash was handed. A command sees the
  // prompt the user set, so a tool that saves it and puts it back still works.
  it.live.skipIf(!bashRenders)("bash 5.3 gives a command the prompt the user set", () =>
    Effect.gen(function* () {
      const { home, paths } = yield* promptFixture;
      const { stdout, stderr } = runBash({
        paths,
        home,
        login: false,
        commands:
          "PS1='[$?] rc> '\n" +
          'echo "seen=$PS1"\n' +
          'OLD="$PS1"; PS1="(venv) $PS1"\n' +
          'PS1="$OLD"\n' +
          "(exit 3)\n" +
          'echo "status=$?"\n',
      });
      expect(stdout).toContain("seen=[$?] rc> \n");
      expect(stdout).toContain("status=3\n");
      expect(stderr).toContain(`${PROMPT_LINE_START}(venv) [0] rc> ${INPUT_START}`);
      expect(stderr).toContain(`${PROMPT_LINE_START}[3] rc> ${INPUT_START}`);
      expect(lastPromptDrawn(stderr, PROMPT_LINE_START)).toBe("[0] rc> ");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // The hook runs from PROMPT_COMMAND, where a failing status would end a set -e shell.
  it.live.skipIf(!bashIntegrated)("bash marks the prompt of a shell that sets -e", () =>
    Effect.gen(function* () {
      const { home, paths } = yield* fixture({ ".bashrc": "unset PROMPT_COMMAND\nset -e\n" });
      for (const hook of bashRenders ? ["", MARK_BY_TEXT] : [""]) {
        for (const [prompt, drawn] of [
          ["rc> ", `rc> ${INPUT_START}`],
          ["top\\nlast> ", `\r\n${PROMPT_LINE_START}last> ${INPUT_START}`],
          ["$(false)top\\n$(false)> ", `> ${INPUT_START}`],
        ] as const) {
          const { stdout, stderr } = runBash({
            paths,
            home,
            login: false,
            commands: `${hook}PS1=${quote(prompt)}\necho alive\n`,
          });
          expect.soft(stdout, hook + prompt).toContain("alive\n");
          expect.soft(stderr, hook + prompt).toContain(drawn);
        }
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
