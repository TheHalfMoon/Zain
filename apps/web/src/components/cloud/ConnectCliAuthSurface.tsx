import { readConnectAuthorizeRequest } from "@thehalfmoon/shared/connectAuth";
import { useState } from "react";

import { getDisabledCloudAuth } from "../../cloud/localAuth";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { Button } from "../ui/button";

const invalidLinkMessage = {
  context: "Authorization request",
  title: "This connect link is incomplete",
  description:
    "The link is missing its authorization request. Re-run `zain connect` in your terminal and open the freshly printed URL.",
} as const;

export function ConnectCliAuthorizeSurface() {
  const [request] = useState(() => readConnectAuthorizeRequest(new URL(window.location.href)));
  const { isLoaded, isSignedIn } = getDisabledCloudAuth();

  const openSignIn = () => undefined;

  if (!request) {
    return (
      <StandalonePage>
        <StandalonePageHeader {...invalidLinkMessage} />
      </StandalonePage>
    );
  }

  return (
    <StandalonePage>
      <StandalonePageHeader
        context="Browser authorization"
        title="Connecting your terminal"
        description={
          isSignedIn
            ? "Redirecting to authorize Zain Connect for your CLI…"
            : "Sign in to continue authorizing Zain Connect for your CLI."
        }
      />
      {isLoaded && !isSignedIn ? (
        <div className="mt-6">
          <Button type="button" onClick={openSignIn}>
            Sign in
          </Button>
        </div>
      ) : null}
    </StandalonePage>
  );
}
