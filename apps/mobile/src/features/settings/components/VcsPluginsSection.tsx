import type { PluginSummary } from "@t3tools/contracts";
import { msg, useGT } from "gt-react-native";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";

import { m } from "../../../i18n/messages";
import { useEnvironmentQuery } from "../../../state/query";
import { pluginEnvironment } from "../../../state/plugins";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsProviderRow } from "./SettingsProviderRow";
import { SettingsSection } from "./SettingsSection";

// Atelier fork: the plugins on each environment and whether they work: VCS plugins in a section
// of their own, host plugins with the other hosts. Importing and removing plugins runs commands
// on the server, so it stays in the web and desktop Settings.

function pluginStatusText(plugin: PluginSummary): string {
  if (plugin.problems.length > 0) return plugin.problems.join(" ");
  if (plugin.lastError) return plugin.lastError.message;
  switch (plugin.status) {
    case "disabled":
      return m(msg("Turned off"));
    case "checking":
      return m(msg("Checking…"));
    case "available":
      if (plugin.kind === "host")
        return m(msg("Host plugin. Its pull requests open in the browser."));
      return plugin.checkpoints.length > 0
        ? m(
            msg("VCS plugin. Checkpoints: {strategies}", {
              strategies: plugin.checkpoints.join(", "),
            }),
          )
        : m(
            msg(
              "VCS plugin. No checkpoints: turns in its repositories cannot be diffed or rolled back.",
            ),
          );
    default:
      return m(msg("Unavailable"));
  }
}

// What the server ignored in the manifest follows, so a typo in a command name shows.
const pluginSummary = (plugin: PluginSummary) =>
  [
    pluginStatusText(plugin),
    ...(plugin.account && plugin.status === "available"
      ? [m(msg("Authenticated as {account}", { account: plugin.account }))]
      : []),
    ...(plugin.uncheckpointedProjects && plugin.uncheckpointedProjects.length > 0
      ? [
          m(
            msg(
              "No checkpoints in {projects}: native snapshots cover the whole repository, and these projects are subfolders of it.",
              {
                projects: plugin.uncheckpointedProjects.map((project) => project.title).join(", "),
              },
            ),
          ),
        ]
      : []),
    ...(plugin.notes ?? []),
  ].join(" ");

function usePlugins(environment: SettingsTarget, kind: PluginSummary["kind"]) {
  const advertised = environment.serverConfig.environment.capabilities.vcsPlugins === true;
  const list = useEnvironmentQuery(
    advertised
      ? pluginEnvironment.list({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  // Host plugins come in a list of their own, which a client older than them never reads.
  return (kind === "host" ? list.data?.hosts : list.data?.plugins) ?? [];
}

function PluginRow(props: { readonly plugin: PluginSummary; readonly separated: boolean }) {
  const { plugin } = props;
  return (
    <SettingsProviderRow
      icon={
        plugin.iconSvg ? (
          <View className="size-[18px]">
            <SvgXml xml={plugin.iconSvg} width="100%" height="100%" />
          </View>
        ) : null
      }
      label={plugin.label}
      detail={plugin.version}
      description={pluginSummary(plugin)}
      ready={plugin.status === "available"}
      separated={props.separated}
    />
  );
}

/** An environment's host plugins as rows, for the end of its hosts list. */
export function HostPluginRows(props: { readonly environment: SettingsTarget }) {
  return usePlugins(props.environment, "host").map((plugin) => (
    <PluginRow key={plugin.id} plugin={plugin} separated />
  ));
}

function EnvironmentPlugins(props: {
  readonly environment: SettingsTarget;
  readonly title: string;
}) {
  const plugins = usePlugins(props.environment, "vcs");
  if (plugins.length === 0) return null;
  return (
    <SettingsSection title={props.title}>
      {plugins.map((plugin, index) => (
        <PluginRow key={plugin.id} plugin={plugin} separated={index > 0} />
      ))}
    </SettingsSection>
  );
}

export function VcsPluginsSection(props: { readonly environments: readonly SettingsTarget[] }) {
  const gt = useGT();
  const environments = props.environments.filter(
    (target) => target.serverConfig.environment.capabilities.vcsPlugins === true,
  );
  return (
    <>
      {environments.map((environment) => (
        <EnvironmentPlugins
          key={environment.environmentId}
          environment={environment}
          title={
            props.environments.length > 1
              ? gt("VCS plugins · {environment}", { environment: environment.label })
              : gt("VCS plugins")
          }
        />
      ))}
    </>
  );
}
