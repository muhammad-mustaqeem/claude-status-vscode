import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import type { AddressInfo } from "net";
import {
  CLAUDE_PROVIDER,
  componentKey,
  decideNotification,
  fetchJSON,
  filterComponents,
  indicatorFor,
  maintenanceDue,
  md,
  normalizeProviders,
  NotifySettings,
  previousIndicator,
  pruneNotified,
  recordSpan,
  Span,
  StatusComponent,
  StatusSummary,
  uptimePercent,
} from "../core";

const MIN = 60_000;
const HOUR = 60 * MIN;

const comp = (name: string, status = "operational"): StatusComponent => ({
  id: name,
  name,
  status,
  created_at: "",
  updated_at: "",
});

const summary = (indicator: string, components: StatusComponent[]): StatusSummary => ({
  page: { id: "p", name: "p", url: "", updated_at: "" },
  status: { indicator, description: "" },
  components,
  incidents: [],
  scheduled_maintenances: [],
});

describe("md", () => {
  test("neutralises links and theme icons from remote text", () => {
    const out = md("[x](command:evil) $(zap)");
    assert.equal(out, "\\[x\\]\\(command:evil\\) \\$\\(zap\\)");
    assert.ok(!out.includes("](command:"));
  });
});

describe("normalizeProviders", () => {
  test("Claude first; drops blanks, duplicates and a user 'claude'", () => {
    const out = normalizeProviders([
      { name: "OpenAI", url: "https://status.openai.com/" },
      { name: "claude", url: "https://evil.example" },
      { name: "openai", url: "https://dup.example" },
      { name: "", url: "https://x" },
      { name: "GitHub" },
    ]);
    assert.deepEqual(out, [
      CLAUDE_PROVIDER,
      { name: "OpenAI", url: "https://status.openai.com" },
    ]);
  });
  test("tolerates a non-array setting", () => {
    assert.deepEqual(normalizeProviders("oops"), [CLAUDE_PROVIDER]);
  });
});

describe("component filter", () => {
  const comps = [comp("Claude API", "operational"), comp("claude.ai", "major_outage")];

  test("empty filter monitors everything and uses the page indicator", () => {
    assert.equal(filterComponents([], "Claude", comps).length, 2);
    assert.equal(indicatorFor([], "Claude", summary("major", comps)), "major");
  });

  test("filtering to a healthy component turns the indicator green", () => {
    const f = [componentKey("Claude", "Claude API")];
    assert.equal(indicatorFor(f, "Claude", summary("major", comps)), "none");
  });

  test("filtering to the broken component keeps it red", () => {
    const f = [componentKey("Claude", "claude.ai")];
    assert.equal(indicatorFor(f, "Claude", summary("major", comps)), "critical");
  });

  test("scoped keys don't leak across providers", () => {
    const f = [componentKey("OpenAI", "claude.ai")];
    // Names none of Claude's components, so Claude is fully monitored.
    assert.equal(filterComponents(f, "Claude", comps).length, 2);
  });

  test("legacy bare names still match", () => {
    assert.deepEqual(
      filterComponents(["Claude API"], "Claude", comps).map((c) => c.name),
      ["Claude API"],
    );
  });
});

describe("uptime", () => {
  // Simulate polling: every `everyMs`, observe `indicatorAt(t)`.
  function simulate(
    start: number,
    end: number,
    everyMs: (ind: string) => number,
    indicatorAt: (t: number) => string,
    spans: Span[] = [],
  ): Span[] {
    let t = start;
    while (t <= end) {
      const ind = indicatorAt(t);
      spans = recordSpan(spans, ind, t, 3 * 5 * MIN);
      t += everyMs(ind);
    }
    return spans;
  }

  test("is time-weighted: a 2h outage in 24h reads ~91.7%, not ~52%", () => {
    const start = 1_000_000_000_000;
    const end = start + 24 * HOUR;
    const spans = simulate(
      start,
      end,
      (ind) => (ind === "none" ? 5 * MIN : 30_000), // poll 10x faster in an incident
      (t) => (t >= start + 10 * HOUR && t < start + 12 * HOUR ? "major" : "none"),
    );
    const pct = uptimePercent(spans, end)!;
    assert.ok(Math.abs(pct - 91.67) < 0.5, `got ${pct}`);
  });

  test("time when VS Code was closed is not counted", () => {
    const start = 1_000_000_000_000;
    let spans = simulate(start, start + 2 * HOUR, () => 5 * MIN, () => "none");
    // 10 hours closed, then 2 hours of outage.
    const reopen = start + 12 * HOUR;
    spans = simulate(reopen, reopen + 2 * HOUR, () => 30_000, () => "major", spans);
    const pct = uptimePercent(spans, reopen + 2 * HOUR)!;
    assert.ok(Math.abs(pct - 50) < 1, `got ${pct}`);
  });

  test("minor issues and maintenance don't count as downtime", () => {
    const start = 1_000_000_000_000;
    const spans = simulate(start, start + 4 * HOUR, () => 5 * MIN, (t) =>
      t < start + 2 * HOUR ? "minor" : "maintenance",
    );
    assert.equal(uptimePercent(spans, start + 4 * HOUR), 100);
  });

  test("a second window observing the same moment doesn't double-count", () => {
    const t = 1_000_000_000_000;
    let spans = recordSpan([], "none", t, 15 * MIN);
    spans = recordSpan(spans, "none", t + 5 * MIN, 15 * MIN);
    const again = recordSpan(spans, "major", t + 5 * MIN, 15 * MIN);
    assert.deepEqual(again, spans);
  });

  test("null until an hour has been observed; storage stays small", () => {
    const start = 1_000_000_000_000;
    const spans = simulate(start, start + 30 * MIN, () => 30_000, () => "none");
    assert.equal(uptimePercent(spans, start + 30 * MIN), null);
    assert.equal(spans.length, 1);
  });

  test("drops data older than the retention window", () => {
    const t = 1_000_000_000_000;
    const old: Span[] = [{ from: t - 40 * 24 * HOUR, to: t - 35 * 24 * HOUR, indicator: "major" }];
    assert.deepEqual(recordSpan(old, "none", t, 15 * MIN), [{ from: t, to: t, indicator: "none" }]);
  });
});

describe("decideNotification", () => {
  const all: NotifySettings = { enabled: true, onDegraded: true, onRecovered: true, onMaintenance: true };

  test("first sighting and no change say nothing", () => {
    assert.equal(decideNotification(undefined, "major", all), null);
    assert.equal(decideNotification("major", "major", all), null);
  });
  test("worse: error for major+, warning for minor", () => {
    assert.deepEqual(decideNotification("none", "critical", all), { kind: "worse", level: "error" });
    assert.deepEqual(decideNotification("none", "minor", all), { kind: "worse", level: "warning" });
  });
  test("maintenance obeys onMaintenance alone", () => {
    assert.deepEqual(
      decideNotification("none", "maintenance", { ...all, onDegraded: false }),
      { kind: "maintenance" },
    );
    assert.equal(decideNotification("none", "maintenance", { ...all, onMaintenance: false }), null);
  });
  test("recovery", () => {
    assert.deepEqual(decideNotification("major", "none", all), { kind: "recovered" });
    assert.equal(decideNotification("major", "none", { ...all, onRecovered: false }), null);
  });
  test("disabled says nothing", () => {
    assert.equal(decideNotification("none", "critical", { ...all, enabled: false }), null);
  });
});

describe("previousIndicator", () => {
  test("ignores state too old to compare against", () => {
    assert.equal(previousIndicator({ indicator: "major", at: 0 }, 10 * HOUR, HOUR), undefined);
    assert.equal(previousIndicator({ indicator: "major", at: 9.5 * HOUR }, 10 * HOUR, HOUR), "major");
  });
});

describe("maintenance", () => {
  const m = (inHours: number) => ({
    id: "m",
    name: "m",
    status: "scheduled",
    impact: "maintenance",
    scheduled_for: new Date(inHours * HOUR).toISOString(),
    scheduled_until: new Date((inHours + 1) * HOUR).toISOString(),
  });
  test("due only within the next 24 hours", () => {
    assert.equal(maintenanceDue(m(2), 0), true);
    assert.equal(maintenanceDue(m(25), 0), false);
    assert.equal(maintenanceDue(m(-1), 0), false);
  });
  test("pruneNotified drops finished entries and migrates the old array", () => {
    const now = 100 * 24 * HOUR;
    assert.deepEqual(pruneNotified({ a: now - 2 * 24 * HOUR, b: now + HOUR }, now), { b: now + HOUR });
    assert.deepEqual(Object.keys(pruneNotified(["x", 3], now)), ["x"]);
  });
});

describe("fetchJSON", () => {
  async function serve(handler: http.RequestListener) {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, close: () => new Promise((r) => server.close(r)) };
  }

  test("decodes a multi-byte character split across chunks", async () => {
    const body = Buffer.from(JSON.stringify({ name: "Résumé — ✓" }));
    const cut = body.indexOf(0xe2) + 1;
    const s = await serve((_req, res) => {
      res.writeHead(200);
      res.write(body.subarray(0, cut));
      setTimeout(() => res.end(body.subarray(cut)), 20);
    });
    try {
      const out = await fetchJSON<{ name: string }>(`${s.base}/x`, http.get);
      assert.equal(out.name, "Résumé — ✓");
    } finally {
      await s.close();
    }
  });

  test("follows a relative redirect", async () => {
    const s = await serve((req, res) => {
      if (req.url === "/old") {
        res.writeHead(301, { Location: "/new" }).end("moved");
      } else {
        res.writeHead(200).end('{"ok":true}');
      }
    });
    try {
      assert.deepEqual(await fetchJSON(`${s.base}/old`, http.get), { ok: true });
    } finally {
      await s.close();
    }
  });

  test("stops a redirect loop", async () => {
    const s = await serve((_req, res) => res.writeHead(302, { Location: "/loop" }).end());
    try {
      await assert.rejects(fetchJSON(`${s.base}/loop`, http.get), /Too many redirects/);
    } finally {
      await s.close();
    }
  });

  test("rejects non-200", async () => {
    const s = await serve((_req, res) => res.writeHead(503).end("down"));
    try {
      await assert.rejects(fetchJSON(`${s.base}/`, http.get), /HTTP 503/);
    } finally {
      await s.close();
    }
  });
});
