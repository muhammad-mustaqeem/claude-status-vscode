import * as vscode from "vscode";
import {
  CLAUDE_PROVIDER,
  componentKey,
  DAY_MS,
  decideNotification,
  fetchJSON,
  filterComponents as filterFor,
  formatDuration,
  formatStatus,
  formatTimeAgo,
  INCIDENT_POLL_SECONDS,
  IncidentsResponse,
  indicatorFor,
  isMonitored,
  maintenanceDue,
  md,
  normalizeProviders,
  previousIndicator,
  ProviderConfig,
  pruneNotified,
  recordSpan,
  ScheduledMaintenance,
  SeenState,
  Span,
  StatusComponent,
  StatusSummary,
  UPTIME_RETENTION_DAYS,
  uptimePercent,
  worstOf,
} from "./core";

// ─── Presentation tables ─────────────────────────────────────

const INDICATOR_MAP: Record<string, { icon: string; label: string }> = {
  none: { icon: "$(check)", label: "Operational" },
  minor: { icon: "$(warning)", label: "Minor Issue" },
  major: { icon: "$(error)", label: "Major Outage" },
  critical: { icon: "$(error)", label: "Critical Outage" },
  maintenance: { icon: "$(wrench)", label: "Maintenance" },
};

const COMPONENT_STATUS_ICON: Record<string, string> = {
  operational: "$(pass-filled)",
  degraded_performance: "$(warning)",
  partial_outage: "$(warning)",
  major_outage: "$(error)",
  under_maintenance: "$(wrench)",
};

function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("claudeStatus");
}

// ─── Extension ───────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {
  // ── State ────────────────────────────────────────────────
  // In-memory, per window. Anything several windows must agree on (what was
  // last announced, uptime) lives in globalState instead.
  const summaries = new Map<string, StatusSummary>();
  // When each provider last answered, and why it last failed. A provider with
  // no recent answer is "stale": its old summary must not count as current.
  const lastOk = new Map<string, number>();
  const lastError = new Map<string, string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let activePollInterval = 0;
  let inflight: Promise<number> | undefined;

  /** How long without an answer before data counts as out of date. */
  function staleAfterMs(): number {
    return 3 * Math.max(activePollInterval, INCIDENT_POLL_SECONDS * 1000);
  }

  function isStale(provider: ProviderConfig): boolean {
    const ok = lastOk.get(provider.name);
    return ok === undefined || Date.now() - ok > staleAfterMs();
  }

  // ── Status bar item (recreated on alignment/priority change) ──
  function makeStatusBarItem(): vscode.StatusBarItem {
    const align =
      cfg().get<string>("statusBar.alignment", "right") === "left"
        ? vscode.StatusBarAlignment.Left
        : vscode.StatusBarAlignment.Right;
    const prio = cfg().get<number>("statusBar.priority", 0);
    const item = vscode.window.createStatusBarItem(align, prio);
    item.command = "claude-status.showDetails";
    item.name = "Claude Status";
    item.text = "$(sync~spin) Claude";
    item.tooltip = "Fetching status...";
    item.show();
    return item;
  }

  let statusBarItem = makeStatusBarItem();
  context.subscriptions.push(statusBarItem);

  // ── Providers ────────────────────────────────────────────
  function getProviders(): ProviderConfig[] {
    return normalizeProviders(cfg().get("providers", []));
  }

  /** Forget providers that were removed or renamed in settings. */
  function pruneRemovedProviders(providers: ProviderConfig[]) {
    const names = new Set(providers.map((p) => p.name));
    for (const map of [summaries, lastOk, lastError]) {
      for (const k of map.keys()) if (!names.has(k)) map.delete(k);
    }
  }

  // ── Feature 2: Component filtering ──────────────────────
  function filterSetting(): string[] {
    const v = cfg().get<unknown>("filteredComponents", []);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  }

  function filterComponents(
    provider: string,
    components: StatusComponent[],
  ): StatusComponent[] {
    return filterFor(filterSetting(), provider, components);
  }

  // ── Feature 4: Uptime tracking ──────────────────────────
  // Stored as spans of time per indicator in globalState, shared by every
  // window, and weighted by duration rather than by number of polls.
  function recordUptime(provider: string, indicator: string) {
    const key = `uptimeSpans:${provider}`;
    const spans = context.globalState.get<Span[]>(key, []);
    void context.globalState.update(
      key,
      recordSpan(spans, indicator, Date.now(), staleAfterMs()),
    );
  }

  function getUptime(provider: string): number | null {
    return uptimePercent(
      context.globalState.get<Span[]>(`uptimeSpans:${provider}`, []),
      Date.now(),
    );
  }

  function offerStatusPage(provider: string, shown: Thenable<string | undefined>) {
    void shown.then((a) => {
      if (a !== "Open Status Page") return;
      const p = getProviders().find((x) => x.name === provider);
      if (p) void vscode.env.openExternal(vscode.Uri.parse(p.url));
    });
  }

  // ── Feature 1: Notifications on status changes ──────────
  // The last indicator seen is shared through globalState, so with several
  // windows open only the first one to see a change announces it. It is
  // updated even while notifications are off, so turning them back on
  // doesn't replay an old change.
  function notifyStatusChange(provider: string, indicator: string) {
    const key = `lastSeen:${provider}`;
    const now = Date.now();
    const prev = previousIndicator(
      context.globalState.get<SeenState>(key),
      now,
      staleAfterMs(),
    );
    void context.globalState.update(key, { indicator, at: now } satisfies SeenState);
    if (prev === indicator) return;

    const decision = decideNotification(prev, indicator, {
      enabled: cfg().get<boolean>("notifications.enabled", true),
      onDegraded: cfg().get<boolean>("notifications.onDegraded", true),
      onRecovered: cfg().get<boolean>("notifications.onRecovered", true),
      onMaintenance: cfg().get<boolean>("notifications.onMaintenance", true),
    });
    if (!decision) return;

    const label = INDICATOR_MAP[indicator]?.label ?? indicator;
    const prevLabel = INDICATOR_MAP[prev!]?.label ?? prev;
    switch (decision.kind) {
      case "worse":
        offerStatusPage(
          provider,
          (decision.level === "error"
            ? vscode.window.showErrorMessage
            : vscode.window.showWarningMessage)(
            `${provider}: ${label} (was ${prevLabel})`,
            "Open Status Page",
          ),
        );
        break;
      case "maintenance":
        offerStatusPage(
          provider,
          vscode.window.showInformationMessage(
            `${provider}: Maintenance in progress`,
            "Open Status Page",
          ),
        );
        break;
      case "recovered":
        void vscode.window.showInformationMessage(
          `${provider}: All systems operational again`,
        );
        break;
    }
  }

  // ── Feature 5: Scheduled maintenance alerts ─────────────
  // Announced IDs live in globalState and are re-read every time, so other
  // windows see them; finished maintenance is pruned.
  function notifyMaintenance(
    provider: string,
    maintenances: ScheduledMaintenance[],
  ) {
    const now = Date.now();
    const notified = pruneNotified(
      context.globalState.get("notifiedMaintenances"),
      now,
    );
    const due = maintenances.filter(
      (m) => !(m.id in notified) && maintenanceDue(m, now),
    );
    for (const m of due) {
      notified[m.id] = new Date(m.scheduled_until).getTime() || now + DAY_MS;
    }
    void context.globalState.update("notifiedMaintenances", notified);

    if (!cfg().get<boolean>("notifications.enabled", true)) return;
    if (!cfg().get<boolean>("notifications.onMaintenance", true)) return;
    for (const m of due) {
      const startsIn = new Date(m.scheduled_for).getTime() - now;
      offerStatusPage(
        provider,
        vscode.window.showInformationMessage(
          `${provider}: Maintenance in ${formatDuration(startsIn)} — ${m.name}`,
          "Open Status Page",
        ),
      );
    }
  }

  // ── Render status bar ───────────────────────────────────
  function renderStatusBar() {
    const providers = getProviders();
    const format = cfg().get<string>("statusBar.format", "icon-label");
    const multiProvider = providers.length > 1;
    const brandLabel = multiProvider ? "Services" : "Claude";

    // Only providers that answered recently say anything about "now".
    const fresh = providers.filter((p) => !isStale(p) && summaries.has(p.name));
    if (fresh.length === 0) {
      statusBarItem.text =
        format === "icon"
          ? "$(question)"
          : `$(question) ${brandLabel}: Unknown`;
      statusBarItem.backgroundColor = undefined;
      const reasons = providers.map(
        (p) =>
          `${p.name} (${p.url}): ${lastError.get(p.name) ?? "no response yet"}`,
      );
      statusBarItem.tooltip = `Can't get current status.\n${reasons.join("\n")}\n\nRun "Claude Status: Refresh" to retry.`;
      return;
    }

    const filter = filterSetting();
    const allIndicators = fresh.map((p) =>
      indicatorFor(filter, p.name, summaries.get(p.name)!),
    );
    const worst = worstOf(allIndicators);
    const mapping = INDICATOR_MAP[worst] || INDICATOR_MAP["none"];

    // Feature 9: status bar format
    let worstComponentName = "";
    if (format === "icon-label-detail") {
      for (const p of fresh) {
        const summary = summaries.get(p.name)!;
        for (const comp of filterComponents(p.name, summary.components)) {
          if (comp.status !== "operational") {
            worstComponentName = comp.name;
            break;
          }
        }
        if (worstComponentName) break;
      }
    }

    switch (format) {
      case "icon":
        statusBarItem.text = mapping.icon;
        break;
      case "icon-label-detail":
        statusBarItem.text = worstComponentName
          ? `${mapping.icon} ${brandLabel}: ${mapping.label} (${worstComponentName})`
          : `${mapping.icon} ${brandLabel}: ${mapping.label}`;
        break;
      default:
        statusBarItem.text = `${mapping.icon} ${brandLabel}: ${mapping.label}`;
    }

    statusBarItem.backgroundColor =
      worst === "major" || worst === "critical"
        ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : worst === "minor" || worst === "maintenance"
          ? new vscode.ThemeColor("statusBarItem.warningBackground")
          : undefined;

    // ── Rich tooltip ──────────────────────────────────────
    // Not trusted: everything below comes from remote status pages, so no
    // command links may run from here. Remote strings go through md().
    const tip = new vscode.MarkdownString("", true);
    tip.supportThemeIcons = true;

    for (const provider of providers) {
      const summary = summaries.get(provider.name);
      const stale = isStale(provider);

      tip.appendMarkdown(
        multiProvider
          ? `### $(hubot) ${md(provider.name)}\n\n`
          : `### $(hubot) Claude Status\n\n`,
      );

      if (stale) {
        const ok = lastOk.get(provider.name);
        tip.appendMarkdown(
          `$(warning) **Can't reach ${md(provider.url)}** — ${md(lastError.get(provider.name) ?? "no response yet")}` +
            (ok ? `. Last good data ${formatTimeAgo(ok)}; shown below but not counted.` : "") +
            `\n\n`,
        );
      }
      if (!summary) {
        tip.appendMarkdown(`---\n\n`);
        continue;
      }

      tip.appendMarkdown(`**${md(summary.status.description)}**\n\n`);

      const uptime = getUptime(provider.name);
      if (uptime !== null) {
        tip.appendMarkdown(
          `$(graph) Observed uptime, last ${UPTIME_RETENTION_DAYS} days: **${uptime.toFixed(2)}%**\n\n`,
        );
      }

      tip.appendMarkdown(`---\n\n`);

      for (const comp of filterComponents(provider.name, summary.components)) {
        const icon = COMPONENT_STATUS_ICON[comp.status] || "$(question)";
        tip.appendMarkdown(
          `${icon} **${md(comp.name)}** — ${md(formatStatus(comp.status))}\n\n`,
        );
      }

      if (summary.incidents.length > 0) {
        tip.appendMarkdown(`---\n\n#### $(alert) Active Incidents\n\n`);
        for (const inc of summary.incidents) {
          tip.appendMarkdown(
            `$(alert) **${md(inc.name)}** (${md(inc.impact)}) — ${formatTimeAgo(inc.created_at)}\n\n`,
          );
        }
      }

      if (summary.scheduled_maintenances.length > 0) {
        tip.appendMarkdown(`---\n\n#### $(wrench) Scheduled Maintenance\n\n`);
        for (const m of summary.scheduled_maintenances) {
          const dt = new Date(m.scheduled_for);
          tip.appendMarkdown(
            `$(wrench) **${md(m.name)}** — ${dt.toLocaleDateString()} ${dt.toLocaleTimeString()}\n\n`,
          );
        }
      }

      tip.appendMarkdown(`---\n\n`);
      const checked = lastOk.get(provider.name);
      tip.appendMarkdown(
        `*Checked ${checked ? formatTimeAgo(checked) : "never"} — Click for details*\n\n`,
      );
    }

    statusBarItem.tooltip = tip;
  }

  // ── Polling engine ──────────────────────────────────────
  /**
   * Fetches every provider; resolves to how many could not be reached.
   * Calls made while a poll is running share it, so a slow old response
   * can't land after (and overwrite) a newer one.
   */
  function poll(): Promise<number> {
    inflight ??= pollOnce().finally(() => {
      inflight = undefined;
    });
    return inflight;
  }

  async function pollOnce(): Promise<number> {
    let anyIncident = false;
    let failed = 0;

    const providers = getProviders();
    pruneRemovedProviders(providers);
    const filter = filterSetting();
    const results = await Promise.allSettled(
      providers.map((p) =>
        fetchJSON<StatusSummary>(`${p.url}/api/v2/summary.json`),
      ),
    );

    for (const [i, result] of results.entries()) {
      const provider = providers[i];
      if (result.status === "rejected") {
        failed++;
        lastError.set(
          provider.name,
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
        );
        continue;
      }
      const summary = result.value;
      if (!summary?.status || !Array.isArray(summary.components)) {
        failed++;
        lastError.set(provider.name, "Response is not a Statuspage summary");
        continue;
      }
      summary.incidents ??= [];
      summary.scheduled_maintenances ??= [];
      lastOk.set(provider.name, Date.now());
      lastError.delete(provider.name);
      summaries.set(provider.name, summary);

      // Uptime is about the provider; notifications follow the filter.
      recordUptime(provider.name, summary.status.indicator || "none");
      notifyStatusChange(provider.name, indicatorFor(filter, provider.name, summary));
      notifyMaintenance(provider.name, summary.scheduled_maintenances);
      if (summary.incidents.length > 0) anyIncident = true;
    }

    renderStatusBar();
    adjustPolling(anyIncident);
    return failed;
  }

  // ── Feature 7: Auto-adjust polling during incidents ─────
  function adjustPolling(hasIncident: boolean) {
    const normalSec = Math.max(
      30,
      cfg().get<number>("pollingIntervalSeconds", 300),
    );
    const targetMs = hasIncident
      ? Math.min(normalSec * 1000, INCIDENT_POLL_SECONDS * 1000)
      : normalSec * 1000;

    if (targetMs !== activePollInterval) {
      activePollInterval = targetMs;
      if (timer) clearInterval(timer);
      timer = setInterval(poll, activePollInterval);
    }
  }

  function startPolling() {
    if (timer) clearInterval(timer);
    const sec = Math.max(30, cfg().get<number>("pollingIntervalSeconds", 300));
    activePollInterval = sec * 1000;
    poll();
    timer = setInterval(poll, activePollInterval);
  }

  // ── Commands ────────────────────────────────────────────

  // Refresh
  context.subscriptions.push(
    vscode.commands.registerCommand("claude-status.refresh", async () => {
      statusBarItem.text = `$(sync~spin) ${getProviders().length > 1 ? "Services" : "Claude"}`;
      const total = getProviders().length;
      const failed = await poll();
      if (failed === 0) {
        vscode.window.showInformationMessage("Status refreshed.");
      } else {
        vscode.window.showWarningMessage(
          failed === total
            ? "Couldn't reach any status page. Status is unknown."
            : `Couldn't reach ${failed} of ${total} status pages.`,
        );
      }
    }),
  );

  // Open status page
  context.subscriptions.push(
    vscode.commands.registerCommand("claude-status.openStatusPage", () => {
      vscode.env.openExternal(vscode.Uri.parse(CLAUDE_PROVIDER.url));
    }),
  );

  // Show details (quick pick)
  context.subscriptions.push(
    vscode.commands.registerCommand("claude-status.showDetails", async () => {
      if (
        !cfg().get<boolean>("showComponentDetails", true) ||
        summaries.size === 0
      ) {
        vscode.env.openExternal(vscode.Uri.parse(CLAUDE_PROVIDER.url));
        return;
      }

      const providers = getProviders();
      const items: vscode.QuickPickItem[] = [];

      for (const provider of providers) {
        const summary = summaries.get(provider.name);
        const stale = isStale(provider);
        if (!summary && !stale) continue;

        if (providers.length > 1) {
          items.push({
            label: provider.name,
            kind: vscode.QuickPickItemKind.Separator,
          });
        }

        if (stale) {
          const ok = lastOk.get(provider.name);
          items.push({
            label: `$(warning) Can't reach ${provider.url.replace("https://", "")}`,
            description: lastError.get(provider.name) ?? "no response yet",
            detail: ok
              ? `Last good data ${formatTimeAgo(ok)} — what follows may be out of date`
              : "No data yet",
          });
        }
        if (!summary) continue;

        const uptime = getUptime(provider.name);
        const uptimeStr =
          uptime !== null
            ? ` | observed ${UPTIME_RETENTION_DAYS}d uptime: ${uptime.toFixed(2)}%`
            : "";
        items.push({
          label: `$(globe) ${summary.status.description}`,
          description: `Updated ${formatTimeAgo(summary.page.updated_at)}${uptimeStr}`,
          detail: providers.length > 1 ? provider.name : "Overall status",
        });

        items.push({
          label: "",
          kind: vscode.QuickPickItemKind.Separator,
        });

        for (const comp of filterComponents(provider.name, summary.components)) {
          const icon = COMPONENT_STATUS_ICON[comp.status] || "$(question)";
          items.push({
            label: `${icon} ${comp.name}`,
            description: formatStatus(comp.status),
          });
        }

        if (summary.incidents.length > 0) {
          items.push({
            label: "",
            kind: vscode.QuickPickItemKind.Separator,
          });
          for (const inc of summary.incidents) {
            items.push({
              label: `$(alert) ${inc.name}`,
              description: `${inc.impact} — ${inc.status}`,
              detail: `Started ${formatTimeAgo(inc.created_at)}`,
            });
          }
        }

        if (summary.scheduled_maintenances.length > 0) {
          items.push({
            label: "",
            kind: vscode.QuickPickItemKind.Separator,
          });
          for (const m of summary.scheduled_maintenances) {
            const dt = new Date(m.scheduled_for);
            items.push({
              label: `$(wrench) ${m.name}`,
              description: `Scheduled: ${dt.toLocaleDateString()} ${dt.toLocaleTimeString()}`,
            });
          }
        }
      }

      items.push({
        label: "",
        kind: vscode.QuickPickItemKind.Separator,
      });
      items.push({
        label: "$(history) Recent Incidents",
        description: "View incident history",
      });
      items.push({
        label: "$(filter) Filter Components",
        description: "Choose which components to show",
      });

      const openLabels: string[] = [];
      for (const p of providers) {
        const lbl = `$(link-external) Open ${p.url.replace("https://", "")}`;
        items.push({
          label: lbl,
          description: `Open ${p.name} status page`,
        });
        openLabels.push(lbl);
      }

      items.push({
        label: "$(refresh) Refresh",
        description: "Check status now",
      });

      const picked = await vscode.window.showQuickPick(items, {
        title: "Service Status",
        placeHolder: "Select an action...",
      });

      if (!picked) return;
      if (picked.label.includes("Recent Incidents")) {
        vscode.commands.executeCommand("claude-status.incidentHistory");
      } else if (picked.label.includes("Filter Components")) {
        vscode.commands.executeCommand("claude-status.filterComponents");
      } else if (picked.label.includes("Refresh")) {
        vscode.commands.executeCommand("claude-status.refresh");
      } else if (picked.label.startsWith("$(link-external)")) {
        const provider = providers.find((p) =>
          picked.label.includes(p.url.replace("https://", "")),
        );
        if (provider) vscode.env.openExternal(vscode.Uri.parse(provider.url));
      }
    }),
  );

  // Feature 3: Incident history
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "claude-status.incidentHistory",
      async () => {
        const providers = getProviders();
        const items: vscode.QuickPickItem[] = [];

        const results = await Promise.allSettled(
          providers.map((p) =>
            fetchJSON<IncidentsResponse>(`${p.url}/api/v2/incidents.json`).then(
              (d) => ({
                provider: p,
                incidents: d.incidents,
              }),
            ),
          ),
        );

        for (const result of results) {
          if (result.status === "rejected") continue;
          const { provider, incidents } = result.value;
          const recent = incidents.slice(0, 10);

          if (providers.length > 1) {
            items.push({
              label: provider.name,
              kind: vscode.QuickPickItemKind.Separator,
            });
          }

          if (recent.length === 0) {
            items.push({
              label: "$(check) No recent incidents",
              description: provider.name,
            });
            continue;
          }

          for (const inc of recent) {
            const resolved = inc.resolved_at;
            const statusIcon = resolved ? "$(pass)" : "$(alert)";
            const duration = resolved
              ? formatDuration(
                  new Date(resolved).getTime() -
                    new Date(inc.created_at).getTime(),
                )
              : "Ongoing";
            const resolvedText = resolved
              ? `Resolved ${formatTimeAgo(resolved)}`
              : "Ongoing";

            items.push({
              label: `${statusIcon} ${inc.name}`,
              description: `${inc.impact} — ${resolvedText}`,
              detail: `Duration: ${duration} | Started: ${new Date(inc.created_at).toLocaleDateString()}`,
            });
          }
        }

        items.push({
          label: "",
          kind: vscode.QuickPickItemKind.Separator,
        });
        for (const p of providers) {
          items.push({
            label: `$(link-external) Open ${p.name} incident history`,
            description: p.url,
          });
        }

        const picked = await vscode.window.showQuickPick(items, {
          title: "Recent Incidents (Last 10)",
          placeHolder: "Select an incident for details...",
        });

        if (picked?.label.startsWith("$(link-external)")) {
          const provider = providers.find((p) => picked.label.includes(p.name));
          if (provider) vscode.env.openExternal(vscode.Uri.parse(provider.url));
        } else if (picked && !picked.label.startsWith("$(check)")) {
          // Show incident updates if available
          const incidentName = picked.label
            .replace("$(pass) ", "")
            .replace("$(alert) ", "");
          await showIncidentUpdates(incidentName);
        }
      },
    ),
  );

  async function showIncidentUpdates(incidentName: string) {
    const providers = getProviders();
    for (const provider of providers) {
      try {
        const data = await fetchJSON<IncidentsResponse>(
          `${provider.url}/api/v2/incidents.json`,
        );
        const incident = data.incidents.find((i) => i.name === incidentName);
        if (!incident?.incident_updates?.length) continue;

        const items: vscode.QuickPickItem[] = incident.incident_updates.map(
          (u) => ({
            label: `$(info) ${formatStatus(u.status)}`,
            description: formatTimeAgo(u.created_at),
            detail: u.body,
          }),
        );

        await vscode.window.showQuickPick(items, {
          title: `Incident: ${incidentName}`,
          placeHolder: "Timeline updates",
        });
        return;
      } catch {
        // try next provider
      }
    }
  }

  // Feature 2: Filter components command
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "claude-status.filterComponents",
      async () => {
        const filter = filterSetting();
        const picks: (vscode.QuickPickItem & { key: string })[] = [];
        for (const provider of getProviders()) {
          const summary = summaries.get(provider.name);
          if (!summary) continue;
          for (const comp of summary.components) {
            picks.push({
              label: comp.name,
              description: provider.name,
              key: componentKey(provider.name, comp.name),
              picked: isMonitored(filter, provider.name, summary.components, comp.name),
            });
          }
        }

        if (picks.length === 0) {
          vscode.window.showInformationMessage(
            "No components loaded yet. Try refreshing first.",
          );
          return;
        }

        const selected = await vscode.window.showQuickPick(picks, {
          title: "Filter Components",
          placeHolder: "Select components to monitor...",
          canPickMany: true,
        });
        if (!selected) return;
        if (selected.length === 0) {
          vscode.window.showWarningMessage(
            "Select at least one component. Nothing was changed.",
          );
          return;
        }

        const value =
          selected.length === picks.length ? [] : selected.map((s) => s.key);
        await cfg().update(
          "filteredComponents",
          value,
          vscode.ConfigurationTarget.Global,
        );
        renderStatusBar();
        vscode.window.showInformationMessage(
          value.length === 0
            ? "Monitoring all components"
            : `Monitoring ${value.length} component(s)`,
        );
      },
    ),
  );

  // ── Config change handler ──────────────────────────────
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("claudeStatus")) return;
      if (
        e.affectsConfiguration("claudeStatus.statusBar.alignment") ||
        e.affectsConfiguration("claudeStatus.statusBar.priority")
      ) {
        statusBarItem.dispose();
        statusBarItem = makeStatusBarItem();
        context.subscriptions.push(statusBarItem);
        renderStatusBar();
      }
      startPolling();
    }),
  );

  // ── Go ──────────────────────────────────────────────────
  // Versions up to 2.0.0 stored one record per poll under `uptime:<name>`.
  // Those arrays were large and the numbers were skewed; drop them.
  for (const key of context.globalState.keys()) {
    if (key.startsWith("uptime:")) void context.globalState.update(key, undefined);
  }

  startPolling();

  context.subscriptions.push({
    dispose: () => {
      if (timer) clearInterval(timer);
    },
  });
}

export function deactivate() {}
