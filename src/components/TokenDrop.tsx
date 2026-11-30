"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TdData, TdPost, TdRivals } from "@/lib/tokendrop";
import { at } from "@/lib/mount";
import "./tokendrop.css";

const HIT = 1000; // same line as tools/insights.py: reach that means Instagram pushed it to strangers
const TZ = "America/Los_Angeles";
const RANGES = [7, 30, 60] as const;
type Range = (typeof RANGES)[number];

// ───────────────────────── small helpers ─────────────────────────

const nf = new Intl.NumberFormat("en-US");
const dayKeyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ });
const dayLabelFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" });
const timeFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const num = (n: number | null | undefined) => (n == null ? "–" : nf.format(Math.round(n)));
const dayKey = (iso: string | number | Date) => dayKeyFmt.format(new Date(iso));
/** "2026-11-25" → "Nov 25" without a timezone round-trip. */
const dayLabel = (key: string) => dayLabelFmt.format(new Date(`${key}T12:00:00-08:00`));

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function ago(iso: string, now: number): string {
  const min = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} days ago`;
}

const isHit = (p: TdPost) => (p.n?.reach ?? 0) >= HIT;

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function useJson<T>(url: string): { data: T | null; error: string; loading: boolean; reload: (fresh?: boolean) => void } {
  const [state, setState] = useState<{ data: T | null; error: string; loading: boolean }>({ data: null, error: "", loading: true });
  const load = useCallback(
    (fresh: boolean) =>
      fetch(at(fresh ? `${url}?fresh=1` : url), { cache: "no-store" })
        .then(async (r) => {
          const body = await r.json().catch(() => null);
          if (!r.ok || !body) throw new Error(body?.error || `HTTP ${r.status}`);
          setState({ data: body as T, error: "", loading: false });
        })
        .catch((e: unknown) => setState((s) => ({ data: s.data, error: e instanceof Error ? e.message : "failed", loading: false }))),
    [url],
  );
  useEffect(() => {
    void load(false); // state starts as loading; results land in the promise callbacks
  }, [load]);
  const reload = useCallback(
    (fresh = false) => {
      setState((s) => ({ ...s, loading: true }));
      void load(fresh);
    },
    [load],
  );
  return { ...state, reload };
}

interface Tip {
  x: number;
  y: number;
  body: ReactNode;
}

function TipBox({ tip, width }: { tip: Tip | null; width: number }) {
  if (!tip) return null;
  const left = Math.min(Math.max(tip.x, 90), Math.max(90, width - 90));
  return (
    <div className="td-tip" style={{ left, top: tip.y }} role="status">
      {tip.body}
    </div>
  );
}

function Cover({ src, size = 44 }: { src?: string; size?: number }) {
  const [dead, setDead] = useState(false);
  if (!src || dead) return <div className="td-cover td-cover-empty" style={{ width: size, height: size * 1.25 }} aria-hidden="true" />;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- Instagram CDN covers: short-lived signed URLs, no optimiser
    <img className="td-cover" src={src} alt="" width={size} height={size * 1.25} loading="lazy" referrerPolicy="no-referrer" onError={() => setDead(true)} />
  );
}

// ───────────────────────── charts ─────────────────────────

/** Account reach per day, live from Instagram. One series, so the title names it and there is no legend. */
function DailyReach({ days, postsByDay }: { days: { date: string; reach: number }[]; postsByDay: Map<string, number> }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 190, L = 44, R = 8, T = 12, B = 24;
  const max = Math.max(1, ...days.map((d) => d.reach));
  const top = niceCeil(max);
  const iw = Math.max(0, w - L - R), ih = H - T - B;
  const step = days.length ? iw / days.length : 0;
  const bw = Math.max(2, Math.min(18, step - 2));
  const y = (v: number) => T + ih - (v / top) * ih;
  const h = hover != null ? days[hover] : null;
  return (
    <div ref={ref} className="td-chart" onMouseLeave={() => setHover(null)}>
      {w > 0 && days.length > 0 && (
        <svg width={w} height={H} role="img" aria-label={`Accounts reached per day, last ${days.length} days. Peak ${num(max)}.`}>
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line x1={L} x2={w - R} y1={y(top * f)} y2={y(top * f)} className="td-grid" />
              <text x={L - 8} y={y(top * f) + 4} textAnchor="end" className="td-axis">{num(top * f)}</text>
            </g>
          ))}
          {days.map((d, i) => {
            const x = L + i * step + (step - bw) / 2;
            const bh = Math.max(d.reach > 0 ? 2 : 0, (d.reach / top) * ih);
            return (
              <g key={d.date}>
                <rect x={x} y={T + ih - bh} width={bw} height={bh} rx={Math.min(4, bw / 2)} className={hover === i ? "td-bar td-bar-on" : "td-bar"} />
                <rect x={L + i * step} y={T} width={step} height={ih + B} fill="transparent" onMouseEnter={() => setHover(i)} onClick={() => setHover(i)} />
                {(i === 0 || i === days.length - 1 || (days.length > 14 && i % 7 === 0 && i < days.length - 3)) && (
                  <text x={L + i * step + step / 2} y={H - 6} textAnchor={i === 0 ? "start" : i === days.length - 1 ? "end" : "middle"} className="td-axis">{dayLabel(d.date)}</text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      <TipBox
        width={w}
        tip={h && hover != null ? { x: L + hover * step + step / 2, y: Math.max(0, y(h.reach) - 8), body: <><b>{dayLabel(h.date)}</b><span>{num(h.reach)} accounts reached</span><span>{postsByDay.get(h.date) ?? 0} posted that day</span></> } : null}
      />
    </div>
  );
}

function niceCeil(v: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(1, v))));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

/** Every post as a dot: when it went out against how far it reached. Filled = hit, ring = miss. */
function PostField({ posts, range, now }: { posts: TdPost[]; range: Range; now: number }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<string | null>(null);
  const H = 230, L = 44, R = 12, T = 14, B = 24;
  const rows = posts.filter((p) => p.n);
  const top = Math.max(2000, niceCeil(Math.max(...rows.map((p) => p.n!.reach), 0)));
  const iw = Math.max(0, w - L - R), ih = H - T - B;
  const t0 = now - range * 86400_000;
  // square-root scale: most posts sit under 300 and would pile on the baseline of a straight scale
  const y = (v: number) => T + ih - Math.sqrt(v / top) * ih;
  const x = (iso: string) => L + ((new Date(iso).getTime() - t0) / (now - t0)) * iw;
  const ticks = [0, 100, 500, HIT, top].filter((v, i, a) => a.indexOf(v) === i);
  const h = rows.find((p) => p.id === hover) || null;
  return (
    <div ref={ref} className="td-chart" onMouseLeave={() => setHover(null)}>
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label={`Reach of each post over the last ${range} days. ${rows.filter(isHit).length} of ${rows.length} reached ${num(HIT)} or more.`}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={L} x2={w - R} y1={y(v)} y2={y(v)} className={v === HIT ? "td-hitline" : "td-grid"} />
              <text x={L - 8} y={y(v) + 4} textAnchor="end" className="td-axis">{num(v)}</text>
            </g>
          ))}
          <text x={w - R} y={y(HIT) - 6} textAnchor="end" className="td-axis">hit line</text>
          <text x={L} y={H - 6} className="td-axis">{dayLabel(dayKey(t0))}</text>
          <text x={w - R} y={H - 6} textAnchor="end" className="td-axis">today</text>
          {rows.map((p) => (
            <a key={p.id} href={p.permalink} target="_blank" rel="noreferrer" aria-label={`${p.firstLine} — reach ${num(p.n!.reach)}`}>
              <circle cx={x(p.at)} cy={y(p.n!.reach)} r={12} fill="transparent" onMouseEnter={() => setHover(p.id)} onFocus={() => setHover(p.id)} />
              <circle cx={x(p.at)} cy={y(p.n!.reach)} r={hover === p.id ? 6.5 : 5} className={isHit(p) ? "td-dot td-dot-hit" : "td-dot"} pointerEvents="none" />
            </a>
          ))}
        </svg>
      )}
      <div className="td-legend">
        <span><i className="td-key td-key-hit" /> Hit ({num(HIT)}+ reach)</span>
        <span><i className="td-key" /> Under the line</span>
      </div>
      <TipBox
        width={w}
        tip={h ? { x: x(h.at), y: Math.max(0, y(h.n!.reach) - 12), body: <><b>{h.firstLine.slice(0, 70) || "(no caption)"}</b><span>{timeFmt.format(new Date(h.at))}</span><span>{num(h.n!.reach)} reach · {num(h.n!.shares)} shares{h.n!.watch_s != null ? ` · ${h.n!.watch_s}s watch` : ""}</span></> } : null}
      />
    </div>
  );
}

/** Posts per week, split into hits and the rest. */
function WeeklyHits({ posts }: { posts: TdPost[] }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const weeks = useMemo(() => {
    const m = new Map<string, { start: string; posts: number; hits: number }>();
    for (const p of posts) {
      if (!p.n) continue;
      const key = dayKey(p.at);
      const d = new Date(`${key}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // back to Monday
      const start = d.toISOString().slice(0, 10);
      const row = m.get(start) || { start, posts: 0, hits: 0 };
      row.posts++;
      if (isHit(p)) row.hits++;
      m.set(start, row);
    }
    return [...m.values()].sort((a, b) => a.start.localeCompare(b.start));
  }, [posts]);
  const H = 190, T = 26, B = 24, L = 8, R = 8;
  const max = Math.max(1, ...weeks.map((k) => k.posts));
  const iw = Math.max(0, w - L - R), ih = H - T - B;
  const step = weeks.length ? iw / weeks.length : 0;
  const bw = Math.max(8, Math.min(40, step - 10));
  return (
    <div ref={ref} className="td-chart">
      {w > 0 && weeks.length > 0 && (
        <svg width={w} height={H} role="img" aria-label={`Posts and hits per week: ${weeks.map((k) => `week of ${dayLabel(k.start)} ${k.hits} of ${k.posts}`).join(", ")}.`}>
          <line x1={L} x2={w - R} y1={T + ih} y2={T + ih} className="td-grid" />
          {weeks.map((k, i) => {
            const x = L + i * step + (step - bw) / 2;
            const total = (k.posts / max) * ih;
            const hit = (k.hits / max) * ih;
            const gap = k.hits && k.hits < k.posts ? 2 : 0;
            return (
              <g key={k.start}>
                {k.posts > k.hits && <rect x={x} y={T + ih - total} width={bw} height={Math.max(0, total - hit - gap)} rx={4} className="td-bar-soft" />}
                {k.hits > 0 && <rect x={x} y={T + ih - hit} width={bw} height={hit} rx={4} className="td-bar" />}
                <text x={x + bw / 2} y={T + ih - total - 7} textAnchor="middle" className="td-value">{k.hits}/{k.posts}</text>
                <text x={x + bw / 2} y={H - 6} textAnchor="middle" className="td-axis">{dayLabel(k.start)}</text>
              </g>
            );
          })}
        </svg>
      )}
      <div className="td-legend">
        <span><i className="td-key td-key-hit" /> Hits</span>
        <span><i className="td-key td-key-soft" /> Other posts</span>
        <span className="td-muted">label = hits / posts, week starting</span>
      </div>
    </div>
  );
}

function FollowerLine({ log }: { log: { date: string; followers: number }[] }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 190, L = 44, R = 12, T = 14, B = 24;
  const lo = Math.min(...log.map((d) => d.followers)), hi = Math.max(...log.map((d) => d.followers));
  const pad = Math.max(1, Math.round((hi - lo) * 0.15));
  const y0 = Math.max(0, lo - pad), y1 = hi + pad;
  const iw = Math.max(0, w - L - R), ih = H - T - B;
  const x = (i: number) => L + (log.length > 1 ? (i / (log.length - 1)) * iw : iw / 2);
  const y = (v: number) => T + ih - ((v - y0) / (y1 - y0)) * ih;
  const h = hover != null ? log[hover] : null;
  return (
    <div
      ref={ref}
      className="td-chart"
      onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => {
        const box = e.currentTarget.getBoundingClientRect();
        const f = iw > 0 ? (e.clientX - box.left - L) / iw : 0;
        setHover(Math.min(log.length - 1, Math.max(0, Math.round(f * (log.length - 1)))));
      }}
    >
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label={`Followers per day, ${log[0].followers} on ${dayLabel(log[0].date)} to ${log[log.length - 1].followers} on ${dayLabel(log[log.length - 1].date)}.`}>
          {[y0, (y0 + y1) / 2, y1].map((v) => (
            <g key={v}>
              <line x1={L} x2={w - R} y1={y(v)} y2={y(v)} className="td-grid" />
              <text x={L - 8} y={y(v) + 4} textAnchor="end" className="td-axis">{num(v)}</text>
            </g>
          ))}
          <polyline points={log.map((d, i) => `${x(i)},${y(d.followers)}`).join(" ")} className="td-line" />
          {h && hover != null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={T + ih} className="td-cross" />}
          {log.map((d, i) => (i === log.length - 1 || i === hover) && <circle key={d.date} cx={x(i)} cy={y(d.followers)} r={4.5} className="td-dot td-dot-hit" />)}
          <text x={L} y={H - 6} className="td-axis">{dayLabel(log[0].date)}</text>
          <text x={w - R} y={H - 6} textAnchor="end" className="td-axis">{dayLabel(log[log.length - 1].date)}</text>
        </svg>
      )}
      <TipBox width={w} tip={h && hover != null ? { x: x(hover), y: Math.max(0, y(h.followers) - 12), body: <><b>{dayLabel(h.date)}</b><span>{num(h.followers)} followers</span></> } : null} />
    </div>
  );
}

// ───────────────────────── INSIGHTS.md → sections ─────────────────────────

interface NoteSection {
  title: string;
  items: string[];
}

function parseNotes(md: string): { updated: string; sections: NoteSection[] } {
  const sections: NoteSection[] = [];
  let updated = "";
  let cur: NoteSection | null = null;
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    const head = /^##\s+(.*)$/.exec(line);
    if (head) {
      cur = { title: head[1].trim(), items: [] };
      sections.push(cur);
      continue;
    }
    if (!cur) {
      const up = /^\*\*Last update:\*\*\s*(.*)$/.exec(line);
      if (up) updated = up[1];
      else if (updated && line.trim() && !line.startsWith("#") && !/^Posts before/.test(line)) updated += " " + line.trim();
      continue;
    }
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    if (item && !/^\s{2,}/.test(raw)) cur.items.push(item[1]);
    else if (line.trim() && cur.items.length) cur.items[cur.items.length - 1] += " " + line.trim();
    else if (line.trim()) cur.items.push(line.trim());
  }
  return { updated, sections: sections.filter((s) => s.items.length) };
}

/** `**bold**` and `code` only; everything else is plain text (never HTML from the file). */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("**") ? <strong key={i}>{p.slice(2, -2)}</strong> : p.startsWith("`") ? <code key={i} className="td-code">{p.slice(1, -1)}</code> : <span key={i}>{p}</span>,
      )}
    </>
  );
}

const NOTE_TONE: Record<string, string> = {
  Working: "var(--color-green)",
  "Not working": "var(--color-danger)",
  "Try next": "var(--color-accent)",
  "Not enough data yet": "var(--color-muted)",
  "For the owner": "var(--color-amber)",
};

// ───────────────────────── the section ─────────────────────────

const FEATURES = ["layout", "category", "footage", "sound", "title style", "frame 1", "watched source", "length", "time of day (Pacific)", "weekday", "format"];
type Sort = "new" | "reach" | "shares" | "watch";

export function TokenDrop() {
  const main = useJson<TdData>("/api/tokendrop");
  const rivals = useJson<TdRivals>("/api/tokendrop/rivals");
  const [range, setRange] = useState<Range>(30);
  const [feature, setFeature] = useState("layout");
  const [footageOnly, setFootageOnly] = useState(false);
  const [sort, setSort] = useState<Sort>("new");
  const [hitsOnly, setHitsOnly] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const d = main.data;
  const posts = useMemo(() => d?.posts ?? [], [d]);
  const inRange = useMemo(() => posts.filter((p) => new Date(p.at).getTime() >= now - range * 86400_000), [posts, range, now]);
  const prior = useMemo(
    () => (range * 2 <= 60 ? posts.filter((p) => { const t = new Date(p.at).getTime(); return t < now - range * 86400_000 && t >= now - 2 * range * 86400_000; }) : null),
    [posts, range, now],
  );
  const notes = useMemo(() => parseNotes(d?.insightsMd ?? ""), [d]);
  const postsByDay = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of posts) m.set(dayKey(p.at), (m.get(dayKey(p.at)) ?? 0) + 1);
    return m;
  }, [posts]);

  if (!d) {
    return (
      <div className="card" style={{ padding: 24 }}>
        {main.error ? (
          <>
            <p style={{ margin: "0 0 12px", color: "var(--color-danger)" }}>Couldn’t load The Token Drop: {main.error}</p>
            <button type="button" className="btn" onClick={() => main.reload(true)}>Try again</button>
          </>
        ) : (
          <p style={{ margin: 0, color: "var(--color-muted)" }}>Loading The Token Drop…</p>
        )}
      </div>
    );
  }

  const stats = (rows: TdPost[]) => {
    const judged = rows.filter((p) => p.n);
    const reels = judged.filter((p) => p.n!.watch_s != null);
    return {
      posts: rows.length,
      judged: judged.length,
      hits: judged.filter(isHit).length,
      reach: median(judged.map((p) => p.n!.reach)),
      shares: judged.reduce((s, p) => s + p.n!.shares, 0),
      views: judged.reduce((s, p) => s + p.n!.views, 0),
      watch: median(reels.map((p) => p.n!.watch_s!)),
    };
  };
  const cur = stats(inRange);
  const wasAll = prior ? stats(prior) : null;
  const was = wasAll && wasAll.judged > 0 ? wasAll : null; // an empty earlier period is "nothing to compare", not zero
  const today = dayKey(now);
  const postedToday = postsByDay.get(today) ?? 0;
  const lastRun = d.runs[0];
  const log = d.followerLog;
  const followerDelta = log.length >= 2 && d.account ? d.account.followers - log[0].followers : null;

  const tiles: { label: string; value: string; sub: string }[] = [
    { label: "Followers", value: num(d.account?.followers), sub: followerDelta != null ? `${followerDelta >= 0 ? "▲ +" : "▼ "}${followerDelta} since ${dayLabel(log[0].date)}` : d.account ? "growth log starts with the next morning run" : "Instagram didn’t answer" },
    { label: `Posts · ${range} days`, value: num(cur.posts), sub: `${postedToday} of ${d.config?.maxPostsPerDay ?? "–"} today` },
    { label: "Hits", value: `${cur.hits} of ${cur.judged}`, sub: (cur.judged ? `${Math.round((cur.hits / cur.judged) * 100)}% hit rate · ` : "") + delta(cur.judged ? cur.hits / cur.judged : null, was ? was.hits / was.judged : null, range, (v) => `${Math.round(v * 100)}%`) },
    { label: "Median reach", value: num(cur.reach), sub: delta(cur.reach, was?.reach ?? null, range, num) },
    { label: "Shares", value: num(cur.shares), sub: delta(cur.shares, was ? was.shares : null, range, num) },
    { label: "Median watch", value: cur.watch != null ? `${cur.watch.toFixed(1)}s` : "–", sub: delta(cur.watch, was?.watch ?? null, range, (v) => `${v.toFixed(1)}s`) },
  ];

  // breakdown: one row per value of the chosen feature
  const pool = inRange.filter((p) => p.n && (!footageOnly || p.f.layout === "post-style footage"));
  const groups = new Map<string, TdPost[]>();
  for (const p of pool) {
    const key = p.f[feature];
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const breakdown = [...groups.entries()]
    .map(([value, rows]) => ({ value, n: rows.length, hits: rows.filter(isHit).length, reach: median(rows.map((p) => p.n!.reach)) ?? 0, shares: rows.reduce((s, p) => s + p.n!.shares, 0), watch: median(rows.filter((p) => p.n!.watch_s != null).map((p) => p.n!.watch_s!)) }))
    .sort((a, b) => b.reach - a.reach);
  const breakdownMax = Math.max(1, ...breakdown.map((b) => b.reach));
  const unlabelled = pool.length - [...groups.values()].reduce((s, g) => s + g.length, 0);

  const hits = inRange.filter(isHit).sort((a, b) => b.n!.reach - a.n!.reach);
  const listed = inRange
    .filter((p) => !hitsOnly || isHit(p))
    .sort((a, b) =>
      sort === "new" ? b.at.localeCompare(a.at) : sort === "reach" ? (b.n?.reach ?? -1) - (a.n?.reach ?? -1) : sort === "shares" ? (b.n?.shares ?? -1) - (a.n?.shares ?? -1) : (b.n?.watch_s ?? -1) - (a.n?.watch_s ?? -1),
    );
  const shown = showAll ? listed : listed.slice(0, 15);

  return (
    <div className="td">
      {/* ── identity band: the page's own ink + lime ── */}
      <section className="td-hero">
        <div className="td-hero-id">
          <div className="td-wordmark">THE TOKEN DROP</div>
          <div className="td-hero-meta">
            {d.account && <a href={`https://www.instagram.com/${d.account.username}/`} target="_blank" rel="noreferrer">@{d.account.username}</a>}
            {d.config && <span className="td-pill" data-mode={d.config.mode}>{d.config.mode === "auto" ? "Auto-posting" : d.config.mode === "approve" ? "Drafts only" : d.config.mode === "paused" ? "Paused" : d.config.mode}</span>}
            {lastRun && <span>Last run {ago(lastRun.at, now)} · {lastRun.message.replace(/^Run \S+:\s*/, "")}</span>}
          </div>
        </div>
        <div className="td-hero-side">
          <div className="td-range" role="group" aria-label="Date range">
            {RANGES.map((r) => (
              <button key={r} type="button" aria-pressed={range === r} onClick={() => { setRange(r); setShowAll(false); }}>{r} days</button>
            ))}
          </div>
          <button type="button" className="td-refresh" onClick={() => { main.reload(true); rivals.reload(true); }} disabled={main.loading}>
            {main.loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </section>

      {(d.errors.repo || d.errors.instagram || main.error) && (
        <div className="td-warn" role="alert">
          {d.errors.repo && <div>Routine repo not readable, so saved numbers, notes and runs are missing: {d.errors.repo}</div>}
          {d.errors.instagram && <div>Instagram not readable, so live numbers and covers are missing: {d.errors.instagram}</div>}
          {main.error && <div>Refresh failed ({main.error}); showing the last good copy.</div>}
        </div>
      )}

      <div className="td-tiles">
        {tiles.map((t) => (
          <div key={t.label} className="card td-tile">
            <div className="label">{t.label}</div>
            <div className="total">{t.value}</div>
            <div className="td-sub">{t.sub}</div>
          </div>
        ))}
      </div>

      <div className="td-grid2">
        <section className="card td-panel">
          <h2 className="card-title">Reach of every post</h2>
          <p className="td-note">Each dot is one post from the last {range} days. Click a dot to open it.</p>
          {inRange.some((p) => p.n) ? <PostField posts={inRange} range={range} now={now} /> : <Empty>No posts with numbers in this range.</Empty>}
        </section>
        <section className="card td-panel">
          <h2 className="card-title">Accounts reached per day</h2>
          <p className="td-note">Live from Instagram, last 30 days, whole account.</p>
          {d.dailyReach.length ? <DailyReach days={d.dailyReach} postsByDay={postsByDay} /> : <Empty>Instagram returned no daily reach.</Empty>}
        </section>
        <section className="card td-panel">
          <h2 className="card-title">Hits per week</h2>
          <p className="td-note">All {posts.filter((p) => p.n).length} posts on record, by the week they went out.</p>
          {posts.some((p) => p.n) ? <WeeklyHits posts={posts} /> : <Empty>No posts on record yet.</Empty>}
        </section>
        <section className="card td-panel">
          <h2 className="card-title">Followers</h2>
          <p className="td-note">One point a day from the morning run.</p>
          {log.length >= 2 ? (
            <FollowerLine log={log} />
          ) : (
            <Empty>
              {log.length === 1 ? `Log started ${dayLabel(log[0].date)} at ${num(log[0].followers)}. The line appears after the next morning run.` : "No follower log yet. The morning run starts it; the line appears after two days."}
              {d.account ? ` Right now: ${num(d.account.followers)}.` : ""}
            </Empty>
          )}
        </section>
      </div>

      {/* ── what's working ── */}
      <section className="card td-panel">
        <div className="td-panel-head">
          <h2 className="card-title" style={{ margin: 0 }}>What’s working</h2>
          {notes.updated && <span className="td-muted">Morning analysis · {notes.updated.split(",")[0]}</span>}
        </div>
        {notes.sections.length ? (
          <div className="td-notes">
            {notes.sections.map((s) => (
              <div key={s.title} className="td-notecol" style={{ ["--tone" as string]: NOTE_TONE[s.title] ?? "var(--color-muted)" }}>
                <h3>{s.title}</h3>
                <ul>
                  {s.items.map((it, i) => (
                    <li key={i}><Inline text={it} /></li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        ) : (
          <Empty>The routine’s notes (INSIGHTS.md) couldn’t be read.</Empty>
        )}
      </section>

      <section className="card td-panel">
        <div className="td-panel-head">
          <h2 className="card-title" style={{ margin: 0 }}>Break it down</h2>
          <div className="td-controls">
            <label className="td-check"><input type="checkbox" checked={footageOnly} onChange={(e) => setFootageOnly(e.target.checked)} /> Footage Reels only</label>
            <select className="input td-select" value={feature} onChange={(e) => setFeature(e.target.value)} aria-label="Group posts by">
              {FEATURES.map((f) => <option key={f} value={f}>By {f}</option>)}
            </select>
          </div>
        </div>
        {breakdown.length ? (
          <div className="td-table" role="table" aria-label={`Posts from the last ${range} days grouped by ${feature}`}>
            <div className="rows td-th" role="row" style={{ ["--cols" as string]: "minmax(0,1.3fr) 64px 84px minmax(0,1.6fr) 72px 72px", ["--cols-sm" as string]: "minmax(0,1fr) 56px 72px" }}>
              <span role="columnheader">{feature}</span><span role="columnheader" className="td-r">Posts</span><span role="columnheader" className="td-r">Hits</span><span role="columnheader" className="hide-sm">Median reach</span><span role="columnheader" className="td-r hide-sm">Watch</span><span role="columnheader" className="td-r hide-sm">Shares</span>
            </div>
            {breakdown.map((b) => (
              <div key={b.value} className="rows td-tr" role="row" style={{ ["--cols" as string]: "minmax(0,1.3fr) 64px 84px minmax(0,1.6fr) 72px 72px", ["--cols-sm" as string]: "minmax(0,1fr) 56px 72px" }}>
                <span role="cell" className="td-ell">{b.value}{b.n < 6 && <em className="td-small">small</em>}</span>
                <span role="cell" className="td-r">{b.n}</span>
                <span role="cell" className="td-r">{b.hits} of {b.n}</span>
                <span role="cell" className="td-meter hide-sm"><i style={{ width: `${Math.max(1, (b.reach / breakdownMax) * 100)}%` }} /><b>{num(b.reach)}</b></span>
                <span role="cell" className="td-r hide-sm">{b.watch != null ? `${b.watch.toFixed(1)}s` : "–"}</span>
                <span role="cell" className="td-r hide-sm">{b.shares}</span>
              </div>
            ))}
          </div>
        ) : (
          <Empty>No posts in this range carry a “{feature}” label.</Empty>
        )}
        {unlabelled > 0 && <p className="td-note" style={{ marginTop: 10 }}>{unlabelled} post{unlabelled === 1 ? "" : "s"} in this range {unlabelled === 1 ? "has" : "have"} no “{feature}” label and {unlabelled === 1 ? "is" : "are"} left out. Groups under 6 posts are marked small.</p>}
      </section>

      {/* ── successful posts ── */}
      <section className="card td-panel">
        <div className="td-panel-head">
          <h2 className="card-title" style={{ margin: 0 }}>Successful posts</h2>
          <span className="td-muted">{hits.length} hit{hits.length === 1 ? "" : "s"} in {range} days · {num(HIT)}+ reach</span>
        </div>
        {hits.length ? (
          <div className="td-hits">
            {hits.slice(0, 12).map((p) => (
              <a key={p.id} className="td-hit" href={p.permalink} target="_blank" rel="noreferrer">
                <Cover src={p.thumb} size={132} />
                <div className="td-hit-n">{num(p.n!.reach)} <span>reach</span></div>
                <div className="td-hit-t">{p.firstLine || "(no caption)"}</div>
                <div className="td-muted">{dayLabel(dayKey(p.at))} · {p.n!.shares} shares{p.n!.watch_s != null ? ` · ${p.n!.watch_s}s` : ""}</div>
              </a>
            ))}
          </div>
        ) : (
          <Empty>No post reached {num(HIT)} accounts in the last {range} days.</Empty>
        )}
      </section>

      <section className="card td-panel">
        <div className="td-panel-head">
          <h2 className="card-title" style={{ margin: 0 }}>All posts</h2>
          <div className="td-controls">
            <label className="td-check"><input type="checkbox" checked={hitsOnly} onChange={(e) => setHitsOnly(e.target.checked)} /> Hits only</label>
            <select className="input td-select" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort posts">
              <option value="new">Newest first</option>
              <option value="reach">Most reach</option>
              <option value="shares">Most shares</option>
              <option value="watch">Longest watch</option>
            </select>
          </div>
        </div>
        {shown.length ? (
          <div className="td-table" role="table" aria-label="Posts">
            <div className="rows td-th" role="row" style={{ ["--cols" as string]: POST_COLS, ["--cols-sm" as string]: POST_COLS_SM }}>
              <span role="columnheader" /><span role="columnheader">Post</span><span role="columnheader" className="td-r">Reach</span><span role="columnheader" className="td-r hide-sm">Views</span><span role="columnheader" className="td-r hide-sm">Likes</span><span role="columnheader" className="td-r hide-sm">Shares</span><span role="columnheader" className="td-r hide-sm">Saves</span><span role="columnheader" className="td-r hide-sm">Watch</span><span role="columnheader" className="hide-sm" />
            </div>
            {shown.map((p) => (
              <div key={p.id} className="rows td-tr" role="row" style={{ ["--cols" as string]: POST_COLS, ["--cols-sm" as string]: POST_COLS_SM }}>
                <span role="cell"><Cover src={p.thumb} size={36} /></span>
                <span role="cell" style={{ minWidth: 0 }}>
                  <a className="td-title td-ell" href={p.permalink} target="_blank" rel="noreferrer">{p.firstLine || "(no caption)"}</a>
                  <span className="td-muted td-ell">
                    {timeFmt.format(new Date(p.at))}
                    {[p.f.category, p.f.layout ?? p.f.format].filter(Boolean).map((c) => ` · ${c}`).join("")}
                    {p.live && " · live numbers, still growing"}
                  </span>
                </span>
                <span role="cell" className="td-r td-strong">{p.n ? num(p.n.reach) : "–"}{isHit(p) && <em className="td-hitmark" title={`Hit: ${num(HIT)}+ reach`}>HIT</em>}</span>
                <span role="cell" className="td-r hide-sm">{num(p.n?.views)}</span>
                <span role="cell" className="td-r hide-sm">{num(p.n?.likes)}</span>
                <span role="cell" className="td-r hide-sm">{num(p.n?.shares)}</span>
                <span role="cell" className="td-r hide-sm">{num(p.n?.saved)}</span>
                <span role="cell" className="td-r hide-sm">{p.n?.watch_s != null ? `${p.n.watch_s}s` : "–"}</span>
                <span role="cell" className="td-links hide-sm">
                  <a href={p.permalink} target="_blank" rel="noreferrer">IG</a>
                  {p.fbUrl && <a href={p.fbUrl} target="_blank" rel="noreferrer">FB</a>}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <Empty>No posts match.</Empty>
        )}
        {listed.length > shown.length && <button type="button" className="btn" style={{ marginTop: 12 }} onClick={() => setShowAll(true)}>Show all {listed.length}</button>}
      </section>

      {/* ── watched accounts ── */}
      <section className="card td-panel">
        <div className="td-panel-head">
          <h2 className="card-title" style={{ margin: 0 }}>Trending on the accounts we watch</h2>
          <span className="td-muted">Their top posts by likes, up to 7 days back (latest 40 each)</span>
        </div>
        {!rivals.data ? (
          <Empty>{rivals.error ? `Couldn’t load the watched accounts: ${rivals.error}` : "Loading the watched accounts…"}</Empty>
        ) : rivals.data.error ? (
          <Empty>Couldn’t load the watched accounts: {rivals.data.error}</Empty>
        ) : rivals.data.rivals.length === 0 ? (
          <Empty>No watched accounts in the routine’s config.</Empty>
        ) : (
          <div className="td-rivals">
            {rivals.data.rivals.map((r) => {
              const top = [...r.posts].sort((a, b) => (b.likes ?? -1) - (a.likes ?? -1)).slice(0, 5);
              return (
                <div key={r.username} className="td-rival">
                  <div className="td-rival-head">
                    <a href={`https://www.instagram.com/${r.username}/`} target="_blank" rel="noreferrer">@{r.username}</a>
                    <span className="td-muted">{r.followers != null ? `${num(r.followers)} followers · ` : ""}{r.posts.length} posts{r.posts.length ? ` since ${dayLabel(dayKey(r.posts.reduce((a, p) => (p.at < a ? p.at : a), r.posts[0].at)))}` : ""} · we posted {r.posts.filter((p) => p.posted).length}</span>
                  </div>
                  {r.error ? (
                    <Empty>Instagram refused this account: {r.error}</Empty>
                  ) : top.length === 0 ? (
                    <Empty>No posts in the last 7 days.</Empty>
                  ) : (
                    top.map((p) => (
                      <a key={p.id} className="td-rival-post" href={p.permalink} target="_blank" rel="noreferrer">
                        <Cover src={p.thumb} size={40} />
                        <span style={{ minWidth: 0 }}>
                          <span className="td-title td-clamp">{p.firstLine || "(no caption)"}</span>
                          <span className="td-muted">
                            {p.likes != null ? `${num(p.likes)} likes` : "likes hidden"}
                            {p.comments != null ? ` · ${num(p.comments)} comments` : ""}
                            {p.views != null ? ` · ${num(p.views)} views` : ""} · {p.kind} · {ago(p.at, now)}
                          </span>
                          {p.posted ? <em className="td-tag td-tag-on">We posted it</em> : p.seen ? <em className="td-tag">Seen, not posted</em> : <em className="td-tag td-tag-new">Not seen yet</em>}
                        </span>
                      </a>
                    ))
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* ── runs ── */}
      <section className="card td-panel">
        <div className="td-panel-head">
          <h2 className="card-title" style={{ margin: 0 }}>Recent runs</h2>
          <span className="td-muted">One line per run of the routine</span>
        </div>
        {d.runs.length ? (
          <ul className="td-runs">
            {d.runs.slice(0, 14).map((r) => {
              const text = r.message.replace(/^Run \S+:\s*/, "");
              return (
                <li key={r.sha} data-posted={/posted/i.test(text) ? "" : undefined}>
                  <span className="td-muted">{timeFmt.format(new Date(r.at))}</span>
                  <span>{text}</span>
                </li>
              );
            })}
          </ul>
        ) : (
          <Empty>No run history readable.</Empty>
        )}
        <p className="td-note" style={{ marginTop: 10 }}>Saved numbers refresh each morning; posts under a day old show live numbers. Loaded {timeFmt.format(new Date(d.fetchedAt))} Pacific.</p>
      </section>
    </div>
  );
}

const POST_COLS = "36px minmax(0,1fr) 92px 64px 56px 60px 56px 60px 56px";
const POST_COLS_SM = "36px minmax(0,1fr) 84px";

function Empty({ children }: { children: ReactNode }) {
  return <p className="td-empty">{children}</p>;
}

/** "▲ 166 → 123"-style comparison with the same-length period before; words, not colour, carry the direction. */
function delta(cur: number | null, was: number | null, range: number, fmt: (v: number) => string): string {
  if (cur == null) return "no posts with numbers";
  if (was == null) return range * 2 > 60 ? "full record, nothing earlier to compare" : "no earlier posts to compare";
  if (cur === was) return `same as the ${range} days before`;
  return `${cur > was ? "▲ up" : "▼ down"} from ${fmt(was)} the ${range} days before`;
}
