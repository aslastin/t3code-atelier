import { useAtomValue } from "@effect/atom-react";
import { sourceControlClientsAtom } from "@t3tools/client-runtime/source-control-clients";
import type {
  EnvironmentId,
  HostPluginSearchTarget,
  ProjectSearchHostResult,
} from "@t3tools/contracts";
import { useEffect, useId, useState } from "react";

import { hostEntriesQuery, hostNextLimit } from "~/components/hostSearch/hostSearch.logic";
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
  const replaced = asked && !result.isPending && result.data?.status === "superseded";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server dropped this query for a newer one of the field that is shown no more, so it is asked again
  useEffect(() => {
    if (replaced) refresh();
  }, [refresh, replaced]);
  const answer = asked ? result.data : null;
  if (answer?.status === "none" && folder !== null && unservedFolder !== folder)
    setUnservedFolder(folder);
  // An answer a newer query replaced on the server says nothing about this one.
  const settled = answer !== null && answer.status !== "superseded" ? answer : null;
  if (
    settled?.status === "ok" &&
    search !== null &&
    (held?.search !== search || held.answer !== settled)
  )
    setHeld({ search, answer: settled });
  const waiting = asked && settled === null && result.error === null;
  // The list of the same search at its last length stays on screen until the longer one arrives.
  const kept = waiting && held?.search === search ? held.answer : null;
  const shown = settled ?? kept;
  const list = shown?.status === "ok" ? shown : null;
  const count =
    list === null ? 0 : target.target === "entries" ? list.entries.length : list.matches.length;
  const nextLimit =
    list === null || kept !== null
      ? null
      : hostNextLimit(
          limit,
          target.maxLimit,
          { count, truncated: list.truncated },
          growth?.from ?? null,
        );
  const host = shown?.provider === undefined ? undefined : clients.find(shown.provider);
  return {
    /** The host that answered, for its name and icon; none while no host serves the folder. */
    host: shown !== null && shown.status !== "none" ? host : undefined,
    source: list?.source,
    entries: list?.entries ?? NO_ENTRIES,
    matches: list?.matches ?? NO_MATCHES,
    truncated: list?.truncated === true,
    /**
     * What is past the list's end: a longer list to ask for, one on its way, or results the view
     * will not show. Null for a whole list.
     */
    more:
      list === null
        ? null
        : kept !== null
          ? ("loading" as const)
          : nextLimit !== null
            ? ("ask" as const)
            : list.truncated
              ? ("cut" as const)
              : null,
    showMore: () => {
      if (search !== null && nextLimit !== null)
        setGrown({ search, limit: nextLimit, from: count });
    },
    /** Why the host has no results, to show beside its name; local results stand either way. */
    failure:
      settled?.status === "failed"
        ? (settled.detail ?? "")
        : asked && !result.isPending
          ? result.error
          : null,
    unsupported: settled?.status === "unsupported" ? (settled.unsupported ?? []) : null,
    /** Asked, not answered yet, and with no list of this search to show meanwhile. */
    isPending: waiting && kept === null,
  };
}
