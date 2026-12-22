export type ConfirmDialogRequest = {
  /** On Android, wait for the current dialog and resume if another request replaces this one. */
  readonly queue?: boolean;
  readonly signal?: AbortSignal;
  /** Keep an independent error visible after the action is withdrawn. */
  readonly messageOnAbort?: string;
  readonly title: string;
  readonly message?: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel?: () => void;
};

export type TextInputDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly placeholder?: string;
  readonly initialValue: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly onConfirm: (value: string) => void;
  readonly onCancel?: () => void;
};
