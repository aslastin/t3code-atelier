import {
  createFileRoute,
  redirect,
  useLocation,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import { useState } from "react";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { NoProjectsHero } from "../components/NoProjectsHero";
import { DesktopSignInStep } from "../components/onboarding/DesktopSignInStep";
import { WelcomePage } from "../components/onboarding/WelcomePage";
import { useNavigateBack } from "../components/sidebar/mainAppLocation";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { resolveWelcomeEnvironmentId, welcomeRequest } from "../onboarding/welcomePage.logic";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

export const Route = createFileRoute("/welcome")({
  beforeLoad: ({ context }) => {
    const { authGateState } = context;
    if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  validateSearch: (
    raw: Record<string, unknown>,
  ): {
    environmentId?: EnvironmentId;
    from?: "settings";
    setup?: ProviderInstanceId | undefined;
  } => ({
    ...Option.match(decodeEnvironmentId(raw.environmentId), {
      onNone: () => ({}),
      onSome: (environmentId) => ({ environmentId }),
    }),
    // Settings opens the page to look around, so it can close; first run cannot.
    ...(raw.from === "settings" ? { from: "settings" as const } : {}),
    // `setup` names an agent to start setting up, as a chat banner's Set up button asks.
    setup: Option.getOrUndefined(decodeProviderInstanceId(raw.setup)),
  }),
  component: WelcomeRouteView,
});

function WelcomeRouteView() {
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  // Read leniently: the root can keep this outlet mounted after leaving /welcome.
  const search = useSearch({ from: "/welcome", shouldThrow: false });
  const setupInstanceId = search?.setup;
  // Sign-in and project import shortcuts carry the computer they were opened for, until another
  // is picked.
  const {
    importShortcut: reviewProjects,
    resumeAgents,
    requested: requestedEnvironmentId,
  } = welcomeRequest({ hash, searchEnvironmentId: search?.environmentId });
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
  // A Set up asked for one computer never starts on another.
  const setupForEnvironment =
    requestedEnvironmentId === undefined
      ? resumeAgents
        ? undefined
        : setupInstanceId
      : requestedEnvironmentId === environmentId
        ? setupInstanceId
        : undefined;
  // The root can remount this pending outlet after navigation; do not reopen setup.
  const isWelcomeRoute = useLocation({ select: ({ pathname }) => /^\/welcome\/?$/.test(pathname) });
  const [dismissed, setDismissed] = useState(false);
  const openNewThread = useNewThreadHandler();
  const navigateBack = useNavigateBack();
  if (environmentId === undefined) return null;
  if (environmentId === null || !isWelcomeRoute || dismissed) return <NoProjectsHero />;
  return (
    // Plain first-run setup only: a shortcut into one part of setup goes straight there.
    <DesktopSignInStep
      enabled={
        !reviewProjects &&
        !resumeAgents &&
        setupInstanceId === undefined &&
        requestedEnvironmentId === undefined &&
        !openedFromSettings
      }
    >
      <WelcomePage
        key={environmentId}
        environmentId={environmentId}
        reviewProjects={reviewProjects}
        setupInstanceId={setupForEnvironment}
        pickedOnPage={pickedOnPage}
        onEnvironmentChange={(next) => {
          setFellBackFrom(undefined);
          setPickedOnPage(true);
          // Without the hash: a picked computer's history is read only once asked for. Without
          // `setup`: it was asked for the computer the page left.
          void navigate({
            to: "/welcome",
            search: (previous) => ({ ...previous, setup: undefined, environmentId: next }),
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
    </DesktopSignInStep>
  );
}
