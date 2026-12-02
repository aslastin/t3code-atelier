import { GIT_VCS_KIND, type EnvironmentId, type PluginSummary } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { GitBranchIcon } from "lucide-react";

import { cn } from "../lib/utils";
import { pluginEnvironment } from "../state/plugins";
import { useEnvironmentQuery } from "../state/query";
import { vcsEnvironment } from "../state/vcs";

// Atelier fork: a branch in a VCS plugin's repository shows that plugin's icon, so a folder with
// both `.git` and another VCS's metadata says which one T3 Code picked.

/**
 * The VCS plugin that owns a repository, by the driver kind its status reports. Undefined while
 * the plugin list loads, so an icon waits instead of flashing Git's.
 */
export function useVcsPlugin(
  environmentId: EnvironmentId,
  kind: string | undefined,
): PluginSummary | null | undefined {
  const isPlugin = kind !== undefined && kind !== GIT_VCS_KIND;
  const list = useEnvironmentQuery(
    isPlugin ? pluginEnvironment.list({ environmentId, input: {} }) : null,
    useMessages(),
  );
  if (!isPlugin) return null;
  if (list.data === null) return list.error === null ? undefined : null;
  return list.data.plugins.find((plugin) => plugin.id === kind) ?? null;
}

/**
 * The branch icon of the checkout at `cwd`, for rows with no VCS status at hand. Render it only
 * where it shows, such as in a hover card: it subscribes to the checkout's branch.
 */
export function CheckoutBranchIcon({
  environmentId,
  cwd,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null | undefined;
  readonly className?: string;
}) {
  const branch = useEnvironmentQuery(
    cwd ? vcsEnvironment.branch({ environmentId, input: { cwd } }) : null,
  );
  const plugin = useVcsPlugin(environmentId, branch.data?.kind);
  const branchLoading = Boolean(cwd) && branch.data === null && branch.error === null;
  return (
    <VcsKindIcon
      plugin={branchLoading ? undefined : plugin}
      {...(className === undefined ? {} : { className })}
    />
  );
}

/**
 * The branch icon, or the plugin's own icon when a VCS plugin owns the repository. Callers name it.
 * An undefined plugin is still loading and keeps the icon's space empty.
 */
export function VcsKindIcon({
  plugin,
  className,
}: {
  readonly plugin: PluginSummary | null | undefined;
  readonly className?: string;
}) {
  if (plugin === undefined)
    return <span aria-hidden className={cn("size-3 shrink-0", className)} />;
  if (plugin?.iconSvg == null)
    return <GitBranchIcon className={cn("size-3 shrink-0", className)} />;
  return (
    <img
      alt=""
      className={cn("size-3 shrink-0", className)}
      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(plugin.iconSvg)}`}
    />
  );
}
