import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/SecureTextFieldView";

/**
 * apps/mobile's SecretTextInput: one line of masked text that the keyboard never learns, suggests
 * or offers to save as a password. The renderer's TextInput has no secure mode.
 */
@iOS({ language: "swift", implementation: { className: "HybridSecureTextFieldView" } })
@Android({ language: "kotlin", implementation: { className: "HybridSecureTextFieldView" } })
export declare class SecureTextFieldView extends View {
  public constructor();
  placeholder: string;
  textColor: string;
  placeholderColor: string;
  fontSize: number;
  /** Shows the text, as apps/mobile's eye toggle does. Still kept out of autofill and learning. */
  revealed: boolean;
  editable: boolean;

  /** Empties the field, such as before a sheet closes with a saved value. */
  clear(): void;
  /** Fills in text that was typed before this view existed. Set the listeners after it. */
  setText(text: string): void;
  focusField(): void;

  setOnChange(listener: ((text: string) => void) | undefined): void;
  setOnSubmit(listener: ((text: string) => void) | undefined): void;
}
