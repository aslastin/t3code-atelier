import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ProjectEntry } from "@t3tools/contracts";
import { useAtomMount, useAtomSubscribe } from "@effect/atom-react";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";

export function useDirectoryEntries(environmentId: EnvironmentId, cwd: string) {
  const [directories, setDirectories] = useState(new Map<string, readonly ProjectEntry[]>());
  const [errors, setErrors] = useState(new Map<string, string>());
  const [pending, setPending] = useState(1);
  const [loadingDirectories, setLoadingDirectories] = useState<ReadonlySet<string>>(
    () => new Set([""]),
  );
  // Atelier fork: a VCS plugin's repository says its tree is never opened whole.
  const [treeWalkUnavailable, setTreeWalkUnavailable] = useState(false);
  const [searchScope, setSearchScope] = useState<string | undefined>(undefined);
  // Source of truth for `directories`, so a listing can purge folders it no longer holds.
  const listings = useRef(new Map<string, readonly ProjectEntry[]>());
  const requests = useRef(new Map<string, Promise<void>>());
  const detachedRequests = useRef(new Map<string, Promise<void>>());
  const followUpRefreshes = useRef(new Map<string, Promise<void>>());
  const loaded = useRef(new Set<string>());
  const requested = useRef(new Set<string>());
  // Listed folders a refresh has not read again yet. `revalidate` reads one once it is on screen.
  const stale = useRef(new Set<string>());
  const active = useRef(true);
  const running = useRef(0);
  const waiting = useRef<Array<() => void>>([]);

  const startRequest = (directoryPath: string, refresh: boolean): Promise<void> => {
    loaded.current.add(directoryPath);
    requested.current.add(directoryPath);
    stale.current.delete(directoryPath);
    const atom = projectEnvironment.listEntries({ environmentId, input: { cwd, directoryPath } });
    const detached = detachedRequests.current.get(directoryPath);
    const request = (async () => {
      // A shared query still waiting would join the removed folder's read.
      if (detached) await detached;
      if (running.current >= 4) await new Promise<void>((resolve) => waiting.current.push(resolve));
      else running.current++;
      const result = active.current
        ? await executeAtomQuery(appAtomRegistry, atom, {
            refresh: true,
            reportFailure: false,
            reportDefect: false,
          })
        : undefined;
      const next = waiting.current.shift();
      if (next) next();
      else running.current--;
      return result;
    })()
      .then((result) => {
        // A request is dropped from `requests` when its folder disappears, so its read is stale.
        if (!active.current || !result || requests.current.get(directoryPath) !== request) return;
        if (result._tag === "Success") {
          // Any folder can say so, once a checkout below it appears, and it stays said.
          if (result.value.treeWalkUnavailable === true) setTreeWalkUnavailable(true);
          if (directoryPath === "") setSearchScope(result.value.searchScope);
          const children = result.value.entries.filter(
            (entry) =>
              entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))) === directoryPath,
          );
          const listed = listings.current.get(directoryPath);
          const next = new Map(listings.current).set(directoryPath, children);
          const childDirectories = new Set(
            children.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
          );
          const prefix = directoryPath === "" ? "" : `${directoryPath}/`;
          const removed = [...requested.current].filter((path) => {
            if (path === directoryPath || !path.startsWith(prefix)) return false;
            const slash = path.indexOf("/", prefix.length);
            return !childDirectories.has(slash === -1 ? path : path.slice(0, slash));
          });
          for (const path of removed) {
            next.delete(path);
            loaded.current.delete(path);
            requested.current.delete(path);
            stale.current.delete(path);
            const detachedRequest = requests.current.get(path);
            if (detachedRequest) detachedRequests.current.set(path, detachedRequest);
            requests.current.delete(path);
            followUpRefreshes.current.delete(path);
          }
          // A refresh that finds a folder as it was publishes nothing, so the tree is not rebuilt.
          const unchanged =
            removed.length === 0 &&
            listed?.length === children.length &&
            children.every((entry, index) => {
              const known = listed[index]!;
              return (
                entry.path === known.path &&
                entry.kind === known.kind &&
                entry.ignored === known.ignored
              );
            });
          if (!unchanged) {
            listings.current = next;
            setDirectories(next);
          }
          if (removed.length > 0)
            setLoadingDirectories((previous) => {
              const remaining = new Set(previous);
              for (const path of removed) remaining.delete(path);
              return remaining;
            });
          setErrors((previous) => {
            const cleared = [directoryPath, ...removed].filter((path) => previous.has(path));
            if (cleared.length === 0) return previous;
            const remaining = new Map(previous);
            for (const path of cleared) remaining.delete(path);
            return remaining;
          });
        } else {
          loaded.current.delete(directoryPath);
          const cause = Cause.squash(result.cause);
          setErrors((previous) =>
            new Map(previous).set(
              directoryPath,
              thrownErrorMessage(cause, m) ?? m(msg("Unable to load folder.")),
            ),
          );
        }
      })
      .finally(() => {
        if (detachedRequests.current.get(directoryPath) === request)
          detachedRequests.current.delete(directoryPath);
        const current = requests.current.get(directoryPath) === request;
        if (current) requests.current.delete(directoryPath);
        if (!active.current) return;
        setPending((count) => count - 1);
        if (!refresh && current)
          setLoadingDirectories((previous) => {
            const next = new Set(previous);
            next.delete(directoryPath);
            return next;
          });
      });
    requests.current.set(directoryPath, request);
    return request;
  };

  const load = function loadDirectory(directoryPath: string, refresh = false): Promise<void> {
    const existing = requests.current.get(directoryPath);
    if (existing) {
      if (!refresh) return existing;
      let followUp = followUpRefreshes.current.get(directoryPath);
      if (!followUp) {
        followUp = existing.then(() => {
          if (followUpRefreshes.current.get(directoryPath) !== followUp) return;
          followUpRefreshes.current.delete(directoryPath);
          if (active.current && requested.current.has(directoryPath))
            return loadDirectory(directoryPath, true);
        });
        followUpRefreshes.current.set(directoryPath, followUp);
      }
      return followUp;
    }
    if (!refresh && loaded.current.has(directoryPath)) return Promise.resolve();
    setPending((count) => count + 1);
    if (!refresh) setLoadingDirectories((previous) => new Set(previous).add(directoryPath));
    return startRequest(directoryPath, refresh);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the root directory read on mount and marks the hook inactive so late reads are ignored
  useEffect(() => {
    active.current = true;
    if (!requests.current.has("") && !loaded.current.has("")) void startRequest("", false);
    return () => {
      active.current = false;
    };
  }, [startRequest]);

  // A folder read fails at once while its environment is unreachable; read it again once a new
  // session is up rather than leaving the error until someone retries by hand.
  const sessionGeneration = environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, () => {
    for (const path of errors.keys()) void load(path);
  });

  const entries: ProjectEntry[] = [];
  const visit = (path: string) => {
    for (const entry of directories.get(path) ?? []) {
      entries.push(entry);
      if (entry.kind === "directory") visit(entry.path);
    }
  };
  visit("");

  const reachableDirectories = new Set([
    "",
    ...entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
  ]);

  // Reads the root and every failed folder with its ancestors, so Retry reaches collapsed folders.
  // Every other listed folder waits for `revalidate`, so a refresh costs what is on screen.
  const refresh = () => {
    if (!active.current) return;
    for (const path of requested.current) if (path !== "") stale.current.add(path);
    void load("", true);
    for (const path of errors.keys()) revalidate(path);
  };

  /** Reads again the stale listings that put a row on screen: `directoryPath` and its ancestors. */
  const revalidate = (directoryPath: string) => {
    if (!active.current) return;
    for (
      let end = directoryPath.length;
      end > 0 && stale.current.size > 0;
      end = directoryPath.lastIndexOf("/", end - 1)
    ) {
      const path = directoryPath.slice(0, end);
      if (stale.current.delete(path)) void load(path, true);
    }
  };

  // Atelier fork: a Files panel action shows at once; the next listing of the folder confirms it.
  const replaceListings = (next: Map<string, readonly ProjectEntry[]>) => {
    listings.current = next;
    setDirectories(next);
  };
  const moveLocally = (from: string, to: string, isFolder: boolean) => {
    const within = (path: string, folder: string) =>
      path === folder || path.startsWith(`${folder}/`);
    const move = (path: string) => (within(path, from) ? `${to}${path.slice(from.length)}` : path);
    const touched = (path: string) => within(path, from) || within(path, to);
    // Moved folders, the renamed one included even if never read, count as read under the new
    // name until the rename lands, so expanding one does not read a folder disk does not have yet.
    // `refreshWithin` reads them once it has.
    const moved = [
      ...new Set([...listings.current.keys(), ...requested.current, ...(isFolder ? [from] : [])]),
    ]
      .filter((path) => within(path, from))
      .map(move);
    for (const set of [loaded.current, requested.current]) {
      for (const path of set) if (touched(path)) set.delete(path);
      for (const path of moved) set.add(path);
    }
    for (const [path, request] of requests.current) {
      if (!touched(path)) continue;
      detachedRequests.current.set(path, request);
      requests.current.delete(path);
      followUpRefreshes.current.delete(path);
    }
    setLoadingDirectories((previous) => new Set([...previous].filter((path) => !touched(path))));
    setErrors((previous) => new Map([...previous].filter(([path]) => !touched(path))));
    replaceListings(
      new Map(
        [...listings.current].map(([directory, children]) => [
          move(directory),
          children.map((entry) => ({ ...entry, path: move(entry.path) })),
        ]),
      ),
    );
  };
  const refreshWithin = (folder: string) => {
    for (const path of requested.current)
      if (path === folder || path.startsWith(`${folder}/`)) void load(path, true);
  };
  const removeLocally = (path: string) => {
    const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    const children = listings.current.get(parent);
    if (!children?.some((child) => child.path === path)) return;
    replaceListings(
      new Map(listings.current).set(
        parent,
        children.filter((child) => child.path !== path),
      ),
    );
  };
  const addLocally = (entry: ProjectEntry) => {
    const parent = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/")));
    const children = listings.current.get(parent);
    if (!children || children.some((child) => child.path === entry.path)) return;
    replaceListings(new Map(listings.current).set(parent, [...children, entry]));
  };

  return {
    entries,
    load,
    refresh,
    revalidate,
    moveLocally,
    refreshWithin,
    addLocally,
    removeLocally,
    isListed: (directoryPath: string) => listings.current.has(directoryPath),
    isInListing: (path: string) =>
      (listings.current.get(path.slice(0, Math.max(0, path.lastIndexOf("/")))) ?? []).some(
        (entry) => entry.path === path,
      ),
    isPending: pending > 0,
    loadingDirectories,
    treeWalkUnavailable,
    searchScope,
    ready: directories.has(""),
    error: [...errors].find(([path]) => reachableDirectories.has(path))?.[1] ?? null,
  };
}
