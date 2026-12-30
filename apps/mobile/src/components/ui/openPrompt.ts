let open = false;

/** Whether an iOS alert with a text field is over the page. React Native reports no such state. */
export const isPromptOpen = () => open;

export function setPromptOpen(next: boolean) {
  open = next;
}
