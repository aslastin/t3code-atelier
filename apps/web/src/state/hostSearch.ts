import { useAtomValue } from "@effect/atom-react";
import { sourceControlClientsAtom } from "@t3tools/client-runtime/source-control-clients";
import type {
  EnvironmentId,
  HostPluginSearchTarget,
  ProjectSearchHostResult,
} from "@t3tools/contracts";
import { useEffect, useId, useState } from "react";

import { hostEntriesQuery } from "~/components/hostSearch/hostSearch.logic";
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
  readonly limit: number;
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
  const [held, setHeld] = useState<{
    readonly key: string;
    readonly answer: ProjectSearchHostResult;
  } | null>(null);
  const query = target.target === "entries" ? hostEntriesQuery(target.query) : target.query;
  const asked =
    offered &&
    folder !== null &&
    unservedFolder !== folder &&
    target.environmentId !== null &&
    target.cwd !== null &&
    query !== null &&
    query.trim() !== "";
  const result = useEnvironmentQuery(
    asked
      ? projectHostSearch({
          environmentId: target.environmentId,
          input: {
            cwd: target.cwd,
            target: target.target,
            query,
            limit: target.limit,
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
  // The same search with another limit keeps its list on screen until the longer one arrives.
  const heldKey = asked
    ? [folder, target.target, query, target.caseSensitive, target.wholeWord, target.useRegex].join(
        "\0",
      )
    : null;
  if (
    settled?.status === "ok" &&
    heldKey !== null &&
    (held?.key !== heldKey || held.answer !== settled)
  )
    setHeld({ key: heldKey, answer: settled });
  const isPending = asked && settled === null && result.error === null;
  const shown = settled ?? (isPending && held?.key === heldKey ? held.answer : null);
  const host = shown?.provider === undefined ? undefined : clients.find(shown.provider);
  return {
    /** The host that answered, for its name and icon; none while no host serves the folder. */
    host: shown !== null && shown.status !== "none" ? host : undefined,
    source: shown?.status === "ok" ? shown.source : undefined,
    entries: shown?.status === "ok" ? shown.entries : NO_ENTRIES,
    matches: shown?.status === "ok" ? shown.matches : NO_MATCHES,
    truncated: shown?.status === "ok" && shown.truncated,
    /** Why the host has no results, to show beside its name; local results stand either way. */
    failure:
      settled?.status === "failed"
        ? (settled.detail ?? "")
        : asked && !result.isPending
          ? result.error
          : null,
    unsupported: settled?.status === "unsupported" ? (settled.unsupported ?? []) : null,
    /** Asked and not answered yet; the list of the same search at another limit may show meanwhile. */
    isPending,
  };
}
