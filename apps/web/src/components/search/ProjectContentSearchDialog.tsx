import { Spinner } from "~/components/ui/spinner";
import { AuthFilesystemReadScope, type ProjectContentMatch } from "@t3tools/contracts";

import { plural, T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { useActiveProjectTarget, type ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useRenderedAppearance, useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useHostIndexSearch } from "~/state/hostSearch";
import { useProjectContentSearch } from "~/state/queries";
import { readEnvironmentScope } from "~/state/session";

import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { HostPluginIcon } from "../HostPluginIcon";
import { useHostFileOpener } from "../hostSearch/useHostFileOpener";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle } from "../ui/toggle";
import { appendNewMatches, selectionAfterLocalRows } from "./ProjectContentSearchDialog.logic";
import { HighlightedSearchLine } from "./HighlightedSearchLine";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ProjectContentSearchDialogProps {
  readonly onOpenChange: (open: boolean) => void;
}

/** Syntax-highlighting all 500 result rows at once stalls the UI. */
const VISIBLE_MATCH_WINDOW = 100;
/** Atelier fork: lines asked of a host's index; the changed files' matches come first. */
const HOST_MATCH_LIMIT = 100;
const HOST_MATCH_MAX_LIMIT = 500;
// Forced colors drop the accent background, so the selected row gets an outline there.
const SELECTED_ROW_CLASS =
  "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2";

interface MatchGroup {
  readonly path: string;
  readonly matches: ReadonlyArray<ProjectContentMatch & { readonly resultIndex: number }>;
}

function splitPath(path: string): { readonly name: string; readonly directory: string } {
  const separator = path.lastIndexOf("/");
  return separator === -1
    ? { name: path, directory: "" }
    : { name: path.slice(separator + 1), directory: path.slice(0, separator) };
}

function groupMatches(
  matches: ReadonlyArray<ProjectContentMatch>,
  firstResultIndex = 0,
): MatchGroup[] {
  const groups = new Map<string, Array<ProjectContentMatch & { readonly resultIndex: number }>>();
  matches.forEach((match, index) => {
    const group = groups.get(match.path);
    const indexedMatch = { ...match, resultIndex: firstResultIndex + index };
    if (group) {
      group.push(indexedMatch);
    } else {
      groups.set(match.path, [indexedMatch]);
    }
  });
  return [...groups].map(([path, groupedMatches]) => ({ path, matches: groupedMatches }));
}

function SearchOptionButton(props: {
  readonly active: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          aria-label={props.label}
          disabled={props.disabled}
          pressed={props.active}
          size="segmented"
          variant="segmented"
          onMouseDown={(event) => event.preventDefault()}
          onClick={props.onClick}
        />
      }
      label={props.label}
    >
      <span className="font-mono">{props.children}</span>
    </SharedTooltipTrigger>
  );
}

function EmptyContentSearchDialog() {
  const gt = useGT();
  return (
    <CommandPaletteContent
      aria-label={gt`Search project contents`}
      escapeLabel={gt`Back`}
      footerActionLabel={gt`Open file`}
      inputProps={{ disabled: true, placeholder: gt`Search project contents…` }}
      mode="none"
      panelSize="fill"
      testId="project-content-search"
      value=""
    >
      <p className="m-auto px-6 text-center text-muted-foreground text-sm">
        <T>Open a project to search its files.</T>
      </p>
    </CommandPaletteContent>
  );
}

const scrollSelectedRowIntoView = (row: HTMLElement | null) => {
  row?.scrollIntoView({ block: "nearest" });
};

function OpenContentSearchDialog(props: {
  readonly onOpenChange: (open: boolean) => void;
  readonly target: ActiveProjectTarget;
}) {
  const { target } = props;
  const gt = useGT();
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const renderedAppearance = useRenderedAppearance();
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [scrollSelectionIntoView, setScrollSelectionIntoView] = useState(true);

  const [visibleCount, setVisibleCount] = useState(VISIBLE_MATCH_WINDOW);

  const search = useProjectContentSearch(
    {
      environmentId: target.environmentId,
      cwd: target.cwd,
      query,
      caseSensitive,
      wholeWord,
      useRegex,
    },
    messages,
  );
  const canOpenMatches = search.canReadFiles && !search.isPending && search.error === null;
  // Atelier fork: published lines from the host's index, below the changed files' own.
  const hosted = useHostIndexSearch({
    environmentId: target.environmentId,
    cwd: target.cwd,
    target: "contents",
    query: search.hasQuery ? search.searchedQuery : null,
    limit: HOST_MATCH_LIMIT,
    maxLimit: HOST_MATCH_MAX_LIMIT,
    caseSensitive,
    wholeWord,
    useRegex,
  });
  const [shown, setShown] = useState({
    key: search.resultKey,
    from: search.matches,
    unreadFiles: search.unreadFiles,
    matches: search.matches,
  });
  if (shown.from !== search.matches) {
    // Atelier fork: a search that goes on reading changed files keeps the rows it showed, until
    // its query is cleared or file access is gone.
    const continued =
      shown.key === search.resultKey &&
      shown.unreadFiles > 0 &&
      search.hasQuery &&
      search.canReadFiles;
    const next = continued ? appendNewMatches(shown.matches, search.matches) : search.matches;
    setShown({
      key: search.resultKey,
      from: search.matches,
      unreadFiles: search.unreadFiles,
      matches: next,
    });
    const selection = selectionAfterLocalRows(selectedIndex, {
      before: shown.matches.length,
      after: next.length,
      published: hosted.matches.length + (hosted.more === null ? 0 : 1),
      replaced: !continued,
    });
    if (selection !== selectedIndex) setSelectedIndex(selection);
    if (!continued) {
      setScrollSelectionIntoView(true);
      setVisibleCount(VISIBLE_MATCH_WINDOW);
    }
  }
  const matches = shown.matches;
  // While a typing pause is pending, the published rows still answer the previous text.
  const hostRowsCurrent = query === search.searchedQuery && !hosted.isPending;
  const openHostFile = useHostFileOpener();
  // The row past the published lines: more of them to ask for, on their way, or not shown.
  const moreIndex = matches.length + hosted.matches.length;
  const rowCount = moreIndex + (hosted.more === null ? 0 : 1);
  if (selectedIndex >= visibleCount) {
    setVisibleCount(selectedIndex + VISIBLE_MATCH_WINDOW);
  }
  const visibleMatches = matches.slice(0, visibleCount);
  const groups = groupMatches(visibleMatches);
  const matchCounts = new Map<string, number>();
  for (const { path } of matches) {
    matchCounts.set(path, (matchCounts.get(path) ?? 0) + 1);
  }
  const hostGroups = groupMatches(
    hosted.matches.slice(0, Math.max(0, visibleCount - matches.length)),
    matches.length,
  );
  const hostMatchCounts = new Map<string, number>();
  for (const { path } of hosted.matches) {
    hostMatchCounts.set(path, (hostMatchCounts.get(path) ?? 0) + 1);
  }
  const hostLabel = hosted.host?.label;
  // Still asking counts only where the local search says the host has something to add.
  const showsHost = hostLabel !== undefined || (hosted.isPending && search.localChangesOnly);

  const observeLoadMoreSentinel = (sentinel: HTMLElement | null) => {
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisibleCount((current) => current + VISIBLE_MATCH_WINDOW);
      }
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  };

  const openMatch = (match: ProjectContentMatch) => {
    if (!canOpenMatches || !readEnvironmentScope(target.environmentId, AuthFilesystemReadScope)) {
      return;
    }
    props.onOpenChange(false);
    useRightPanelStore.getState().openFile(target.threadRef, match.path, match.lineNumber);
  };
  const openHostMatch = (match: ProjectContentMatch) => {
    if (hosted.source === undefined || !hostRowsCurrent) return;
    props.onOpenChange(false);
    openHostFile(target.threadRef, hosted.source, {
      path: match.path,
      snippet: {
        lineNumber: match.lineNumber,
        lineContent: match.lineContent,
        matchRanges: match.matchRanges,
      },
    });
  };
  const openRow = (index: number) => {
    const local = matches[index];
    if (local) {
      if (canOpenMatches) openMatch(local);
      return;
    }
    const published = hosted.matches[index - matches.length];
    if (published) openHostMatch(published);
    else if (index === moreIndex && hosted.more === "ask" && hostRowsCurrent) hosted.showMore();
  };
  const optionLabels = {
    caseSensitive: gt`Match case`,
    wholeWord: gt`Match whole word`,
    regex: gt`Use regular expression`,
  };
  const renderGroup = (group: MatchGroup, open: (match: ProjectContentMatch) => void) => {
    const path = splitPath(group.path);
    return (
      // One path can have matches in both sources.
      <section className="pb-2" key={`${open === openMatch ? "local" : "host"}:${group.path}`}>
        <div className="sticky top-0 z-10 flex h-8 items-center gap-2 bg-popover/95 px-3 text-xs backdrop-blur-sm">
          <PierreEntryIcon
            pathValue={group.path}
            kind="file"
            theme={resolvedTheme}
            className="size-3.5"
          />
          <span className="font-medium text-foreground">{path.name}</span>
          {path.directory ? (
            <span className="min-w-0 truncate text-muted-foreground">{path.directory}</span>
          ) : null}
          <span className="ml-auto rounded-full bg-muted px-1.5 py-0.5 tabular-nums text-3xs text-muted-foreground">
            {(open === openMatch ? matchCounts : hostMatchCounts).get(group.path)}
          </span>
        </div>
        {group.matches.map((match) => (
          <button
            type="button"
            key={`${match.path}:${match.lineNumber}:${match.resultIndex}`}
            ref={
              scrollSelectionIntoView && match.resultIndex === selectedIndex
                ? scrollSelectedRowIntoView
                : undefined
            }
            className={cn(
              "flex min-h-7 w-full min-w-0 scroll-mt-2 items-start gap-3 px-3 py-1.5 text-left font-mono text-xs hover:bg-accent/60 disabled:pointer-events-none",
              match.resultIndex === selectedIndex && SELECTED_ROW_CLASS,
            )}
            disabled={open === openMatch ? !canOpenMatches : !hostRowsCurrent}
            onMouseEnter={() => {
              setScrollSelectionIntoView(false);
              setSelectedIndex(match.resultIndex);
            }}
            onClick={() => open(match)}
          >
            <span className="w-10 shrink-0 text-right tabular-nums text-muted-foreground/70">
              {match.lineNumber}
            </span>
            {/* The whole line, wrapped: a match far into a long line stays in view. */}
            <span className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
              <HighlightedSearchLine match={match} path={group.path} theme={renderedAppearance} />
            </span>
          </button>
        ))}
      </section>
    );
  };
  const fileCount = matchCounts.size;
  const showSearchStatus =
    search.canReadFiles &&
    (search.hasQuery || search.isPending || search.error !== null || search.invalidRegex);

  return (
    <CommandPaletteContent
      aria-label={gt`Search file contents in ${{ project: target.projectName }}`}
      escapeLabel={gt`Back`}
      footerActionLabel={gt`Open file`}
      inputAccessory={
        <div className="absolute inset-e-2.5 top-1/2 flex shrink-0 -translate-y-1/2 items-center gap-0.5 rounded-lg border bg-muted/30 p-0.5">
          <SearchOptionButton
            active={caseSensitive}
            disabled={!search.canReadFiles}
            label={gt`Match case`}
            onClick={() => {
              setCaseSensitive((current) => !current);
              setSelectedIndex(0);
            }}
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- match-case glyph; the label carries the meaning */}
            {"Aa"}
          </SearchOptionButton>
          <SearchOptionButton
            active={wholeWord}
            disabled={!search.canReadFiles}
            label={gt`Match whole word`}
            onClick={() => {
              setWholeWord((current) => !current);
              setSelectedIndex(0);
            }}
          >
            <span className="underline decoration-2 underline-offset-2">ab</span>
          </SearchOptionButton>
          <SearchOptionButton
            active={useRegex}
            disabled={!search.canReadFiles}
            label={gt`Use regular expression`}
            onClick={() => {
              setUseRegex((current) => !current);
              setSelectedIndex(0);
            }}
          >
            .*
          </SearchOptionButton>
        </div>
      }
      inputProps={{
        className: "pe-30",
        disabled: !search.canReadFiles,
        placeholder: gt`Search in ${{ project: target.projectName }}`,
        onKeyDown: (event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown" && rowCount > 0) {
            event.preventDefault();
            setScrollSelectionIntoView(true);
            setSelectedIndex((current) => (current + 1) % rowCount);
          } else if (event.key === "ArrowUp" && rowCount > 0) {
            event.preventDefault();
            setScrollSelectionIntoView(true);
            setSelectedIndex((current) => (current - 1 + rowCount) % rowCount);
          } else if (event.key === "Enter") {
            event.preventDefault();
            openRow(selectedIndex);
          }
        },
      }}
      mode="none"
      onValueChange={(value) => {
        setQuery(value);
        setSelectedIndex(0);
      }}
      panelSize="fill"
      testId="project-content-search"
      value={query}
    >
      {showSearchStatus ? (
        <div className="flex h-9 shrink-0 items-center border-b px-3 text-xs text-muted-foreground">
          {search.isPending ? (
            <span className="flex items-center gap-2">
              <Spinner size="sm" /> <T>Searching…</T>
            </span>
          ) : search.error ? (
            <span className="text-destructive">{search.error}</span>
          ) : search.invalidRegex ? (
            <span className="text-destructive">
              <T>Invalid regular expression</T>
            </span>
          ) : search.localChangesOnly ? (
            // Atelier fork: a VCS plugin's repository, where only the changed files are searched.
            search.unreadFiles > 0 ? (
              gt`${{ results: matches.length.toLocaleString() }} ${plural({ resultCount: matches.length }, { one: "result", other: "results" })} so far, ${{ files: search.unreadFiles.toLocaleString() }} changed ${plural({ fileCount: search.unreadFiles }, { one: "file", other: "files" })} not read yet`
            ) : search.truncated ? (
              gt`${{ results: matches.length.toLocaleString() }}+ results in ${{ files: fileCount.toLocaleString() }} changed ${plural({ fileCount }, { one: "file", other: "files" })}`
            ) : (
              gt`${{ results: matches.length.toLocaleString() }} ${plural({ resultCount: matches.length }, { one: "result", other: "results" })} in ${{ files: fileCount.toLocaleString() }} changed ${plural({ fileCount }, { one: "file", other: "files" })}`
            )
          ) : search.truncated ? (
            gt`${{ results: matches.length.toLocaleString() }}+ results in ${{ files: fileCount.toLocaleString() }} ${plural({ fileCount }, { one: "file", other: "files" })}`
          ) : (
            gt`${{ results: matches.length.toLocaleString() }} ${plural({ resultCount: matches.length }, { one: "result", other: "results" })} in ${{ files: fileCount.toLocaleString() }} ${plural({ fileCount }, { one: "file", other: "files" })}`
          )}
        </div>
      ) : null}

      {matches.length === 0 && !showsHost ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {search.isCheckingAccess
            ? gt`Checking file access…`
            : !search.canReadFiles
              ? search.error
              : search.hasQuery && !search.isPending && !search.error
                ? search.unreadFiles > 0
                  ? gt`No results so far. ${{ files: search.unreadFiles.toLocaleString() }} changed ${plural({ fileCount: search.unreadFiles }, { one: "file", other: "files" })} not read yet.`
                  : search.localChangesOnly
                    ? search.truncated
                      ? gt`No results in the changed files searched. The search stopped at its limit.`
                      : gt`No results in changed files. Only changed files are searched here.`
                    : gt`No results found.`
                : gt`Type to search across your project.`}
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1" scrollFade>
          <div className="py-2">
            {groups.map((group) => renderGroup(group, openMatch))}
            {showsHost ? (
              <div className="flex min-h-8 items-center gap-2 border-t px-3 py-1 text-xs text-muted-foreground">
                {hostLabel === undefined ? (
                  <span className="flex items-center gap-2">
                    <Spinner size="sm" /> <T>Searching published files…</T>
                  </span>
                ) : (
                  <>
                    {hosted.host?.iconSvg ? (
                      <HostPluginIcon svg={hosted.host.iconSvg} className="size-3.5" />
                    ) : null}
                    <span className="shrink-0 font-medium text-foreground">
                      {gt`Published on ${{ host: hostLabel }}`}
                    </span>
                    {hosted.source ? (
                      <span className="shrink-0 font-mono">
                        {hosted.source.indexRevision === undefined
                          ? hosted.source.ref
                          : `${hosted.source.ref} · ${hosted.source.indexRevision}`}
                      </span>
                    ) : null}
                    <span
                      className={cn(
                        "ml-auto min-w-0 truncate",
                        hosted.failure !== null && "text-destructive",
                      )}
                    >
                      {hosted.failure !== null
                        ? gt`${{ host: hostLabel }} search failed: ${{ detail: hosted.failure }}`
                        : hosted.unsupported !== null
                          ? gt`${{ host: hostLabel }} cannot search with: ${{ options: hosted.unsupported.map((option) => optionLabels[option]).join(", ") }}`
                          : hosted.truncated
                            ? gt`${{ results: hosted.matches.length.toLocaleString() }}+ results`
                            : gt`${{ results: hosted.matches.length.toLocaleString() }} ${plural({ resultCount: hosted.matches.length }, { one: "result", other: "results" })}`}
                    </span>
                  </>
                )}
              </div>
            ) : null}
            {hostGroups.map((group) => renderGroup(group, openHostMatch))}
            {hosted.more !== null && moreIndex <= visibleCount ? (
              <button
                type="button"
                ref={
                  scrollSelectionIntoView && selectedIndex === moreIndex
                    ? scrollSelectedRowIntoView
                    : undefined
                }
                className={cn(
                  "flex min-h-7 w-full scroll-mt-2 items-center py-1.5 ps-16 pe-3 text-left text-xs hover:bg-accent/60 disabled:pointer-events-none",
                  hosted.more !== "ask" && "text-muted-foreground",
                  selectedIndex === moreIndex && SELECTED_ROW_CLASS,
                )}
                disabled={hosted.more !== "ask" || !hostRowsCurrent}
                onMouseEnter={() => {
                  setScrollSelectionIntoView(false);
                  setSelectedIndex(moreIndex);
                }}
                onClick={hosted.showMore}
              >
                {hosted.more === "ask"
                  ? gt`Show more results`
                  : hosted.more === "loading"
                    ? gt`Searching published files…`
                    : gt`More results match. Narrow the search to see them.`}
              </button>
            ) : null}
            {moreIndex > visibleCount ? (
              <div ref={observeLoadMoreSentinel} className="h-8" aria-hidden="true" />
            ) : null}
          </div>
        </ScrollArea>
      )}
    </CommandPaletteContent>
  );
}

export function ProjectContentSearchDialog(props: ProjectContentSearchDialogProps) {
  const target = useActiveProjectTarget();

  return target ? (
    <OpenContentSearchDialog
      key={`${target.environmentId}:${target.cwd}`}
      onOpenChange={props.onOpenChange}
      target={target}
    />
  ) : (
    <EmptyContentSearchDialog />
  );
}
