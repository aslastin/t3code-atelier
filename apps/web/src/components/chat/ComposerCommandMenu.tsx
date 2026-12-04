import { useAtomValue } from "@effect/atom-react";
import { sourceControlClientsAtom } from "@t3tools/client-runtime/source-control-clients";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import type { ComposerPathSearchTarget } from "@t3tools/client-runtime/state/threads";
import {
  resolveProviderSkillSourceKind,
  type ProviderSkillSourceKind,
} from "@t3tools/client-runtime/providerSkills";
import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ProjectEntry,
  type ProjectHostSearchSource,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type PullRequestContextMetadata,
  type ScopedThreadRef,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import {
  BlocksIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  MessagesSquareIcon,
  PackageIcon,
  SettingsIcon,
  UserRoundIcon,
  type LucideIcon,
} from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { type ComposerSlashCommand, type ComposerTriggerKind } from "../../composer-logic";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Command, CommandGroup, CommandGroupLabel, CommandItem, CommandList } from "../ui/command";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { modelMentionAccent } from "./ModelMentionChip";
import { ComposerBanner } from "./ComposerBanner";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import {
  HostPluginChangeRequestMark,
  HostPluginIcon,
  useChangeRequestMarkHost,
} from "../HostPluginIcon";

export type ComposerCommandItem =
  | {
      id: string;
      type: "path";
      path: string;
      pathKind: ProjectEntry["kind"];
      searchTarget: ComposerPathSearchTarget;
      label: string;
      description: string;
    }
  /** Atelier fork: a published file a host plugin's index found, below the local suggestions. */
  | {
      id: string;
      type: "host-file";
      path: string;
      source: ProjectHostSearchSource;
      searchTarget: ComposerPathSearchTarget;
      label: string;
      description: string;
    }
  /** Atelier fork: asks the host for a longer list than the one it cut. */
  | {
      id: string;
      type: "host-more";
      source: ProjectHostSearchSource;
      searchTarget: ComposerPathSearchTarget;
      more: "ask" | "loading" | "cut";
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "slash-command";
      command: ComposerSlashCommand;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "provider-slash-command";
      provider: ProviderDriverKind;
      command: ServerProviderSlashCommand;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "skill";
      provider: ProviderDriverKind;
      skill: ServerProviderSkill;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "pull-request";
      pullRequest: PullRequestContextMetadata;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "thread";
      thread: ScopedThreadRef;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "environment";
      environmentId: EnvironmentId;
      machine: EnvironmentMachineKind;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "model";
      instanceId: ProviderInstanceId;
      model: string;
      driverKind: ProviderDriverKind;
      providerDisplayName: string;
      acpRegistryAgentId: string | undefined;
      acpRegistryIconUrl: string | undefined;
      label: string;
      description: string;
      /** The reasoning select a mention can set, with the levels the `@` menu offers next. */
      effort: {
        readonly optionId: string;
        readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>;
      } | null;
    }
  | {
      id: string;
      type: "model-effort";
      /** Null is Default: the mention sets no effort. */
      value: string | null;
      label: string;
      description: string;
    };

export const ComposerCommandMenu = memo(function ComposerCommandMenu(props: {
  listId: string;
  items: ComposerCommandItem[];
  resolvedTheme: "light" | "dark";
  isLoading: boolean;
  triggerKind: ComposerTriggerKind | null;
  /** Shown above the list; replaces the trigger's listbox label when set. */
  header?: { readonly node: ReactNode; readonly label: string } | undefined;
  /** Atelier fork: a line above the list, such as what a file search covered. */
  notice?: string | null;
  emptyStateText?: string;
  activeItemId: string | null;
  onHighlightedItemChange: (itemId: string | null) => void;
  onSelect: (item: ComposerCommandItem) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const listRef = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the highlighted menu item's DOM node into view
  useLayoutEffect(() => {
    if (!props.activeItemId || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(
      `[data-composer-item-id="${CSS.escape(props.activeItemId)}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [props.activeItemId]);

  return (
    <Command
      autoHighlight={false}
      mode="none"
      onItemHighlighted={(highlightedValue) => {
        props.onHighlightedItemChange(
          typeof highlightedValue === "string" ? highlightedValue : null,
        );
      }}
    >
      <ComposerBanner.Surface
        ref={listRef}
        className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap) **:data-[slot=command-item]:rounded-lg **:data-[slot=scroll-area-scrollbar]:data-[orientation=vertical]:my-4"
        data-composer-command-drawer="true"
      >
        {props.header?.node}
        {props.notice ? (
          <p className="px-5 pt-2.5 text-secondary-label text-xs">{props.notice}</p>
        ) : null}
        {props.items.length > 0 ? (
          <CommandList
            id={props.listId}
            aria-label={
              props.header?.label ??
              (props.triggerKind ? m(LISTBOX_LABEL_BY_TRIGGER[props.triggerKind]) : undefined)
            }
            className="max-h-72 min-h-0 scroll-pb-6"
          >
            {groupComposerItems(props.items).map((group) => (
              <CommandGroup key={group.source?.provider ?? "local"}>
                {group.source ? <HostFilesLabel source={group.source} /> : null}
                {group.items.map((item) => (
                  <ComposerCommandMenuItem
                    key={item.id}
                    optionId={composerSuggestionOptionId(props.listId, item.id)}
                    item={item}
                    triggerKind={props.triggerKind}
                    resolvedTheme={props.resolvedTheme}
                    isActive={props.activeItemId === item.id}
                    onHighlight={props.onHighlightedItemChange}
                    onSelect={props.onSelect}
                  />
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        ) : (
          <div className="px-5 pt-3.5 pb-7">
            <p className="text-secondary-label text-xs">
              {props.isLoading
                ? props.triggerKind === "skill" || props.triggerKind === "slash-command"
                  ? gt("Searching workspace skills...")
                  : props.triggerKind === "pull-request"
                    ? gt("Finding pull request...")
                    : gt("Searching workspace files...")
                : (props.emptyStateText ??
                  (props.triggerKind === "skill"
                    ? gt("No skills found. Try / to browse provider commands.")
                    : props.triggerKind === "path"
                      ? gt("No matching files or folders.")
                      : gt("No matching command.")))}
            </p>
          </div>
        )}
      </ComposerBanner.Surface>
    </Command>
  );
});

const ComposerCommandMenuItem = memo(function ComposerCommandMenuItem(props: {
  optionId: string;
  item: ComposerCommandItem;
  triggerKind: ComposerTriggerKind | null;
  resolvedTheme: "light" | "dark";
  isActive: boolean;
  onHighlight: (itemId: string | null) => void;
  onSelect: (item: ComposerCommandItem) => void;
}) {
  const m = useMessages();
  const skillSourceKind =
    props.item.type === "skill" ? resolveProviderSkillSourceKind(props.item.skill) : null;
  const isSlashSkill =
    props.triggerKind === "slash-command" && props.item.type === "skill" ? props.item.skill : null;
  const pullRequestPresentation =
    props.item.type === "pull-request" ? resolvePullRequestState(props.item.pullRequest, m) : null;
  const pullRequestMarkHost = useChangeRequestMarkHost(
    props.item.type === "pull-request" ? props.item.pullRequest.url : undefined,
  );
  const descriptionRef = useRef<HTMLSpanElement>(null);
  const [descriptionTruncated, setDescriptionTruncated] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the rendered description so only cut-off text gets a tooltip
  useLayoutEffect(() => {
    const description = descriptionRef.current;
    setDescriptionTruncated(
      props.isActive && !!description && description.scrollWidth > description.clientWidth,
    );
  }, [props.isActive]);

  return (
    <CommandItem
      render={<div id={props.optionId} />}
      aria-selected={props.isActive}
      value={props.item.id}
      data-composer-item-id={props.item.id}
      active={props.isActive}
      onMouseMove={() => {
        if (!props.isActive) props.onHighlight(props.item.id);
      }}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={() => {
        props.onSelect(props.item);
      }}
    >
      {props.item.type === "path" || props.item.type === "host-file" ? (
        <PierreEntryIcon
          pathValue={props.item.path}
          kind={props.item.type === "path" ? props.item.pathKind : "file"}
          theme={props.resolvedTheme}
        />
      ) : null}
      {props.item.type === "host-more" ? (
        <EllipsisIcon aria-hidden="true" className="size-4 shrink-0 text-secondary-label" />
      ) : null}
      {props.item.type === "thread" ? (
        <MessagesSquareIcon aria-hidden="true" className="size-4 shrink-0 text-secondary-label" />
      ) : null}
      {props.item.type === "environment" ? (
        <EnvironmentMachineIcon
          kind={props.item.machine}
          aria-hidden="true"
          className="size-4 shrink-0 text-secondary-label"
        />
      ) : null}
      {props.item.type === "model" ? (
        <ProviderInstanceIcon
          driverKind={props.item.driverKind}
          displayName={props.item.providerDisplayName}
          acpRegistryAgentId={props.item.acpRegistryAgentId}
          acpRegistryIconUrl={props.item.acpRegistryIconUrl}
          className="size-4 shrink-0"
          iconClassName="size-4"
        />
      ) : null}
      {pullRequestPresentation ? (
        <pullRequestPresentation.Icon
          role="img"
          aria-label={pullRequestPresentation.label}
          className={cn("size-4 shrink-0", pullRequestPresentation.toneClassName)}
        />
      ) : null}
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span
          className={cn(
            "min-w-0 shrink-0 truncate font-sans text-xs font-medium",
            // Atelier fork: the row about more files has no description to leave room for.
            props.item.type === "host-more" ? "max-w-full" : "max-w-[45%]",
            props.item.type === "host-more" && props.item.more !== "ask" && "text-secondary-label",
          )}
        >
          {isSlashSkill ? (
            <>
              <span className="text-secondary-label">/skill:</span>
              {formatProviderSkillDisplayName(isSlashSkill)}
            </>
          ) : (
            props.item.label
          )}
        </span>
        {pullRequestMarkHost ? <HostPluginChangeRequestMark host={pullRequestMarkHost} /> : null}
        <Tooltip open={descriptionTruncated}>
          <TooltipTrigger
            tabIndex={-1}
            render={
              <span
                ref={descriptionRef}
                className="min-w-0 flex-1 truncate text-left text-secondary-label text-xs"
              />
            }
          >
            {props.item.description}
          </TooltipTrigger>
          <TooltipPopup>{props.item.description}</TooltipPopup>
        </Tooltip>
        {skillSourceKind ? (
          <SkillSourceBadge
            kind={skillSourceKind}
            showSkillSuffix={props.triggerKind === "skill"}
          />
        ) : null}
        {props.item.type === "model" && props.item.effort ? (
          <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-secondary-label" />
        ) : null}
      </span>
    </CommandItem>
  );
});

/** Atelier fork: the host's files come last, so they split off as one group under its name. */
function groupComposerItems(items: ReadonlyArray<ComposerCommandItem>) {
  const hostedAt = items.findIndex(
    (item) => item.type === "host-file" || item.type === "host-more",
  );
  const first = items[hostedAt];
  if (first?.type !== "host-file" && first?.type !== "host-more")
    return [{ source: undefined, items }];
  return [
    ...(hostedAt === 0 ? [] : [{ source: undefined, items: items.slice(0, hostedAt) }]),
    { source: first.source, items: items.slice(hostedAt) },
  ];
}

/** Atelier fork: names the host and the ref its index follows above the files it found. */
function HostFilesLabel(props: { source: ProjectHostSearchSource }) {
  const host = useAtomValue(sourceControlClientsAtom).find(props.source.provider);
  return (
    <CommandGroupLabel>
      <span className="flex items-center gap-1.5">
        {host?.iconSvg ? <HostPluginIcon svg={host.iconSvg} className="size-3" /> : null}
        <span>{host?.label ?? props.source.provider}</span>
        <span className="font-mono font-normal">{props.source.ref}</span>
      </span>
    </CommandGroupLabel>
  );
}

/** Heads the `@` menu's effort step with the chosen model; Back returns to the model list. */
export function ComposerModelEffortHeader(props: {
  model: Extract<ComposerCommandItem, { type: "model" }>;
  onBack: (() => void) | undefined;
}) {
  const gt = useGT();
  const accent = modelMentionAccent(props.model.driverKind);
  return (
    <div className="flex min-w-0 items-center gap-1.5 border-b border-border/60 px-3 py-2">
      {props.onBack ? (
        <button
          type="button"
          className="-ms-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-secondary-label hover:text-foreground"
          aria-label={gt("Back to models")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={props.onBack}
        >
          <ChevronLeftIcon aria-hidden="true" className="size-3.5" />
        </button>
      ) : null}
      <ProviderInstanceIcon
        driverKind={props.model.driverKind}
        displayName={props.model.providerDisplayName}
        acpRegistryAgentId={props.model.acpRegistryAgentId}
        acpRegistryIconUrl={props.model.acpRegistryIconUrl}
        className="size-4 shrink-0"
        iconClassName="size-4"
      />
      <span
        className="min-w-0 truncate font-sans text-xs font-medium"
        style={accent ? { color: accent } : undefined}
      >
        {props.model.label}
      </span>
      <span className="ms-auto shrink-0 text-secondary-label text-xs">
        {gt("Reasoning effort")}
      </span>
    </div>
  );
}

export function composerSuggestionOptionId(listId: string, itemId: string): string {
  // JSON escapes lone UTF-16 surrogates before URI encoding without losing identity.
  return `${listId}-${encodeURIComponent(JSON.stringify(itemId))}`;
}

const LISTBOX_LABEL_BY_TRIGGER: Record<ComposerTriggerKind, string> = {
  path: msg("Files and folders"),
  "pull-request": msg("Pull requests"),
  "slash-command": msg("Commands"),
  skill: msg("Skills"),
};

const SKILL_SOURCE_ICON_BY_KIND: Record<ProviderSkillSourceKind, LucideIcon> = {
  app: BlocksIcon,
  repo: FolderIcon,
  project: FolderIcon,
  personal: UserRoundIcon,
  system: SettingsIcon,
  other: PackageIcon,
};

const SKILL_SOURCE_LABEL_BY_KIND: Record<
  ProviderSkillSourceKind,
  { readonly label: string; readonly skillLabel: string }
> = {
  app: {
    label: msg("App", { $context: "skill source badge" }),
    skillLabel: msg("App Skill"),
  },
  repo: {
    label: msg("Repo", { $context: "skill source badge" }),
    skillLabel: msg("Repo Skill"),
  },
  project: {
    label: msg("Project", { $context: "skill source badge" }),
    skillLabel: msg("Project Skill"),
  },
  personal: {
    label: msg("Personal", { $context: "skill source badge" }),
    skillLabel: msg("Personal Skill"),
  },
  system: {
    label: msg("System", { $context: "skill source badge" }),
    skillLabel: msg("System Skill"),
  },
  other: {
    label: msg("Provider", { $context: "skill source badge" }),
    skillLabel: msg("Provider Skill"),
  },
};

function SkillSourceBadge(props: { kind: ProviderSkillSourceKind; showSkillSuffix: boolean }) {
  const m = useMessages();
  const Icon = SKILL_SOURCE_ICON_BY_KIND[props.kind];
  const labels = SKILL_SOURCE_LABEL_BY_KIND[props.kind];
  return (
    <Badge className="ms-auto" variant="secondary">
      <Icon aria-hidden="true" className="text-current" />
      {m(props.showSkillSuffix ? labels.skillLabel : labels.label)}
    </Badge>
  );
}
