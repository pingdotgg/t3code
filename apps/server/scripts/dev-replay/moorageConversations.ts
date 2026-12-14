/**
 * Example conversations about the invented products that Moorage Next's example Work Items name.
 * Each one is a model of the Replay agent; `scripts/moorage-next/example-data.ts` plays them.
 */
import type { ReplayTurn } from "../dev-replay-agent.ts";

type Frames = ReplayTurn["frames"];

const update = (body: Record<string, unknown>): Frames[number] => ({
  frame: {
    kind: "notification",
    method: "session/update",
    params: { sessionId: "", update: body },
  },
});
const text = (value: string) => ({ type: "text", text: value });
const result = (value: string) => [{ type: "content", content: text(value) }];

const say = (words: string): Frames => [
  update({ sessionUpdate: "agent_message_chunk", content: text(words) }),
];
const think = (words: string): Frames => [
  update({ sessionUpdate: "agent_thought_chunk", content: text(words) }),
];
const plan = (steps: ReadonlyArray<string>, done: number): Frames => [
  update({
    sessionUpdate: "plan",
    entries: steps.map((content, index) => ({
      content,
      priority: "medium",
      status: index < done ? "completed" : index === done ? "in_progress" : "pending",
    })),
  }),
];

let toolCalls = 0;
const tool = (
  call: { readonly kind: string; readonly title: string; readonly rawInput: unknown },
  content: unknown,
  status: "completed" | "failed" = "completed",
): Frames => {
  const toolCallId = `example-${++toolCalls}`;
  return [
    update({ sessionUpdate: "tool_call", toolCallId, status: "pending", ...call }),
    update({ sessionUpdate: "tool_call_update", toolCallId, status, content }),
  ];
};
const read = (path: string, body: string) =>
  tool(
    { kind: "read", title: `Read ${path}`, rawInput: { path: `<workspace>/${path}` } },
    result(body),
  );
const edit = (path: string, oldText: string, newText: string) =>
  tool({ kind: "edit", title: `Edit ${path}`, rawInput: { path: `<workspace>/${path}` } }, [
    { type: "diff", path: `<workspace>/${path}`, oldText, newText },
  ]);
const run = (command: string, output: string, status: "completed" | "failed" = "completed") =>
  tool({ kind: "execute", title: command, rawInput: { command } }, result(output), status);

/** Uses one of T3 Code's own tools for real. */
const use = (name: string, input: Readonly<Record<string, unknown>>): Frames => {
  const toolCallId = `example-${++toolCalls}`;
  return [
    update({
      sessionUpdate: "tool_call",
      toolCallId,
      status: "in_progress",
      kind: "other",
      title: name,
      rawInput: input,
      _meta: { serverId: "t3-code", toolName: name },
    }),
    {
      ...update({ sessionUpdate: "tool_call_update", toolCallId }),
      call: { tool: name, arguments: input },
    },
  ];
};

/** Waits for the person to allow one command. */
const permit = (command: string, output: string): Frames => {
  const toolCallId = `example-${++toolCalls}`;
  const call = { toolCallId, kind: "execute", title: command, rawInput: { command } };
  return [
    update({ sessionUpdate: "tool_call", status: "pending", ...call }),
    {
      frame: {
        kind: "request",
        method: "session/request_permission",
        params: {
          sessionId: "",
          toolCall: { ...call, status: "pending", content: result(command) },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow-always", name: "Allow for session", kind: "allow_always" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      },
    },
    update({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      content: result(output),
    }),
  ];
};

/** Asks the person to choose one answer. */
const ask = (title: string, question: string, answers: ReadonlyArray<string>): Frames => [
  {
    frame: {
      kind: "request",
      method: "elicitation/create",
      params: {
        sessionId: "",
        mode: "form",
        message: question,
        requestedSchema: {
          type: "object",
          title,
          properties: { answer: { type: "string", title, description: question, enum: answers } },
          required: ["answer"],
        },
      },
    },
  },
];

const turn = (...parts: ReadonlyArray<Frames>): ReplayTurn => ({
  frames: parts.flat(),
  stopReason: "end_turn",
});
/** Stays at work until somebody stops it. */
const working = (...parts: ReadonlyArray<Frames>): ReplayTurn => ({
  ...turn(...parts),
  end: "hold",
});
const failing = (message: string, ...parts: ReadonlyArray<Frames>): ReplayTurn => ({
  ...turn(...parts),
  end: { error: message },
});

const SHARE_STEPS = [
  "Give a link an end date",
  "Show one page for every link that doesn't work",
  "Let the owner switch a link off",
  "Check it on a phone",
];

const OLD_LINK = `export function makeLink(trip: string) {
  return { trip, code: randomCode() };
}
`;
const NEW_LINK = `const WEEK = 7 * 24 * 60 * 60 * 1000;

export function makeLink(trip: string, now = Date.now()) {
  return { trip, code: randomCode(), endsAt: now + WEEK };
}

export const works = (link: { endsAt: number }, now = Date.now()) => now < link.endsAt;
`;

export const MOORAGE_CONVERSATIONS = [
  {
    id: "wayfarer-share-links",
    name: "Example: long, then working",
    turns: [
      turn(
        think("The links have no end date yet. I look at how they are made first."),
        plan(SHARE_STEPS, 0),
        read("src/share/link.ts", OLD_LINK),
        edit("src/share/link.ts", OLD_LINK, NEW_LINK),
        run(
          "npm test -- share",
          "✓ a new link works\n✓ a link made eight days ago doesn't open\n\n2 passed",
        ),
        plan(SHARE_STEPS, 1),
        say(
          "A shared link now stops after a week. That is 168 hours from when it was made, so it is the same moment for friends in every time zone.\n\nNext is the page a friend sees when the link has ended.",
        ),
      ),
      turn(
        edit(
          "src/share/EndedPage.tsx",
          "",
          'export const EndedPage = () => (\n  <main>\n    <h1>This link has ended</h1>\n    <a href="/">Plan your own trip</a>\n  </main>\n);\n',
        ),
        plan(SHARE_STEPS, 2),
        say(
          "Ended, switched-off and invented links all show the same page. A page of its own would tell a stranger that a guessed link exists.\n\n![The page of an ended link](docs/pictures/ended-link.png)\n\n| Link | What a friend sees |\n| --- | --- |\n| Works | The trip |\n| Ended | This link has ended |\n| Switched off | This link has ended |\n| Never existed | This link has ended |",
        ),
      ),
      working(
        plan(SHARE_STEPS, 2),
        read("src/share/ShareDialog.tsx", "export function ShareDialog() {\n  return null;\n}\n"),
        say(
          "I add a switch to the share window now, so you can turn a link off before the week is over.",
        ),
        [
          update({
            sessionUpdate: "tool_call",
            toolCallId: "example-dev-server",
            kind: "execute",
            title: "npm run dev",
            status: "in_progress",
            rawInput: { command: "npm run dev" },
          }),
        ],
      ),
    ],
  },
  {
    id: "wayfarer-question",
    name: "Example: asks you something",
    turns: [
      turn(
        think("How long a link lives is a choice for the person, not for me."),
        read("docs/sharing.md", "# Sharing\n\nA trip can be shared with a link. It never ends.\n"),
        say(
          "A trip can be shared with a link, and the friend needs no account. One thing is yours to decide.",
        ),
        ask("How long should a link work?", "Friends can open the trip until then.", [
          "One week (recommended)",
          "One month",
          "Until I switch it off",
        ]),
        say("Thank you. I write that into the Story and start with the link itself."),
      ),
    ],
  },
  {
    id: "wayfarer-permission",
    name: "Example: waits for permission",
    turns: [
      turn(
        run("npm run photos:count", "Photos: 1204\nStored twice: 87 (214 MB)"),
        say(
          "87 photos are stored twice. Every trip keeps its own copy, so I can remove the second one. I made a list of them first.",
        ),
        permit("npm run photos:remove-copies", "Removed 87 copies, 214 MB free"),
        say("Done. Every trip still shows all of its photos, and 214 MB are free again."),
      ),
    ],
  },
  {
    id: "wayfarer-review",
    name: "Example: a review",
    turns: [
      turn(
        read("src/share/link.ts", NEW_LINK),
        run("npm test", "18 passed"),
        say(
          "I read the change to the share links. Two things to fix, and one question.\n\n1. **A link can be guessed.** The code has only six letters. Use at least twelve.\n2. **The end is not checked on the server.** Somebody can still load the trip's data after the link has ended.\n\nThe question: should the owner get a message when a link ends?\n\n```ts\nif (!works(link)) return notFound();\n```",
        ),
      ),
    ],
  },
  {
    id: "wayfarer-pictures",
    name: "Example: pictures and a file",
    turns: [
      turn(
        run("npm run pictures -- tablet", "Wrote 2 pictures"),
        say(
          "The trip page now puts the days on the left and the map on the right.\n\n![The trip page on a tablet](docs/pictures/trip-on-tablet.webp)\n\nOn a phone the map stays small above the days.\n\n![The Share button on a phone](docs/pictures/share-button.png)",
        ),
      ),
      turn(
        say(
          "The map jumped back because it was drawn again after every photo. It keeps its place now.\n\n![The map keeps its place](docs/pictures/map.webp)",
        ),
      ),
    ],
  },
  {
    id: "wayfarer-page",
    name: "Example: draws a page",
    turns: [
      turn(
        run("npm run photos:path", "phone 4.1 MB\nserver 4.1 MB + 2.4 MB\nfriends 0.3 MB"),
        use("html_render", {
          path: "<workspace>/docs/photo-path.html",
          title: "Where the photos go",
          height: 420,
        }),
        say(
          "A photo is stored twice on the server: once as it was taken, and once for every trip that shows it. The second one is not needed.",
        ),
      ),
    ],
  },
  {
    id: "wayfarer-helper",
    name: "Example: a helper does a part",
    turns: [
      turn(
        say("I let a helper read the change to the links while I look at the page itself."),
        use("delegate_task", {
          task: "Read the change to the share links and say what is wrong with it.",
          title: "Read the share links",
          role: "review",
          target: { providerInstanceId: "devReplay", model: "wayfarer-review" },
          mode: "wait",
          timeoutMs: 45_000,
        }),
        say(
          "The helper found two things in the links: the code is too short, and the end is not checked on the server. The page itself is fine.\n\nI would fix the check on the server first.",
        ),
      ),
    ],
  },
  {
    id: "wayfarer-failed-command",
    name: "Example: a command fails first",
    turns: [
      turn(
        run(
          "npm run count-trips",
          "Error: the table shared_trips does not exist\n    at query (db.ts:14)",
          "failed",
        ),
        think("The table has another name in the new database."),
        edit("src/count.ts", 'from("shared_trips")', 'from("trip_links")'),
        run("npm run count-trips", "week,shared,opened\n43,31,140\n44,29,122\n45,40,188"),
        say(
          "The table has another name now, so the first try failed. Here are the last three weeks:\n\n| Week | Shared | Opened |\n| ---: | ---: | ---: |\n| 43 | 31 | 140 |\n| 44 | 29 | 122 |\n| 45 | 40 | 188 |\n\nThe whole list is in [shared-trips.csv](data/shared-trips.csv).",
        ),
      ),
    ],
  },
  {
    id: "wayfarer-short",
    name: "Example: a short answer",
    turns: [
      turn(
        say(
          "Done. The map fills the page, and the days open over it. Try it with a long trip first.",
        ),
      ),
      turn(say("Yes, that works too. I kept the small map for phones.")),
    ],
  },
  {
    id: "wayfarer-failed",
    name: "Example: stops with an error",
    turns: [
      failing(
        "The sound service did not answer",
        say("I make three short sounds, so you can choose one."),
        run("npm run sounds", "Asking the sound service…"),
      ),
    ],
  },
] as const satisfies ReadonlyArray<{
  readonly id: string;
  readonly name: string;
  readonly turns: ReadonlyArray<ReplayTurn>;
}>;
