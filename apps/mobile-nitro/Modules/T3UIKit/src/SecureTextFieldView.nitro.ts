import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/SecureTextFieldView";

/**
 * apps/mobile's SecretTextInput: one line of masked text that the keyboard never learns, suggests
 * or offers to save as a password, unless `credential` asks for it. The renderer's TextInput has no secure mode.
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
  /**
   * `username` or `password` lets the system fill this field and save the sign-in, and `username`
   * brings up the email keyboard. Empty keeps the text away from password managers.
   */
  credential: string;

  /** Empties the field, such as before a sheet closes with a saved value. */
  clear(): void;
  focusField(): void;

  setOnChange(listener: ((text: string) => void) | undefined): void;
  setOnSubmit(listener: ((text: string) => void) | undefined): void;
}
