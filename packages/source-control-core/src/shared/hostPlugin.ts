import { SourceControlProviderKind, type HostPluginDefinitionData } from "@t3tools/contracts";
import { canonicalRepositoryPath } from "@t3tools/shared/git";

import type {
  ChangeRequestTerminology,
  HostFileTarget,
  SourceControlDefinition,
  SourceControlDefinitionRegistry,
} from "./definition.ts";

// Atelier fork: a host plugin's manifest as a `SourceControlDefinition`, built the same way on
// the server and on every client.

// `{{` and `}}` are a literal brace, as in a plugin's command arguments.
const PLACEHOLDER = /\{\{|\}\}|\{([A-Za-z]+)\}/g;
/** Remotes longer than this are not matched, so a pattern never runs over unbounded text. */
const MAX_REMOTE_LENGTH = 2_048;

const DEFAULT_TERMS = { singular: "pull request", plural: "pull requests", shortLabel: "PR" };

/** Placeholders a `changeRequestUrl` template may use. */
export const CHANGE_REQUEST_URL_PLACEHOLDERS: ReadonlyArray<string> = [
  "webUrl",
  "number",
  "repository",
];

/** Placeholders a `fileUrl` template may use. */
export const FILE_URL_PLACEHOLDERS: ReadonlyArray<string> = [
  "webUrl",
  "repository",
  "path",
  "ref",
  "line",
];

export function templatePlaceholders(template: string): ReadonlyArray<string> {
  return [...template.matchAll(PLACEHOLDER)].flatMap(([, name]) =>
    name === undefined ? [] : [name],
  );
}

function renderTemplate(
  template: string,
  values: Readonly<Record<string, string | undefined>>,
): string | null {
  let missing = false;
  const rendered = template.replace(PLACEHOLDER, (match, name: string | undefined) => {
    if (name === undefined) return match[0]!;
    const value = values[name];
    if (value === undefined || value === "") missing = true;
    return value ?? "";
  });
  return missing ? null : rendered;
}

/** `webUrl` as an http(s) address without a trailing slash, or null when it is not one. */
export function hostPluginWebUrl(
  webUrl: string,
): { readonly url: URL; readonly base: string } | null {
  try {
    const url = new URL(webUrl.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
      return null;
    return { url, base: `${url.origin}${url.pathname.replace(/\/+$/u, "")}` };
  } catch {
    return null;
  }
}

/**
 * A published file's page, from the manifest's `fileUrl` alone. Without a line, a fragment that
 * names `{line}` is left out. Null when the template is missing a value, or the link it builds
 * leaves the host's site.
 */
function hostPluginFileUrl(
  data: Pick<HostPluginDefinitionData, "webUrl" | "fileUrl">,
  target: HostFileTarget,
): string | null {
  const web = hostPluginWebUrl(data.webUrl);
  if (web === null || data.fileUrl === undefined) return null;
  const segments = target.path.split("/");
  // A `..` in the path or the repository would resolve to another page of the site.
  const dotted = (segment: string) => segment === "." || segment === "..";
  if (segments.some((segment) => segment === "" || dotted(segment))) return null;
  if (target.repository?.split("/").some(dotted)) return null;
  const fragmentAt = data.fileUrl.indexOf("#");
  const template =
    target.line === undefined && fragmentAt !== -1 && data.fileUrl.includes("{line}", fragmentAt)
      ? data.fileUrl.slice(0, fragmentAt)
      : data.fileUrl;
  const built = renderTemplate(template, {
    webUrl: web.base,
    repository: target.repository?.replace(/[#?\s]/g, encodeURIComponent),
    path: segments.map(encodeURIComponent).join("/"),
    ref: encodeURIComponent(target.ref),
    line: target.line === undefined ? undefined : String(target.line),
  });
  if (built === null) return null;
  try {
    return new URL(built).origin === web.url.origin ? built : null;
  } catch {
    return null;
  }
}

/** The manifest's `remotes.match` as a pattern, or null when it does not compile. */
export function compileRemoteMatch(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

/** The named groups `remotes.match` captured from a remote, or null when it does not match. */
export function remoteMatchGroups(
  pattern: RegExp | null,
  remoteUrl: string,
): Readonly<Record<string, string>> | null {
  const remote = remoteUrl.trim();
  if (pattern === null || remote.length > MAX_REMOTE_LENGTH) return null;
  const match = pattern.exec(remote);
  if (match === null) return null;
  return Object.fromEntries(
    Object.entries(match.groups ?? {}).flatMap(([name, value]) =>
      value === undefined || value === "" ? [] : [[name, value]],
    ),
  );
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Reads the template's own URLs back: `{number}` as digits, `{repository}` as a path. `exact`
 * reads only a link as the template builds it (a query aside), taking the longest repository;
 * otherwise a page below the change request reads too, with the shortest.
 */
function templateMatcher(template: string, base: string, exact: boolean): RegExp | null {
  let source = "^";
  let last = 0;
  const seen = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER)) {
    source += escapeRegExp(template.slice(last, match.index));
    last = match.index + match[0].length;
    const name = match[1];
    if (name === undefined) source += escapeRegExp(match[0][0]!);
    else if (name === "webUrl") source += escapeRegExp(base);
    else if (seen.has(name)) source += `\\k<${name}>`;
    else if (name === "number") source += "(?<number>\\d+)";
    // In the template's query, a value ends at the next field.
    else
      source += `(?<${name}>[^?#${template.slice(0, match.index).includes("?") ? "&" : ""}]+${exact ? "" : "?"})`;
    if (name !== undefined) seen.add(name);
  }
  // What may follow the link: a query or a fragment, one more query field when the template
  // has a query of its own, and a page below it unless the link must be exact.
  const after = `${exact ? "" : "/"}?#${template.includes("?") ? "&" : ""}`;
  source += `${escapeRegExp(template.slice(last))}(?:[${after}].*)?$`;
  try {
    return new RegExp(source);
  } catch {
    return null;
  }
}

// "an MR", "a PR": the article follows how the label is said, letter by letter for initials.
function withArticle(label: string): string {
  const initials = /^[A-Z]{2,}$/.test(label);
  const an = initials ? /^[AEFHILMNORSX]/.test(label) : /^[aeiou]/i.test(label);
  return `${an ? "an" : "a"} ${label}`;
}

function terminology(data: HostPluginDefinitionData): ChangeRequestTerminology {
  const terms = data.changeRequest ?? DEFAULT_TERMS;
  return { ...terms, shortLabelWithArticle: withArticle(terms.shortLabel) };
}

/**
 * The host a plugin's manifest describes. Its change requests open in the browser, links come
 * from `webUrl` and the URL template alone, and its repositories are keyed by `webUrl`'s host.
 */
export function definitionFromManifest(data: HostPluginDefinitionData): SourceControlDefinition {
  const kind = SourceControlProviderKind.make(data.id);
  const web = hostPluginWebUrl(data.webUrl);
  const webHost = web?.url.hostname.toLowerCase() ?? null;
  const remotePattern = compileRemoteMatch(data.remoteMatch);
  const namesRepository = templatePlaceholders(data.changeRequestUrl).includes("repository");
  // A repository path may hold the template's own words, so a link exactly as built is read
  // first; only then one with a page below it.
  const matchers =
    web === null
      ? []
      : [true, false].flatMap(
          (exact) => templateMatcher(data.changeRequestUrl, web.base, exact) ?? [],
        );

  const parseChangeRequestUrl: SourceControlDefinition["parseChangeRequestUrl"] = (url) => {
    if (web === null || url.origin !== web.url.origin) return null;
    const text = `${url.origin}${url.pathname}${url.search}`;
    const groups = matchers
      .map((matcher) => matcher.exec(text)?.groups)
      .find((found) => found !== undefined);
    const number = Number(groups?.number);
    if (groups === undefined || !Number.isSafeInteger(number) || number <= 0) return null;
    const repository = groups.repository;
    if (namesRepository && !repository) return null;
    return {
      host: url.hostname.toLowerCase(),
      // A host that numbers change requests across repositories has one namespace: its own id.
      repository: repository ? canonicalRepositoryPath(repository) : data.id,
      number,
      repositoryUrl: repository ? `${web.base}/${repository}` : web.base,
      ...(url.port ? { authority: url.host.toLowerCase() } : {}),
    };
  };
  const onHost = (host: string, authority: string | undefined) =>
    webHost !== null &&
    (host.toLowerCase() === webHost || authority === web?.url.host.toLowerCase());
  const repositoryOf = (identity: { readonly displayName?: string | undefined }) =>
    identity.displayName === undefined ? null : canonicalRepositoryPath(identity.displayName);

  return {
    kind,
    label: data.label,
    pickerLabel: data.label,
    icon: null,
    ...(data.iconSvg === null ? {} : { iconSvg: data.iconSvg }),
    ...(data.changeRequestIconSvg === null
      ? {}
      : { changeRequestIconSvg: data.changeRequestIconSvg }),
    vcs: data.vcs,
    changeRequestsOpenInBrowser: true,
    changeRequest: terminology(data),
    repositoryPathHint: "URL",
    publicHost: webHost,
    publishDescription: data.label,
    publishHost: () => webHost ?? data.label,
    newRepositoryOwner: () => null,
    defaultCloneTransport: "ssh",
    changeRequestUrl: ({ repository, number }) => {
      if (web === null) return null;
      // A name with a URL delimiter in it would cut the link short.
      const written = repository.replace(/[#?\s]/g, encodeURIComponent);
      const built = renderTemplate(data.changeRequestUrl, {
        webUrl: web.base,
        number: String(number),
        repository: written,
      });
      if (built === null) return null;
      // Only a link that reads back as this change request: a name with `..` or a query field
      // in it would have the host open another one.
      try {
        const link = parseChangeRequestUrl(new URL(built));
        return link?.number === number &&
          (!namesRepository || link.repository === canonicalRepositoryPath(written))
          ? built
          : null;
      } catch {
        return null;
      }
    },
    parseChangeRequestUrl,
    changeRequestUrlFromReferenceAutolink: () => null,
    changeRequestActions: new Set(data.actions ?? []),
    ...(data.readsByNumber === true ? { readsChangeRequestByNumber: true } : {}),
    ...(data.search === undefined ? {} : { indexSearch: new Set(data.search) }),
    ...(data.fileUrl === undefined
      ? {}
      : { fileUrl: (target: HostFileTarget) => hostPluginFileUrl(data, target) }),
    ...(data.merge === undefined ? {} : { pluginMerge: data.merge }),
    ...(data.watch === undefined
      ? {}
      : {
          pluginWatch: {
            checks: data.watch.checks === true,
            comments: data.watch.comments === true,
            conflicts: data.watch.conflicts === true,
          },
        }),
    checkoutCommand: () => null,
    authorProfileUrl: () => null,
    reviewSummaryRequired: () => false,
    checkoutCommandArgument: () => null,
    isChangeRequestReference: (value) => {
      try {
        return parseChangeRequestUrl(new URL(value)) !== null;
      } catch {
        return false;
      }
    },
    isChangeRequestInRepository: (identity, link) =>
      onHost(link.host, link.authority) &&
      (!namesRepository || repositoryOf(identity) === canonicalRepositoryPath(link.repository)),
    canReadChangeRequestOnHost: (_identity, link) => onHost(link.host, link.authority),
    checkoutChangeRequestHost: () => null,
    recognizeRemote: (remote) =>
      remoteMatchGroups(remotePattern, remote.remoteUrl) === null
        ? null
        : { kind, name: data.label, baseUrl: web?.base ?? data.webUrl },
    ...(webHost === null
      ? {}
      : {
          changeRequestHost: () => webHost,
          repositoryKeyFromRemoteUrl: (remoteUrl: string) => {
            const groups = remoteMatchGroups(remotePattern, remoteUrl);
            if (groups === null) return null;
            // Without a `repository` group, the host and path name the repository, spelled
            // alike for a URL and for `user@host:path`, as Git writes an SSH remote.
            const named = remoteUrl.trim();
            const repository =
              groups.repository ??
              (/^[a-z][a-z0-9+.-]*:\/\//i.test(named)
                ? named.replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]*)(?::\d+)?/i, "$1")
                : named.replace(/^(?:[^@/\s]+@)?([^@:/\s]+):\/?/, "$1/")
              )
                .replace(/\.git\/?$/i, "")
                .replace(/^\/+|\/+$/g, "");
            return repository === "" ? null : `${webHost}/${canonicalRepositoryPath(repository)}`;
          },
          // One namespace of numbers: every repository on the host answers for a link.
          ...(namesRepository
            ? {}
            : {
                canonicalRepositoryKey: (key: string) =>
                  key === webHost || key.startsWith(`${webHost}/`) ? `${webHost}/${data.id}` : null,
              }),
        }),
  };
}

/**
 * The plugin icon a link gets: `changeRequestIcon` for one of the host's change requests, `icon`
 * for its other pages. Null when the definition is not a plugin's or has no icon.
 */
export function hostPluginLinkIconSvg(
  definition: SourceControlDefinition,
  url: string | URL | null,
): string | null {
  if (definition.iconSvg === undefined && definition.changeRequestIconSvg === undefined)
    return null;
  let isChangeRequest = false;
  if (url !== null) {
    try {
      isChangeRequest =
        definition.parseChangeRequestUrl(typeof url === "string" ? new URL(url) : url) !== null;
    } catch {
      isChangeRequest = false;
    }
  }
  return (
    (isChangeRequest ? definition.changeRequestIconSvg : undefined) ?? definition.iconSvg ?? null
  );
}

/** What a host plugin's change request targets while the host has not said which branch. */
export const UNKNOWN_BASE_BRANCH = "?";

export interface HostPluginConflict {
  readonly id: string;
  readonly source: string;
}

export interface HostPluginDefinitionRegistry extends SourceControlDefinitionRegistry {
  /**
   * Replaces the host plugins `source` contributes: an environment on a client, the plugin
   * service on a server. Kinds are global, so an id an earlier source or a built-in host already
   * has keeps that definition. Returns the plugins newly left out for that reason, each once,
   * for the caller to log.
   */
  readonly setHostPlugins: (
    source: string,
    plugins: ReadonlyArray<HostPluginDefinitionData>,
  ) => ReadonlyArray<HostPluginConflict>;
  /** Counts changes to the host plugins, for clients to re-render on. */
  readonly version: () => number;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * A registry whose hosts are the built-in ones plus every source's host plugins. Callers keep
 * one object: its members read the current registry, rebuilt whenever a source changes.
 */
export function makeHostPluginDefinitionRegistry(
  build: (plugins: ReadonlyArray<SourceControlDefinition>) => SourceControlDefinitionRegistry,
): HostPluginDefinitionRegistry {
  const builtIn = build([]);
  const sources = new Map<
    string,
    { readonly fingerprint: string; readonly plugins: ReadonlyArray<HostPluginDefinitionData> }
  >();
  const listeners = new Set<() => void>();
  const reported = new Set<string>();
  // Each source's ids in the order it began supplying them: the earliest still supplying owns it.
  const supplied = new Set<string>();
  let current = builtIn;
  let version = 0;

  const rebuild = () => {
    const supplying = new Set<string>();
    for (const [source, { plugins }] of sources)
      for (const plugin of plugins) supplying.add(`${source}\0${plugin.id}`);
    for (const key of supplied) if (!supplying.has(key)) supplied.delete(key);
    for (const key of supplying) supplied.add(key);
    const owners = new Map<string, string>();
    for (const key of supplied) {
      const [source = "", id = ""] = key.split("\0");
      if (!owners.has(id) && builtIn.find(id) === undefined) owners.set(id, source);
    }
    const owned = (id: string) =>
      sources.get(owners.get(id) ?? "")?.plugins.find((plugin) => plugin.id === id);
    const definitions: SourceControlDefinition[] = [];
    const conflicts: HostPluginConflict[] = [];
    for (const [source, { plugins }] of sources) {
      for (const plugin of plugins) {
        if (owners.get(plugin.id) === source) {
          definitions.push(definitionFromManifest(plugin));
          continue;
        }
        const fingerprint = JSON.stringify(plugin);
        const owner = owned(plugin.id);
        const key = `${source}\0${plugin.id}\0${fingerprint}`;
        // The same plugin installed on two environments is one host, not a conflict.
        if ((owner !== undefined && JSON.stringify(owner) === fingerprint) || reported.has(key))
          continue;
        reported.add(key);
        conflicts.push({ id: plugin.id, source });
      }
    }
    current = definitions.length === 0 ? builtIn : build(definitions);
    version += 1;
    // A copy: a listener that subscribes again while it is told would be told again, forever.
    const told = Array.from(listeners);
    for (const listener of told) listener();
    return conflicts;
  };

  const own: Pick<HostPluginDefinitionRegistry, "setHostPlugins" | "version" | "subscribe"> = {
    setHostPlugins: (source, plugins) => {
      const fingerprint = JSON.stringify(plugins);
      const previous = sources.get(source);
      if (previous === undefined ? plugins.length === 0 : previous.fingerprint === fingerprint)
        return [];
      if (plugins.length === 0) sources.delete(source);
      else sources.set(source, { fingerprint, plugins });
      return rebuild();
    },
    version: () => version,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  // Every member of the built-in registry reads through to the current one.
  return Object.defineProperties(
    own,
    Object.fromEntries(
      (Object.keys(builtIn) as ReadonlyArray<keyof SourceControlDefinitionRegistry>).map((key) => [
        key,
        { enumerable: true, get: () => current[key] },
      ]),
    ),
  ) as HostPluginDefinitionRegistry;
}

/**
 * Whether a link the manifest's `changeRequestUrl` builds reads back as the same change request.
 * A template that puts the number in a fragment, say, builds links nothing could recognize.
 */
export function changeRequestUrlReadsBack(data: HostPluginDefinitionData): boolean {
  // Only digits between the number and the repository: some pair of them reads as another.
  if (/\{repository\}\d*\{number\}|\{number\}\d*\{repository\}/.test(data.changeRequestUrl))
    return false;
  const definition = definitionFromManifest(data);
  const namesRepository = templatePlaceholders(data.changeRequestUrl).includes("repository");
  // Repositories ending and starting in a digit, so a number written right beside one does not
  // read back.
  return ["team/app2", "2team/app"].every((repository) => {
    const built = definition.changeRequestUrl({ host: "", repository, number: 17 });
    if (built === null) return false;
    try {
      const link = definition.parseChangeRequestUrl(new URL(built));
      return link?.number === 17 && (!namesRepository || link.repository === repository);
    } catch {
      return false;
    }
  });
}
