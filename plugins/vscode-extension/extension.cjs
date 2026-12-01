const vscode = require("vscode");
const { listThreads, pair, readTranscript, threadUrl } = require("./client.cjs");

const sessionKey = "t3CodeCompanion.session";
const refreshCommand = "t3CodeCompanion.refresh";
const pairCommand = "t3CodeCompanion.pair";
const openThreadCommand = "t3CodeCompanion.openThread";
const transcriptScheme = "t3-code-transcript";

async function sessionFor(secrets) {
  const value = await secrets.get(sessionKey);
  return value ? JSON.parse(value) : null;
}

function activate(context) {
  const changes = new vscode.EventEmitter();
  const transcripts = new Map();
  const showError = (error) => vscode.window.showErrorMessage(error.message);
  const tree = vscode.window.createTreeView("t3CodeCompanion.threads", {
    treeDataProvider: {
      onDidChangeTreeData: changes.event,
      getTreeItem: (item) => item,
      async getChildren() {
        try {
          const session = await sessionFor(context.secrets);
          if (!session) {
            const item = new vscode.TreeItem("Pair a T3 Code environment");
            item.command = { command: pairCommand, title: "Pair environment" };
            return [item];
          }
          const threads = await listThreads(session);
          return threads.map((thread) => {
            const item = new vscode.TreeItem(thread.title);
            item.id = thread.id;
            item.description = [thread.project, thread.status].filter(Boolean).join(" · ");
            item.command = {
              command: openThreadCommand,
              title: "Read transcript",
              arguments: [thread],
            };
            return item;
          });
        } catch (error) {
          void showError(error);
          return [];
        }
      },
    },
  });

  context.subscriptions.push(
    changes,
    tree,
    vscode.workspace.registerTextDocumentContentProvider(transcriptScheme, {
      provideTextDocumentContent: (uri) => transcripts.get(uri.toString()) ?? "",
    }),
    vscode.workspace.onDidCloseTextDocument((document) =>
      transcripts.delete(document.uri.toString()),
    ),
    vscode.commands.registerCommand(refreshCommand, () => changes.fire(undefined)),
    vscode.commands.registerCommand(pairCommand, async () => {
      const input = await vscode.window.showInputBox({
        title: "Pair a T3 Code environment",
        prompt: "Paste a one-time pairing link from T3 Code",
        password: true,
        ignoreFocusOut: true,
      });
      if (!input) return;
      try {
        const session = await pair(input);
        await context.secrets.store(sessionKey, JSON.stringify(session));
        changes.fire(undefined);
      } catch (error) {
        void showError(error);
      }
    }),
    vscode.commands.registerCommand("t3CodeCompanion.disconnect", async () => {
      await context.secrets.delete(sessionKey);
      changes.fire(undefined);
    }),
    vscode.commands.registerCommand(openThreadCommand, async (thread) => {
      try {
        const session = await sessionFor(context.secrets);
        if (!session) return;
        const action = await vscode.window.showQuickPick(["Read transcript", "Open in T3 Code"], {
          title: thread.title,
        });
        if (action === "Open in T3 Code") {
          await vscode.env.openExternal(vscode.Uri.parse(threadUrl(session, thread)));
        } else if (action === "Read transcript") {
          const content = await readTranscript(session, thread);
          const uri = vscode.Uri.from({
            scheme: transcriptScheme,
            path: `/${thread.title}.txt`,
            query: `${thread.id}-${Date.now()}`,
          });
          transcripts.set(uri.toString(), content);
          try {
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), {
              preview: true,
            });
          } catch (error) {
            transcripts.delete(uri.toString());
            throw error;
          }
        }
      } catch (error) {
        void showError(error);
      }
    }),
  );
}

module.exports = { activate };
