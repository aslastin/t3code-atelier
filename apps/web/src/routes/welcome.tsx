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
import { useNavigateBack } from "../components/sidebar/mainAppLocation";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { resolveWelcomeEnvironmentId, welcomeRequest } from "../onboarding/welcomePage.logic";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

export const Route = createFileRoute("/welcome")({
  beforeLoad: ({ context }) => {
    const { authGateState } = context;
    if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; from?: "settings" } => ({
    ...Option.match(decodeEnvironmentId(raw.environmentId), {
      onNone: () => ({}),
      onSome: (environmentId) => ({ environmentId }),
    }),
    // Settings opens the page to look around, so it can close; first run cannot.
    ...(raw.from === "settings" ? { from: "settings" as const } : {}),
  }),
  component: WelcomeRouteView,
});

function WelcomeRouteView() {
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  // Read leniently: the root can keep this outlet mounted after leaving /welcome.
  const search = useSearch({ from: "/welcome", shouldThrow: false });
  // A project import shortcut carries the computer it was opened for, until another is picked.
  const { importShortcut: reviewProjects, requested: requestedEnvironmentId } = welcomeRequest({
    hash,
    searchEnvironmentId: search?.environmentId,
  });
  const openedFromSettings = search?.from === "settings";
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments, isReady } = useEnvironments();
  // The requested computer this visit fell back from; picking a computer clears it.
  const [fellBackFrom, setFellBackFrom] = useState<EnvironmentId | undefined>(undefined);
  // Set once a computer is picked in the page's menu: no history is read unasked after that.
  const [pickedOnPage, setPickedOnPage] = useState(false);
  const environmentId = resolveWelcomeEnvironmentId({
    requested: requestedEnvironmentId,
    primary: primaryEnvironmentId,
    catalogReady: isReady,
    phaseOf: (id) =>
      environments.find((environment) => environment.environmentId === id)?.connection.phase,
    fellBack: fellBackFrom !== undefined && fellBackFrom === requestedEnvironmentId,
    importShortcut: reviewProjects,
  });
  if (
    requestedEnvironmentId !== undefined &&
    requestedEnvironmentId !== environmentId &&
    environmentId &&
    fellBackFrom !== requestedEnvironmentId
  ) {
    setFellBackFrom(requestedEnvironmentId);
  }
  // The root can remount this pending outlet after navigation; do not reopen setup.
  const isWelcomeRoute = useLocation({ select: (location) => location.pathname === "/welcome" });
  const [dismissed, setDismissed] = useState(false);
  const openNewThread = useNewThreadHandler();
  const navigateBack = useNavigateBack();
  if (environmentId === undefined) return null;
  if (environmentId === null || !isWelcomeRoute || dismissed) return <NoProjectsHero />;
  return (
    <WelcomePage
      key={environmentId}
      environmentId={environmentId}
      reviewProjects={reviewProjects}
      pickedOnPage={pickedOnPage}
      onEnvironmentChange={(next) => {
        setFellBackFrom(undefined);
        setPickedOnPage(true);
        // Without the hash: a picked computer's history is read only once asked for.
        void navigate({
          to: "/welcome",
          search: (previous) => ({ ...previous, environmentId: next }),
          replace: true,
        });
      }}
      onClose={openedFromSettings ? () => void navigateBack("/settings") : undefined}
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
