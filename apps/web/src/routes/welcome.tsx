import {
  createFileRoute,
  redirect,
  useLocation,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import { useState } from "react";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { NoProjectsHero } from "../components/NoProjectsHero";
import { WelcomePage } from "../components/onboarding/WelcomePage";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { resolveWelcomeEnvironmentId } from "../onboarding/welcomePage.logic";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

export const Route = createFileRoute("/welcome")({
  validateSearch: (raw: Record<string, unknown>): { environmentId?: EnvironmentId } =>
    Option.match(decodeEnvironmentId(raw.environmentId), {
      onNone: () => ({}),
      onSome: (environmentId) => ({ environmentId }),
    }),
  beforeLoad: ({ context }) => {
    const { authGateState } = context;
    if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: WelcomeRouteView,
});

function WelcomeRouteView() {
  const navigate = useNavigate();
  // Read leniently: the root can keep this outlet mounted after leaving /welcome.
  const requestedEnvironmentId = useSearch({ from: "/welcome", shouldThrow: false })?.environmentId;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments, isReady } = useEnvironments();
  const resolvedEnvironmentId = resolveWelcomeEnvironmentId({
    requested: requestedEnvironmentId,
    primary: primaryEnvironmentId,
    catalogReady: isReady,
    phaseOf: (id) =>
      environments.find((environment) => environment.environmentId === id)?.connection.phase,
  });
  // Kept until another computer is picked, so a dropped connection cannot remount setup mid-import.
  const [settled, setSettled] = useState<{
    readonly requested: EnvironmentId | undefined;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const settledHere = settled !== null && settled.requested === requestedEnvironmentId;
  if (!settledHere && resolvedEnvironmentId) {
    setSettled({ requested: requestedEnvironmentId, environmentId: resolvedEnvironmentId });
  }
  const environmentId = settledHere ? settled.environmentId : resolvedEnvironmentId;
  // The root can remount this pending outlet after navigation; do not reopen setup.
  const isWelcomeRoute = useLocation({ select: (location) => location.pathname === "/welcome" });
  const [dismissed, setDismissed] = useState(false);
  const openNewThread = useNewThreadHandler();
  if (environmentId === undefined) return null;
  if (environmentId === null || !isWelcomeRoute || dismissed) return <NoProjectsHero />;
  return (
    <WelcomePage
      key={environmentId}
      environmentId={environmentId}
      onEnvironmentChange={(next) =>
        navigate({ to: "/welcome", search: { environmentId: next }, replace: true })
      }
      onDone={async (projectRef) => {
        setDismissed(true);
        if (projectRef !== undefined) {
          await openNewThread(projectRef, { replace: true }).catch(() =>
            navigate({ to: "/", replace: true }),
          );
          return;
        }
        await navigate({ to: "/", replace: true });
      }}
    />
  );
}
