import {
  HostPluginCommands,
  HostPluginManifest,
  PLUGIN_MANIFEST_FILE_NAME,
  VcsPluginCommands,
  VcsPluginManifest,
  type HostPluginCommandName,
  type PluginKind,
  type PluginManifest,
  type VcsPluginCheckpointStrategy,
  type VcsPluginCommandName,
} from "@t3tools/contracts";
import {
  CHANGE_REQUEST_URL_PLACEHOLDERS,
  FILE_URL_PLACEHOLDERS,
  changeRequestUrlReadsBack,
  compileRemoteMatch,
  hostPluginWebUrl,
  templatePlaceholders,
} from "@t3tools/source-control-core/shared/hostPlugin";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export type ManifestCommandName = VcsPluginCommandName | HostPluginCommandName | "check";

/** Placeholders each command may use; any other `{name}` is a manifest error. */
export const COMMAND_PLACEHOLDERS: Readonly<Record<ManifestCommandName, ReadonlyArray<string>>> = {
  check: [],
  status: ["repositoryRoot"],
  readHead: ["repositoryRoot"],
  listRefs: ["repositoryRoot"],
  commit: ["repositoryRoot", "messageFile", "pathsFile"],
  diff: ["repositoryRoot", "pathsFile", "ignoreWhitespace"],
  log: ["repositoryRoot"],
  createBranch: ["repositoryRoot", "newRef"],
  checkoutBranch: ["repositoryRoot", "newRef", "baseRef"],
  renameBranch: ["repositoryRoot", "oldRef", "newRef"],
  fetchBase: ["repositoryRoot", "ref"],
  fetchRemote: ["repositoryRoot"],
  fetchRefs: ["repositoryRoot", "refPrefix"],
  forgetRefs: ["repositoryRoot", "refsFile"],
  diffBranch: ["repositoryRoot", "baseRef", "ignoreWhitespace"],
  listCommits: ["repositoryRoot", "baseRef"],
  diffCommit: ["repositoryRoot", "revision", "ignoreWhitespace"],
  findMergeBase: ["repositoryRoot", "baseRef"],
  renamePath: ["repositoryRoot", "oldPath", "newPath"],
  push: ["repositoryRoot"],
  pull: ["repositoryRoot"],
  createWorktree: ["repositoryRoot", "worktreePath", "newRef", "baseRef"],
  removeWorktree: ["repositoryRoot", "worktreePath", "force", "keepRef"],
  attachWorktree: ["repositoryRoot", "worktreePath", "ref"],
  listWorktrees: ["repositoryRoot"],
  captureCheckpoint: ["repositoryRoot"],
  diffCheckpoints: ["repositoryRoot", "fromRevision", "toRevision"],
  restoreCheckpoint: ["repositoryRoot", "revision"],
  deleteCheckpoint: ["repositoryRoot", "revision"],
  listChangedFiles: ["repositoryRoot"],
  readFile: ["repositoryRoot", "revision", "path"],
  listRevisionFiles: ["repositoryRoot", "fromRevision", "toRevision"],
  unstage: ["repositoryRoot", "pathsFile"],
  listRemotes: ["repositoryRoot"],
  // A host's commands also take the named groups of its `remotes.match`.
  createChangeRequest: ["remoteBranch", "base", "title", "bodyFile", "draft"],
  findByBranch: ["remoteBranch"],
  findByNumber: ["number"],
  markReady: ["number"],
  mergeChangeRequest: ["number", "method", "headSha"],
  listChangeRequests: ["state", "involvement", "limit", "filtersFile", "cursor", "path"],
  listLabels: ["query", "limit"],
  searchEntries: ["requestFile"],
  searchContents: ["requestFile"],
  readFileAtRef: ["path", "ref"],
  listChecks: ["number"],
  listComments: ["number"],
};

const STRATEGY_COMMANDS: Readonly<
  Record<VcsPluginCheckpointStrategy, ReadonlyArray<VcsPluginCommandName>>
> = {
  native: ["captureCheckpoint", "diffCheckpoints", "restoreCheckpoint"],
  "changed-files": ["listChangedFiles", "readFile"],
  full: [],
};

/** Ids the server already gives a meaning to. */
const RESERVED_IDS = new Set(["git", "jj", "unknown", "auto"]);
/** The hosts T3 Code ships, whose kinds a host plugin cannot take. */
const BUILT_IN_HOST_IDS = new Set<string>(
  builtInSourceControlDefinitions.definitions.map((definition) => definition.kind),
);

// `{{` and `}}` are a literal brace, so an argument such as `@{{upstream}}` stays as written.
const PLACEHOLDER = /\{\{|\}\}|\{([A-Za-z]+)\}/g;
const MAX_ICON_BYTES = 64 * 1024;
const MAX_AUTHORING_HINT_BYTES = 16 * 1024;

const KNOWN_STRATEGIES: ReadonlyArray<string> = ["native", "changed-files", "full"];
const isStrategy = (name: string): name is VcsPluginCheckpointStrategy =>
  KNOWN_STRATEGIES.includes(name);

/** The listed strategies this server knows, or by default every one the commands allow. */
export const checkpointStrategies = (
  manifest: VcsPluginManifest,
): ReadonlyArray<VcsPluginCheckpointStrategy> =>
  manifest.checkpoints === undefined
    ? (["native", "changed-files"] as const).filter((strategy) =>
        STRATEGY_COMMANDS[strategy].every((command) => manifest.commands[command] !== undefined),
      )
    : manifest.checkpoints.filter(isStrategy);

export const supportsWorktrees = (manifest: VcsPluginManifest) =>
  manifest.commands.createWorktree !== undefined &&
  manifest.commands.removeWorktree !== undefined &&
  manifest.commands.listWorktrees !== undefined;

export type ExecutableKind =
  | { readonly kind: "plugin"; readonly relativePath: string }
  | { readonly kind: "path"; readonly name: string }
  | { readonly kind: "invalid"; readonly reason: string };

/** `./x` runs a file in the plugin folder, a bare name comes from PATH, anything else is refused. */
export function classifyExecutable(executable: string): ExecutableKind {
  if (executable.length === 0) return { kind: "invalid", reason: "is empty" };
  if (executable.includes("{")) return { kind: "invalid", reason: "cannot use a placeholder" };
  if (executable.startsWith("./")) {
    const relativePath = executable.slice(2);
    const segments = relativePath.split(/[/\\]/);
    if (relativePath.length === 0 || segments.some((part) => part === ".." || part === ""))
      return { kind: "invalid", reason: "must name a file inside the plugin folder" };
    return { kind: "plugin", relativePath };
  }
  if (/^[A-Za-z]:|^[/\\]/.test(executable))
    return { kind: "invalid", reason: "is an absolute path; use ./ or a name from PATH" };
  if (/[/\\]/.test(executable))
    return { kind: "invalid", reason: "must start with ./ to run a file in the plugin folder" };
  return { kind: "path", name: executable };
}

const isSafeRelativePath = (value: string) =>
  value.trim() === value &&
  !/^[A-Za-z]:|^[/\\]/.test(value) &&
  value.split(/[/\\]/).every((part) => part !== ".." && part !== "." && part !== "");

export const manifestCommands = (manifest: PluginManifest) =>
  [["check", manifest.check], ...Object.entries(manifest.commands ?? {})] as ReadonlyArray<
    readonly [ManifestCommandName, ReadonlyArray<string>]
  >;

/** The named groups of a host's `remotes.match`, which its commands take as placeholders. */
export const remoteMatchGroupNames = (pattern: string): ReadonlyArray<string> =>
  [...pattern.matchAll(/\(\?<([^=!>][^>]*)>/g)].map((match) => match[1]!);

const pluginFile = (file: string) => file.replace(/^\.\//, "");

/** Rules a schema cannot express. Each message names the field it is about. */
export function validateManifest(manifest: PluginManifest): ReadonlyArray<string> {
  const errors: string[] = [];
  if (
    RESERVED_IDS.has(manifest.id) ||
    (manifest.kind === "host" && BUILT_IN_HOST_IDS.has(manifest.id))
  )
    errors.push(`id: "${manifest.id}" is reserved.`);
  const groups = manifest.kind === "host" ? remoteMatchGroupNames(manifest.remotes.match) : [];
  for (const [name, argv] of manifestCommands(manifest)) {
    const field = name === "check" ? "check" : `commands.${name}`;
    const executable = classifyExecutable(argv[0]!);
    if (executable.kind === "invalid") errors.push(`${field}: the command ${executable.reason}.`);
    const allowed = name === "check" ? [] : [...COMMAND_PLACEHOLDERS[name], ...groups];
    for (const argument of argv.slice(1)) {
      for (const [, placeholder] of argument.matchAll(PLACEHOLDER)) {
        if (placeholder !== undefined && !allowed.includes(placeholder))
          errors.push(`${field}: {${placeholder}} is not available here.`);
      }
    }
  }
  const iconErrors = (
    [
      ["icon", manifest.icon],
      ["changeRequestIcon", manifest.kind === "host" ? manifest.changeRequestIcon : undefined],
    ] as const
  ).flatMap(([field, file]) =>
    file !== undefined &&
    (!isSafeRelativePath(pluginFile(file)) || !file.toLowerCase().endsWith(".svg"))
      ? [`${field}: must be an .svg file inside the plugin folder.`]
      : [],
  );
  if (manifest.kind === "host")
    return [...errors, ...iconErrors, ...validateHostManifest(manifest)];
  for (const marker of manifest.detect.markers) {
    // Only `/` separates folders, so every platform and every check reads the same path.
    if (!isSafeRelativePath(marker) || marker.includes("\\"))
      errors.push(
        `detect.markers: "${marker}" must be a path inside the repository folder, with no spaces around it and \`/\` between folders.`,
      );
  }
  errors.push(...iconErrors);
  const { checkoutBranch } = manifest.commands;
  if (
    checkoutBranch !== undefined &&
    !(usesPlaceholder(checkoutBranch, "newRef") && usesPlaceholder(checkoutBranch, "baseRef"))
  )
    errors.push("commands.checkoutBranch: must take {newRef} and {baseRef}.");
  const strategies = checkpointStrategies(manifest);
  if (new Set(strategies).size !== strategies.length)
    errors.push("checkpoints: each strategy can be listed once.");
  for (const strategy of strategies) {
    for (const command of STRATEGY_COMMANDS[strategy]) {
      if (manifest.commands[command] === undefined)
        errors.push(`checkpoints: "${strategy}" needs commands.${command}.`);
    }
  }
  return errors;
}

function validateHostManifest(manifest: HostPluginManifest): ReadonlyArray<string> {
  const errors: string[] = [];
  if (new Set(manifest.vcs).size !== manifest.vcs.length)
    errors.push("vcs: each VCS can be listed once.");
  if (compileRemoteMatch(manifest.remotes.match) === null)
    errors.push("remotes.match: is not a valid regular expression.");
  // A placeholder is letters only, so a group named otherwise could never be one.
  for (const group of remoteMatchGroupNames(manifest.remotes.match))
    if (!/^[A-Za-z]+$/.test(group))
      errors.push(`remotes.match: name the group "${group}" with letters only.`);
  const web = hostPluginWebUrl(manifest.webUrl);
  if (web === null)
    errors.push("webUrl: must be an http or https address, without a query or a sign-in.");
  // A built-in host answers for its subdomains too, and a plugin is asked about a link first.
  else if (builtInSourceControlDefinitions.findByPublicDomain(web.url.hostname) !== undefined)
    errors.push(`webUrl: ${web.url.hostname} is a host T3 Code already ships.`);
  const placeholders = templatePlaceholders(manifest.changeRequestUrl);
  for (const placeholder of placeholders)
    if (!CHANGE_REQUEST_URL_PLACEHOLDERS.includes(placeholder))
      errors.push(`changeRequestUrl: {${placeholder}} is not available here.`);
  // The link's repository comes from the remote, which is also what the project is listed under.
  if (
    placeholders.includes("repository") &&
    compileRemoteMatch(manifest.remotes.match) !== null &&
    !remoteMatchGroupNames(manifest.remotes.match).includes("repository")
  )
    errors.push(
      'changeRequestUrl: {repository} needs a group named "repository" in remotes.match.',
    );
  if (!manifest.changeRequestUrl.startsWith("{webUrl}") || !placeholders.includes("number"))
    errors.push("changeRequestUrl: must start with {webUrl} and contain {number}.");
  else if (
    web !== null &&
    placeholders.every((placeholder) => CHANGE_REQUEST_URL_PLACEHOLDERS.includes(placeholder)) &&
    !changeRequestUrlReadsBack({
      id: manifest.id,
      label: manifest.label,
      vcs: manifest.vcs,
      remoteMatch: manifest.remotes.match,
      webUrl: manifest.webUrl,
      changeRequestUrl: manifest.changeRequestUrl,
      iconSvg: null,
      changeRequestIconSvg: null,
    })
  )
    errors.push(
      "changeRequestUrl: T3 Code cannot read back the links this builds. Keep {number} and {repository} in the path or the query, apart from each other.",
    );
  if (
    manifest.commands?.findByNumber !== undefined &&
    !usesPlaceholder(manifest.commands.findByNumber, "number")
  )
    errors.push("commands.findByNumber: must take {number}.");
  const { markReady, mergeChangeRequest, listChecks, listComments } = manifest.commands ?? {};
  // A watch reads checks and comments with the change request's state and head.
  for (const [name, command] of [
    ["listChecks", listChecks],
    ["listComments", listComments],
  ] as const) {
    if (command === undefined) continue;
    if (!usesPlaceholder(command, "number")) errors.push(`commands.${name}: must take {number}.`);
    if (manifest.commands?.findByNumber === undefined)
      errors.push(`commands.${name}: needs commands.findByNumber.`);
  }
  if (markReady !== undefined && !usesPlaceholder(markReady, "number"))
    errors.push("commands.markReady: must take {number}.");
  if (
    mergeChangeRequest !== undefined &&
    !(
      usesPlaceholder(mergeChangeRequest, "number") && usesPlaceholder(mergeChangeRequest, "method")
    )
  )
    errors.push("commands.mergeChangeRequest: must take {number} and {method}.");
  if (mergeChangeRequest !== undefined && manifest.merge === undefined)
    errors.push("commands.mergeChangeRequest: needs merge.methods, the methods the host takes.");
  // Read first: a merge so a change request no longer mergeable is not merged, and both so the
  // checkout that runs them is the requested repository's.
  if (markReady !== undefined && manifest.commands?.findByNumber === undefined)
    errors.push("commands.markReady: needs commands.findByNumber.");
  if (mergeChangeRequest !== undefined && manifest.commands?.findByNumber === undefined)
    errors.push("commands.mergeChangeRequest: needs commands.findByNumber.");
  const list = manifest.commands?.listChangeRequests;
  if (
    list !== undefined &&
    !(usesPlaceholder(list, "state") && usesPlaceholder(list, "involvement"))
  )
    errors.push("commands.listChangeRequests: must take {state} and {involvement}.");
  if (manifest.list !== undefined && list === undefined)
    errors.push("list: needs commands.listChangeRequests.");
  if (
    list !== undefined &&
    ((manifest.list?.filters?.length ?? 0) > 0 || manifest.list?.search === true) &&
    !usesPlaceholder(list, "filtersFile")
  )
    errors.push(
      "commands.listChangeRequests: must take {filtersFile} to apply list.filters or list.search.",
    );
  const listLabels = manifest.commands?.listLabels;
  if (listLabels !== undefined && !usesPlaceholder(listLabels, "query"))
    errors.push("commands.listLabels: must take {query}.");
  if (listLabels !== undefined && list === undefined)
    errors.push("commands.listLabels: needs commands.listChangeRequests.");
  for (const command of ["searchEntries", "searchContents"] as const)
    if (
      manifest.commands?.[command] !== undefined &&
      !usesPlaceholder(manifest.commands[command], "requestFile")
    )
      errors.push(`commands.${command}: must take {requestFile}.`);
  const { readFileAtRef } = manifest.commands ?? {};
  // A result has to open somewhere: in the app, or on the host's own page.
  if (
    (manifest.commands?.searchEntries !== undefined ||
      manifest.commands?.searchContents !== undefined) &&
    readFileAtRef === undefined &&
    manifest.fileUrl === undefined
  )
    errors.push("commands: a search command needs commands.readFileAtRef or fileUrl.");
  if (
    readFileAtRef !== undefined &&
    !(usesPlaceholder(readFileAtRef, "path") && usesPlaceholder(readFileAtRef, "ref"))
  )
    errors.push("commands.readFileAtRef: must take {path} and {ref}.");
  if (manifest.fileUrl !== undefined) {
    const used = templatePlaceholders(manifest.fileUrl);
    for (const placeholder of used)
      if (!FILE_URL_PLACEHOLDERS.includes(placeholder))
        errors.push(`fileUrl: {${placeholder}} is not available here.`);
    if (!manifest.fileUrl.startsWith("{webUrl}") || !used.includes("path") || !used.includes("ref"))
      errors.push("fileUrl: must start with {webUrl} and contain {path} and {ref}.");
    // A link without a line leaves the fragment out, so the line can only be named there.
    const fragmentAt = manifest.fileUrl.indexOf("#");
    if (
      used.includes("line") &&
      (fragmentAt === -1 || manifest.fileUrl.indexOf("{line}") < fragmentAt)
    )
      errors.push("fileUrl: {line} must come after a #.");
    if (
      used.includes("repository") &&
      !remoteMatchGroupNames(manifest.remotes.match).includes("repository")
    )
      errors.push('fileUrl: {repository} needs a group named "repository" in remotes.match.');
  }
  const hint = manifest.body?.authoringHint;
  if (
    hint !== undefined &&
    (!isSafeRelativePath(pluginFile(hint)) || !hint.toLowerCase().endsWith(".md"))
  )
    errors.push("body.authoringHint: must be an .md file inside the plugin folder.");
  return errors;
}

/**
 * Fills `{name}` inside each argument. A value never splits into more arguments. Returns the
 * first placeholder that has no value instead, when there is one.
 */
export function renderArgv(
  argv: ReadonlyArray<string>,
  values: Readonly<Record<string, string | undefined>>,
): { readonly argv: ReadonlyArray<string> } | { readonly missing: string } {
  let missing: string | undefined;
  const rendered = argv.map((argument, index) =>
    index === 0
      ? argument
      : argument.replace(PLACEHOLDER, (match, name: string | undefined) => {
          if (name === undefined) return match[0]!;
          const value = values[name];
          if (value === undefined) missing ??= name;
          return value ?? match;
        }),
  );
  return missing === undefined ? { argv: rendered } : { missing };
}

export const usesPlaceholder = (argv: ReadonlyArray<string> | undefined, name: string) =>
  argv
    ?.slice(1)
    .some((argument) => [...argument.matchAll(PLACEHOLDER)].some(([, found]) => found === name)) ===
  true;

const decodeVcsManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(VcsPluginManifest));
const decodeHostManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(HostPluginManifest));
const decodeFields = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const MANIFEST_FIELDS = {
  vcs: new Set(Object.keys(VcsPluginManifest.fields)),
  host: new Set(Object.keys(HostPluginManifest.fields)),
};
const MANIFEST_COMMANDS = {
  vcs: new Set(Object.keys(VcsPluginCommands.fields)),
  host: new Set(Object.keys(HostPluginCommands.fields)),
};

/** The old names of VCS commands, now named verb first. A manifest that uses one does not load. */
const RENAMED_VCS_COMMANDS: Readonly<Record<string, VcsPluginCommandName>> = {
  refList: "listRefs",
  refForget: "forgetRefs",
  branchCreate: "createBranch",
  branchRename: "renameBranch",
  branchDiff: "diffBranch",
  commitList: "listCommits",
  commitDiff: "diffCommit",
  worktreeCreate: "createWorktree",
  worktreeRemove: "removeWorktree",
  worktreeAttach: "attachWorktree",
  worktreeList: "listWorktrees",
  checkpointCapture: "captureCheckpoint",
  checkpointDiff: "diffCheckpoints",
  checkpointRestore: "restoreCheckpoint",
  checkpointDelete: "deleteCheckpoint",
  remoteList: "listRemotes",
  changedFiles: "listChangedFiles",
  revisionFiles: "listRevisionFiles",
  mergeBase: "findMergeBase",
};

const commandNames = (fields: Readonly<Record<string, unknown>>) => {
  const commands = fields.commands;
  return typeof commands === "object" && commands !== null ? Object.keys(commands) : [];
};

const isRenamedCommand = (kind: PluginKind, command: string) =>
  kind === "vcs" && Object.hasOwn(RENAMED_VCS_COMMANDS, command);

const renamedCommandErrors = (fields: Readonly<Record<string, unknown>>, kind: PluginKind) =>
  commandNames(fields)
    .filter((command) => isRenamedCommand(kind, command))
    .map((command) => `Rename \`${command}\` to \`${RENAMED_VCS_COMMANDS[command]}\`.`);

/** Fields, commands and strategies this server skips: a typo would otherwise go unnoticed. */
function ignoredParts(fields: Readonly<Record<string, unknown>>, manifest: PluginManifest) {
  const notes: string[] = [];
  for (const field of Object.keys(fields))
    if (!MANIFEST_FIELDS[manifest.kind].has(field))
      notes.push(`${field}: not a field this server knows; ignored.`);
  for (const command of commandNames(fields))
    if (!MANIFEST_COMMANDS[manifest.kind].has(command) && !isRenamedCommand(manifest.kind, command))
      notes.push(`commands.${command}: not a command this server knows; ignored.`);
  if (manifest.kind === "host") return notes;
  for (const strategy of manifest.checkpoints ?? [])
    if (!isStrategy(strategy))
      notes.push(`checkpoints: "${strategy}" is not a strategy this server knows; skipped.`);
  return notes;
}

export interface ReadManifestResult {
  readonly manifest: PluginManifest | null;
  /** The kind the file names, `vcs` when it names none or cannot be read. */
  readonly kind: PluginKind;
  /**
   * Atelier fork: the safe markers the file names, even when it is invalid, so the plugin's
   * checkouts stay guarded from walks and from Git while it cannot run.
   */
  readonly markers: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
  /** What the server ignored, such as an unknown command; the plugin still works. */
  readonly notes: ReadonlyArray<string>;
}

/** Decodes `plugin.json` in `directory` and checks the rules the schema cannot. */
export const readManifest = Effect.fn("pluginManifest.readManifest")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
) {
  const text = yield* fs
    .readFileString(path.join(directory, PLUGIN_MANIFEST_FILE_NAME))
    .pipe(Effect.option);
  if (text._tag === "None")
    return {
      manifest: null,
      kind: "vcs",
      markers: [],
      errors: [`${PLUGIN_MANIFEST_FILE_NAME} is missing or unreadable.`],
      notes: [],
    } satisfies ReadManifestResult;
  const kind: PluginKind = namedKind(text.value) === "host" ? "host" : "vcs";
  const markers = kind === "host" ? [] : namedMarkers(text.value);
  const decode: Effect.Effect<PluginManifest, Schema.SchemaError> =
    kind === "host" ? decodeHostManifest(text.value) : decodeVcsManifest(text.value);
  const decoded = yield* Effect.result(decode);
  if (decoded._tag === "Failure")
    return {
      manifest: null,
      kind,
      markers,
      errors: [`${PLUGIN_MANIFEST_FILE_NAME}: ${decoded.failure.message}`],
      notes: [],
    } satisfies ReadManifestResult;
  const fields = yield* decodeFields(text.value).pipe(Effect.orElseSucceed(() => ({})));
  const errors = [
    ...renamedCommandErrors(fields, decoded.success.kind),
    ...validateManifest(decoded.success),
  ];
  return {
    manifest: errors.length === 0 ? decoded.success : null,
    kind,
    markers,
    errors,
    notes: ignoredParts(fields, decoded.success),
  } satisfies ReadManifestResult;
});

/** The kind the file names, so its own schema reports what is wrong with it. */
function namedKind(text: string): unknown {
  try {
    return (JSON.parse(text) as { kind?: unknown } | null)?.kind;
  } catch {
    return undefined;
  }
}

function namedMarkers(text: string): ReadonlyArray<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const markers = (parsed as { detect?: { markers?: unknown } } | null)?.detect?.markers;
  if (!Array.isArray(markers)) return [];
  // As many as a valid manifest may hold: every walk probes each one.
  return markers
    .slice(0, 8)
    .filter(
      (marker): marker is string =>
        typeof marker === "string" && isSafeRelativePath(marker) && !marker.includes("\\"),
    );
}

/** Resolves `./` inside the real plugin folder, so a symlink cannot reach outside it. */
export const resolvePluginFile = Effect.fn("pluginManifest.resolvePluginFile")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, directory: string, relativePath: string) {
    const root = yield* fs.realPath(directory);
    const target = yield* fs.realPath(path.join(root, relativePath));
    const relative = path.relative(root, target);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return null;
    return (yield* fs.stat(target)).type === "File" ? target : null;
  },
  Effect.orElseSucceed(() => null),
);

/** Errors for `./` commands and an icon that do not resolve to a file in the plugin folder. */
export const checkPluginFiles = Effect.fn("pluginManifest.checkPluginFiles")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
  manifest: PluginManifest,
) {
  const errors: string[] = [];
  for (const [name, argv] of manifestCommands(manifest)) {
    const executable = classifyExecutable(argv[0]!);
    if (executable.kind !== "plugin") continue;
    if ((yield* resolvePluginFile(fs, path, directory, executable.relativePath)) === null)
      errors.push(
        `${name === "check" ? "check" : `commands.${name}`}: ${argv[0]} is not a file inside the plugin folder.`,
      );
  }
  for (const [field, file] of [
    ["icon", manifest.icon],
    ["changeRequestIcon", manifest.kind === "host" ? manifest.changeRequestIcon : undefined],
  ] as const) {
    if (file !== undefined && (yield* readSvgFile(fs, path, directory, file)) === null)
      errors.push(`${field}: ${file} must be an SVG file inside the plugin folder, at most 64 KB.`);
  }
  const hint = manifest.kind === "host" ? manifest.body?.authoringHint : undefined;
  if (
    manifest.kind === "host" &&
    hint !== undefined &&
    (yield* readAuthoringHint(fs, path, directory, manifest)) === null
  )
    errors.push(
      `body.authoringHint: ${hint} must be a text file inside the plugin folder, at most 16 KB.`,
    );
  return errors;
});

// A whole SVG document, so a cut-off file is refused rather than drawn as nothing: one `<svg>`
// root, every element closed in order, and only comments or whitespace around it.
const isWholeSvg = (text: string) => {
  const body = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[^>]*>/i, "")
    .trim();
  if (!/^<svg[\s>/]/i.test(body) || !/<\/svg\s*>$/i.test(body)) return false;
  // Every `<` starts a whole tag, so a quote left open cannot hide one.
  const tag =
    /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s"'<>/=]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
  const open: string[] = [];
  let closedRoot = false;
  for (let at = body.indexOf("<"); at !== -1; at = body.indexOf("<", tag.lastIndex)) {
    tag.lastIndex = at;
    const match = tag.exec(body);
    if (match === null || closedRoot) return false;
    const name = match[2]!;
    // An attribute given twice makes the document invalid XML.
    const attributes = [
      ...match[3]!.matchAll(/\s+([^\s"'<>/=]+)\s*=\s*(?:"[^"<]*"|'[^'<]*')/g),
    ].map((found) => found[1]);
    if (new Set(attributes).size !== attributes.length) return false;
    if (match[1] === "/") {
      if (open.pop() !== name || match[4] === "/" || attributes.length > 0) return false;
    } else if (match[4] !== "/") open.push(name);
    if (open.length === 0) closedRoot = true;
  }
  return closedRoot;
};

/** An icon file's SVG text, or null when it is missing, too large, or outside the folder. */
export const readSvgFile = Effect.fn("pluginManifest.readSvgFile")(
  function* (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    directory: string,
    icon: string | undefined,
  ) {
    if (icon === undefined) return null;
    const file = yield* resolvePluginFile(fs, path, directory, pluginFile(icon));
    if (file === null) return null;
    const info = yield* fs.stat(file);
    if (info.size > BigInt(MAX_ICON_BYTES)) return null;
    const svg = yield* fs.readFileString(file);
    return isWholeSvg(svg) ? svg : null;
  },
  Effect.orElseSucceed(() => null),
);

/** The plugin's own icon. */
export const readIcon = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
  manifest: PluginManifest,
) => readSvgFile(fs, path, directory, manifest.icon);

/** A host plugin's writing guidance, or null when it names none or the file cannot be used. */
export const readAuthoringHint = Effect.fn("pluginManifest.readAuthoringHint")(
  function* (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    directory: string,
    manifest: HostPluginManifest,
  ) {
    const hint = manifest.body?.authoringHint;
    if (hint === undefined) return null;
    const file = yield* resolvePluginFile(fs, path, directory, pluginFile(hint));
    if (file === null) return null;
    const info = yield* fs.stat(file);
    if (info.size > BigInt(MAX_AUTHORING_HINT_BYTES)) return null;
    const text = (yield* fs.readFileString(file)).trim();
    return text === "" ? null : text;
  },
  Effect.orElseSucceed(() => null),
);
