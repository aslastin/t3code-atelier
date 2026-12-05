import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  PullRequestChecksState,
  PullRequestListFilterName,
  PullRequestListFilters,
  PullRequestListRowField,
  PullRequestMergeMethod,
} from "./pullRequest.ts";
import { ChangeRequestState, SourceControlProviderKind } from "./sourceControl.ts";
import { VcsDriverKind } from "./vcs.ts";

// Atelier fork: plugins are folders under `<T3 home>/plugins/<id>/` with a declarative
// `plugin.json`. The server runs their commands; clients only see the summary below.

export const PLUGIN_PROTOCOL = "t3-plugin/1";
export const PLUGIN_MANIFEST_FILE_NAME = "plugin.json";

export const PluginKind = Schema.Literals(["vcs", "host"]);
export type PluginKind = typeof PluginKind.Type;

export const VcsPluginCheckpointStrategy = Schema.Literals(["native", "changed-files", "full"]);
export type VcsPluginCheckpointStrategy = typeof VcsPluginCheckpointStrategy.Type;

/** An argv array: no shell runs it, and a placeholder never splits into several arguments. */
const PluginArgv = Schema.Array(Schema.String.check(Schema.isMaxLength(4_096))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
);

export const VcsPluginCommands = Schema.Struct({
  status: PluginArgv,
  /** Only the checked-out branch, read far more often than `status` and without its work. */
  readHead: Schema.optionalKey(PluginArgv),
  listRefs: Schema.optionalKey(PluginArgv),
  commit: Schema.optionalKey(PluginArgv),
  push: Schema.optionalKey(PluginArgv),
  pull: Schema.optionalKey(PluginArgv),
  createWorktree: Schema.optionalKey(PluginArgv),
  removeWorktree: Schema.optionalKey(PluginArgv),
  /** Uncommitted changes as a patch, for writing a commit message. */
  diff: Schema.optionalKey(PluginArgv),
  /** Recent commit subjects, so written messages follow the repository's style. */
  log: Schema.optionalKey(PluginArgv),
  /** Starts a branch from the checkout and switches to it, keeping uncommitted changes. */
  createBranch: Schema.optionalKey(PluginArgv),
  /**
   * Switches the checkout to branch `{newRef}`, starting it from `{baseRef}` first when there is
   * none, for checking a change request out in the project folder.
   */
  checkoutBranch: Schema.optionalKey(PluginArgv),
  /** Renames a branch, such as a new worktree's temporary one once its thread has a name. */
  renameBranch: Schema.optionalKey(PluginArgv),
  /** Fetches a branch from the remote without touching the checkout, for "Start from remote". */
  fetchBase: Schema.optionalKey(PluginArgv),
  /** Brings the branches the plugin picks up to date from the remote, on the fetch interval. */
  fetchRemote: Schema.optionalKey(PluginArgv),
  /** Brings remote branches whose names start with `{refPrefix}` into `listRefs`. */
  fetchRefs: Schema.optionalKey(PluginArgv),
  /** Forgets the remote branches listed in `{refsFile}` without touching the server or checkout. */
  forgetRefs: Schema.optionalKey(PluginArgv),
  /** The patch from the merge base with `{baseRef}` to the checkout, for the diff panel. */
  diffBranch: Schema.optionalKey(PluginArgv),
  /** The branch's commits since `{baseRef}`, newest first, for the diff panel. */
  listCommits: Schema.optionalKey(PluginArgv),
  /** One commit's patch, for the diff panel. */
  diffCommit: Schema.optionalKey(PluginArgv),
  /** The revision the branch left `{baseRef}` at, for the unchanged lines around a change. */
  findMergeBase: Schema.optionalKey(PluginArgv),
  /** Renames a file or folder in the checkout, from the Files panel. */
  renamePath: Schema.optionalKey(PluginArgv),
  /** Checks an existing ref out into a new worktree, to bring back one that was removed. */
  attachWorktree: Schema.optionalKey(PluginArgv),
  listWorktrees: Schema.optionalKey(PluginArgv),
  captureCheckpoint: Schema.optionalKey(PluginArgv),
  diffCheckpoints: Schema.optionalKey(PluginArgv),
  restoreCheckpoint: Schema.optionalKey(PluginArgv),
  deleteCheckpoint: Schema.optionalKey(PluginArgv),
  listChangedFiles: Schema.optionalKey(PluginArgv),
  readFile: Schema.optionalKey(PluginArgv),
  /** Files that differ between two revisions, so `changed-files` snapshots on each compare. */
  listRevisionFiles: Schema.optionalKey(PluginArgv),
  /** Returns the staging area to the revision for the listed paths, after a rewind. */
  unstage: Schema.optionalKey(PluginArgv),
  /** The repository's remotes, which a host plugin's `remotes.match` claims it by. */
  listRemotes: Schema.optionalKey(PluginArgv),
});
export type VcsPluginCommands = typeof VcsPluginCommands.Type;
export type VcsPluginCommandName = keyof VcsPluginCommands;

export const VcsPluginManifest = Schema.Struct({
  protocol: Schema.Literal(PLUGIN_PROTOCOL),
  kind: Schema.Literal("vcs"),
  id: VcsDriverKind,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  icon: Schema.optionalKey(TrimmedNonEmptyString),
  check: PluginArgv,
  detect: Schema.Struct({
    // Not trimmed: a marker is matched as written, so the manifest's own check sees what it says.
    markers: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(8),
    ),
  }),
  /**
   * Strategies T3 may use, in order. By default, those the commands allow: `native`, then
   * `changed-files`; `full` must be listed. A name this server does not know is skipped.
   */
  checkpoints: Schema.optionalKey(Schema.Array(Schema.String)),
  commands: VcsPluginCommands,
});
export type VcsPluginManifest = typeof VcsPluginManifest.Type;

const PluginSvgFile = TrimmedNonEmptyString;

export const HostPluginCommands = Schema.Struct({
  createChangeRequest: Schema.optionalKey(PluginArgv),
  findByBranch: Schema.optionalKey(PluginArgv),
  findByNumber: Schema.optionalKey(PluginArgv),
  /** Marks a draft ready for review, for the Ready action. */
  markReady: Schema.optionalKey(PluginArgv),
  /** Merges with one of `merge.methods`, or has the host merge it once it can. */
  mergeChangeRequest: Schema.optionalKey(PluginArgv),
  /** Lists the repository's change requests for the Pull requests page. */
  listChangeRequests: Schema.optionalKey(PluginArgv),
  /** Finds labels by name, for the page's label filter. */
  listLabels: Schema.optionalKey(PluginArgv),
  /** Asks the host's index for files by name or path, for `@`; reads `{requestFile}`. */
  searchEntries: Schema.optionalKey(PluginArgv),
  /** Asks the host's index for matching lines, for project text search; reads `{requestFile}`. */
  searchContents: Schema.optionalKey(PluginArgv),
  /** Prints the text of `{path}` at `{ref}`: an exact revision or a named ref. */
  readFileAtRef: Schema.optionalKey(PluginArgv),
  /** Lists the checks of a change request's head, so a watch wakes when they finish. */
  listChecks: Schema.optionalKey(PluginArgv),
  /** Lists a change request's comments, so a watch wakes for new ones. */
  listComments: Schema.optionalKey(PluginArgv),
});
export type HostPluginCommands = typeof HostPluginCommands.Type;
export type HostPluginCommandName = keyof HostPluginCommands;

export const HostPluginListFilter = PullRequestListFilterName;
export type HostPluginListFilter = typeof HostPluginListFilter.Type;

/** How the host names a change request, as "pull request", "pull requests" and "PR". */
export const HostPluginChangeRequestTerms = Schema.Struct({
  singular: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  plural: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  shortLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(16)),
});
export type HostPluginChangeRequestTerms = typeof HostPluginChangeRequestTerms.Type;

export const HostPluginManifest = Schema.Struct({
  protocol: Schema.Literal(PLUGIN_PROTOCOL),
  kind: Schema.Literal("host"),
  id: SourceControlProviderKind,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  icon: Schema.optionalKey(PluginSvgFile),
  /** Marks links to the host's change requests; without it they use `icon`. */
  changeRequestIcon: Schema.optionalKey(PluginSvgFile),
  check: PluginArgv,
  /** The VCS kinds whose repositories the host serves, such as `git` or a VCS plugin's id. */
  vcs: Schema.Array(VcsDriverKind).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  remotes: Schema.Struct({
    /** Tested against each remote URL; its named groups become placeholders. */
    match: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024)),
  }),
  webUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
  changeRequestUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
  /** A file's page at a revision or ref, for a search result the plugin cannot read. */
  fileUrl: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024))),
  search: Schema.optionalKey(
    Schema.Struct({
      /** How often T3 Code may start an index command, across projects and clients. */
      requestsPerSecond: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
      ),
    }),
  ),
  changeRequest: Schema.optionalKey(HostPluginChangeRequestTerms),
  body: Schema.optionalKey(
    Schema.Struct({
      /** A Markdown file with guidance for writing in the host's format. */
      authoringHint: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
  commands: Schema.optionalKey(HostPluginCommands),
  /** What `listChangeRequests` applies itself; T3 Code applies the rest to the rows it prints. */
  list: Schema.optionalKey(
    Schema.Struct({
      filters: Schema.optionalKey(Schema.Array(HostPluginListFilter).check(Schema.isMaxLength(6))),
      search: Schema.optionalKey(Schema.Boolean),
      /** The row fields it prints; the others are unknown, and filters on them leave rows out. */
      reports: Schema.optionalKey(
        Schema.Array(PullRequestListRowField).check(Schema.isMaxLength(2)),
      ),
    }),
  ),
  merge: Schema.optionalKey(
    Schema.Struct({
      /** The methods `mergeChangeRequest` takes as `{method}`, the default first. */
      methods: Schema.Array(PullRequestMergeMethod).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(4),
      ),
      /**
       * The host writes the merge commit's message from the change request's text, so "Remove
       * agent credits when merging" cleans the body T3 Code opens a change request with.
       */
      messageFromBody: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** What `findByBranch` and `findByNumber` print beyond the required fields. */
  lookup: Schema.optionalKey(
    Schema.Struct({
      /** They print `conflicting`, so a watch wakes when the change request conflicts. */
      conflicting: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type HostPluginManifest = typeof HostPluginManifest.Type;

export type PluginManifest = VcsPluginManifest | HostPluginManifest;

/** The change request actions a host plugin's commands can turn on. */
export const HostPluginAction = Schema.Literals(["ready", "merge"]);
export type HostPluginAction = typeof HostPluginAction.Type;

/** What a host plugin's index answers: files by path for `@`, or matching lines. */
export const HostPluginSearchTarget = Schema.Literals(["entries", "contents"]);
export type HostPluginSearchTarget = typeof HostPluginSearchTarget.Type;

/**
 * What every client needs to recognize a host plugin's remotes and links and to draw its icons:
 * the manifest without its commands, with the icon files read in.
 */
export const HostPluginDefinitionData = Schema.Struct({
  id: SourceControlProviderKind,
  label: TrimmedNonEmptyString,
  vcs: Schema.Array(Schema.String),
  remoteMatch: Schema.String,
  webUrl: Schema.String,
  changeRequestUrl: Schema.String,
  changeRequest: Schema.optionalKey(HostPluginChangeRequestTerms),
  iconSvg: Schema.NullOr(Schema.String),
  changeRequestIconSvg: Schema.NullOr(Schema.String),
  fileUrl: Schema.optionalKey(Schema.String),
  /** What its index searches, once its check passed; a client asks it for nothing else. */
  search: Schema.optionalKey(Schema.Array(HostPluginSearchTarget)),
  /** What its commands let a client offer on a change request. */
  actions: Schema.optionalKey(Schema.Array(HostPluginAction)),
  /** Whether it reads a change request by number, which checking one out needs. */
  readsByNumber: Schema.optionalKey(Schema.Boolean),
  merge: Schema.optionalKey(
    Schema.Struct({
      methods: Schema.Array(PullRequestMergeMethod),
      messageFromBody: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /**
   * A watch can follow its change requests: `findByNumber` keeps their state current once their
   * branch is gone, so a merge is never missed. Beyond that, the events its commands and lookups
   * report: checks, comments and conflicts.
   */
  watch: Schema.optionalKey(
    Schema.Struct({
      checks: Schema.optionalKey(Schema.Boolean),
      comments: Schema.optionalKey(Schema.Boolean),
      conflicts: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type HostPluginDefinitionData = typeof HostPluginDefinitionData.Type;

// What each operation prints on stdout, when it is JSON. Fields T3 can infer are optional.
// Other commands print text: a patch, one subject per line, or a single revision.

export const PluginCheckOutput = Schema.Struct({
  version: Schema.String,
  problems: Schema.Array(Schema.String),
  /** The account the plugin's tools are signed in as, for Settings. */
  account: Schema.optionalKey(Schema.String),
});
export type PluginCheckOutput = typeof PluginCheckOutput.Type;

// Kept as printed: a name can start or end with a space.
const PluginPath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096));

export const VcsPluginStatusOutput = Schema.Struct({
  ref: Schema.NullOr(TrimmedNonEmptyString),
  /** The checked-out revision, so search also lists what the branch's commits changed. */
  revision: Schema.optionalKey(TrimmedNonEmptyString),
  /** The checked-out ref is the repository's default one. */
  default: Schema.optionalKey(Schema.Boolean),
  hasPrimaryRemote: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: PluginPath,
        insertions: Schema.optionalKey(NonNegativeInt),
        deletions: Schema.optionalKey(NonNegativeInt),
        /** A file the VCS does not track yet, so cleanup's tracked-changes rule ignores it. */
        untracked: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  hasUpstream: Schema.optionalKey(Schema.Boolean),
  aheadCount: Schema.optionalKey(NonNegativeInt),
  behindCount: Schema.optionalKey(NonNegativeInt),
  /** Commits on the branch that the default branch lacks: whether there is work to review. */
  aheadOfDefaultCount: Schema.optionalKey(NonNegativeInt),
});
export type VcsPluginStatusOutput = typeof VcsPluginStatusOutput.Type;

/** Null when HEAD is detached. */
export const VcsPluginHeadOutput = Schema.Struct({
  ref: Schema.NullOr(TrimmedNonEmptyString),
});

export const VcsPluginRefsOutput = Schema.Struct({
  refs: Schema.Array(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      current: Schema.optionalKey(Schema.Boolean),
      default: Schema.optionalKey(Schema.Boolean),
      remote: Schema.optionalKey(Schema.Boolean),
      remoteName: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
});
export type VcsPluginRefsOutput = typeof VcsPluginRefsOutput.Type;

export const VcsPluginCommitOutput = Schema.Struct({
  commitSha: Schema.optionalKey(TrimmedNonEmptyString),
  subject: Schema.optionalKey(TrimmedNonEmptyString),
});

export const VcsPluginPushOutput = Schema.Struct({
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  upstreamBranch: Schema.optionalKey(TrimmedNonEmptyString),
});

/** Defaults: pulled, onto the ref `status` reports. */
export const VcsPluginPullOutput = Schema.Struct({
  status: Schema.optionalKey(Schema.Literals(["pulled", "skipped_up_to_date"])),
  ref: Schema.optionalKey(TrimmedNonEmptyString),
  upstreamRef: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});

/** Only when the VCS named the new branch other than `{newRef}`. */
export const VcsPluginCreateWorktreeOutput = Schema.Struct({
  ref: Schema.optionalKey(TrimmedNonEmptyString),
});

export const VcsPluginListWorktreesOutput = Schema.Struct({
  worktrees: Schema.Array(
    Schema.Struct({
      path: PluginPath,
      /** The ref checked out there, so its branch can name the worktree. */
      ref: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
});

export const VcsPluginListRemotesOutput = Schema.Struct({
  remotes: Schema.Array(
    Schema.Struct({
      /** Defaults to `origin`. */
      name: Schema.optionalKey(TrimmedNonEmptyString),
      /** For a VCS without remote URLs, `<vcs id>://<repository>`. */
      url: TrimmedNonEmptyString,
    }),
  ),
});
export type VcsPluginListRemotesOutput = typeof VcsPluginListRemotesOutput.Type;

export const HostPluginCreateChangeRequestOutput = Schema.Struct({
  number: PositiveInt,
  url: TrimmedNonEmptyString,
});
export type HostPluginCreateChangeRequestOutput = typeof HostPluginCreateChangeRequestOutput.Type;

const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

// `Date.parse` alone takes "0", and rolls February 30 over to March.
const isIsoDateTime = (time: string) => {
  const match = ISO_DATE_TIME.exec(time);
  if (match === null || Number.isNaN(Date.parse(time))) return false;
  const [year, month, day] = match.slice(1, 4).map(Number) as [number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
};

const PluginTime = Schema.String.check(Schema.makeFilter(isIsoDateTime));

/** An optional field a host may print as null, read as absent. */
const NullAsAbsent = <Value extends Schema.Top>(value: Value) =>
  Schema.optionalKey(Schema.NullOr(value)).pipe(
    Schema.decodeTo(
      Schema.optionalKey(Schema.toType(value)),
      SchemaTransformation.transformOptional<Value["Type"], Value["Type"] | null>({
        decode: Option.filter((raw): raw is Value["Type"] => raw !== null),
        encode: (raw) => raw,
      }),
    ),
  );

const REASON_MAX_LENGTH = 200;

/** A longer reason is cut, ending in an ellipsis, instead of failing the whole read. */
const PluginReason = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isMaxLength(REASON_MAX_LENGTH)),
    SchemaTransformation.transform({
      decode: (reason) =>
        reason.length <= REASON_MAX_LENGTH
          ? reason
          : `${reason.slice(0, REASON_MAX_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, "")}…`,
      encode: (reason) => reason,
    }),
  ),
);

/** What `findByBranch` and `findByNumber` print. */
export const HostPluginFindByBranchOutput = Schema.NullOr(
  Schema.Struct({
    number: PositiveInt,
    url: TrimmedNonEmptyString,
    state: ChangeRequestState,
    title: Schema.optionalKey(Schema.String),
    /** The branch the change request targets, when the host says. */
    base: Schema.optionalKey(TrimmedNonEmptyString),
    /** Every file it changes with its line counts, for the totals and their split by kind. */
    files: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          path: TrimmedNonEmptyString,
          additions: NonNegativeInt,
          deletions: NonNegativeInt,
        }),
      ),
    ),
    /** ISO 8601, null as absent. Without them, T3 Code takes the moment it first saw a state. */
    updatedAt: Schema.optionalKey(Schema.NullOr(PluginTime)),
    mergedAt: Schema.optionalKey(Schema.NullOr(PluginTime)),
    closedAt: Schema.optionalKey(Schema.NullOr(PluginTime)),
    /** Open, but only a draft: `markReady` makes it ready for review. */
    draft: Schema.optionalKey(Schema.Boolean),
    /** Whether the host would merge it now. Without it, T3 Code offers no merge. */
    mergeable: Schema.optionalKey(Schema.Boolean),
    /** Why it cannot be merged now, in a few words, when `mergeable` is false. */
    mergeBlockedReason: NullAsAbsent(PluginReason),
    /** The commit at the head of the change request, which an agent's merge is checked against. */
    headSha: NullAsAbsent(TrimmedNonEmptyString),
    /**
     * The branch it is from, as `listChangeRequests` rows name it: checking it out fetches it.
     * Absent for one from another repository, whose branch this repository does not hold.
     */
    head: NullAsAbsent(TrimmedNonEmptyString),
    /** Open and conflicting with its base. Declare `lookup.conflicting` when printed. */
    conflicting: Schema.optionalKey(Schema.Boolean),
  }),
);
export type HostPluginFindByBranchOutput = typeof HostPluginFindByBranchOutput.Type;

/** The page's filters, as `listChangeRequests` reads them from `{filtersFile}`. */
export const HostPluginListFiltersFile = Schema.Struct({
  ...PullRequestListFilters.fields,
  query: Schema.optionalKey(Schema.String),
});
export type HostPluginListFiltersFile = typeof HostPluginListFiltersFile.Type;

const PluginLabel = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  /** Hex, with or without `#`. */
  color: NullAsAbsent(Schema.String.check(Schema.isMaxLength(32))),
});

/** What `listChangeRequests` prints: a page of rows, most recently updated first. */
export const HostPluginListChangeRequestsOutput = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      number: PositiveInt,
      url: TrimmedNonEmptyString,
      title: Schema.String,
      state: ChangeRequestState,
      author: Schema.Struct({
        login: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
        name: NullAsAbsent(Schema.String.check(Schema.isMaxLength(200))),
        avatarUrl: NullAsAbsent(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
      }),
      head: TrimmedNonEmptyString,
      base: TrimmedNonEmptyString,
      updatedAt: PluginTime,
      createdAt: NullAsAbsent(PluginTime),
      draft: NullAsAbsent(Schema.Boolean),
      /** A review is requested from the signed-in account and not given yet. */
      reviewRequested: NullAsAbsent(Schema.Boolean),
      /** `none` when no review decides it; absent when the host does not say. */
      review: NullAsAbsent(
        Schema.Literals(["approved", "changes-requested", "review-required", "none"]),
      ),
      checks: NullAsAbsent(PullRequestChecksState),
      labels: NullAsAbsent(Schema.Array(PluginLabel).check(Schema.isMaxLength(100))),
    }),
  ).check(Schema.isMaxLength(500)),
  /** Handed back as `{cursor}` for the next page; absent on the last one. */
  next: NullAsAbsent(Schema.String.check(Schema.isPattern(/^[\w.:~+-]{1,128}$/))),
});
export type HostPluginListChangeRequestsOutput = typeof HostPluginListChangeRequestsOutput.Type;

/** What `listLabels` prints: labels whose names match `{query}`, best first. */
export const HostPluginListLabelsOutput = Schema.Struct({
  labels: Schema.Array(PluginLabel).check(Schema.isMaxLength(500)),
});
export type HostPluginListLabelsOutput = typeof HostPluginListLabelsOutput.Type;

/** Text options of a search; a command names the ones it could not honor for a query. */
export const HostPluginSearchOption = Schema.Literals(["caseSensitive", "wholeWord", "regex"]);
export type HostPluginSearchOption = typeof HostPluginSearchOption.Type;

const HostPluginIndexFields = {
  /** The ref the index follows, such as `main`. */
  ref: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  /** The revision the index held for this answer, when it can name one. */
  indexRevision: NullAsAbsent(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  /** More matched than was printed. */
  truncated: Schema.optionalKey(Schema.Boolean),
};

/** What `searchEntries` prints: files, by path from the repository root. */
export const HostPluginSearchEntriesOutput = Schema.Struct({
  ...HostPluginIndexFields,
  entries: Schema.Array(Schema.Struct({ path: PluginPath })),
});
export type HostPluginSearchEntriesOutput = typeof HostPluginSearchEntriesOutput.Type;

/** What `searchContents` prints. With `unsupported`, the host's results are not shown. */
export const HostPluginSearchContentsOutput = Schema.Struct({
  ...HostPluginIndexFields,
  unsupported: Schema.optionalKey(Schema.Array(HostPluginSearchOption)),
  matches: Schema.Array(
    Schema.Struct({
      path: PluginPath,
      line: PositiveInt,
      text: Schema.String,
      /** Where the query matched in `text`, as `[start, end)` counted in characters. */
      ranges: Schema.optionalKey(Schema.Array(Schema.Tuple([NonNegativeInt, NonNegativeInt]))),
    }),
  ),
});
export type HostPluginSearchContentsOutput = typeof HostPluginSearchContentsOutput.Type;
/**
 * What `listChecks` prints: the checks the change request's head has reported. One the host has
 * not started is left out, so T3 Code never waits on one that may never run.
 */
export const HostPluginListChecksOutput = Schema.Array(
  Schema.Struct({
    name: TrimmedNonEmptyString,
    status: Schema.Literals(["pending", "success", "failure", "cancelled", "skipped", "neutral"]),
    /** Whether merging waits for it. Without any, every check counts. */
    required: Schema.optionalKey(Schema.Boolean),
    url: NullAsAbsent(TrimmedNonEmptyString),
    description: NullAsAbsent(PluginReason),
  }),
);
export type HostPluginListChecksOutput = typeof HostPluginListChecksOutput.Type;

/** What `listComments` prints: the change request's published comments, the oldest first. */
export const HostPluginListCommentsOutput = Schema.Array(
  Schema.Struct({
    /** Stays the same when the comment is edited. */
    id: TrimmedNonEmptyString,
    /** The author's login, which tells the account's own comments apart. */
    author: TrimmedNonEmptyString,
    body: Schema.String,
    createdAt: PluginTime,
    editedAt: Schema.optionalKey(Schema.NullOr(PluginTime)),
    url: NullAsAbsent(TrimmedNonEmptyString),
    /** For a comment on a line: the file it is on. */
    path: NullAsAbsent(TrimmedNonEmptyString),
  }),
);
export type HostPluginListCommentsOutput = typeof HostPluginListCommentsOutput.Type;

export const VcsPluginListCommitsOutput = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      revision: TrimmedNonEmptyString,
      /** The revision the commit's patch starts from, for the unchanged lines around a change. */
      parent: Schema.optionalKey(TrimmedNonEmptyString),
      subject: Schema.String,
      /** ISO 8601, so the commit menu can say how long ago. */
      time: PluginTime,
    }),
  ),
});

export const VcsPluginChangedFileStatus = Schema.Literals(["modified", "added", "deleted"]);
export type VcsPluginChangedFileStatus = typeof VcsPluginChangedFileStatus.Type;

export const VcsPluginListChangedFilesOutput = Schema.Struct({
  /** The revision the paths changed from; `readFile` reads unchanged files there. */
  revision: TrimmedNonEmptyString,
  files: Schema.Array(
    Schema.Struct({
      path: PluginPath,
      status: VcsPluginChangedFileStatus,
      /** The file at `revision` is executable, so a restored copy is too. */
      executable: Schema.optionalKey(Schema.Boolean),
      /** The path at `revision` is a symbolic link, and `readFile` prints its target. */
      symlink: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type VcsPluginListChangedFilesOutput = typeof VcsPluginListChangedFilesOutput.Type;

/** A regular file, an executable one, or a symbolic link, as Git writes them. */
const VcsPluginFileMode = Schema.Literals(["100644", "100755", "120000"]);

export const VcsPluginListRevisionFilesOutput = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: PluginPath,
      status: VcsPluginChangedFileStatus,
      /**
       * Only commits that came from elsewhere changed the file, such as a pull, none made in this
       * checkout: a turn's changes leave it out, as Git's leave out what a fetch brought in.
       */
      external: Schema.optionalKey(Schema.Boolean),
      /** Git's mode at each revision where the file exists there, so a mode change shows. */
      fromMode: Schema.optionalKey(VcsPluginFileMode),
      toMode: Schema.optionalKey(VcsPluginFileMode),
    }),
  ),
});
export type VcsPluginListRevisionFilesOutput = typeof VcsPluginListRevisionFilesOutput.Type;

// What clients see.

export const PluginStatus = Schema.Literals([
  "checking",
  "available",
  "unavailable",
  "invalid",
  "disabled",
]);
export type PluginStatus = typeof PluginStatus.Type;

export const PluginSummary = Schema.Struct({
  /** The manifest id, or the folder name when the manifest cannot be read. */
  id: TrimmedNonEmptyString,
  kind: PluginKind,
  label: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  status: PluginStatus,
  version: Schema.NullOr(Schema.String),
  /** The account its tools are signed in as, when `check` says. */
  account: Schema.optionalKey(Schema.String),
  /** Manifest errors and the problems `check` printed, for Settings. */
  problems: Schema.Array(Schema.String),
  /** Parts of the manifest this server ignored, such as an unknown command or a typo in one. */
  notes: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Projects in a subfolder of this plugin's repository whose turns get no checkpoint: the
   * plugin offers only native snapshots, and those cover the whole repository.
   */
  uncheckpointedProjects: Schema.optionalKey(
    Schema.Array(Schema.Struct({ projectId: TrimmedNonEmptyString, title: Schema.String })),
  ),
  /** The last operation that failed, such as output that broke the contract. */
  lastError: Schema.NullOr(
    Schema.Struct({ operation: Schema.String, message: Schema.String, at: IsoDateTime }),
  ),
  /** SVG markup from the plugin folder, shown as an image. */
  iconSvg: Schema.NullOr(Schema.String),
  /** A VCS plugin's strategies; empty for a host plugin. */
  checkpoints: Schema.Array(VcsPluginCheckpointStrategy),
  /** False for a host plugin. */
  supportsWorktrees: Schema.Boolean,
  /** A host plugin's definition, so the client that changed it knows the host at once. */
  host: Schema.optionalKey(HostPluginDefinitionData),
  checkedAt: Schema.NullOr(IsoDateTime),
});
export type PluginSummary = typeof PluginSummary.Type;

export const PluginListResult = Schema.Struct({
  /** VCS plugins. */
  plugins: Schema.Array(PluginSummary),
  /** Host plugins, apart from `plugins` so a client that predates them still reads that list. */
  hosts: Schema.optionalKey(Schema.Array(PluginSummary)),
  /** Where the server keeps plugins, so Settings can say where they went. */
  directory: Schema.String,
});
export type PluginListResult = typeof PluginListResult.Type;

export const PluginListInput = Schema.Struct({});
export const PluginImportInput = Schema.Struct({
  /** A folder on the environment's machine. */
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
  /** The kind the importer asked for: a folder holding the other kind is refused. */
  kind: Schema.optionalKey(PluginKind),
});
export type PluginImportInput = typeof PluginImportInput.Type;
export const PluginIdInput = Schema.Struct({ id: TrimmedNonEmptyString });
export type PluginIdInput = typeof PluginIdInput.Type;
export const PluginSetEnabledInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type PluginSetEnabledInput = typeof PluginSetEnabledInput.Type;

export class PluginError extends Schema.TaggedError<PluginError>()("PluginError", {
  operation: Schema.String,
  pluginId: Schema.optional(Schema.String),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
