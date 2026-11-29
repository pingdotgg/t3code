const actions = new EventTarget();

class ProjectActionEvent extends Event {
  constructor(
    readonly threadKey: string,
    readonly actionId: string,
    readonly kind: "prompt" | "command",
  ) {
    super("project-action");
  }
}

export function requestProjectAction(
  threadKey: string,
  actionId: string,
  kind: "prompt" | "command",
): void {
  actions.dispatchEvent(new ProjectActionEvent(threadKey, actionId, kind));
}

export function subscribeProjectActions(
  threadKey: string,
  run: (actionId: string, kind: "prompt" | "command") => void,
): () => void {
  const onAction = (event: Event) => {
    if (event instanceof ProjectActionEvent && event.threadKey === threadKey) {
      run(event.actionId, event.kind);
    }
  };
  actions.addEventListener("project-action", onAction);
  return () => actions.removeEventListener("project-action", onAction);
}
