import { getMessages, msg } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Alert, type AlertButton } from "react-native";

import { SelectedTextPrompt } from "./SelectedTextPrompt";
import type { ConfirmDialogRequest, TextInputDialogRequest } from "./Dialog.types";

export type { ConfirmDialogRequest, TextInputDialogRequest } from "./Dialog.types";

export function alert(...args: Parameters<typeof Alert.alert>): void {
  Alert.alert(...args);
}

export async function choose(title: string, choices: readonly AlertButton[]): Promise<void> {
  const m = await getMessages();
  Alert.alert(title, undefined, [...choices, { text: m(msg("Cancel")), style: "cancel" }]);
}

export async function confirm(request: ConfirmDialogRequest): Promise<void> {
  const m = await getMessages();
  Alert.alert(request.title, request.message, [
    { text: request.cancelText ?? m(msg("Cancel")), style: "cancel", onPress: request.onCancel },
    {
      text: request.confirmText,
      style: request.destructive ? "destructive" : "default",
      onPress: request.onConfirm,
    },
  ]);
}

// Alert.prompt cannot preselect its text, so such a request shows its own modal from the Host.
let presentedPrompt: {
  readonly id: number;
  readonly request: TextInputDialogRequest;
  readonly cancelText: string;
} | null = null;
let nextPromptId = 0;
const promptListeners = new Set<() => void>();

function setPresentedPrompt(next: typeof presentedPrompt) {
  presentedPrompt = next;
  for (const listener of promptListeners) listener();
}

function subscribePrompt(listener: () => void) {
  promptListeners.add(listener);
  return () => {
    promptListeners.delete(listener);
  };
}

function getPresentedPrompt() {
  return presentedPrompt;
}

export async function prompt(request: TextInputDialogRequest): Promise<void> {
  const m = await getMessages();
  if (request.selectInitialValue) {
    setPresentedPrompt({
      id: ++nextPromptId,
      request,
      cancelText: request.cancelText ?? m(msg("Cancel")),
    });
    return;
  }
  Alert.prompt(
    request.title,
    request.message,
    [
      { text: request.cancelText ?? m(msg("Cancel")), style: "cancel", onPress: request.onCancel },
      { text: request.confirmText, onPress: (value) => request.onConfirm(value ?? "") },
    ],
    "plain-text",
    request.initialValue,
  );
}

export function Host() {
  const current = useSyncExternalStore(subscribePrompt, getPresentedPrompt, getPresentedPrompt);
  if (!current) return null;
  const { id, request, cancelText } = current;
  const close = () => {
    if (presentedPrompt?.id === id) setPresentedPrompt(null);
  };
  return (
    <SelectedTextPrompt
      key={id}
      title={request.title}
      message={request.message}
      icon={request.icon}
      summary={request.summary}
      initialValue={request.initialValue}
      placeholder={request.placeholder ?? ""}
      cancelText={cancelText}
      confirmText={request.confirmText}
      onCancel={() => {
        close();
        request.onCancel?.();
      }}
      onConfirm={(value) => {
        close();
        request.onConfirm(value);
      }}
    />
  );
}
