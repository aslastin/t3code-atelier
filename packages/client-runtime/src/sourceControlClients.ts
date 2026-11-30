import { makeBuiltInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import { makeHostPluginDefinitionRegistry } from "@t3tools/source-control-core/shared/hostPlugin";
import {
  HostCredentialSettings,
  readSourceControlHostSettings,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@t3tools/source-control-core/shared/definition";
import type {
  ServerSettings,
  SourceControlAppAccessInput,
  SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mFallback, msg, type M } from "gt-i18n";

import { sourceControlInstallHintText } from "./contractLabels.ts";

export {
  isMonochromeSourceControlIcon,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
  type ChangeRequestLink,
  type ChangeRequestTerminology,
  type HostAccountChoice,
  type HostCredentialSettings,
  type ParsedChangeRequestUrl,
  type ReferenceAutolink,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlIcon,
} from "@t3tools/source-control-core/shared/definition";

export {
  hostPluginLinkIconSvg,
  UNKNOWN_BASE_BRANCH,
} from "@t3tools/source-control-core/shared/hostPlugin";

/**
 * Atelier fork: the built-in hosts plus the hosts each connected environment's host plugins add.
 * Kinds are global: when two environments send different plugins under one id, the first keeps
 * it. Read its members when used, and subscribe to re-render when an environment's plugins change.
 */
export const sourceControlClients = makeHostPluginDefinitionRegistry(
  makeBuiltInSourceControlDefinitions,
);

/**
 * The host whose icon a link gets. Two host plugins may share a hostname under different paths,
 * so a link that is one plugin's change request goes to that plugin, not the first on the name.
 */
export function sourceControlClientForLink(
  host: string,
  href: string | null | undefined,
  clients: Pick<
    typeof sourceControlClients,
    "findByChangeRequestUrl" | "findByPublicDomain"
  > = sourceControlClients,
): SourceControlDefinition | undefined {
  const linked = href ? clients.findByChangeRequestUrl(href) : undefined;
  return linked?.changeRequestsOpenInBrowser === true ? linked : clients.findByPublicDomain(host);
}

/**
 * Atelier fork: the icon that tells a plugin host's change requests from another host's in a
 * list. None for a host T3 Code ships.
 */
export const changeRequestMarkSvg = (host: SourceControlDefinition) =>
  host.changeRequestIconSvg ?? host.iconSvg;

/** The saved per-hostname accounts and tokens of a host whose definition has `credentials`. */
export function readHostCredentialSettings(
  settings: Pick<ServerSettings, "sourceControlHosts">,
  kind: string,
): HostCredentialSettings {
  return readSourceControlHostSettings(HostCredentialSettings, settings.sourceControlHosts[kind]);
}

/** A host's change request term where it opens a sentence: "Merge request merged". */
export function capitalizeTerm(term: string): string {
  return term.charAt(0).toUpperCase() + term.slice(1);
}

/** The repository a remote names, when its host has an app sign-in that could reach it. */
export function appSignInTargetForRemote(remoteUrl: string): {
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly input: SourceControlAppAccessInput;
} | null {
  const parsed = parseGitRemoteRepository(remoteUrl);
  const provider = sourceControlClients.recognizeRemote(remoteUrl);
  const definition = provider ? sourceControlClients.find(provider.kind) : undefined;
  const appSignIn = definition?.credentials?.appSignIn;
  if (parsed === null || definition === undefined || appSignIn === undefined) return null;
  if (!appSignIn.hosts.includes(parsed.host)) return null;
  // The parser lowercases; keep the remote's own casing for display when it names the same path.
  const asWritten = remoteUrl
    .trim()
    .replace(/\.git\/?$/i, "")
    .split(/[/:]/)
    .slice(-2)
    .join("/");
  const repository = asWritten.toLowerCase() === parsed.path ? asWritten : parsed.path;
  return {
    definition,
    appSignIn,
    input: { provider: definition.kind, host: parsed.host, repository },
  };
}

export const sourceControlProviderReady = (item: SourceControlProviderDiscoveryItem) =>
  item.status === "available" && item.auth.status === "authenticated";

/** The line under a provider's name: whether it works on this server, and what to do if not. */
export function sourceControlProviderSummary(
  item: SourceControlProviderDiscoveryItem,
  resolve: M = mFallback,
): string {
  const installHint = sourceControlInstallHintText(item.installHint, resolve);
  if (item.status !== "available")
    return resolve(msg`Not available on this server: ${{ hint: installHint }}`);
  const { auth } = item;
  const detail = Option.getOrNull(auth.detail);
  if (auth.status === "authenticated") {
    const account = Option.getOrNull(auth.account);
    if (account && detail) return resolve(msg`Authenticated as ${{ account }} · ${{ detail }}`);
    if (account) return resolve(msg`Authenticated as ${{ account }}`);
    if (detail) return resolve(msg`Authenticated · ${{ detail }}`);
    return resolve(msg("Authenticated"));
  }
  if (auth.status === "unauthenticated") {
    if (!item.executable) return resolve(msg`Available. ${{ hint: installHint }}`);
    if (auth.accounts?.some((entry) => entry.authenticated))
      return detail ?? resolve(msg`Every ${{ provider: item.label }} host is turned off.`);
    return resolve(
      msg`Not authenticated on this server. Sign in with the ${{ tool: item.executable }} tool on the server host, or save a token here.`,
    );
  }
  return resolve(
    msg`Could not verify ${{ provider: item.label }}. ${{ detail: detail ?? installHint }}`,
  );
}

export type SourceControlHostSettings = NonNullable<SourceControlDefinition["settings"]>;

/** The fields a host declares, in its own order, with what its schema says about each. */
export function sourceControlHostSettingsFields(settings: SourceControlHostSettings) {
  const order = Schema.resolveAnnotations(settings)?.providerSettingsFormSchema?.order ?? [];
  const position = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  return Object.keys(settings.fields)
    .sort((left, right) => position(left) - position(right))
    .flatMap((key) => {
      const field = settings.fields[key]!;
      const annotations = Schema.resolveAnnotationsKey(field) ?? Schema.resolveAnnotations(field);
      const form = annotations?.providerSettingsForm ?? {};
      if (form.hidden) return [];
      return [
        {
          key,
          label: typeof annotations?.title === "string" ? annotations.title : key,
          description:
            typeof annotations?.description === "string" ? annotations.description : undefined,
          placeholder: form.placeholder,
          secret: form.control === "password",
        },
      ];
    });
}

/**
 * Atelier fork: counts changes to the hosts environments' plugins add. A component that draws a
 * host's name, icon or links reads it, so it draws again when a plugin comes or goes.
 */
export const sourceControlClientsVersionAtom = Atom.make((get) => {
  get.addFinalizer(sourceControlClients.subscribe(() => get.refreshSelf()));
  return sourceControlClients.version();
}).pipe(Atom.keepAlive, Atom.withLabel("source-control-clients:version"));

/**
 * Atelier fork: the hosts as of their latest change, a new value whenever a plugin comes or
 * goes. React's compiler keeps what a component read from `sourceControlClients` itself for as
 * long as its other inputs stay the same; what it reads from this value, it reads again.
 */
export const sourceControlClientsAtom = Atom.make((get) => {
  get(sourceControlClientsVersionAtom);
  return { ...sourceControlClients };
}).pipe(Atom.withLabel("source-control-clients:current"));
