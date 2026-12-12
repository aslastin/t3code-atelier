import {
  pullRequestFiltersLeft,
  type PullRequestInvolvement,
  type PullRequestListFilters,
  type PullRequestListResult,
} from "@t3tools/contracts";

import type { PullRequestTabStatusSeed } from "~/components/RightPanelTabs";
import { pullRequestSurfaceId } from "~/rightPanelStore";
import {
  comparePullRequestsByRecency,
  filterPullRequestsByInvolvement,
  groupPullRequestsByInvolvement,
  matchesPullRequestFilters,
  matchesPullRequestQuery,
  partitionPullRequestsWithPriority,
  pullRequestEntryKey,
  pullRequestEntryViewer,
  rankPullRequestMatches,
  type EnvironmentPullRequestEntry,
  type PullRequestPartitionsSnapshot,
} from "./pullRequestList.logic";

export const pullRequestListEntryId = (target: Parameters<typeof pullRequestSurfaceId>[0]) =>
  pullRequestSurfaceId({ ...target, repository: target.repository.toLowerCase() });

/** The held rows narrowed to what the reader asked for, in the groups the list shows. */
export function pullRequestGroups({
  known,
  baseline,
  providers,
  viewers,
  involvement,
  localFilters,
  hasLocalFilters,
  baselineFilters = {},
  text,
  answeredLocally,
  baselineEmpty,
  held,
  authored,
  reviewing,
  partitionsWanted,
}: {
  known: ReadonlyArray<EnvironmentPullRequestEntry>;
  /** The text-free rows already loaded, or undefined when the typed filters cannot vet them. */
  baseline: ReadonlyArray<EnvironmentPullRequestEntry> | undefined;
  providers: PullRequestListResult["providers"];
  viewers: PullRequestListResult["viewers"];
  involvement: PullRequestInvolvement;
  localFilters: PullRequestListFilters;
  hasLocalFilters: boolean;
  /** The filters the baseline was read with, which a host plugin applied to it. */
  baselineFilters?: PullRequestListFilters;
  text: string;
  answeredLocally: boolean;
  baselineEmpty: boolean;
  held: PullRequestPartitionsSnapshot | undefined;
  authored: ReadonlyArray<EnvironmentPullRequestEntry> | undefined;
  reviewing: ReadonlyArray<EnvironmentPullRequestEntry> | undefined;
  partitionsWanted: boolean;
}) {
  const searchingHosts = new Set(
    providers.flatMap((provider) => (provider.searchesOnHost ? [provider.host] : [])),
  );
  const appliedByHost = new Map(
    providers.flatMap((provider) =>
      provider.appliesFilters === undefined ? [] : [[provider.host, provider.appliesFilters]],
    ),
  );
  // A host plugin's rows may match the filters it applied only by its meaning. The baseline
  // was read without the typed qualifiers, so only those it was read with are left to the host.
  const readWith = (name: keyof PullRequestListFilters) =>
    JSON.stringify(localFilters[name]) === JSON.stringify(baselineFilters[name]);
  const matchesLocalFilters = (entry: EnvironmentPullRequestEntry, answered = true) => {
    const applied = appliedByHost.get(entry.host);
    return matchesPullRequestFilters(
      entry,
      pullRequestFiltersLeft(localFilters, answered ? applied : applied?.filter(readWith)),
      pullRequestEntryViewer(entry, viewers),
    );
  };

  const narrowRows = (rows: ReadonlyArray<EnvironmentPullRequestEntry>, answered = true) => {
    const involvementEntries = filterPullRequestsByInvolvement(rows, viewers, involvement);
    return hasLocalFilters
      ? involvementEntries.filter((entry) => matchesLocalFilters(entry, answered))
      : involvementEntries;
  };

  const entries = (() => {
    const narrowedEntries = narrowRows(known);
    if (text.length === 0) {
      return narrowedEntries.toSorted(comparePullRequestsByRecency);
    }
    // Host text searches cover fields absent from rows, so do not narrow their matches locally.
    // Filter text locally while results are pending or when the host has no text search.
    const matched = narrowedEntries.filter(
      (entry) =>
        (answeredLocally && searchingHosts.has(entry.host)) || matchesPullRequestQuery(entry, text),
    );
    // Host search matches whole words, so it can miss loaded rows a partial word matches here.
    // Those follow the host's ranked answer rather than reshuffling it.
    const listed = new Set(matched.map(pullRequestEntryKey));
    const missed = narrowRows(baseline ?? [], false).filter(
      (entry) => !listed.has(pullRequestEntryKey(entry)) && matchesPullRequestQuery(entry, text),
    );
    return missed.length === 0 ? matched : [...matched, ...rankPullRequestMatches(missed, text)];
  })();

  const groups = (() => {
    if (involvement !== "all") return [{ key: "others" as const, label: "", entries }];
    if (baselineEmpty) {
      return groupPullRequestsByInvolvement(entries, viewers);
    }
    const narrow = (rows: ReadonlyArray<EnvironmentPullRequestEntry> | undefined) =>
      rows === undefined || !hasLocalFilters
        ? rows
        : rows.filter((entry) => matchesLocalFilters(entry));
    const narrowedAuthored = narrow(partitionsWanted ? (authored ?? held?.authored) : undefined);
    const narrowedReviewing = narrow(partitionsWanted ? (reviewing ?? held?.reviewing) : undefined);
    if (narrowedAuthored === undefined || narrowedReviewing === undefined) {
      return groupPullRequestsByInvolvement(entries, viewers);
    }
    return partitionPullRequestsWithPriority(entries, narrowedAuthored, narrowedReviewing);
  })();

  const listedPullRequestTabStatuses: Record<string, PullRequestTabStatusSeed> = Object.fromEntries(
    groups.flatMap((group) =>
      group.entries.map((entry) => [
        pullRequestSurfaceId(entry),
        { state: entry.state, isDraft: entry.isDraft },
      ]),
    ),
  );
  const entriesByStatsKey: ReadonlyMap<string, EnvironmentPullRequestEntry> = new Map(
    groups.flatMap((group) =>
      group.entries.map((entry) => [pullRequestEntryKey(entry), entry] as const),
    ),
  );
  const heldPullRequestsBySurface = new Map(
    groups.flatMap((group) =>
      group.entries.map((entry) => [pullRequestListEntryId(entry), entry] as const),
    ),
  );
  return {
    entries,
    listedPullRequestTabStatuses,
    groups,
    entriesByStatsKey,
    heldPullRequestsBySurface,
  };
}
