# Telemetry in T3 Code Atelier

Open **Settings > Maintenance** and find **Send telemetry** in the **Diagnostics** section. Choose one environment or **All environments**. Open **What to send**, select the channels you want, then turn on **Send telemetry**. Switching it off takes effect immediately and remembers your choices and receiver addresses.

A fresh installation starts with every channel off. When you upgrade, a receiver you previously configured in settings or through the environment continues receiving its configured signals. Product analytics and T3 Connect tracing each require an explicit choice.

The settings apply to the selected server. The Atelier browser and desktop renderer follow their authenticated primary server's permissions. Desktop main follows its embedded environment. **All environments** reports which servers confirmed the change, which are unavailable and which need an update. A disconnected server keeps its previous settings.

## Product usage events

With product analytics enabled, the server sends usage events to `ingest.t3.codes` under a hashed random install ID (plus a hashed T3 Connect account ID when signed in). Official clients can also supply random device IDs when they connect. Atelier clients omit analytics identifiers from the connection handshake. Events contain provider, catalog model name (non-catalog models report as custom), reasoning effort, permission mode, turn/request outcome, duration, release channel, and token counts.

Product events do not include prompts, responses, file contents, or credentials (unless you explicitly approve an [agent feedback](#agent-feedback) card with conversation text attached).

## Relay connection diagnostics

With T3 Connect tracing enabled, builds configured for it send connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames) to Axiom.

## What blocks a channel

- **Environment**: `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` blocks product events and T3 Connect tracing (`DO_NOT_TRACK=1` takes precedence). CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`) block them too unless `T3CODE_TELEMETRY_ENABLED=true`.
- **Managed policy**: Administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) for servers and desktop apps, which blocks the same two channels.
- **OpenTelemetry SDK**: The effective `T3CODE_OTEL_SDK_DISABLED` or `OTEL_SDK_DISABLED` setting disables OpenTelemetry exports, including Connect traces. The T3-specific variable takes precedence.

Your own OpenTelemetry receiver is not affected by the telemetry variables or the policy. Blocked channels appear off, name what blocks them, and their switches are locked. Changes made under **All environments** skip those channels and preserve their saved choices. Setting `T3CODE_TELEMETRY_ENABLED=true` lets you choose whether to send T3 telemetry. You can always turn off **Send telemetry** if it was enabled.

The desktop app reads `T3CODE_TELEMETRY_ENABLED` and `DO_NOT_TRACK` from your shell profile on macOS and Linux. On Windows, set them as user environment variables. Restart the app after changing its startup environment.

## Agent feedback

Optional tool for agents to report T3 Code bugs or missing capabilities. Configure in **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `t3 feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic**: Also sends minimal automated reports (problem kind + tool/command name only—no text or conversation) when an agent hits a T3 tool failure; enables `t3 feedback` CLI reporting (up to 10/hour).

Reports travel with product analytics: one leaves the machine only while product analytics is selected for that environment and **Send telemetry** is on. Otherwise it is saved locally and its card says it was not sent.

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `t3 feedback list [--json]`.

## Mobile app diagnostics

Official clients use their own controls. The official iOS or Android app sends crash reports and relay connection traces through the T3 Connect relay to Axiom. Toggle **Send crash reports** and **Send connection traces** separately in **Settings → About T3 Code → Diagnostics**. Server environment variables and managed policy do not control them.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

For receiver-only export, open **What to send**, select **My OpenTelemetry receiver**, and leave both T3 channels off. Under **All environments**, expand the environment whose receiver you want to configure. Each environment saves its own addresses. When one environment is selected, its form opens directly. Enter and save the OTLP HTTP endpoint for each signal you want (for example `http://localhost:4318/v1/traces`). Turn on **Send telemetry**. Changes take effect immediately.

The receiver must be reachable from that server. When the channel is active, opening the endpoint settings checks the saved addresses. **Test** sends an empty export from the server. Checks send authentication headers only to the currently configured endpoint for that signal and do not follow redirects.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). An overridden signal shows **Set by environment** and names the variable that set it, and its **Test** checks the running endpoint instead of the field. Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
