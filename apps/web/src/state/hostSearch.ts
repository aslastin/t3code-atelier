import { useAtomValue } from "@effect/atom-react";
import { sourceControlClientsAtom } from "@t3tools/client-runtime/source-control-clients";
import type {
  EnvironmentId,
  HostPluginSearchTarget,
  ProjectSearchHostResult,
} from "@t3tools/contracts";
import { useEffect, useId, useState } from "react";

import { hostEntriesQuery, hostListView } from "~/components/hostSearch/hostSearch.logic";
import { randomUUID } from "~/lib/utils";

import { projectHostSearch } from "./projects";
import { useEnvironmentQuery } from "./query";

/**
 * Atelier fork: the published files a host plugin's index finds, beside a local search of a VCS
 * plugin's repository. Asked apart from the local search, so its results never wait for a host.
 */

// Names this client's input fields to the server, which keeps one waiting query for each.
const CLIENT_ID = randomUUID();
const NO_ENTRIES: ProjectSearchHostResult["entries"] = [];
const NO_MATCHES: ProjectSearchHostResult["matches"] = [];

export interface HostIndexSearchTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly target: HostPluginSearchTarget;
  /** As the local search beside it sent it, after its typing pause. */
  readonly query: string | null;
  /** The length first asked for, and the most a list cut by it grows to when more is asked. */
  readonly limit: number;
  readonly maxLimit: number;
  readonly caseSensitive?: boolean;
  readonly wholeWord?: boolean;
  readonly useRegex?: boolean;
}

export function useHostIndexSearch(target: HostIndexSearchTarget) {
  const fieldId = useId();
  const clients = useAtomValue(sourceControlClientsAtom);
  const offered = clients.definitions.some((host) => host.indexSearch?.has(target.target));
  // Asked whatever the local search answers, so a failing or slow one does not hold the host
  // back. A folder no host index serves, as a Git repository, is asked once and no more.
  const folder =
    target.environmentId === null || target.cwd === null
      ? null
      : `${target.environmentId}\0${target.cwd}`;
  const [unservedFolder, setUnservedFolder] = useState<string | null>(null);
  const query = target.target === "entries" ? hostEntriesQuery(target.query) : target.query;
  const asked =
    offered &&
    folder !== null &&
    unservedFolder !== folder &&
    target.environmentId !== null &&
    target.cwd !== null &&
    query !== null &&
    query.trim() !== "";
  // What is searched, whatever the length asked for: a longer list of it replaces a shorter one.
  const search = asked
    ? [folder, target.target, query, target.caseSensitive, target.wholeWord, target.useRegex].join(
        "\0",
      )
    : null;
  const [held, setHeld] = useState<{
    readonly search: string;
    readonly answer: ProjectSearchHostResult;
  } | null>(null);
  const [grown, setGrown] = useState<{
    readonly search: string;
    readonly limit: number;
    readonly from: number;
  } | null>(null);
  const growth = grown !== null && grown.search === search ? grown : null;
  const limit = growth?.limit ?? target.limit;
  const result = useEnvironmentQuery(
    asked
      ? projectHostSearch({
          environmentId: target.environmentId,
          input: {
            cwd: target.cwd,
            target: target.target,
            query,
            limit,
            ...(target.target === "contents"
              ? {
                  caseSensitive: target.caseSensitive === true,
                  wholeWord: target.wholeWord === true,
                  useRegex: target.useRegex === true,
                }
              : {}),
            field: `${CLIENT_ID}:${fieldId}`,
          },
        })
      : null,
  );
  const { refresh } = result;
  // A failed refresh keeps the answer before it, which then says nothing: it is not asked again.
  const replaced =
    asked && !result.isPending && result.error === null && result.data?.status === "superseded";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server dropped this query for a newer one of the field that is shown no more, so it is asked again
  useEffect(() => {
    if (replaced) refresh();
  }, [refresh, replaced]);
  const answer = asked ? result.data : null;
  if (answer?.status === "none" && folder !== null && unservedFolder !== folder)
    setUnservedFolder(folder);
  // Held for one search only: the next one opened asks again, as after a plugin was fixed or a
  // repository's remotes could be read again.
  else if (query === null && unservedFolder !== null) setUnservedFolder(null);
  // An answer a newer query replaced on the server says nothing about this one.
  const settled = answer !== null && answer.status !== "superseded" ? answer : null;
  if (
    settled?.status === "ok" &&
    search !== null &&
    (held?.search !== search || held.answer !== settled)
  )
    setHeld({ search, answer: settled });
  // Asked again, as a failed longer list is: what the last attempt said waits for this one.
  const refetching = asked && result.isPending;
  const failure = refetching
    ? null
    : settled?.status === "failed"
      ? (settled.detail ?? "")
      : asked
        ? result.error
        : null;
  const waiting =
    asked && (refetching ? settled?.status !== "ok" : settled === null && result.error === null);
  const { list, more, next } = hostListView({
    current: settled?.status === "ok" ? settled : null,
    before: held !== null && held.search === search ? held.answer : null,
    waiting,
    failed: failure !== null,
    grewFrom: growth?.from ?? null,
    limit,
    maxLimit: target.maxLimit,
    count: (shown) => (target.target === "entries" ? shown.entries.length : shown.matches.length),
  });
  const answered = settled ?? list;
  const host = answered?.provider === undefined ? undefined : clients.find(answered.provider);
  return {
    /** The host that answered, for its name and icon; none while no host serves the folder. */
    host: answered !== null && answered.status !== "none" ? host : undefined,
    source: list?.source,
    entries: list?.entries ?? NO_ENTRIES,
    matches: list?.matches ?? NO_MATCHES,
    truncated: list?.truncated === true,
    /** Past the list's end: more to ask for, more on its way, or results the view will not show. */
    more,
    showMore: () => {
      if (next === "retry") refresh();
      else if (search !== null && next !== null && list !== null)
        setGrown({
          search,
          limit: next,
          from: target.target === "entries" ? list.entries.length : list.matches.length,
        });
    },
    /**
     * Why the host has no results, or no longer list, to show beside its name; local results
     * stand either way.
     */
    failure,
    unsupported: settled?.status === "unsupported" ? (settled.unsupported ?? []) : null,
    /** Asked, not answered yet, and with no list of this search to show meanwhile. */
    isPending: waiting && list === null,
  };
}
