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
  /** Whether the local search answered that it covers a VCS plugin's changed files only. */
  readonly localChangesOnly: boolean;
}

export function useHostIndexSearch(target: HostIndexSearchTarget) {
  const fieldId = useId();
  const clients = useAtomValue(sourceControlClientsAtom);
  const offered = clients.definitions.some((host) => host.indexSearch?.has(target.target));
  // A folder the local search found to be a plugin's stays one while its next query is pending.
  const folder =
    target.environmentId === null || target.cwd === null
      ? null
      : `${target.environmentId}\0${target.cwd}`;
  const [pluginFolder, setPluginFolder] = useState<string | null>(null);
  if (target.localChangesOnly && folder !== null && pluginFolder !== folder)
    setPluginFolder(folder);
  const query = target.target === "entries" ? hostEntriesQuery(target.query) : target.query;
  const asked =
    offered &&
    folder !== null &&
    pluginFolder === folder &&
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
  // An answer a newer query replaced on the server says nothing about this one.
  const settled = answer !== null && answer.status !== "superseded" ? answer : null;
  const host = settled?.provider === undefined ? undefined : clients.find(settled.provider);
  return {
    /** The host that answered, for its name and icon; none while no host serves the folder. */
    host: settled !== null && settled.status !== "none" ? host : undefined,
    source: settled?.status === "ok" ? settled.source : undefined,
    entries: settled?.status === "ok" ? settled.entries : NO_ENTRIES,
    matches: settled?.status === "ok" ? settled.matches : NO_MATCHES,
    truncated: settled?.status === "ok" && settled.truncated,
    /** Why the host has no results, to show beside its name; local results stand either way. */
    failure:
      settled?.status === "failed"
        ? (settled.detail ?? "")
        : asked && !result.isPending
          ? result.error
          : null,
    unsupported: settled?.status === "unsupported" ? (settled.unsupported ?? []) : null,
    isPending: asked && settled === null && result.error === null,
  };
}
