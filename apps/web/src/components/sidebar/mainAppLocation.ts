import { useNavigate, useRouter, type AnyRouter } from "@tanstack/react-router";

import { GUEST_PAGE_PATH } from "../../guestPage";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "../../threadRoutes";

/** Settings and Usage open as modals over the last main-app view. */
export function isAppModalPage(pathname: string) {
  return pathname === "/settings" || pathname.startsWith("/settings/") || pathname === "/usage";
}

export function isSidebarUtilityPage(pathname: string) {
  return (
    pathname.startsWith("/projects/") || pathname === "/pull-requests" || pathname === "/issues"
  );
}

// Pages the root route always renders without the app shell, so they are never
// a page to return to. Other paths seen before auth or on a prompt-link landing
// are still recorded; they are real app URLs, so returning to one is harmless.
const SHELL_LESS_PATHS = new Set(["/pair", "/connect", "/connect-agent", GUEST_PAGE_PATH]);

interface ReturnLocation {
  readonly href: string;
  /** Null when the entry is not exactly `href`, so it cannot be stepped back to. */
  readonly historyIndex: number | null;
  readonly threadTarget: ThreadRouteTarget | null;
}

let mainAppHref: string | null = null;
// Keyed by history index, so after stepping back into Settings (as Welcome's close does)
// the modal still returns to the page before it, not to the page it came back from. A
// forward step drops the records at and after its entry, since a push discards them,
// even before it resolves.
const returnLocations = new Map<number, ReturnLocation>();
let trackedRouter: AnyRouter | null = null;
let initialHistoryIndex = 0;

/** Remembers where Settings, Usage, and the utility pages lead back to. */
export function startMainAppLocationTracking(router: AnyRouter): () => void {
  trackedRouter = router;
  returnLocations.clear();
  initialHistoryIndex = router.state.location.state.__TSR_index;
  const record = () => {
    const { pathname, state } = router.state.location;
    if (isAppModalPage(pathname) || SHELL_LESS_PATHS.has(pathname)) return;
    const index = state.__TSR_index;
    const href = withoutAssistantCitationHash(router.state.location.href);
    returnLocations.set(index, {
      href,
      historyIndex: href === router.state.location.href ? index : null,
      threadTarget: resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}),
    });
    if (!isSidebarUtilityPage(pathname)) mainAppHref = href;
  };
  record();
  const unsubscribeResolved = router.subscribe("onResolved", record);
  // Not a history subscriber: the router loads by itself only while history has none.
  const unsubscribeNavigate = router.subscribe("onBeforeNavigate", (event) => {
    const to = event.toLocation.state.__TSR_index;
    if (event.fromLocation === undefined || !(to > event.fromLocation.state.__TSR_index)) return;
    for (const index of returnLocations.keys()) {
      if (index >= to) returnLocations.delete(index);
    }
  });
  return () => {
    unsubscribeResolved();
    unsubscribeNavigate();
  };
}

/**
 * The latest record at or before the current entry: the page Settings or Usage opened over,
 * or replaced (a redirect into Settings).
 */
function appModalReturnLocation(currentIndex: number): ReturnLocation | null {
  let found: ReturnLocation | null = null;
  let foundIndex = -Infinity;
  for (const [index, location] of returnLocations) {
    if (index <= currentIndex && index > foundIndex) {
      found = location;
      foundIndex = index;
    }
  }
  return found;
}

/** The thread Settings or Usage opened over, for views mounted while the modal is open. */
export function getAppModalReturnThreadTarget() {
  if (trackedRouter === null) return null;
  return (
    appModalReturnLocation(trackedRouter.state.location.state.__TSR_index)?.threadTarget ?? null
  );
}

export function useNavigateToMainApp() {
  const navigate = useNavigate();
  return () => navigate({ href: mainAppHref ?? "/" });
}

/** Leaves Settings or Usage for the page that opened it. */
export function useCloseAppModal() {
  const navigate = useNavigate();
  const router = useRouter();
  return () => {
    const currentIndex = router.state.location.state.__TSR_index;
    const returnLocation = appModalReturnLocation(currentIndex);
    const href = returnLocation?.href ?? "/";
    const returnIndex = returnLocation?.historyIndex ?? 0;
    const steps = currentIndex - returnIndex;
    // Stepping back past this document's first entry reloads the page. Written as a negated
    // comparison so a missing (NaN) history index also falls back to client navigation.
    if (!(returnIndex > initialHistoryIndex && steps > 0)) return navigate({ href, replace: true });
    // Go back to the entry before the return page and push it again: only a push drops the
    // modal's entries from forward history, and reusing the old entry avoids a duplicate stop.
    const unsubscribe = router.history.subscribe(() => {
      unsubscribe();
      void navigate({ href });
    });
    router.history.go(-(steps + 1));
  };
}

/** Steps back one entry, or replaces this one with `fallbackHref` when the entry before it is not this document's. */
export function useNavigateBack() {
  const navigate = useNavigate();
  const router = useRouter();
  return (fallbackHref: string) => {
    // Negated so a missing (NaN) history index also falls back.
    if (!(router.state.location.state.__TSR_index > initialHistoryIndex)) {
      return navigate({ href: fallbackHref, replace: true });
    }
    router.history.back();
  };
}
