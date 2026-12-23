// oxlint-disable-next-line no-unused-vars -- Chrome evaluates this function in the page.
function chooseSelectOption(index) {
  const { select, offered } = this;
  const option = offered && offered[index];
  if (
    !option ||
    !option.isConnected ||
    !select.ownerDocument.defaultView ||
    option.closest("select") !== select
  )
    return;
  if (option.matches(":disabled") || select.matches(":disabled") || option.selected) return;
  option.selected = true;
  // A select in a frame gets events from its own realm, as the page's `instanceof` checks expect.
  const { Event } = select.ownerDocument.defaultView;
  select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
