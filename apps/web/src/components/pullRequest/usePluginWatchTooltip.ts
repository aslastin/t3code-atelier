import type { SourceControlDefinition } from "@t3tools/client-runtime/source-control-clients";
import { select, useGT, useLocale } from "gt-react";

import { changeRequestTermKind } from "./changeRequestTerm";

/**
 * Atelier fork: what a watch on a host plugin's change request wakes the agent for, naming only
 * the events the plugin reports. Null for a built-in host, whose watch reports them all.
 */
export function usePluginWatchTooltip(
  host: Pick<
    SourceControlDefinition,
    "changeRequestsOpenInBrowser" | "pluginWatch" | "changeRequest"
  >,
  clickToStop: boolean,
): string | null {
  const gt = useGT();
  const locale = useLocale();
  if (host.changeRequestsOpenInBrowser !== true) return null;
  const watch = host.pluginWatch;
  const events = new Intl.ListFormat(locale, { type: "disjunction" }).format([
    ...(watch?.checks ? [gt`checks finish`] : []),
    ...(watch?.comments ? [gt`someone comments`] : []),
    ...(watch?.conflicts ? [gt`the branch conflicts`] : []),
    gt`${select(
      { term: changeRequestTermKind(host.changeRequest) },
      {
        mr: "the merge request is merged or closed",
        cr: "the change request is merged or closed",
        other: "the pull request is merged or closed",
      },
    )}`,
  ]);
  return clickToStop
    ? gt`Watching: the agent wakes when ${{ events }}. Click to stop.`
    : gt`Watching: the agent wakes when ${{ events }}`;
}
