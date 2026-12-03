export function AgentMessageDivider(props: { readonly show: boolean }) {
  return props.show ? <hr className="mb-3 border-border" /> : null;
}
