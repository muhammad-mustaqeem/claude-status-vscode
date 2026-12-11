// Pure logic for Claude Status. Nothing here imports `vscode`, so every
// decision the extension makes can be unit-tested with plain Node.

import * as https from "https";
import type { ClientRequest, IncomingMessage, RequestOptions } from "http";

// ─── Statuspage API types ────────────────────────────────────

export interface StatusPage {
  id: string;
  name: string;
  url: string;
  updated_at: string;
}

export interface StatusComponent {
  id: string;
  name: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface Incident {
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

export interface ScheduledMaintenance {
  id: string;
  name: string;
  status: string;
  impact: string;
  scheduled_for: string;
  scheduled_until: string;
}

export interface StatusSummary {
  page: StatusPage;
  status: { indicator: string; description: string };
  components: StatusComponent[];
  incidents: Incident[];
  scheduled_maintenances: ScheduledMaintenance[];
}

export interface IncidentsResponse {
  page: StatusPage;
  incidents: Incident[];
}

export interface ProviderConfig {
  name: string;
  url: string;
}

// ─── Constants ───────────────────────────────────────────────

export const CLAUDE_PROVIDER: ProviderConfig = {
  name: "Claude",
  url: "https://status.claude.com",
};

export const INCIDENT_POLL_SECONDS = 30;
export const UPTIME_RETENTION_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const INDICATOR_SEVERITY: Record<string, number> = {
  none: 0,
  maintenance: 1,
  minor: 2,
  major: 3,
  critical: 4,
};

/** Statuspage component status → the page-level indicator it corresponds to. */
export const COMPONENT_TO_INDICATOR: Record<string, string> = {
  operational: "none",
  under_maintenance: "maintenance",
  degraded_performance: "minor",
  partial_outage: "major",
  major_outage: "critical",
};

// ─── Formatting ──────────────────────────────────────────────

/**
 * Escape text from a status page before it goes into markdown, so it can't
 * add links or theme icons of its own.
 */
export function md(text: string): string {
  return String(text ?? "").replace(/[\\`*_{}[\]()#+\-.!|<>$~]/g, "\\$&");
}

export function formatStatus(status: string): string {
  return status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function formatTimeAgo(date: string | number, now = Date.now()): string {
  const diff = now - new Date(date).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function worstOf(indicators: string[]): string {
  let worst = "none";
  for (const ind of indicators) {
    if ((INDICATOR_SEVERITY[ind] ?? 0) > (INDICATOR_SEVERITY[worst] ?? 0)) {
      worst = ind;
    }
  }
  return worst;
}

// ─── Providers ───────────────────────────────────────────────

/**
 * Claude first, then the user's extra providers. Entries without a name or
 * URL are dropped, and so is any name already taken (case-insensitive),
 * because every piece of state is keyed by provider name.
 */
export function normalizeProviders(extra: unknown): ProviderConfig[] {
  const out: ProviderConfig[] = [CLAUDE_PROVIDER];
  const seen = new Set([CLAUDE_PROVIDER.name.toLowerCase()]);
  for (const p of Array.isArray(extra) ? extra : []) {
    const name = typeof p?.name === "string" ? p.name.trim() : "";
    const url = typeof p?.url === "string" ? p.url.trim().replace(/\/+$/, "") : "";
    if (!name || !url || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name, url });
  }
  return out;
}

// ─── Component filter ────────────────────────────────────────

/** How a component is stored in `claudeStatus.filteredComponents`. */
export function componentKey(provider: string, component: string): string {
  return `${provider}::${component}`;
}

/** Entries written before keys were scoped are bare names; they match any provider. */
function entryMatches(entry: string, provider: string, component: string): boolean {
  return entry.includes("::")
    ? entry === componentKey(provider, component)
    : entry === component;
}

/**
 * The components of one provider that the user monitors. If the filter
 * names none of this provider's components, all of them are monitored.
 */
export function filterComponents(
  filter: readonly string[],
  provider: string,
  components: StatusComponent[],
): StatusComponent[] {
  if (filter.length === 0) return components;
  const kept = components.filter((c) =>
    filter.some((e) => entryMatches(e, provider, c.name)),
  );
  return kept.length > 0 ? kept : components;
}

/** Whether a component counts as monitored (for the filter picker). */
export function isMonitored(
  filter: readonly string[],
  provider: string,
  components: StatusComponent[],
  component: string,
): boolean {
  return filterComponents(filter, provider, components).some(
    (c) => c.name === component,
  );
}

/**
 * The indicator for one provider, honouring the filter: the page-wide
 * indicator when everything is monitored, otherwise the worst of the
 * monitored components.
 */
export function indicatorFor(
  filter: readonly string[],
  provider: string,
  summary: StatusSummary,
): string {
  const kept = filterComponents(filter, provider, summary.components);
  if (kept.length === summary.components.length) {
    return summary.status.indicator || "none";
  }
  return worstOf(kept.map((c) => COMPONENT_TO_INDICATOR[c.status] ?? "none"));
}

// ─── Uptime ──────────────────────────────────────────────────

/** A stretch of time during which the extension saw one indicator. */
export interface Span {
  from: number;
  to: number;
  indicator: string;
}

/** Indicators that count as "down" for uptime. */
const DOWN = new Set(["major", "critical"]);

/**
 * Record one observation. The time since the previous observation is
 * counted only if it was recent (within `maxGapMs`): hours when VS Code was
 * closed or the page was unreachable are left out instead of being guessed.
 * Observations at or before the last recorded time (another window got
 * there first) are ignored, so several windows don't double-count.
 */
export function recordSpan(
  spans: readonly Span[],
  indicator: string,
  now: number,
  maxGapMs: number,
  retentionMs = UPTIME_RETENTION_DAYS * DAY_MS,
): Span[] {
  const out = spans
    .filter((s) => s.to > now - retentionMs)
    .map((s) => ({ ...s, from: Math.max(s.from, now - retentionMs) }));
  const last = out[out.length - 1];
  if (last && now <= last.to) return out;
  if (last && now - last.to <= maxGapMs) {
    if (last.indicator === indicator) last.to = now;
    else out.push({ from: last.to, to: now, indicator });
  } else {
    out.push({ from: now, to: now, indicator });
  }
  return out;
}

/**
 * Share of observed time without a major or critical outage, as a
 * percentage. `null` until at least an hour has been observed.
 */
export function uptimePercent(
  spans: readonly Span[],
  now: number,
  retentionMs = UPTIME_RETENTION_DAYS * DAY_MS,
): number | null {
  let total = 0;
  let down = 0;
  for (const s of spans) {
    const len = Math.max(0, s.to - Math.max(s.from, now - retentionMs));
    total += len;
    if (DOWN.has(s.indicator)) down += len;
  }
  if (total < 60 * 60 * 1000) return null;
  return ((total - down) / total) * 100;
}

// ─── Notifications ───────────────────────────────────────────

export interface NotifySettings {
  enabled: boolean;
  onDegraded: boolean;
  onRecovered: boolean;
  onMaintenance: boolean;
}

export type StatusNotification =
  | { kind: "worse"; level: "error" | "warning" }
  | { kind: "maintenance" }
  | { kind: "recovered" }
  | null;

/** What, if anything, to tell the user when a provider goes from `prev` to `next`. */
export function decideNotification(
  prev: string | undefined,
  next: string,
  s: NotifySettings,
): StatusNotification {
  if (!s.enabled || prev === undefined || prev === next) return null;
  const prevSev = INDICATOR_SEVERITY[prev] ?? 0;
  const nextSev = INDICATOR_SEVERITY[next] ?? 0;
  if (next === "maintenance") {
    return prevSev < nextSev && s.onMaintenance ? { kind: "maintenance" } : null;
  }
  if (nextSev > prevSev) {
    return s.onDegraded
      ? { kind: "worse", level: nextSev >= 3 ? "error" : "warning" }
      : null;
  }
  if (next === "none" && prevSev > 0) {
    return s.onRecovered ? { kind: "recovered" } : null;
  }
  return null;
}

/** The last indicator any window saw for a provider, shared via globalState. */
export interface SeenState {
  indicator: string;
  at: number;
}

/**
 * The previous indicator to compare against, or `undefined` if the stored
 * one is too old to mean anything (e.g. VS Code was closed overnight), so
 * reopening doesn't announce yesterday's recovery.
 */
export function previousIndicator(
  seen: SeenState | undefined,
  now: number,
  maxAgeMs: number,
): string | undefined {
  if (!seen || now - seen.at > maxAgeMs) return undefined;
  return seen.indicator;
}

/** Maintenance worth announcing: starts within the next 24 hours. */
export function maintenanceDue(m: ScheduledMaintenance, now: number): boolean {
  const hours = (new Date(m.scheduled_for).getTime() - now) / 3_600_000;
  return hours > 0 && hours <= 24;
}

/**
 * Announced maintenance IDs, mapped to when the maintenance ends. Drops
 * entries that ended more than a day ago, and accepts the old array format.
 */
export function pruneNotified(
  stored: unknown,
  now: number,
): Record<string, number> {
  if (Array.isArray(stored)) {
    // Old format had no end times: keep for a week, then forget.
    return Object.fromEntries(
      stored.filter((id) => typeof id === "string").map((id) => [id, now + 7 * DAY_MS]),
    );
  }
  const out: Record<string, number> = {};
  for (const [id, until] of Object.entries((stored ?? {}) as Record<string, number>)) {
    if (typeof until === "number" && until > now - DAY_MS) out[id] = until;
  }
  return out;
}

// ─── HTTP ────────────────────────────────────────────────────

type Getter = (
  url: string,
  options: RequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

export const MAX_REDIRECTS = 5;

/** GET a URL and parse JSON. Follows up to 5 redirects, relative ones included. */
export function fetchJSON<T>(
  url: string,
  get: Getter = https.get,
  hops = 0,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = get(url, { headers: { Accept: "application/json" } }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (hops >= MAX_REDIRECTS) {
          reject(new Error("Too many redirects"));
          return;
        }
        let next: string;
        try {
          next = new URL(res.headers.location, url).toString();
        } catch {
          reject(new Error("Invalid redirect"));
          return;
        }
        fetchJSON<T>(next, get, hops + 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error(`HTTP ${status}`));
        return;
      }
      res.setEncoding("utf8");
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
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error("Request timed out"));
    });
  });
}
