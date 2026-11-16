import * as vscode from "vscode";
import * as https from "https";

// ─── Types ───────────────────────────────────────────────────

interface StatusPage {
  id: string;
  name: string;
  url: string;
  updated_at: string;
}

interface StatusComponent {
  id: string;
  name: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface Incident {
  id: string;
  name: string;
  status: string;
  impact: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  incident_updates?: Array<{
    id: string;
    status: string;
    body: string;
    created_at: string;
  }>;
}

interface ScheduledMaintenance {
  id: string;
  name: string;
  status: string;
  impact: string;
  scheduled_for: string;
  scheduled_until: string;
}

interface StatusSummary {
  page: StatusPage;
  status: {
    indicator: string;
    description: string;
  };
  components: StatusComponent[];
  incidents: Incident[];
  scheduled_maintenances: ScheduledMaintenance[];
}

interface IncidentsResponse {
  page: StatusPage;
  incidents: Incident[];
}

interface ProviderConfig {
  name: string;
  url: string;
}

interface UptimeRecord {
  timestamp: number;
  indicator: string;
}

// ─── Constants ───────────────────────────────────────────────

const CLAUDE_PROVIDER: ProviderConfig = {
  name: "Claude",
  url: "https://status.claude.com",
};

const INDICATOR_SEVERITY: Record<string, number> = {
  none: 0,
  maintenance: 1,
  minor: 2,
  major: 3,
  critical: 4,
};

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

const INCIDENT_POLL_SECONDS = 30;
const UPTIME_RETENTION_DAYS = 30;

// ─── Helpers ─────────────────────────────────────────────────

function fetchJSON<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { Accept: "application/json" } },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          fetchJSON<T>(res.headers.location).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        let data = "";
        res.on("data", (chunk: string) => {
          data += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error("Failed to parse response"));
          }
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error("Request timed out"));
    });
  });
}

function formatStatus(status: string): string {
  return status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatTimeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function worstOf(indicators: string[]): string {
  let worst = "none";
  for (const ind of indicators) {
    if ((INDICATOR_SEVERITY[ind] ?? 0) > (INDICATOR_SEVERITY[worst] ?? 0)) {
      worst = ind;
    }
  }
  return worst;
}

function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("claudeStatus");
}

// ─── Extension ───────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {
  // ── State ────────────────────────────────────────────────
  const summaries = new Map<string, StatusSummary>();
  const prevIndicators = new Map<string, string>();
  const notifiedMaintenanceIds = new Set<string>(
    context.globalState.get<string[]>("notifiedMaintenances", []),
  );
  let timer: ReturnType<typeof setInterval> | undefined;
  let activePollInterval = 0;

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
    const extra = cfg().get<ProviderConfig[]>("providers", []);
    return [CLAUDE_PROVIDER, ...extra.filter((p) => p.name && p.url)];
  }

  // ── Feature 2: Component filtering ──────────────────────
  function filterComponents(components: StatusComponent[]): StatusComponent[] {
    const list = cfg().get<string[]>("filteredComponents", []);
    if (!list || list.length === 0) return components;
    return components.filter((c) => list.includes(c.name));
  }

  // ── Feature 4: Uptime tracking ──────────────────────────
  function recordUptime(provider: string, indicator: string) {
    const key = `uptime:${provider}`;
    const records: UptimeRecord[] = context.globalState.get(key, []);
    records.push({ timestamp: Date.now(), indicator });
    const cutoff = Date.now() - UPTIME_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    context.globalState.update(
      key,
      records.filter((r) => r.timestamp > cutoff),
    );
  }

  function getUptime(provider: string): number | null {
    const records: UptimeRecord[] = context.globalState.get(
      `uptime:${provider}`,
      [],
    );
    if (records.length < 2) return null;
    const ok = records.filter((r) => r.indicator === "none").length;
    return (ok / records.length) * 100;
  }

  // ── Feature 1: Notifications on status changes ──────────
  function notifyStatusChange(provider: string, indicator: string) {
    if (!cfg().get<boolean>("notifications.enabled", true)) return;

    const prev = prevIndicators.get(provider);
    prevIndicators.set(provider, indicator);
    if (prev === undefined || prev === indicator) return;

    const prevSev = INDICATOR_SEVERITY[prev] ?? 0;
    const newSev = INDICATOR_SEVERITY[indicator] ?? 0;
    const label = INDICATOR_MAP[indicator]?.label ?? indicator;
    const prevLabel = INDICATOR_MAP[prev]?.label ?? prev;

    // Degraded
    if (
      newSev > prevSev &&
      cfg().get<boolean>("notifications.onDegraded", true)
    ) {
      if (
        indicator === "maintenance" &&
        !cfg().get<boolean>("notifications.onMaintenance", true)
      ) {
        return;
      }
      const showFn =
        newSev >= 3
          ? vscode.window.showErrorMessage
          : vscode.window.showWarningMessage;
      showFn(
        `${provider}: ${label} (was ${prevLabel})`,
        "Open Status Page",
      ).then((a) => {
        if (a === "Open Status Page") {
          const p = getProviders().find((x) => x.name === provider);
          if (p) vscode.env.openExternal(vscode.Uri.parse(p.url));
        }
      });
    }

    // Recovered
    if (
      indicator === "none" &&
      prevSev > 0 &&
      cfg().get<boolean>("notifications.onRecovered", true)
    ) {
      vscode.window.showInformationMessage(
        `${provider}: All systems operational again`,
      );
    }
  }

  // ── Feature 5: Scheduled maintenance alerts ─────────────
  function notifyMaintenance(
    provider: string,
    maintenances: ScheduledMaintenance[],
  ) {
    if (!cfg().get<boolean>("notifications.enabled", true)) return;
    if (!cfg().get<boolean>("notifications.onMaintenance", true)) return;

    for (const m of maintenances) {
      if (notifiedMaintenanceIds.has(m.id)) continue;
      const startsAt = new Date(m.scheduled_for).getTime();
      const hoursUntil = (startsAt - Date.now()) / 3_600_000;
      if (hoursUntil <= 0 || hoursUntil > 24) continue;

      notifiedMaintenanceIds.add(m.id);
      context.globalState.update("notifiedMaintenances", [
        ...notifiedMaintenanceIds,
      ]);
      vscode.window
        .showInformationMessage(
          `${provider}: Maintenance in ${formatDuration(startsAt - Date.now())} — ${m.name}`,
          "Open Status Page",
        )
        .then((a) => {
          if (a === "Open Status Page") {
            const p = getProviders().find((x) => x.name === provider);
            if (p) vscode.env.openExternal(vscode.Uri.parse(p.url));
          }
        });
    }
  }

  // ── Render status bar ───────────────────────────────────
  function renderStatusBar() {
    const providers = getProviders();
    const allIndicators = [...summaries.values()].map(
      (s) => s.status.indicator || "none",
    );
    const worst = allIndicators.length > 0 ? worstOf(allIndicators) : "none";
    const mapping = INDICATOR_MAP[worst] || INDICATOR_MAP["none"];
    const format = cfg().get<string>("statusBar.format", "icon-label");
    const multiProvider = providers.length > 1;
    const brandLabel = multiProvider ? "Services" : "Claude";

    // Feature 9: status bar format
    let worstComponentName = "";
    if (format === "icon-label-detail") {
      for (const summary of summaries.values()) {
        for (const comp of filterComponents(summary.components)) {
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
    const tip = new vscode.MarkdownString("", true);
    tip.isTrusted = true;
    tip.supportThemeIcons = true;

    for (const provider of providers) {
      const summary = summaries.get(provider.name);
      if (!summary) continue;

      tip.appendMarkdown(
        multiProvider
          ? `### $(hubot) ${provider.name}\n\n`
          : `### $(hubot) Claude Status\n\n`,
      );
      tip.appendMarkdown(`**${summary.status.description}**\n\n`);

      const uptime = getUptime(provider.name);
      if (uptime !== null) {
        tip.appendMarkdown(
          `$(graph) ${UPTIME_RETENTION_DAYS}-day uptime: **${uptime.toFixed(2)}%**\n\n`,
        );
      }

      tip.appendMarkdown(`---\n\n`);

      for (const comp of filterComponents(summary.components)) {
        const icon = COMPONENT_STATUS_ICON[comp.status] || "$(question)";
        tip.appendMarkdown(
          `${icon} **${comp.name}** — ${formatStatus(comp.status)}\n\n`,
        );
      }

      if (summary.incidents.length > 0) {
        tip.appendMarkdown(`---\n\n#### $(alert) Active Incidents\n\n`);
        for (const inc of summary.incidents) {
          tip.appendMarkdown(
            `$(alert) **${inc.name}** (${inc.impact}) — ${formatTimeAgo(inc.created_at)}\n\n`,
          );
        }
      }

      if (summary.scheduled_maintenances.length > 0) {
        tip.appendMarkdown(`---\n\n#### $(wrench) Scheduled Maintenance\n\n`);
        for (const m of summary.scheduled_maintenances) {
          const dt = new Date(m.scheduled_for);
          tip.appendMarkdown(
            `$(wrench) **${m.name}** — ${dt.toLocaleDateString()} ${dt.toLocaleTimeString()}\n\n`,
          );
        }
      }

      tip.appendMarkdown(`---\n\n`);
      tip.appendMarkdown(
        `*Updated ${formatTimeAgo(summary.page.updated_at)} — Click for details*\n\n`,
      );
    }

    statusBarItem.tooltip = tip;
  }

  // ── Polling engine ──────────────────────────────────────
  async function poll() {
    let anyIncident = false;

    const providers = getProviders();
    const results = await Promise.allSettled(
      providers.map((p) =>
        fetchJSON<StatusSummary>(`${p.url}/api/v2/summary.json`).then((s) => ({
          provider: p,
          summary: s,
        })),
      ),
    );

    for (const result of results) {
      if (result.status === "rejected") continue;
      const { provider, summary } = result.value;
      summaries.set(provider.name, summary);

      const indicator = summary.status.indicator || "none";
      recordUptime(provider.name, indicator);
      notifyStatusChange(provider.name, indicator);
      notifyMaintenance(provider.name, summary.scheduled_maintenances || []);
      if (summary.incidents.length > 0) anyIncident = true;
    }

    renderStatusBar();
    adjustPolling(anyIncident);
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
    vscode.commands.registerCommand("claude-status.refresh", () => {
      statusBarItem.text = "$(sync~spin) Claude";
      poll();
      vscode.window.showInformationMessage("Status refreshed.");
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
        if (!summary) continue;

        if (providers.length > 1) {
          items.push({
            label: provider.name,
            kind: vscode.QuickPickItemKind.Separator,
          });
        }

        const uptime = getUptime(provider.name);
        const uptimeStr =
          uptime !== null
            ? ` | ${UPTIME_RETENTION_DAYS}d uptime: ${uptime.toFixed(2)}%`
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

        for (const comp of filterComponents(summary.components)) {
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
        const allComponents: { label: string; description: string }[] = [];
        for (const [providerName, summary] of summaries) {
          for (const comp of summary.components) {
            allComponents.push({
              label: comp.name,
              description: providerName,
            });
          }
        }

        if (allComponents.length === 0) {
          vscode.window.showInformationMessage(
            "No components loaded yet. Try refreshing first.",
          );
          return;
        }

        const currentFilter = cfg().get<string[]>("filteredComponents", []);
        const picks = allComponents.map((c) => ({
          ...c,
          picked: currentFilter.length === 0 || currentFilter.includes(c.label),
        }));

        const selected = await vscode.window.showQuickPick(picks, {
          title: "Filter Components",
          placeHolder: "Select components to monitor...",
          canPickMany: true,
        });

        if (selected) {
          const names = selected.map((s) => s.label);
          const value = names.length === allComponents.length ? [] : names;
          await cfg().update(
            "filteredComponents",
            value,
            vscode.ConfigurationTarget.Global,
          );
          renderStatusBar();
          vscode.window.showInformationMessage(
            value.length === 0
              ? "Showing all components"
              : `Monitoring ${value.length} component(s)`,
          );
        }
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
  startPolling();

  context.subscriptions.push({
    dispose: () => {
      if (timer) clearInterval(timer);
    },
  });
}

export function deactivate() {}
