import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { GlobeIcon } from "lucide-react";
import { Children, memo, use, useState, type ReactNode } from "react";

import { useAtomValue } from "@effect/atom-react";
import {
  hostPluginLinkIconSvg,
  sourceControlClientForLink,
  sourceControlClientsAtom,
} from "@t3tools/client-runtime/source-control-clients";

import { matchLinkIconRule } from "@t3tools/shared/linkIcons";

import { cn } from "../../lib/utils";
import { sourceControlIcon } from "../../sourceControlPresentation";
import { EMPTY_LINK_ICON_RULES_ATOM, linkIconRulesAtom } from "../../state/linkIcons";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { HostPluginIcon } from "../HostPluginIcon";
import { LinkIconEnvironmentContext } from "../linkIcons/LinkIconEnvironmentContext";
import { LinkIconImage } from "../linkIcons/LinkIconImage";

// Inline-level and selectable: triple-click selection stops at block-level and select-none boxes.
const MARKDOWN_LINK_FAVICON_CLASS_NAME = "inline-block size-[14px] [vertical-align:-0.125em]";

const failedFaviconHosts = new Set<string>();

function sourceControlHostIcon(
  host: string,
  href: string | undefined,
  clients: Parameters<typeof sourceControlClientForLink>[2],
): ReactNode {
  const definition = sourceControlClientForLink(host, href, clients);
  if (definition === undefined) return null;
  // Atelier fork: a host plugin's change request links get its second icon.
  const pluginSvg = hostPluginLinkIconSvg(definition, href ?? null);
  if (pluginSvg !== null)
    return <HostPluginIcon svg={pluginSvg} className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />;
  const Icon = sourceControlIcon(definition);
  return <Icon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />;
}

export const MarkdownLinkFavicon = memo(function MarkdownLinkFavicon({
  host,
  href,
}: {
  host: string;
  /** The whole link, so a host can mark its change requests apart from its other pages. */
  href?: string | undefined;
}) {
  const [failedHost, setFailedHost] = useState<string | null>(null);
  // Atelier fork: the user's rule for the link wins over every built-in icon.
  const threadEnvironmentId = use(LinkIconEnvironmentContext);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const environmentId = threadEnvironmentId ?? primaryEnvironmentId;
  const linkIconRules = useAtomValue(
    environmentId === null ? EMPTY_LINK_ICON_RULES_ATOM : linkIconRulesAtom(environmentId),
  );
  const linkIconRule = matchLinkIconRule(linkIconRules, href ?? `https://${host}`);
  // A host plugin's icon appears when its environment connects or the plugin is imported.
  const clients = useAtomValue(sourceControlClientsAtom);
  const brandIcon = sourceControlHostIcon(host, href, clients);
  const faviconUrl = brandIcon ? null : faviconUrlForOrigin(`https://${host}`);
  const builtInIcon = brandIcon ? (
    brandIcon
  ) : faviconUrl === null || failedHost === host || failedFaviconHosts.has(host) ? (
    <GlobeIcon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />
  ) : (
    <img
      src={faviconUrl}
      alt=""
      loading="lazy"
      draggable={false}
      className={cn(MARKDOWN_LINK_FAVICON_CLASS_NAME, "rounded-sm")}
      onError={() => {
        failedFaviconHosts.add(host);
        setFailedHost(host);
      }}
    />
  );
  return (
    <span className="ms-[0.25em] me-[0.2em]" aria-hidden>
      {linkIconRule === null ? (
        builtInIcon
      ) : (
        <LinkIconImage
          environmentId={environmentId}
          file={linkIconRule.file}
          className={cn(MARKDOWN_LINK_FAVICON_CLASS_NAME, "rounded-sm")}
          fallback={builtInIcon}
        />
      )}
    </span>
  );
});

function leadingExternalLinkTextLength(text: string): number {
  const protocol = /^(?:https?:\/\/)/i.exec(text)?.[0];
  if (protocol) return protocol.length;
  // A whole code point, so a surrogate pair is not split across elements.
  return Array.from(text.slice(0, 2))[0]?.length ?? 0;
}

// Keep short labels such as PR numbers intact in narrow table columns.
function breakableExternalLinkText(text: string): ReactNode[] {
  return Array.from(text.matchAll(/\s+|\S+/g), ({ 0: word, index: start }) =>
    word.length <= 16 ? (
      word
    ) : (
      <span key={start} className="[overflow-wrap:anywhere]">
        {word}
      </span>
    ),
  );
}

export function MarkdownExternalLinkContent({
  host,
  href,
  plainText,
  children,
}: {
  host: string;
  href?: string | undefined;
  plainText: string | null;
  children: ReactNode;
}) {
  if (plainText) {
    const leadingLength = leadingExternalLinkTextLength(plainText);
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} href={href} />
          {plainText.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(plainText.slice(leadingLength))}
      </>
    );
  }

  const childNodes = Children.toArray(children);
  const firstChild = childNodes[0];

  if (typeof firstChild === "string" && firstChild.length > 0) {
    const leadingLength = leadingExternalLinkTextLength(firstChild);
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} href={href} />
          {firstChild.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(firstChild.slice(leadingLength))}
        {childNodes.slice(1)}
      </>
    );
  }

  return (
    <>
      <span className="[overflow-wrap:anywhere]">
        <MarkdownLinkFavicon host={host} href={href} />
        {firstChild}
      </span>
      {childNodes.slice(1)}
    </>
  );
}
