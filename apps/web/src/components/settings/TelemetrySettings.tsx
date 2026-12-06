import {
  AuthSettingsWriteScope,
  type TelemetryPreferences,
  type TelemetryStatus,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { Activity, useState, useSyncExternalStore } from "react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  desktopRelayTelemetryAllowed,
  relayTracingDestination,
  subscribeDesktopRelayTelemetry,
} from "../../cloud/publicConfig";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Switch } from "../ui/switch";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { SettingsSearchTarget, useSettingsSearchTargetId } from "./settingsLayout";
import { TelemetryExportSettings } from "./TelemetryExportSettings";

import {
  nextTelemetryChoice,
  saveTelemetryChoice,
  telemetryChoiceIssue,
  telemetryChoiceSelected,
  telemetryTargetIssue,
} from "./TelemetrySettings.logic";

const channels = {
  analytics: msg("T3 product analytics (PostHog)"),
  connect: msg("T3 Connect tracing (Axiom)"),
  otlp: msg("My OpenTelemetry receiver"),
} as const;

const reasons = {
  on: msg("On"),
  off: msg({ context: "export disabled" })`Off`,
  sdk: msg("OpenTelemetry SDK disabled"),
  policy: msg("Blocked by managed policy"),
  environment: msg("Disabled by T3CODE_TELEMETRY_ENABLED"),
  pending: msg("Waiting for shell settings"),
  unavailable: msg("Unavailable in this build"),
  exporters: msg("All OTLP signal exporters are disabled by the environment"),
  noEndpoint: msg("No OTLP endpoint configured"),
} satisfies Record<TelemetryStatus["otlp"], unknown>;

const outcomes = {
  ...reasons,
  unavailable: msg("Unavailable"),
  incompatible: msg("Incompatible server"),
  denied: msg("Permission denied"),
  confirmed: msg("Telemetry choice saved"),
  unconfirmed: msg("Telemetry choice not confirmed"),
  noChannel: reasons.unavailable,
  desktop: msg("Blocked by desktop settings"),
  allBlocked: msg("All telemetry channels are blocked"),
} as const;

export function TelemetrySettings() {
  const gt = useGT();
  const m = useMessages();
  const { environments, connectedEnvironments, scope } = useSettingsScope();
  const primaryId = usePrimaryEnvironmentId();
  const writable = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [saving, setSaving] = useState(false);
  const [report, setReport] = useState<ReadonlyMap<string, keyof typeof outcomes>>(new Map());
  const searchTarget = useSettingsSearchTargetId();
  const targetsDisclosure =
    searchTarget === "telemetry-export" || searchTarget === "telemetry-endpoints";
  const [expanded, setExpanded] = useState<boolean | undefined>(targetsDisclosure || undefined);
  const [previousTarget, setPreviousTarget] = useState(searchTarget);
  const desktopAllowsRelay = useSyncExternalStore(
    subscribeDesktopRelayTelemetry,
    desktopRelayTelemetryAllowed,
  );
  if (scope.kind !== "environment" && scope.kind !== "all") return null;
  if (previousTarget !== searchTarget) {
    setPreviousTarget(searchTarget);
    if (targetsDisclosure) setExpanded(true);
  }

  const targets = environments.map((env) => {
    const connected = env.connection.phase === "connected" && !!env.serverConfig;
    let status = connected ? env.serverConfig?.observability?.telemetry : undefined;
    let blockedByDesktop = false;
    if (
      status?.connect === "unavailable" &&
      env.environmentId === primaryId &&
      relayTracingDestination() &&
      status.rendererConnect
    ) {
      const serverAllowsChoice =
        status.rendererConnect === "on" || status.rendererConnect === "off";
      blockedByDesktop = desktopAllowsRelay === false && serverAllowsChoice;
      status = {
        ...status,
        connect:
          !serverAllowsChoice || desktopAllowsRelay === true
            ? status.rendererConnect
            : desktopAllowsRelay === null
              ? "pending"
              : "off",
      };
    }
    return {
      env,
      label: settingsScopeEnvironmentLabel(env, environments),
      status,
      blockedByDesktop,
      issue: telemetryTargetIssue(connected, status, writable.has(env.environmentId)),
    } as const;
  });

  const summary = (status: TelemetryStatus, allBlocked: boolean) => {
    if (allBlocked) return m(outcomes.allBlocked);
    const count = [status.analytics, status.connect, status.otlp].filter(
      (value) => value === "on",
    ).length;
    if (count === 0) return m(reasons.off);
    if (count === 1 && status.otlp === "on") return gt`Only my OpenTelemetry receiver`;
    return gt`Active channels: ${{ count }}`;
  };
  const write = async (key: keyof TelemetryPreferences, value: boolean) => {
    if (
      key === "enabled" &&
      value &&
      targets.some(
        ({ status }) =>
          status &&
          !status.preferences.analytics &&
          !status.preferences.connect &&
          !status.preferences.otlp,
      )
    ) {
      setExpanded(true);
    }
    setSaving(true);
    setReport(new Map());
    setReport(
      new Map(
        await Promise.all(
          targets.map(async (target) => {
            const outcome = await saveTelemetryChoice(target, key, value, async () => {
              const response = await update({
                environmentId: target.env.environmentId,
                input: { patch: { observability: { telemetry: { [key]: value } } } },
              });
              return response._tag === "Success"
                ? response.value.observability.telemetry
                : undefined;
            });
            return [target.env.environmentId, outcome] as const;
          }),
        ),
      ),
    );
    setSaving(false);
  };

  const row = (key: keyof TelemetryPreferences, label: string) => {
    const eligible = targets.filter(
      (t) => t.status && (key !== "connect" || t.status.connect !== "unavailable"),
    );
    if (key === "connect" && eligible.length === 0) return null;
    const anyOn = eligible.some((t) => telemetryChoiceSelected(t, key));
    const mixed = anyOn && eligible.some((t) => !telemetryChoiceSelected(t, key));
    const next = nextTelemetryChoice(eligible, key);
    const states = targets.map((target) => {
      const { env, status, blockedByDesktop } = target;
      if (!status) return null;
      const state =
        key === "enabled"
          ? summary(status, telemetryChoiceIssue(target, key, true) === "allBlocked")
          : key === "connect" && blockedByDesktop
            ? m(outcomes.desktop)
            : status[key] === "sdk" && status.sdkDisabledBy
              ? gt`Disabled by ${{ variable: status.sdkDisabledBy }}`
              : status[key] === "environment" && status.t3DisabledBy
                ? gt`Disabled by ${{ variable: status.t3DisabledBy }}`
                : status[key] === "off" && !status.preferences.enabled && status.preferences[key]
                  ? gt`Selected · sending paused`
                  : m(reasons[status[key]]);
      return (
        <span key={env.environmentId} className="text-xs text-muted-foreground">
          {targets.length === 1 ? state : `${target.label} · ${state}`}
        </span>
      );
    });
    return (
      <label key={key} className="flex items-center justify-between gap-4 py-2">
        <span className="grid gap-0.5">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-medium">{label}</span>
            {key === "enabled" && (
              <span id="telemetry-scope" className="text-xs text-muted-foreground">
                {gt`Applies to ${{ scope: scope.label }}`}
              </span>
            )}
          </span>
          {states}
        </span>
        <Switch
          size="sm"
          aria-label={label}
          aria-describedby={key === "enabled" ? "telemetry-scope" : undefined}
          checked={anyOn}
          mixed={mixed}
          disabled={saving || !eligible.some((t) => !telemetryChoiceIssue(t, key, next))}
          onCheckedChange={() => void write(key, next)}
        />
      </label>
    );
  };

  return (
    <SettingsSearchTarget id="telemetry-export" className="px-4 py-2 sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4">
        <div className="min-w-48 flex-1">{row("enabled", gt`Send telemetry`)}</div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-expanded={expanded === true}
          aria-controls="telemetry-channels"
          onClick={() => setExpanded(!expanded)}
        >
          {gt`What to send`}
        </Button>
      </div>
      <div id="telemetry-channels">
        {expanded && (
          <div className="border-t border-border/60">
            {row("analytics", m(channels.analytics))}
            {row("connect", m(channels.connect))}
            {row("otlp", m(channels.otlp))}
          </div>
        )}
        <SettingsSearchTarget
          id={
            scope.kind === "environment" && targets[0]?.issue === "incompatible"
              ? "telemetry-endpoints"
              : undefined
          }
          role="status"
          className="text-xs text-muted-foreground"
        >
          {targets.map(({ env, label, issue }) => {
            const outcome = issue ?? report.get(env.environmentId);
            return outcome ? (
              <p key={env.environmentId}>
                {label} · {m(outcomes[outcome])}
              </p>
            ) : null;
          })}
        </SettingsSearchTarget>
        {expanded !== undefined && (scope.kind === "all" || targets[0]?.status) && (
          <Activity mode={expanded ? "visible" : "hidden"}>
            <TelemetryExportSettings />
          </Activity>
        )}
      </div>
    </SettingsSearchTarget>
  );
}
