import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import {
  CabriCodeAuthRequestError,
  loadCabriCodeAuthClient,
  useCabriCodeAuth,
} from "../../cloud/cabricodeAuth";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { AuthField, AuthForm, useAuthSubmit } from "./CloudAuthForm";

type Decision = "approve" | "deny";

interface DeviceError {
  readonly error?: string;
  readonly error_description?: string;
}

function deviceRequestError(error: DeviceError & { readonly status: number }) {
  return CabriCodeAuthRequestError.from({
    status: error.status,
    code: error.error && `DEVICE_${error.error}`,
    message: error.error_description,
  });
}

async function decide(userCode: string, decision: Decision): Promise<void> {
  const client = await loadCabriCodeAuthClient();
  // Reading the code while signed in ties it to this account; the cloud refuses a decision on a
  // code nobody has claimed.
  const claim = await client.$fetch<unknown, DeviceError>("/device", {
    query: { user_code: userCode },
  });
  if (claim.error) throw deviceRequestError(claim.error);
  const { error } = await client.$fetch<unknown, DeviceError>(`/device/${decision}`, {
    method: "POST",
    body: { userCode },
  });
  if (error) throw deviceRequestError(error);
}

/** Where `cabricode connect` sends the user on a machine that has no browser of its own. */
export function DeviceAuthorizationSurface() {
  const gt = useGT();
  const { status, user, openSignIn } = useCabriCodeAuth();
  const [userCode, setUserCode] = useState(
    () => new URLSearchParams(window.location.search).get("user_code") ?? "",
  );
  const [decision, setDecision] = useState<Decision | null>(null);
  const submit = useAuthSubmit();

  const settle = async (next: Decision) => {
    await decide(userCode.trim(), next);
    setDecision(next);
  };

  if (decision !== null) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={decision === "approve" ? gt`Device connected` : gt`Request denied`}
          description={
            decision === "approve"
              ? gt`Return to your terminal. You can close this page.`
              : gt`The device was not given access. You can close this page.`
          }
        />
      </StandalonePage>
    );
  }

  if (status === "loading") {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Connect a device`}
          description={gt`Checking your account…`}
        />
      </StandalonePage>
    );
  }

  if (!user) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Connect a device`}
          description={gt`Sign in to connect the device that shows this code.`}
        />
        <div className="mt-6">
          <Button onClick={() => void openSignIn()}>
            <T>Sign in</T>
          </Button>
        </div>
      </StandalonePage>
    );
  }

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Connect a device`}
        description={
          <T>
            It will act as <Var>{user.email}</Var>. Only allow it if you ran the command yourself
            and your terminal shows this same code.
          </T>
        }
      />
      <AuthForm
        submit={submit}
        submitLabel={gt`Allow`}
        onSubmit={() => settle("approve")}
        secondaryAction={
          <Button
            variant="outline"
            disabled={submit.pending || !userCode.trim()}
            onClick={() => void submit.run(() => settle("deny"))}
          >
            <T>Deny</T>
          </Button>
        }
      >
        <AuthField
          label={gt`Code`}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          autoFocus
          value={userCode}
          onChange={(event) => setUserCode(event.currentTarget.value)}
        />
      </AuthForm>
    </StandalonePage>
  );
}
