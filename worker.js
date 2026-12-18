/* ==========================================================================
   seanhunter.dev — Cloudflare Worker + Multi-Site SQLite Durable Objects
   Zero runtime dependencies. Per-site SQLite DOs + combined daily digest.
   ========================================================================== */

import { DurableObject } from "cloudflare:workers";

const ALLOWED_TYPES = new Set(["view", "leave", "click", "note", "filter", "craft", "action"]);
const ALLOWED_LINK_CATEGORIES = new Set(["systems", "design", "essays", "tools"]);
const LINK_LIMITS = {
  url: 2048,
  title: 200,
  author: 120,
  domain: 120,
  note: 600,
};
const COORDINATOR_DO_NAME = "__digest__";
const MAX_BEACON_BYTES = 4096;
const MAX_LINKS_BODY_BYTES = 65536;
const METADATA_FETCH_TIMEOUT_MS = 5000;
const METADATA_MAX_BYTES = 65536;
const METADATA_MAX_REDIRECTS = 5;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_EVENTS = 60;
const DAY_MS = 86_400_000;

const INITIAL_LINKS = [
  {
    url: "https://jamespember.substack.com/p/software-and-beauty",
    title: "Software and beauty",
    author: "James Pember",
    domain: "jamespember.substack.com",
    category: "essays",
    note: "A clear case for bringing real beauty and detail back to everyday software as an antidote to the sameness of the Age of Average.",
    featured: false,
  },
  {
    url: "https://www.infoq.com/presentations/Simple-Made-Easy/",
    title: "Simple Made Easy",
    author: "Rich Hickey",
    domain: "infoq.com",
    category: "systems",
    note: "The sharpest distinction between what is familiar and easy versus what is genuinely unentangled.",
    featured: true,
  },
  {
    url: "https://worrydream.com/#!/InventingOnPrinciple",
    title: "Inventing on Principle",
    author: "Bret Victor",
    domain: "worrydream.com",
    category: "design",
    note: "Still the highest bar for immediacy and direct feedback between creators and their tools.",
    featured: true,
  },
  {
    url: "https://www.incompleteideas.net/IncIdeas/BitterLesson.html",
    title: "The Bitter Lesson",
    author: "Rich Sutton",
    domain: "incompleteideas.net",
    category: "systems",
    note: "Essential perspective when designing AI platforms that have to outlast the current generation of models.",
    featured: true,
  },
  {
    url: "https://craigmod.com/essays/fast_software/",
    title: "Fast Software, the Best Software",
    author: "Craig Mod",
    domain: "craigmod.com",
    category: "essays",
    note: "Speed isn't a benchmark vanity metric—it changes how trustworthy software feels in the hand.",
    featured: true,
  },
  {
    url: "https://www.vitsoe.com/us/about/good-design",
    title: "Ten Principles for Good Design",
    author: "Dieter Rams",
    domain: "vitsoe.com",
    category: "design",
    note: "“Less, but better.” Still the cleanest filter for deciding what to remove.",
    featured: true,
  },
  {
    url: "https://web.stanford.edu/~ouster/cgi-bin/sayings.php",
    title: "Favorite Sayings",
    author: "John Ousterhout",
    domain: "stanford.edu",
    category: "systems",
    note: "A short, sharp collection of engineering aphorisms—starting with “a little bit of slope makes up for a lot of y-intercept.”",
    featured: false,
  },
  {
    url: "https://4humanities.org/2011/10/steve-jobs-on-the-humanities/",
    title: "Steve Jobs on the Humanities",
    author: "",
    domain: "4humanities.org",
    category: "essays",
    note: "Technology alone is not enough—why the intersection of engineering and the humanities makes software sing.",
    featured: false,
  },
  {
    url: "https://www.edwardtufte.com/book/the-visual-display-of-quantitative-information/",
    title: "The Visual Display of Quantitative Information",
    author: "Edward Tufte",
    domain: "edwardtufte.com",
    category: "design",
    note: "Respect the reader's intelligence, maximize signal, and cut everything ornamental.",
    featured: false,
  },
  {
    url: "https://en.wikipedia.org/wiki/The_Elements_of_Typographic_Style",
    title: "The Elements of Typographic Style",
    author: "Robert Bringhurst",
    domain: "book",
    category: "design",
    note: "Typography exists to honor content. One of the finest books written about craft in any medium.",
    featured: false,
  },
  {
    url: "https://developer.mozilla.org/en-US/docs/Web",
    title: "MDN Web Docs",
    author: "",
    domain: "developer.mozilla.org",
    category: "tools",
    note: "The native web platform goes remarkably far once you work with its grain.",
    featured: false,
  },
];

function utcDayString(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function clampInt(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function cleanStr(val, maxLen) {
  if (typeof val !== "string") return "";
  return val.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, maxLen);
}

function normalizeHost(hostname) {
  return cleanStr(hostname, 120).toLowerCase().replace(/^www\./, "");
}

function normalizePath(raw) {
  const p = cleanStr(raw, 200);
  if (!p.startsWith("/")) return "/";
  return p.replace(/\/index\.html$/, "/") || "/";
}

function configuredSites(env) {
  const raw = env?.SITES || "seanhunter.dev";
  const seen = new Set();
  for (const part of String(raw).split(",")) {
    const h = normalizeHost(part);
    if (h && h !== COORDINATOR_DO_NAME) seen.add(h);
  }
  return seen.size ? [...seen] : ["seanhunter.dev"];
}

function resolveSiteFromRequest(request, url, sites) {
  const allowed = new Set(sites);
  const origin = request.headers.get("origin");

  if (origin) {
    try {
      const originUrl = new URL(origin);
      const host = normalizeHost(originUrl.hostname);
      if (allowed.has(host)) return { site: host, origin };
      if (originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1") {
        const override = normalizeHost(url.searchParams.get("site") || "");
        return { site: allowed.has(override) ? override : sites[0], origin };
      }
      if (origin === url.origin) {
        const override = normalizeHost(url.searchParams.get("site") || "");
        return { site: allowed.has(override) ? override : sites[0], origin };
      }
      return null;
    } catch {
      return null;
    }
  }

  // No Origin header (same-origin request without Origin or direct local test)
  const reqHost = normalizeHost(url.hostname);
  if (allowed.has(reqHost)) return { site: reqHost, origin: null };
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    const override = normalizeHost(url.searchParams.get("site") || "");
    return { site: allowed.has(override) ? override : sites[0], origin: null };
  }
  return { site: sites[0], origin: null };
}

function corsHeaders(origin) {
  if (!origin) return { "cache-control": "no-store" };
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
    "cache-control": "no-store",
  };
}

function median(sorted) {
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function nextAlarmTimestamp(hourUtcRaw) {
  const hour = clampInt(hourUtcRaw ?? 14, 0, 23);
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, 0, 0, 0));
  if (next.getTime() <= now.getTime() + 60_000) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.getTime();
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function randomHex(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyBearerToken(request, expected) {
  if (!expected) return false;
  const auth = request.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const provided = auth.slice(7);
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function formatDuration(seconds) {
  if (!seconds) return "0s";
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function reportActivityTotal(report) {
  return (
    report.views +
    report.clicks +
    report.notes +
    report.filters +
    report.craft +
    report.actions
  );
}

function formatSiteTextBlock(report) {
  const lines = [
    `${report.site}`,
    "-".repeat(report.site.length),
    `Views: ${report.views}  |  Approx. uniques: ${report.uniques}  |  Outbound clicks: ${report.clicks}`,
  ];

  const extras = [];
  if (report.notes) extras.push(`Notes opened: ${report.notes}`);
  if (report.filters) extras.push(`Filters: ${report.filters}`);
  if (report.actions) extras.push(`Actions: ${report.actions}`);
  if (report.craft) extras.push(`Craft hits: ${report.craft}`);
  if (extras.length) lines.push(extras.join("  |  "));

  lines.push(`Median engaged time: ${formatDuration(report.median_dur)}  |  Median scroll: ${report.median_sc}%`);
  lines.push("");

  const section = (title, items, fmt) => {
    if (!items.length) return;
    lines.push(title);
    for (const item of items) lines.push(`  ${fmt(item)}`);
    lines.push("");
  };

  section(
    "Pages",
    report.pages,
    (p) => `${p.path} — ${p.views} views (${p.uniques} uniq) · ${formatDuration(p.median_dur)} · ${p.median_sc}% scroll`
  );
  section(
    "Outbound Clicks",
    report.top_clicks,
    (c) => `${c.count}× ${c.label || c.target} (${c.target}) from ${c.path}`
  );
  section(
    "Actions",
    report.top_actions,
    (a) => `${a.count}× ${a.label || a.target}${a.label && a.target ? ` (${a.target})` : ""} on ${a.path}`
  );
  section("Technical Notes Opened", report.top_notes, (n) => `${n.count}× ${n.target}`);
  section("Filters Used", report.top_filters, (f) => `${f.count}× ${f.target} (${f.path})`);
  section(
    "Referrers",
    report.top_referrers,
    (r) => `${r.count}× ${r.ref || "(direct)"}${r.utm ? ` [utm: ${r.utm}]` : ""}`
  );
  section("Countries", report.top_countries, (c) => `${c.count}× ${c.country}`);
  section(
    "Craft & DevTools",
    report.top_craft,
    (c) => `${c.count}× ${c.target}${c.label ? ` (${c.label})` : ""}`
  );

  if (report.viewports.length || report.schemes.length) {
    const vp = report.viewports.map((v) => `${v.vp}:${v.count}`).join("  ");
    const cs = report.schemes.map((s) => `${s.cs}:${s.count}`).join("  ");
    lines.push(`Context — viewport: ${vp || "—"}  |  OS theme: ${cs || "—"}`);
  }

  return lines.join("\n").trimEnd();
}

function formatSiteHtmlBlock(report) {
  const listHtml = (title, items, fmt) => {
    if (!items.length) return "";
    const rows = items.map((item) => `<li style="margin:4px 0;">${fmt(item)}</li>`).join("");
    return `<h3 style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#5b6478;margin:16px 0 6px;">${escapeHtml(title)}</h3><ul style="margin:0;padding-left:18px;line-height:1.55;">${rows}</ul>`;
  };

  return `
    <div style="margin-top:20px;padding-top:18px;border-top:1px solid #e4e7ee;">
      <h2 style="margin:0 0 12px;font-size:16px;font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(report.site)}</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;">
        <tr>
          <td style="padding:8px 10px;border:1px solid #eceff4;"><strong>${report.views}</strong><br><span style="color:#5b6478;font-size:11px;">views</span></td>
          <td style="padding:8px 10px;border:1px solid #eceff4;"><strong>${report.uniques}</strong><br><span style="color:#5b6478;font-size:11px;">uniques</span></td>
          <td style="padding:8px 10px;border:1px solid #eceff4;"><strong>${report.clicks}</strong><br><span style="color:#5b6478;font-size:11px;">clicks</span></td>
          <td style="padding:8px 10px;border:1px solid #eceff4;"><strong>${formatDuration(report.median_dur)}</strong><br><span style="color:#5b6478;font-size:11px;">med. time</span></td>
          <td style="padding:8px 10px;border:1px solid #eceff4;"><strong>${report.median_sc}%</strong><br><span style="color:#5b6478;font-size:11px;">med. scroll</span></td>
        </tr>
      </table>
      ${listHtml("Pages", report.pages, (p) => `<code>${escapeHtml(p.path)}</code> — <strong>${p.views}</strong> views (${p.uniques} uniq) · ${escapeHtml(formatDuration(p.median_dur))} · ${p.median_sc}% scroll`)}
      ${listHtml("Outbound Clicks", report.top_clicks, (c) => `<strong>${c.count}×</strong> ${escapeHtml(c.label || c.target)} <span style="color:#5b6478;">(${escapeHtml(c.target)} from ${escapeHtml(c.path)})</span>`)}
      ${listHtml("Actions", report.top_actions, (a) => `<strong>${a.count}×</strong> ${escapeHtml(a.label || a.target)}${a.label && a.target ? ` <span style="color:#5b6478;">(${escapeHtml(a.target)})</span>` : ""} <span style="color:#5b6478;">on ${escapeHtml(a.path)}</span>`)}
      ${listHtml("Technical Notes Opened", report.top_notes, (n) => `<strong>${n.count}×</strong> ${escapeHtml(n.target)}`)}
      ${listHtml("Filters Used", report.top_filters, (f) => `<strong>${f.count}×</strong> ${escapeHtml(f.target)} <span style="color:#5b6478;">(${escapeHtml(f.path)})</span>`)}
      ${listHtml("Referrers", report.top_referrers, (r) => `<strong>${r.count}×</strong> ${escapeHtml(r.ref || "(direct)")}${r.utm ? ` <span style="color:#5b6478;">[utm: ${escapeHtml(r.utm)}]</span>` : ""}`)}
      ${listHtml("Countries", report.top_countries, (c) => `<strong>${c.count}×</strong> ${escapeHtml(c.country)}`)}
      ${listHtml("Craft &amp; DevTools", report.top_craft, (c) => `<strong>${c.count}×</strong> ${escapeHtml(c.target)}${c.label ? ` <span style="color:#5b6478;">(${escapeHtml(c.label)})</span>` : ""}`)}
    </div>`;
}

function formatCombinedDigest(day, reports) {
  const active = reports.filter((r) => reportActivityTotal(r) > 0);
  const shown = active.length ? active : reports;
  const totalViews = reports.reduce((sum, r) => sum + r.views, 0);
  const totalClicks = reports.reduce((sum, r) => sum + r.clicks, 0);
  const titleLabel = shown.length === 1 ? shown[0].site : `${shown.length} sites`;
  const subject = `Daily Digest · ${day} (${titleLabel}) — ${totalViews} views, ${totalClicks} clicks`;

  const headerLines = [
    `Daily Digest (${day} UTC)`,
    "=".repeat(48),
  ];
  if (reports.length > 1) {
    for (const r of reports) {
      headerLines.push(
        `  ${r.site.padEnd(20)} ${String(r.views).padStart(4)} views · ${String(r.uniques).padStart(4)} uniq · ${String(r.clicks).padStart(3)} clicks`
      );
    }
    headerLines.push("");
  }

  const bodyBlocks = shown.map(formatSiteTextBlock).join("\n\n");
  const text = `${headerLines.join("\n")}\n${bodyBlocks}\n`;

  const overviewRows =
    reports.length > 1
      ? `<table style="width:100%;border-collapse:collapse;margin-bottom:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;">
          <thead>
            <tr style="text-align:left;color:#5b6478;">
              <th style="padding:6px 8px;border-bottom:1px solid #e4e7ee;">Site</th>
              <th style="padding:6px 8px;border-bottom:1px solid #e4e7ee;">Views</th>
              <th style="padding:6px 8px;border-bottom:1px solid #e4e7ee;">Uniques</th>
              <th style="padding:6px 8px;border-bottom:1px solid #e4e7ee;">Clicks</th>
            </tr>
          </thead>
          <tbody>
            ${reports
              .map(
                (r) => `<tr>
                  <td style="padding:6px 8px;border-bottom:1px solid #f0f2f6;"><strong>${escapeHtml(r.site)}</strong></td>
                  <td style="padding:6px 8px;border-bottom:1px solid #f0f2f6;">${r.views}</td>
                  <td style="padding:6px 8px;border-bottom:1px solid #f0f2f6;">${r.uniques}</td>
                  <td style="padding:6px 8px;border-bottom:1px solid #f0f2f6;">${r.clicks}</td>
                </tr>`
              )
              .join("")}
          </tbody>
        </table>`
      : "";

  const html = `<!doctype html>
<html lang="en">
<body style="margin:0;padding:24px;background:#f7f8fa;color:#11151f;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;">
  <div style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #e4e7ee;border-radius:10px;padding:24px;">
    <p style="margin:0 0 4px;font-size:12px;color:#5b6478;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(day)} UTC · ${totalViews} views · ${totalClicks} clicks</p>
    <h1 style="margin:0 0 16px;font-size:20px;font-weight:600;">Daily Digest</h1>
    ${overviewRows}
    ${shown.map(formatSiteHtmlBlock).join("")}
  </div>
</body>
</html>`;

  return { subject, text, html };
}

/* ==========================================================================
   SiteAnalytics Durable Object (SQLite-backed)
   - One instance per site hostname (e.g. "seanhunter.dev", "shogen.sh")
   - One coordinator instance ("__digest__") that owns the daily alarm and
     fans out RPC rollups across all configured site DOs into one email.
   ========================================================================== */

export class SiteAnalytics extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rateMap = new Map();
    this.coordinatorArmedDay = null;

    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          day TEXT NOT NULL,
          type TEXT NOT NULL,
          path TEXT NOT NULL,
          target TEXT NOT NULL DEFAULT '',
          label TEXT NOT NULL DEFAULT '',
          ref TEXT NOT NULL DEFAULT '',
          utm TEXT NOT NULL DEFAULT '',
          vp TEXT NOT NULL DEFAULT '',
          cs TEXT NOT NULL DEFAULT '',
          country TEXT NOT NULL DEFAULT '',
          dur INTEGER NOT NULL DEFAULT 0,
          sc INTEGER NOT NULL DEFAULT 0,
          vid TEXT NOT NULL DEFAULT '',
          pv TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_events_day_type ON events(day, type);
        CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

        CREATE TABLE IF NOT EXISTS daily_summary (
          day TEXT PRIMARY KEY,
          views INTEGER NOT NULL,
          uniques INTEGER NOT NULL,
          clicks INTEGER NOT NULL,
          notes INTEGER NOT NULL,
          filters INTEGER NOT NULL,
          craft INTEGER NOT NULL,
          actions INTEGER NOT NULL DEFAULT 0,
          median_dur INTEGER NOT NULL,
          median_sc INTEGER NOT NULL,
          digest_sent INTEGER NOT NULL DEFAULT 0,
          summary_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);

      // Additive migrations for existing v1 DO instances
      const eventCols = this.ctx.storage.sql.exec("PRAGMA table_info(events)").toArray();
      if (!eventCols.some((c) => c.name === "pv")) {
        this.ctx.storage.sql.exec("ALTER TABLE events ADD COLUMN pv TEXT NOT NULL DEFAULT ''");
      }
      this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_events_pv ON events(pv) WHERE pv != ''");

      const summaryCols = this.ctx.storage.sql.exec("PRAGMA table_info(daily_summary)").toArray();
      if (!summaryCols.some((c) => c.name === "actions")) {
        this.ctx.storage.sql.exec("ALTER TABLE daily_summary ADD COLUMN actions INTEGER NOT NULL DEFAULT 0");
      }
    });
  }

  getMeta(key) {
    const rows = this.ctx.storage.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray();
    return rows.length ? rows[0].value : null;
  }

  setMeta(key, value) {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, String(value));
  }

  getDailySalt(day) {
    const rows = this.ctx.storage.sql
      .exec("SELECT key, value FROM meta WHERE key IN ('salt_day', 'salt_val')")
      .toArray();
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    if (map.salt_day === day && map.salt_val) {
      return map.salt_val;
    }
    const fresh = randomHex(16);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('salt_day', ?), ('salt_val', ?)",
      day,
      fresh
    );
    return fresh;
  }

  allowBurst(vid, now) {
    if (!vid) return true;
    const entry = this.rateMap.get(vid);
    if (!entry || now - entry.start > RATE_WINDOW_MS) {
      if (this.rateMap.size > 1000) {
        for (const [k, v] of this.rateMap) {
          if (now - v.start > RATE_WINDOW_MS) this.rateMap.delete(k);
        }
      }
      this.rateMap.set(vid, { start: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= RATE_MAX_EVENTS;
  }

  async armCoordinator() {
    this.setMeta("role", "coordinator");
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) {
      const at = nextAlarmTimestamp(this.env.DIGEST_HOUR_UTC);
      await this.ctx.storage.setAlarm(at);
      console.log(JSON.stringify({ message: "coordinator alarm scheduled", alarm_at: new Date(at).toISOString() }));
      return at;
    }
    return existing;
  }

  async getAlarmInfo() {
    const alarmAt = await this.ctx.storage.getAlarm();
    return alarmAt ? new Date(alarmAt).toISOString() : null;
  }

  async recordEvent(input) {
    const type = cleanStr(input?.t, 16);
    if (!ALLOWED_TYPES.has(type)) {
      return { ok: false, reason: "invalid_type" };
    }

    const site = normalizeHost(input?.site || "seanhunter.dev");
    if (this.getMeta("site") !== site) {
      this.setMeta("site", site);
    }

    const now = Date.now();
    const day = utcDayString(new Date(now));
    const salt = this.getDailySalt(day);
    const vid = input?.ip || input?.ua
      ? (await sha256Hex(`${salt}|${input.ip || ""}|${input.ua || ""}`)).slice(0, 16)
      : "";

    if (!this.allowBurst(vid, now)) {
      return { ok: false, reason: "rate_limited" };
    }

    const path = normalizePath(input?.p);
    const target = cleanStr(input?.tg, 200);
    const label = cleanStr(input?.lb, 120);
    const ref = cleanStr(input?.ref, 120);
    const utm = cleanStr(input?.utm, 120);
    const vp = ["sm", "md", "lg"].includes(input?.vp) ? input.vp : "";
    const cs = ["light", "dark"].includes(input?.cs) ? input.cs : "";
    const country = cleanStr(input?.country, 8).toUpperCase();
    const dur = type === "leave" ? clampInt(input?.dur, 0, 3600) : 0;
    const sc = type === "leave" ? clampInt(input?.sc, 0, 100) : 0;
    const pv = cleanStr(input?.pv, 32).replace(/[^a-zA-Z0-9_-]/g, "");

    let updated = false;
    if (type === "leave" && pv) {
      const existing = this.ctx.storage.sql
        .exec("SELECT id FROM events WHERE type = 'leave' AND pv = ? LIMIT 1", pv)
        .toArray();
      if (existing.length) {
        this.ctx.storage.sql.exec(
          "UPDATE events SET ts = ?, dur = MAX(dur, ?), sc = MAX(sc, ?) WHERE id = ?",
          now,
          dur,
          sc,
          existing[0].id
        );
        updated = true;
      }
    }

    if (!updated) {
      this.ctx.storage.sql.exec(
        `INSERT INTO events (ts, day, type, path, target, label, ref, utm, vp, cs, country, dur, sc, vid, pv)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        now,
        day,
        type,
        path,
        target,
        label,
        ref,
        utm,
        vp,
        cs,
        country,
        dur,
        sc,
        vid,
        pv
      );
    }

    // Ensure the single coordinator alarm is armed (checked at most once per site per day)
    if (this.coordinatorArmedDay !== day) {
      this.coordinatorArmedDay = day;
      await this.env.SITE_ANALYTICS.getByName(COORDINATOR_DO_NAME).armCoordinator();
    }

    return { ok: true };
  }

  buildDayReport(day, siteOverride = "") {
    const sql = this.ctx.storage.sql;
    const site = normalizeHost(siteOverride || this.getMeta("site") || "unknown");

    const countsRows = sql
      .exec("SELECT type, COUNT(*) AS count FROM events WHERE day = ? GROUP BY type", day)
      .toArray();
    const counts = Object.fromEntries(countsRows.map((r) => [r.type, Number(r.count)]));

    const uniquesRow = sql
      .exec(
        "SELECT COUNT(DISTINCT vid) AS uniques FROM events WHERE day = ? AND type = 'view' AND vid != ''",
        day
      )
      .one();

    const leaveRows = sql
      .exec("SELECT path, dur, sc FROM events WHERE day = ? AND type = 'leave'", day)
      .toArray();

    const allDurs = leaveRows.map((r) => Number(r.dur)).sort((a, b) => a - b);
    const allScs = leaveRows.map((r) => Number(r.sc)).sort((a, b) => a - b);

    const leaveByPath = new Map();
    for (const r of leaveRows) {
      let bucket = leaveByPath.get(r.path);
      if (!bucket) {
        bucket = { durs: [], scs: [] };
        leaveByPath.set(r.path, bucket);
      }
      bucket.durs.push(Number(r.dur));
      bucket.scs.push(Number(r.sc));
    }

    const pages = sql
      .exec(
        `SELECT path,
                COUNT(*) AS views,
                COUNT(DISTINCT CASE WHEN vid != '' THEN vid END) AS uniques
         FROM events
         WHERE day = ? AND type = 'view'
         GROUP BY path
         ORDER BY views DESC
         LIMIT 20`,
        day
      )
      .toArray()
      .map((row) => {
        const b = leaveByPath.get(row.path);
        return {
          path: row.path,
          views: Number(row.views),
          uniques: Number(row.uniques),
          median_dur: b ? median(b.durs.sort((a, z) => a - z)) : 0,
          median_sc: b ? median(b.scs.sort((a, z) => a - z)) : 0,
        };
      });

    const top_clicks = sql
      .exec(
        `SELECT target, label, path, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'click'
         GROUP BY target, label, path
         ORDER BY count DESC
         LIMIT 15`,
        day
      )
      .toArray()
      .map((r) => ({ target: r.target, label: r.label, path: r.path, count: Number(r.count) }));

    const top_actions = sql
      .exec(
        `SELECT target, label, path, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'action'
         GROUP BY target, label, path
         ORDER BY count DESC
         LIMIT 15`,
        day
      )
      .toArray()
      .map((r) => ({ target: r.target, label: r.label, path: r.path, count: Number(r.count) }));

    const top_notes = sql
      .exec(
        `SELECT target, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'note'
         GROUP BY target
         ORDER BY count DESC
         LIMIT 10`,
        day
      )
      .toArray()
      .map((r) => ({ target: r.target, count: Number(r.count) }));

    const top_filters = sql
      .exec(
        `SELECT target, path, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'filter'
         GROUP BY target, path
         ORDER BY count DESC
         LIMIT 10`,
        day
      )
      .toArray()
      .map((r) => ({ target: r.target, path: r.path, count: Number(r.count) }));

    const top_referrers = sql
      .exec(
        `SELECT ref, utm, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'view'
         GROUP BY ref, utm
         ORDER BY count DESC
         LIMIT 10`,
        day
      )
      .toArray()
      .map((r) => ({ ref: r.ref, utm: r.utm, count: Number(r.count) }));

    const top_countries = sql
      .exec(
        `SELECT country, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'view' AND country != ''
         GROUP BY country
         ORDER BY count DESC
         LIMIT 10`,
        day
      )
      .toArray()
      .map((r) => ({ country: r.country, count: Number(r.count) }));

    const top_craft = sql
      .exec(
        `SELECT target, label, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'craft'
         GROUP BY target, label
         ORDER BY count DESC
         LIMIT 10`,
        day
      )
      .toArray()
      .map((r) => ({ target: r.target, label: r.label, count: Number(r.count) }));

    const viewports = sql
      .exec(
        `SELECT vp, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'view' AND vp != ''
         GROUP BY vp
         ORDER BY count DESC`,
        day
      )
      .toArray()
      .map((r) => ({ vp: r.vp, count: Number(r.count) }));

    const schemes = sql
      .exec(
        `SELECT cs, COUNT(*) AS count
         FROM events
         WHERE day = ? AND type = 'view' AND cs != ''
         GROUP BY cs
         ORDER BY count DESC`,
        day
      )
      .toArray()
      .map((r) => ({ cs: r.cs, count: Number(r.count) }));

    return {
      site,
      day,
      views: counts.view || 0,
      uniques: Number(uniquesRow.uniques || 0),
      clicks: counts.click || 0,
      notes: counts.note || 0,
      filters: counts.filter || 0,
      craft: counts.craft || 0,
      actions: counts.action || 0,
      median_dur: median(allDurs),
      median_sc: median(allScs),
      pages,
      top_clicks,
      top_actions,
      top_notes,
      top_filters,
      top_referrers,
      top_countries,
      top_craft,
      viewports,
      schemes,
    };
  }

  saveSummary(report, digestSent = false) {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO daily_summary
        (day, views, uniques, clicks, notes, filters, craft, actions, median_dur, median_sc, digest_sent, summary_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      report.day,
      report.views,
      report.uniques,
      report.clicks,
      report.notes,
      report.filters,
      report.craft,
      report.actions,
      report.median_dur,
      report.median_sc,
      digestSent ? 1 : 0,
      JSON.stringify(report)
    );
  }

  pruneOldEvents() {
    const retentionDays = clampInt(this.env.RETENTION_DAYS ?? 90, 7, 3650);
    const cutoff = Date.now() - retentionDays * DAY_MS;
    this.ctx.storage.sql.exec("DELETE FROM events WHERE ts < ?", cutoff);
  }

  async rollupDay(day, { site = "", save = true, prune = false } = {}) {
    const report = this.buildDayReport(day, site);
    if (save) this.saveSummary(report, false);
    if (prune) this.pruneOldEvents();
    return report;
  }

  async markDigestSent(day) {
    this.ctx.storage.sql.exec("UPDATE daily_summary SET digest_sent = 1 WHERE day = ?", day);
  }

  async getSiteStats(site, daysRaw = 14) {
    const days = clampInt(daysRaw, 1, 90);
    const today = utcDayString();
    const todayReport = this.buildDayReport(today, site);
    const history = this.ctx.storage.sql
      .exec(
        `SELECT day, views, uniques, clicks, notes, filters, craft, actions, median_dur, median_sc, digest_sent
         FROM daily_summary
         ORDER BY day DESC
         LIMIT ?`,
        days
      )
      .toArray();
    return { site: todayReport.site, today: todayReport, history };
  }

  async runCombinedDigest(day, { sites = null, dryRun = false, force = false, prune = false } = {}) {
    const targetDay = /^\d{4}-\d{2}-\d{2}$/.test(day || "")
      ? day
      : utcDayString(new Date(Date.now() - DAY_MS));
    const targetSites = sites?.length ? sites : configuredSites(this.env);

    const reports = await Promise.all(
      targetSites.map((site) =>
        this.env.SITE_ANALYTICS.getByName(site).rollupDay(targetDay, {
          site,
          save: !dryRun,
          prune: !dryRun && prune,
        })
      )
    );

    const skipEmpty = String(this.env.SKIP_EMPTY_DIGEST ?? "true").toLowerCase() === "true";
    const totalActivity = reports.reduce((sum, r) => sum + reportActivityTotal(r), 0);
    const digest = formatCombinedDigest(targetDay, reports);

    let sent = false;
    let status = "skipped_empty";

    if (dryRun) {
      status = "dry_run";
    } else if (totalActivity === 0 && skipEmpty && !force) {
      status = "skipped_empty";
    } else if (!this.env.EMAIL || !this.env.DIGEST_TO) {
      status = "email_not_configured";
      console.log(
        JSON.stringify({
          message: "digest email skipped: DIGEST_TO or EMAIL binding missing",
          day: targetDay,
          sites: targetSites,
        })
      );
    } else {
      try {
        await this.env.EMAIL.send({
          from: this.env.DIGEST_FROM || "digest@seanhunter.dev",
          to: this.env.DIGEST_TO,
          subject: digest.subject,
          text: digest.text,
          html: digest.html,
        });
        sent = true;
        status = "sent";
        await Promise.all(
          targetSites.map((site) => this.env.SITE_ANALYTICS.getByName(site).markDigestSent(targetDay))
        );
        console.log(
          JSON.stringify({
            message: "combined daily digest sent",
            day: targetDay,
            sites: targetSites,
            views: reports.reduce((s, r) => s + r.views, 0),
            clicks: reports.reduce((s, r) => s + r.clicks, 0),
          })
        );
      } catch (err) {
        status = "send_failed";
        console.error(
          JSON.stringify({
            message: "combined daily digest send failed",
            day: targetDay,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }

    return {
      day: targetDay,
      sites: targetSites,
      status,
      sent,
      reports,
      preview: dryRun ? { subject: digest.subject, text: digest.text } : undefined,
    };
  }

  async alarm() {
    // Only the coordinator instance fans out the combined digest
    if (this.getMeta("role") !== "coordinator") {
      await this.env.SITE_ANALYTICS.getByName(COORDINATOR_DO_NAME).armCoordinator();
      return;
    }

    try {
      const yesterday = utcDayString(new Date(Date.now() - DAY_MS));
      await this.runCombinedDigest(yesterday, { prune: true });
    } finally {
      const nextAt = nextAlarmTimestamp(this.env.DIGEST_HOUR_UTC);
      await this.ctx.storage.setAlarm(nextAt);
      console.log(JSON.stringify({ message: "next coordinator alarm scheduled", alarm_at: new Date(nextAt).toISOString() }));
    }
  }
}

/* ==========================================================================
   SiteLinks Durable Object (SQLite-backed)
   - One instance per site hostname (e.g. "seanhunter.dev")
   - Stores curated links, auto-seeds once with the canonical catalog, and
     exposes validated CRUD + transactional reorder RPCs.
   ========================================================================== */

const TRACKING_QUERY_PARAMS = new Set(["fbclid", "gclid", "mc_cid", "mc_eid"]);

function stripTrackingParams(urlObj) {
  for (const key of [...urlObj.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lower)) {
      urlObj.searchParams.delete(key);
    }
  }
}

function canonicalUrlKey(urlStr) {
  const parsed = new URL(urlStr);
  stripTrackingParams(parsed);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const port = parsed.port ? `:${parsed.port}` : "";
  const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : "/";
  const sortedParams = [...parsed.searchParams.entries()].sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])
  );
  const search = sortedParams.length ? `?${new URLSearchParams(sortedParams).toString()}` : "";
  return `${host}${port}${pathname}${search}${parsed.hash}`;
}

function normalizeLinkUrl(raw) {
  if (typeof raw !== "string") {
    return { ok: false, error: "URL is required" };
  }
  const trimmed = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!trimmed) {
    return { ok: false, error: "URL is required" };
  }
  if (trimmed.length > LINK_LIMITS.url) {
    return { ok: false, error: `URL exceeds ${LINK_LIMITS.url} characters` };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "URL must be a valid absolute http(s) URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "URL must use http or https" };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "URL must include a hostname" };
  }
  stripTrackingParams(parsed);
  if (parsed.href.length > LINK_LIMITS.url) {
    return { ok: false, error: `URL exceeds ${LINK_LIMITS.url} characters` };
  }
  return { ok: true, url: parsed.href, domain: parsed.hostname.toLowerCase().replace(/^www\./, "") };
}

function cleanLinkField(raw, fieldName, maxLen, { required = false } = {}) {
  if (raw === undefined || raw === null) {
    if (required) return { ok: false, error: `${fieldName} is required` };
    return { ok: true, value: "" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `${fieldName} must be a string` };
  }
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (required && !cleaned) {
    return { ok: false, error: `${fieldName} is required` };
  }
  if (cleaned.length > maxLen) {
    return { ok: false, error: `${fieldName} exceeds ${maxLen} characters` };
  }
  return { ok: true, value: cleaned };
}

function parseLinkId(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function parseFeaturedFlag(raw, fallback = 0) {
  if (raw === undefined || raw === null) return { ok: true, value: fallback };
  if (typeof raw === "boolean") return { ok: true, value: raw ? 1 : 0 };
  if (raw === 0 || raw === 1) return { ok: true, value: raw };
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return { ok: true, value: 1 };
    if (normalized === "false" || normalized === "0") return { ok: true, value: 0 };
  }
  return { ok: false, error: "featured must be a boolean" };
}

function parseOptionalPosition(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, provided: false, value: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < -1_000_000 || n > 1_000_000) {
    return { ok: false, error: "position must be an integer between -1000000 and 1000000" };
  }
  return { ok: true, provided: true, value: n };
}

function serializeLinkRow(row) {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    author: row.author,
    domain: row.domain,
    category: row.category,
    note: row.note,
    featured: Boolean(row.featured),
    position: row.position,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class SiteLinks extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS links (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          url TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          author TEXT NOT NULL DEFAULT '',
          domain TEXT NOT NULL,
          category TEXT NOT NULL CHECK (category IN ('systems', 'design', 'essays', 'tools')),
          note TEXT NOT NULL,
          featured INTEGER NOT NULL DEFAULT 0 CHECK (featured IN (0, 1)),
          position INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_links_position ON links(position ASC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_links_featured_position ON links(featured, position ASC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_links_category_position ON links(category, position ASC, id DESC);

        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);

      this.seedIfNeeded();
    });
  }

  seedIfNeeded() {
    const metaRows = this.ctx.storage.sql
      .exec("SELECT value FROM meta WHERE key = 'seeded'")
      .toArray();
    if (metaRows.length && metaRows[0].value === "1") {
      return;
    }

    this.ctx.storage.transactionSync(() => {
      const check = this.ctx.storage.sql
        .exec("SELECT value FROM meta WHERE key = 'seeded'")
        .toArray();
      if (check.length && check[0].value === "1") return;

      const countRow = this.ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM links").one();
      if (Number(countRow?.c || 0) === 0) {
        const now = Date.now();
        for (let i = 0; i < INITIAL_LINKS.length; i += 1) {
          const item = INITIAL_LINKS[i];
          const normalized = normalizeLinkUrl(item.url);
          const url = normalized.ok ? normalized.url : item.url;
          const domain = item.domain || (normalized.ok ? normalized.domain : "");
          this.ctx.storage.sql.exec(
            `INSERT INTO links (url, title, author, domain, category, note, featured, position, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            url,
            item.title,
            item.author || "",
            domain,
            item.category,
            item.note,
            item.featured ? 1 : 0,
            (i + 1) * 10,
            now,
            now
          );
        }
      }

      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')");
    });
  }

  hasDuplicateUrl(urlStr, excludeId = null) {
    const targetKey = canonicalUrlKey(urlStr);
    const rows = excludeId === null
      ? this.ctx.storage.sql.exec("SELECT id, url FROM links").toArray()
      : this.ctx.storage.sql.exec("SELECT id, url FROM links WHERE id != ?", excludeId).toArray();
    for (const row of rows) {
      try {
        if (canonicalUrlKey(row.url) === targetKey) return true;
      } catch {
        if (row.url === urlStr) return true;
      }
    }
    return false;
  }

  listLinks(filter = {}) {
    const clauses = [];
    const params = [];

    if (filter?.category !== undefined && filter?.category !== null && filter?.category !== "") {
      const cat = String(filter.category).trim().toLowerCase();
      if (!ALLOWED_LINK_CATEGORIES.has(cat)) {
        throw new Error("category must be one of: systems, design, essays, tools");
      }
      clauses.push("category = ?");
      params.push(cat);
    }

    if (filter?.featured !== undefined && filter?.featured !== null && filter?.featured !== "") {
      const featuredRes = parseFeaturedFlag(filter.featured);
      if (!featuredRes.ok) {
        throw new Error(featuredRes.error);
      }
      clauses.push("featured = ?");
      params.push(featuredRes.value);
    }

    let limitClause = "";
    if (filter?.limit !== undefined && filter?.limit !== null && filter?.limit !== "") {
      const limit = Number(filter.limit);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new Error("limit must be a positive integer");
      }
      limitClause = " LIMIT ?";
      params.push(limit);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.ctx.storage.sql
      .exec(`SELECT * FROM links ${where} ORDER BY position ASC, id DESC${limitClause}`, ...params)
      .toArray();
    return rows.map(serializeLinkRow);
  }

  getLink(rawId) {
    const id = parseLinkId(rawId);
    if (!id) return null;
    const rows = this.ctx.storage.sql.exec("SELECT * FROM links WHERE id = ?", id).toArray();
    return rows.length ? serializeLinkRow(rows[0]) : null;
  }

  createLink(input) {
    if (!input || typeof input !== "object") {
      return { ok: false, status: 400, code: "INVALID_BODY", error: "Request body must be a JSON object" };
    }

    const urlRes = normalizeLinkUrl(input.url);
    if (!urlRes.ok) {
      return { ok: false, status: 400, code: "INVALID_URL", error: urlRes.error };
    }

    const titleRes = cleanLinkField(input.title, "title", LINK_LIMITS.title, { required: true });
    if (!titleRes.ok) {
      return { ok: false, status: 400, code: "INVALID_TITLE", error: titleRes.error };
    }

    const authorRes = cleanLinkField(input.author, "author", LINK_LIMITS.author);
    if (!authorRes.ok) {
      return { ok: false, status: 400, code: "INVALID_AUTHOR", error: authorRes.error };
    }

    const domainRes = cleanLinkField(input.domain, "domain", LINK_LIMITS.domain);
    if (!domainRes.ok) {
      return { ok: false, status: 400, code: "INVALID_DOMAIN", error: domainRes.error };
    }
    const domain = domainRes.value || urlRes.domain;

    const category = typeof input.category === "string" ? input.category.trim().toLowerCase() : "";
    if (!ALLOWED_LINK_CATEGORIES.has(category)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_CATEGORY",
        error: "category must be one of: systems, design, essays, tools",
      };
    }

    const noteRes = cleanLinkField(input.note, "note", LINK_LIMITS.note, { required: true });
    if (!noteRes.ok) {
      return { ok: false, status: 400, code: "INVALID_NOTE", error: noteRes.error };
    }

    const featuredRes = parseFeaturedFlag(input.featured, 0);
    if (!featuredRes.ok) {
      return { ok: false, status: 400, code: "INVALID_FEATURED", error: featuredRes.error };
    }

    const posRes = parseOptionalPosition(input.position);
    if (!posRes.ok) {
      return { ok: false, status: 400, code: "INVALID_POSITION", error: posRes.error };
    }

    if (this.hasDuplicateUrl(urlRes.url)) {
      return { ok: false, status: 409, code: "DUPLICATE_URL", error: "A link with this URL already exists" };
    }

    let position = posRes.value;
    if (!posRes.provided) {
      const minRow = this.ctx.storage.sql.exec("SELECT MIN(position) AS min_pos FROM links").one();
      position = minRow?.min_pos === null || minRow?.min_pos === undefined ? 10 : Number(minRow.min_pos) - 10;
    }

    const now = Date.now();
    try {
      const row = this.ctx.storage.sql
        .exec(
          `INSERT INTO links (url, title, author, domain, category, note, featured, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           RETURNING *`,
          urlRes.url,
          titleRes.value,
          authorRes.value,
          domain,
          category,
          noteRes.value,
          featuredRes.value,
          position,
          now,
          now
        )
        .one();
      return { ok: true, link: serializeLinkRow(row) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE")) {
        return { ok: false, status: 409, code: "DUPLICATE_URL", error: "A link with this URL already exists" };
      }
      throw err;
    }
  }

  updateLink(rawId, patch) {
    const id = parseLinkId(rawId);
    if (!id) {
      return { ok: false, status: 400, code: "INVALID_ID", error: "Link id must be a positive integer" };
    }
    if (!patch || typeof patch !== "object") {
      return { ok: false, status: 400, code: "INVALID_BODY", error: "Request body must be a JSON object" };
    }

    const rows = this.ctx.storage.sql.exec("SELECT * FROM links WHERE id = ?", id).toArray();
    if (!rows.length) {
      return { ok: false, status: 404, code: "NOT_FOUND", error: "Link not found" };
    }
    const current = rows[0];
    const oldDerivedDomain = normalizeLinkUrl(current.url).domain || "";

    let nextUrl = current.url;
    let newDerivedDomain = oldDerivedDomain;
    if (Object.prototype.hasOwnProperty.call(patch, "url")) {
      const urlRes = normalizeLinkUrl(patch.url);
      if (!urlRes.ok) {
        return { ok: false, status: 400, code: "INVALID_URL", error: urlRes.error };
      }
      nextUrl = urlRes.url;
      newDerivedDomain = urlRes.domain;
    }

    let nextTitle = current.title;
    if (Object.prototype.hasOwnProperty.call(patch, "title")) {
      const titleRes = cleanLinkField(patch.title, "title", LINK_LIMITS.title, { required: true });
      if (!titleRes.ok) {
        return { ok: false, status: 400, code: "INVALID_TITLE", error: titleRes.error };
      }
      nextTitle = titleRes.value;
    }

    let nextAuthor = current.author;
    if (Object.prototype.hasOwnProperty.call(patch, "author")) {
      const authorRes = cleanLinkField(patch.author, "author", LINK_LIMITS.author);
      if (!authorRes.ok) {
        return { ok: false, status: 400, code: "INVALID_AUTHOR", error: authorRes.error };
      }
      nextAuthor = authorRes.value;
    }

    let nextDomain = current.domain;
    if (Object.prototype.hasOwnProperty.call(patch, "domain")) {
      const domainRes = cleanLinkField(patch.domain, "domain", LINK_LIMITS.domain);
      if (!domainRes.ok) {
        return { ok: false, status: 400, code: "INVALID_DOMAIN", error: domainRes.error };
      }
      nextDomain = domainRes.value || newDerivedDomain;
    } else if (nextUrl !== current.url && current.domain === oldDerivedDomain) {
      nextDomain = newDerivedDomain;
    }

    let nextCategory = current.category;
    if (Object.prototype.hasOwnProperty.call(patch, "category")) {
      const cat = typeof patch.category === "string" ? patch.category.trim().toLowerCase() : "";
      if (!ALLOWED_LINK_CATEGORIES.has(cat)) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_CATEGORY",
          error: "category must be one of: systems, design, essays, tools",
        };
      }
      nextCategory = cat;
    }

    let nextNote = current.note;
    if (Object.prototype.hasOwnProperty.call(patch, "note")) {
      const noteRes = cleanLinkField(patch.note, "note", LINK_LIMITS.note, { required: true });
      if (!noteRes.ok) {
        return { ok: false, status: 400, code: "INVALID_NOTE", error: noteRes.error };
      }
      nextNote = noteRes.value;
    }

    let nextFeatured = current.featured;
    if (Object.prototype.hasOwnProperty.call(patch, "featured")) {
      const featuredRes = parseFeaturedFlag(patch.featured, current.featured);
      if (!featuredRes.ok) {
        return { ok: false, status: 400, code: "INVALID_FEATURED", error: featuredRes.error };
      }
      nextFeatured = featuredRes.value;
    }

    let nextPosition = current.position;
    if (Object.prototype.hasOwnProperty.call(patch, "position")) {
      const posRes = parseOptionalPosition(patch.position);
      if (!posRes.ok || !posRes.provided) {
        return { ok: false, status: 400, code: "INVALID_POSITION", error: posRes.error || "position must be an integer" };
      }
      nextPosition = posRes.value;
    }

    if (nextUrl !== current.url && this.hasDuplicateUrl(nextUrl, id)) {
      return { ok: false, status: 409, code: "DUPLICATE_URL", error: "A link with this URL already exists" };
    }

    const now = Date.now();
    try {
      const updated = this.ctx.storage.sql
        .exec(
          `UPDATE links
           SET url = ?, title = ?, author = ?, domain = ?, category = ?, note = ?, featured = ?, position = ?, updated_at = ?
           WHERE id = ?
           RETURNING *`,
          nextUrl,
          nextTitle,
          nextAuthor,
          nextDomain,
          nextCategory,
          nextNote,
          nextFeatured,
          nextPosition,
          now,
          id
        )
        .one();
      return { ok: true, link: serializeLinkRow(updated) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE")) {
        return { ok: false, status: 409, code: "DUPLICATE_URL", error: "A link with this URL already exists" };
      }
      throw err;
    }
  }

  deleteLink(rawId) {
    const id = parseLinkId(rawId);
    if (!id) {
      return { ok: false, status: 400, code: "INVALID_ID", error: "Link id must be a positive integer" };
    }
    const deleted = this.ctx.storage.sql
      .exec("DELETE FROM links WHERE id = ? RETURNING id", id)
      .toArray();
    if (!deleted.length) {
      return { ok: false, status: 404, code: "NOT_FOUND", error: "Link not found" };
    }
    return { ok: true, id };
  }

  reorderLinks(rawIds) {
    if (!Array.isArray(rawIds) || !rawIds.length) {
      return { ok: false, status: 400, code: "INVALID_IDS", error: "ids must be a non-empty array of link IDs" };
    }

    const parsedIds = [];
    const seen = new Set();
    for (const raw of rawIds) {
      const id = parseLinkId(raw);
      if (!id) {
        return { ok: false, status: 400, code: "INVALID_IDS", error: "All ids must be positive integers" };
      }
      if (seen.has(id)) {
        return { ok: false, status: 400, code: "INVALID_IDS", error: `Duplicate link id: ${id}` };
      }
      seen.add(id);
      parsedIds.push(id);
    }

    return this.ctx.storage.transactionSync(() => {
      const existingRows = this.ctx.storage.sql
        .exec("SELECT id, position FROM links ORDER BY position ASC, id DESC")
        .toArray();
      const existingPos = new Map(existingRows.map((r) => [r.id, r.position]));

      for (const id of parsedIds) {
        if (!existingPos.has(id)) {
          return { ok: false, status: 400, code: "INVALID_IDS", error: `Unknown link id: ${id}` };
        }
      }

      const finalOrder = [
        ...parsedIds,
        ...existingRows.map((r) => r.id).filter((id) => !seen.has(id)),
      ];

      const now = Date.now();
      for (let i = 0; i < finalOrder.length; i += 1) {
        const id = finalOrder[i];
        const nextPos = (i + 1) * 10;
        if (existingPos.get(id) !== nextPos) {
          this.ctx.storage.sql.exec(
            "UPDATE links SET position = ?, updated_at = ? WHERE id = ?",
            nextPos,
            now,
            id
          );
        }
      }

      return { ok: true, links: this.listLinks() };
    });
  }
}

/* ==========================================================================
   Private /_links API & SSRF-Safe URL Metadata Fetcher
   ========================================================================== */

const HTML_NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
};

function linksJson(payload, status = 200, extraHeaders = {}) {
  return Response.json(payload, {
    status,
    headers: {
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function truncateLinkField(val, maxLen) {
  return String(val || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
}

async function readJsonObject(request) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_LINKS_BODY_BYTES) {
    return { ok: false, status: 400, code: "BODY_TOO_LARGE", error: "Request body is too large" };
  }

  const raw = await request.text();
  if (!raw || !raw.trim()) {
    return { ok: false, status: 400, code: "INVALID_BODY", error: "Request body must be a JSON object" };
  }
  if (raw.length > MAX_LINKS_BODY_BYTES) {
    return { ok: false, status: 400, code: "BODY_TOO_LARGE", error: "Request body is too large" };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, code: "INVALID_JSON", error: "Invalid JSON body" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, code: "INVALID_BODY", error: "Request body must be a JSON object" };
  }

  return { ok: true, data: parsed };
}

function isPrivateOrReservedIpv4(octets) {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv4Octets(host) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split(".").map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function parseIpv6Hextets(rawHost) {
  const inner = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!inner || inner.includes("%")) return null;

  const doubleColonParts = inner.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(tok);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]);
    const right = parseSide(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array(missing).fill(0), ...right];
  }

  const all = parseSide(inner);
  if (!all || all.length !== 8) return null;
  return all;
}

function isPrivateOrReservedIpv6(h) {
  if (h.every((x) => x === 0)) return true; // ::
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true; // ::1
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 discard
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // 2001:db8::/32 documentation

  // ::ffff:0:0/96 IPv4-mapped and ::/96 IPv4-compatible
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0xffff || h[5] === 0)) {
    return isPrivateOrReservedIpv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]);
  }
  // 64:ff9b::/96 or 64:ff9b:1::/48 NAT64
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] <= 1 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isPrivateOrReservedIpv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]);
  }
  // 2002::/16 6to4
  if (h[0] === 0x2002) {
    return isPrivateOrReservedIpv4([h[1] >> 8, h[1] & 0xff, h[2] >> 8, h[2] & 0xff]);
  }
  return false;
}

function validatePublicFetchUrl(rawUrl) {
  const urlRes = normalizeLinkUrl(rawUrl);
  if (!urlRes.ok) {
    return { ok: false, error: urlRes.error };
  }

  const parsed = new URL(urlRes.url);
  if (parsed.username || parsed.password) {
    return { ok: false, error: "URL credentials are not allowed" };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) {
    return { ok: false, error: "URL must include a hostname" };
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local") ||
    host === "internal" ||
    host.endsWith(".internal") ||
    host === "arpa" ||
    host.endsWith(".arpa")
  ) {
    return { ok: false, error: "Private or local hostnames are not allowed" };
  }

  if (host.startsWith("[") || host.includes(":")) {
    const hextets = parseIpv6Hextets(host);
    if (!hextets || isPrivateOrReservedIpv6(hextets)) {
      return { ok: false, error: "Private or reserved IPv6 addresses are not allowed" };
    }
    return { ok: true, url: urlRes.url, domain: urlRes.domain };
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    if (isPrivateOrReservedIpv4(ipv4)) {
      return { ok: false, error: "Private or reserved IPv4 addresses are not allowed" };
    }
    return { ok: true, url: urlRes.url, domain: urlRes.domain };
  }

  if (!host.includes(".") || /^\d+$/.test(host)) {
    return { ok: false, error: "URL must use a public hostname" };
  }

  return { ok: true, url: urlRes.url, domain: urlRes.domain };
}

function decodeHtmlEntities(str) {
  return String(str || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const isHex = entity[1] === "x" || entity[1] === "X";
      const cp = parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    const named = HTML_NAMED_ENTITIES[entity.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

function parseTagAttributes(attrText) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(attrText)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    if (!(key in attrs)) attrs[key] = val;
  }
  return attrs;
}

function extractHtmlMetadata(html) {
  const stripped = String(html || "").replace(/<!--[\s\S]*?-->/g, "");
  let ogTitle = "";
  let author = "";

  const metaRe = /<meta\b((?:"[^"]*"|'[^']*'|[^>"'])*)\/?>/gi;
  let metaMatch;
  while ((metaMatch = metaRe.exec(stripped)) !== null) {
    const attrs = parseTagAttributes(metaMatch[1]);
    const prop = (attrs.property || "").trim().toLowerCase();
    const name = (attrs.name || "").trim().toLowerCase();
    const content = attrs.content || "";

    if (!ogTitle && (prop === "og:title" || name === "og:title") && content) {
      ogTitle = truncateLinkField(decodeHtmlEntities(content), LINK_LIMITS.title);
    }
    if (!author && name === "author" && content) {
      author = truncateLinkField(decodeHtmlEntities(content), LINK_LIMITS.author);
    }
    if (ogTitle && author) break;
  }

  let fallbackTitle = "";
  if (!ogTitle) {
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(stripped);
    if (titleMatch) {
      fallbackTitle = truncateLinkField(decodeHtmlEntities(titleMatch[1]), LINK_LIMITS.title);
    }
  }

  return {
    title: ogTitle || fallbackTitle || "",
    author,
  };
}

async function readResponsePrefix(response, maxBytes = METADATA_MAX_BYTES) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function fetchUrlMetadata(
  rawUrl,
  { fetchImpl = fetch, timeoutMs = METADATA_FETCH_TIMEOUT_MS, maxBytes = METADATA_MAX_BYTES } = {}
) {
  const initialCheck = validatePublicFetchUrl(rawUrl);
  if (!initialCheck.ok) {
    return {
      ok: false,
      unsafe: true,
      url: "",
      title: "",
      author: "",
      domain: "",
      error: initialCheck.error,
    };
  }

  const signal = AbortSignal.timeout(timeoutMs);
  let currentUrl = initialCheck.url;
  let currentDomain = initialCheck.domain;

  try {
    for (let hop = 0; hop <= METADATA_MAX_REDIRECTS; hop += 1) {
      const response = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "user-agent": "seanhunter.dev-link-preview/1.0 (+https://seanhunter.dev)",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        const location = response.headers.get("location");
        if (!location) {
          return {
            ok: false,
            url: currentUrl,
            title: currentDomain,
            author: "",
            domain: currentDomain,
            error: "Redirect response missing Location header",
          };
        }
        let nextHref;
        try {
          nextHref = new URL(location, currentUrl).href;
        } catch {
          return {
            ok: false,
            unsafe: true,
            unsafeRedirect: true,
            url: currentUrl,
            title: currentDomain,
            author: "",
            domain: currentDomain,
            error: "Invalid redirect URL",
          };
        }
        const redirectCheck = validatePublicFetchUrl(nextHref);
        if (!redirectCheck.ok) {
          return {
            ok: false,
            unsafe: true,
            unsafeRedirect: true,
            url: currentUrl,
            title: currentDomain,
            author: "",
            domain: currentDomain,
            error: redirectCheck.error,
          };
        }
        currentUrl = redirectCheck.url;
        currentDomain = redirectCheck.domain;
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return {
          ok: false,
          url: currentUrl,
          title: currentDomain,
          author: "",
          domain: currentDomain,
          error: `Upstream returned HTTP ${response.status}`,
        };
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
        await response.body?.cancel().catch(() => {});
        return {
          ok: false,
          url: currentUrl,
          title: currentDomain,
          author: "",
          domain: currentDomain,
          error: "Response is not HTML",
        };
      }

      const html = await readResponsePrefix(response, maxBytes);
      const { title, author } = extractHtmlMetadata(html);
      return {
        ok: true,
        url: currentUrl,
        title: title || currentDomain,
        author,
        domain: currentDomain,
      };
    }

    return {
      ok: false,
      url: currentUrl,
      title: currentDomain,
      author: "",
      domain: currentDomain,
      error: "Too many redirects",
    };
  } catch (err) {
    return {
      ok: false,
      url: currentUrl,
      title: currentDomain,
      author: "",
      domain: currentDomain,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function resolveLinksSite(url, sites) {
  const override = normalizeHost(url.searchParams.get("site") || "");
  if (override) {
    return sites.includes(override) ? { ok: true, site: override } : { ok: false, error: "Unknown site" };
  }
  const reqHost = normalizeHost(url.hostname);
  if (sites.includes(reqHost)) {
    return { ok: true, site: reqHost };
  }
  return { ok: true, site: sites[0] };
}

async function handleLinksApi(request, url, env, sites) {
  if (!env.LINKS_TOKEN) {
    return linksJson({ error: "LINKS_TOKEN secret not configured", code: "LINKS_TOKEN_MISSING" }, 503);
  }

  const authorized = await verifyBearerToken(request, env.LINKS_TOKEN);
  if (!authorized) {
    return linksJson({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  }

  if (!env.SITE_LINKS) {
    return linksJson({ error: "SITE_LINKS binding not configured", code: "SITE_LINKS_MISSING" }, 503);
  }

  const siteRes = resolveLinksSite(url, sites);
  if (!siteRes.ok) {
    return linksJson({ error: siteRes.error, code: "UNKNOWN_SITE", allowed_sites: sites }, 400);
  }
  const stub = env.SITE_LINKS.getByName(siteRes.site);

  // Collection routes: GET /_links, POST /_links
  if (url.pathname === "/_links") {
    if (request.method === "GET") {
      const filter = {};
      const rawCategory = url.searchParams.get("category");
      if (rawCategory !== null && rawCategory !== "") {
        const cat = rawCategory.trim().toLowerCase();
        if (!ALLOWED_LINK_CATEGORIES.has(cat)) {
          return linksJson(
            { error: "category must be one of: systems, design, essays, tools", code: "INVALID_CATEGORY" },
            400
          );
        }
        filter.category = cat;
      }

      const rawFeatured = url.searchParams.get("featured");
      if (rawFeatured !== null && rawFeatured !== "") {
        const featuredRes = parseFeaturedFlag(rawFeatured);
        if (!featuredRes.ok) {
          return linksJson({ error: featuredRes.error, code: "INVALID_FEATURED" }, 400);
        }
        filter.featured = featuredRes.value;
      }

      const rawLimit = url.searchParams.get("limit");
      if (rawLimit !== null && rawLimit !== "") {
        const limit = Number(rawLimit);
        if (!Number.isInteger(limit) || limit <= 0) {
          return linksJson({ error: "limit must be a positive integer", code: "INVALID_LIMIT" }, 400);
        }
        filter.limit = limit;
      }

      const links = await stub.listLinks(filter);
      return linksJson({ links }, 200);
    }

    if (request.method === "POST") {
      const bodyRes = await readJsonObject(request);
      if (!bodyRes.ok) {
        return linksJson({ error: bodyRes.error, code: bodyRes.code }, bodyRes.status);
      }

      const input = { ...bodyRes.data };
      const urlRes = normalizeLinkUrl(input.url);
      if (!urlRes.ok) {
        return linksJson({ error: urlRes.error, code: "INVALID_URL" }, 400);
      }

      const titleOmitted = input.title === undefined || input.title === null;
      if (titleOmitted) {
        const category = typeof input.category === "string" ? input.category.trim().toLowerCase() : "";
        if (!ALLOWED_LINK_CATEGORIES.has(category)) {
          return linksJson(
            { error: "category must be one of: systems, design, essays, tools", code: "INVALID_CATEGORY" },
            400
          );
        }
        const noteRes = cleanLinkField(input.note, "note", LINK_LIMITS.note, { required: true });
        if (!noteRes.ok) {
          return linksJson({ error: noteRes.error, code: "INVALID_NOTE" }, 400);
        }

        const meta = await fetchUrlMetadata(urlRes.url);
        input.title = truncateLinkField(meta.title, LINK_LIMITS.title) || urlRes.domain;

        const hasAuthor = typeof input.author === "string" && input.author.trim().length > 0;
        if (!hasAuthor && meta.author) {
          input.author = truncateLinkField(meta.author, LINK_LIMITS.author);
        }
        const hasDomain = typeof input.domain === "string" && input.domain.trim().length > 0;
        if (!hasDomain && meta.domain) {
          input.domain = truncateLinkField(meta.domain, LINK_LIMITS.domain);
        }
      }

      const result = await stub.createLink(input);
      if (!result.ok) {
        return linksJson({ error: result.error, code: result.code }, result.status);
      }
      return linksJson({ link: result.link }, 201);
    }

    return linksJson({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }, 405, { allow: "GET, POST" });
  }

  const subpath = url.pathname.slice("/_links/".length);
  if (!subpath || subpath.includes("/")) {
    return linksJson({ error: "Not found", code: "NOT_FOUND" }, 404);
  }

  // POST /_links/reorder
  if (subpath === "reorder") {
    if (request.method !== "POST") {
      return linksJson({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }, 405, { allow: "POST" });
    }
    const bodyRes = await readJsonObject(request);
    if (!bodyRes.ok) {
      return linksJson({ error: bodyRes.error, code: bodyRes.code }, bodyRes.status);
    }
    const result = await stub.reorderLinks(bodyRes.data.ids);
    if (!result.ok) {
      return linksJson({ error: result.error, code: result.code }, result.status);
    }
    return linksJson({ links: result.links }, 200);
  }

  // POST /_links/preview
  if (subpath === "preview") {
    if (request.method !== "POST") {
      return linksJson({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }, 405, { allow: "POST" });
    }
    const bodyRes = await readJsonObject(request);
    if (!bodyRes.ok) {
      return linksJson({ error: bodyRes.error, code: bodyRes.code }, bodyRes.status);
    }
    const urlCheck = validatePublicFetchUrl(bodyRes.data.url);
    if (!urlCheck.ok) {
      return linksJson({ error: urlCheck.error, code: "INVALID_URL" }, 400);
    }
    const meta = await fetchUrlMetadata(urlCheck.url);
    if (meta.unsafeRedirect) {
      return linksJson({ error: meta.error || "Redirect target is not allowed", code: "UNSAFE_URL" }, 400);
    }
    return linksJson(
      {
        url: meta.url || urlCheck.url,
        title: meta.title || urlCheck.domain,
        author: meta.author || "",
        domain: meta.domain || urlCheck.domain,
      },
      200
    );
  }

  // Item routes: GET/PUT/PATCH/DELETE /_links/:id
  if (!["GET", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    return linksJson(
      { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" },
      405,
      { allow: "GET, PUT, PATCH, DELETE" }
    );
  }

  const id = parseLinkId(subpath);
  if (!id) {
    return linksJson({ error: "Link id must be a positive integer", code: "INVALID_ID" }, 400);
  }

  if (request.method === "GET") {
    const link = await stub.getLink(id);
    if (!link) {
      return linksJson({ error: "Link not found", code: "NOT_FOUND" }, 404);
    }
    return linksJson({ link }, 200);
  }

  if (request.method === "DELETE") {
    const result = await stub.deleteLink(id);
    if (!result.ok) {
      return linksJson({ error: result.error, code: result.code }, result.status);
    }
    return linksJson({ deleted: true, id: result.id }, 200);
  }

  const bodyRes = await readJsonObject(request);
  if (!bodyRes.ok) {
    return linksJson({ error: bodyRes.error, code: bodyRes.code }, bodyRes.status);
  }

  let patchPayload = bodyRes.data;
  if (request.method === "PUT") {
    const body = bodyRes.data;
    patchPayload = {
      url: body.url,
      title: body.title,
      author: Object.prototype.hasOwnProperty.call(body, "author") ? body.author : "",
      domain: Object.prototype.hasOwnProperty.call(body, "domain") ? body.domain : "",
      category: body.category,
      note: body.note,
      featured: Object.prototype.hasOwnProperty.call(body, "featured") ? body.featured : false,
    };
    if (Object.prototype.hasOwnProperty.call(body, "position")) {
      patchPayload.position = body.position;
    }
  }

  const result = await stub.updateLink(id, patchPayload);
  if (!result.ok) {
    return linksJson({ error: result.error, code: result.code }, result.status);
  }
  return linksJson({ link: result.link }, 200);
}

/* ==========================================================================
   Edge Link Injection (HTMLRewriter for / and /links/)
   ========================================================================== */

const LINK_PAGE_MODES = {
  "/": "featured",
  "/index.html": "featured",
  "/links": "all",
  "/links/": "all",
  "/links/index.html": "all",
};
const DEFAULT_LINKS_SITE = "seanhunter.dev";
const REWRITTEN_HTML_CACHE_CONTROL = "public, max-age=0, must-revalidate";

class LinksListElementRewriter {
  constructor(innerHtml) {
    this.innerHtml = innerHtml;
  }

  element(element) {
    element.setInnerContent(this.innerHtml, { html: true });
  }
}

function safeLinkHref(rawUrl) {
  const value = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!value || /^\s*(?:javascript|data|vbscript):/i.test(value)) {
    return "#";
  }
  return escapeHtml(value);
}

function renderLinkListItem(link, { filterable }) {
  const href = safeLinkHref(link?.url);
  const title = escapeHtml(link?.title || "");
  const author = typeof link?.author === "string" ? link.author.trim() : "";
  const domain = escapeHtml(link?.domain || "");
  const note = escapeHtml(link?.note || "");

  const titleHtml = author
    ? `<span class="link-title">${title} <span class="link-by">— ${escapeHtml(author)}</span></span>`
    : `<span class="link-title">${title}</span>`;

  let liOpen = '<li class="glide-item">';
  if (filterable) {
    const category = ALLOWED_LINK_CATEGORIES.has(link?.category) ? link.category : "systems";
    liOpen = `<li class="glide-item filter-item" data-cat="${escapeHtml(category)}">`;
  }

  return [
    `          ${liOpen}`,
    `            <a class="link-row" href="${href}" target="_blank" rel="noopener">`,
    `              ${titleHtml}`,
    `              <span class="link-domain">${domain} ↗</span>`,
    `              <span class="link-note">${note}</span>`,
    `            </a>`,
    `          </li>`,
  ].join("\n");
}

function renderLinksListInnerHtml(links, mode) {
  const filterable = mode === "all";
  if (!links.length) return "\n        ";
  const items = links.map((link) => renderLinkListItem(link, { filterable })).join("\n\n");
  return `\n${items}\n        `;
}

function stripConditionalHeaders(request) {
  if (!request.headers.has("if-none-match") && !request.headers.has("if-modified-since")) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete("if-none-match");
  headers.delete("if-modified-since");
  return new Request(request, { headers });
}

function rewrittenHtmlHeaders(sourceHeaders) {
  const headers = new Headers(sourceHeaders);
  headers.set("cache-control", REWRITTEN_HTML_CACHE_CONTROL);
  headers.delete("content-length");
  headers.delete("etag");
  headers.delete("last-modified");
  return headers;
}

async function handleLinkPageRequest(request, url, env, mode) {
  if (!env.ASSETS) {
    return new Response("Not Found", { status: 404 });
  }

  const assetResponse = await env.ASSETS.fetch(stripConditionalHeaders(request));
  if (assetResponse.status !== 200) {
    return assetResponse;
  }

  let links;
  try {
    if (!env.SITE_LINKS) {
      throw new Error("SITE_LINKS binding not configured");
    }
    const stub = env.SITE_LINKS.getByName(DEFAULT_LINKS_SITE);
    const rawLinks = mode === "featured"
      ? await stub.listLinks({ featured: true })
      : await stub.listLinks();
    if (!Array.isArray(rawLinks)) {
      throw new Error("SiteLinks.listLinks returned a non-array response");
    }
    links = mode === "featured" ? rawLinks.slice(0, 5) : rawLinks;
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "SiteLinks lookup failed; falling back to static asset",
        path: url.pathname,
        mode,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return assetResponse;
  }

  if (request.method === "HEAD") {
    if (assetResponse.body) {
      await assetResponse.body.cancel().catch(() => {});
    }
    return new Response(null, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers: rewrittenHtmlHeaders(assetResponse.headers),
    });
  }

  const selector = mode === "featured" ? 'ol[data-links="featured"]' : 'ol[data-links="all"]';
  const innerHtml = renderLinksListInnerHtml(links, mode);
  const rewritten = new HTMLRewriter()
    .on(selector, new LinksListElementRewriter(innerHtml))
    .transform(assetResponse);

  return new Response(rewritten.body, {
    status: rewritten.status,
    statusText: rewritten.statusText,
    headers: rewrittenHtmlHeaders(rewritten.headers),
  });
}

/* ==========================================================================
   Worker Entrypoint
   ========================================================================== */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const sites = configuredSites(env);

    try {
      // 1. First-party / allowlisted cross-origin beacon ingestion
      if (url.pathname === "/_e") {
        const resolved = resolveSiteFromRequest(request, url, sites);

        if (request.method === "OPTIONS") {
          if (!resolved) return new Response(null, { status: 403 });
          return new Response(null, { status: 204, headers: corsHeaders(resolved.origin) });
        }

        if (request.method !== "POST") {
          return new Response(null, { status: 405, headers: { allow: "POST, OPTIONS" } });
        }

        if (!resolved) {
          return new Response(null, { status: 403 });
        }

        const headers = corsHeaders(resolved.origin);

        const contentLength = Number(request.headers.get("content-length") || 0);
        if (contentLength > MAX_BEACON_BYTES) {
          return new Response(null, { status: 413, headers });
        }

        const raw = await request.text();
        if (!raw || raw.length > MAX_BEACON_BYTES) {
          return new Response(null, { status: 400, headers });
        }

        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          return new Response(null, { status: 400, headers });
        }

        if (!payload || typeof payload !== "object" || !ALLOWED_TYPES.has(payload.t)) {
          return new Response(null, { status: 400, headers });
        }

        const stub = env.SITE_ANALYTICS.getByName(resolved.site);
        const enriched = {
          ...payload,
          site: resolved.site,
          ip: request.headers.get("cf-connecting-ip") || "",
          ua: request.headers.get("user-agent") || "",
          country: request.cf?.country || "",
        };

        ctx.waitUntil(
          stub.recordEvent(enriched).catch((err) => {
            console.error(
              JSON.stringify({
                message: "recordEvent failed",
                site: resolved.site,
                error: err instanceof Error ? err.message : String(err),
              })
            );
          })
        );

        return new Response(null, { status: 204, headers });
      }

      // 2. Authenticated private stats & manual digest trigger
      if (url.pathname === "/_stats" || url.pathname === "/_stats/digest") {
        if (!env.STATS_TOKEN) {
          return Response.json(
            { error: "STATS_TOKEN secret not configured" },
            { status: 503, headers: { "cache-control": "no-store" } }
          );
        }

        const ok = await verifyBearerToken(request, env.STATS_TOKEN);
        if (!ok) {
          return Response.json(
            { error: "Unauthorized" },
            { status: 401, headers: { "cache-control": "no-store" } }
          );
        }

        const siteFilter = normalizeHost(url.searchParams.get("site") || "");
        if (siteFilter && !sites.includes(siteFilter)) {
          return Response.json(
            { error: "Unknown site", allowed_sites: sites },
            { status: 400, headers: { "cache-control": "no-store" } }
          );
        }
        const selectedSites = siteFilter ? [siteFilter] : sites;

        if (url.pathname === "/_stats" && request.method === "GET") {
          const days = url.searchParams.get("days") || "14";
          const [siteResults, alarmAt] = await Promise.all([
            Promise.all(
              selectedSites.map((site) => env.SITE_ANALYTICS.getByName(site).getSiteStats(site, days))
            ),
            env.SITE_ANALYTICS.getByName(COORDINATOR_DO_NAME).getAlarmInfo(),
          ]);

          if (url.searchParams.get("format") === "text") {
            const today = utcDayString();
            const digest = formatCombinedDigest(
              today,
              siteResults.map((r) => r.today)
            );
            return new Response(digest.text, {
              headers: {
                "content-type": "text/plain; charset=utf-8",
                "cache-control": "no-store",
              },
            });
          }

          return Response.json(
            {
              sites: Object.fromEntries(siteResults.map((r) => [r.site, { today: r.today, history: r.history }])),
              alarm_at: alarmAt,
            },
            { headers: { "cache-control": "no-store" } }
          );
        }

        if (url.pathname === "/_stats/digest" && request.method === "POST") {
          const day = url.searchParams.get("day") || "";
          const dryRun = url.searchParams.get("dry") === "1";
          const force = url.searchParams.get("force") === "1";
          const coordinator = env.SITE_ANALYTICS.getByName(COORDINATOR_DO_NAME);
          const result = await coordinator.runCombinedDigest(day, {
            sites: selectedSites,
            dryRun,
            force,
          });
          return Response.json(result, { headers: { "cache-control": "no-store" } });
        }

        return new Response(null, { status: 405 });
      }

      // 3. Authenticated private links CMS API
      if (url.pathname === "/_links" || url.pathname.startsWith("/_links/")) {
        return handleLinksApi(request, url, env, sites);
      }

      // 4. Edge-rendered curated links on / and /links/ with static fallback
      const linkPageMode = LINK_PAGE_MODES[url.pathname];
      if (linkPageMode && (request.method === "GET" || request.method === "HEAD")) {
        return handleLinkPageRequest(request, url, env, linkPageMode);
      }

      if (!url.pathname.startsWith("/_") && env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response("Not Found", { status: 404 });
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          path: url.pathname,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return Response.json({ error: "Internal server error" }, { status: 500, headers: { "cache-control": "no-store" } });
    }
  },
};
