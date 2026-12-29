import { Link } from "@tanstack/react-router";

import { useAdmin } from "../lib/admin";

export const TEXT_LINK =
  "rounded-sm underline decoration-input underline-offset-4 outline-none hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring";

/** Someone's email address, which leads to their account for whoever may open that page. */
export function UserLink({ email }: { readonly email: string }) {
  const { isSuperadmin } = useAdmin();
  if (!isSuperadmin) return email;
  return (
    <Link to="/users" search={{ query: email }} className={TEXT_LINK}>
      {email}
    </Link>
  );
}
