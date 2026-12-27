import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { loadCabriCodeAuthClient } from "../../cloud/cabricodeAuth";
import { readBootstrapStatus, setUpInstance } from "../../cloud/cabricodeCloudApi";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { AuthField, AuthForm, NEW_PASSWORD_LIMITS, useAuthSubmit } from "./CloudAuthForm";

const EMPTY_FORM = { secret: "", name: "", email: "", password: "", organizationName: "" };

export function CloudSetupSurface() {
  const gt = useGT();
  const [status, setStatus] = useState<"loading" | "required" | "done" | "error">("loading");
  const [form, setForm] = useState(EMPTY_FORM);
  const submit = useAuthSubmit();
  const field = (key: keyof typeof EMPTY_FORM) => ({
    value: form[key],
    onChange: (event: { currentTarget: HTMLInputElement }) => {
      const { value } = event.currentTarget;
      setForm((current) => ({ ...current, [key]: value }));
    },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the cloud once whether setup is still open
  useEffect(() => {
    readBootstrapStatus().then(
      ({ setupRequired }) => setStatus(setupRequired ? "required" : "done"),
      () => setStatus("error"),
    );
  }, []);

  const create = async () => {
    await setUpInstance(form);
    const client = await loadCabriCodeAuthClient();
    const { error } = await client.signIn.email({ email: form.email, password: form.password });
    // Setup itself worked and cannot run twice, so a failed sign-in moves on to the sign-in page.
    window.location.assign(error ? "/sign-in" : "/");
  };

  if (status !== "required") {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Set up CabriCode`}
          description={
            status === "loading"
              ? gt`Checking this server…`
              : status === "done"
                ? gt`This server is already set up.`
                : gt`Could not reach the server. Check your connection, then try again.`
          }
        />
        <div className="mt-6">
          {status === "done" ? (
            <Button render={<a href="/sign-in" />}>
              <T>Sign in</T>
            </Button>
          ) : status === "error" ? (
            <Button onClick={() => window.location.reload()}>
              <T>Try again</T>
            </Button>
          ) : null}
        </div>
      </StandalonePage>
    );
  }

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Set up CabriCode`}
        description={gt`Create the first account. It administers this server.`}
      />
      <AuthForm
        submit={submit}
        submitLabel={submit.pending ? gt`Creating account…` : gt`Create account`}
        onSubmit={create}
      >
        <AuthField
          label={gt`Setup secret from the server's configuration`}
          type="password"
          autoComplete="off"
          autoFocus
          {...field("secret")}
        />
        <AuthField label={gt`Your name`} autoComplete="name" {...field("name")} />
        <AuthField
          label={gt`Email`}
          type="email"
          autoComplete="username"
          maxLength={320}
          {...field("email")}
        />
        <AuthField
          label={gt`Password (at least 8 characters)`}
          type="password"
          autoComplete="new-password"
          {...NEW_PASSWORD_LIMITS}
          {...field("password")}
        />
        <AuthField
          label={gt`Organization name`}
          autoComplete="organization"
          {...field("organizationName")}
        />
      </AuthForm>
    </StandalonePage>
  );
}
