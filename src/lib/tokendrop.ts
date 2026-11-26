/**
 * The Token Drop (@thetokendrop) — data for the dashboard section. Read-only.
 *
 * Two real sources, joined here:
 *  - the routine's own GitHub repo (xdigitalhorizonx/thetokendrop): every post's numbers
 *    (state/insights.json, rewritten each morning), the post log (state/posted.jsonl),
 *    the daily "what's working" notes (INSIGHTS.md), the follower log and the run history
 *    (one commit per hourly run);
 *  - Instagram's Graph API: live follower count, daily account reach, covers, live numbers
 *    for posts too young for the morning file, and the watched accounts' recent posts.
 *
 * Either source can fail on its own; the other still renders and the failure is reported
 * in `errors` so the section shows an honest gap instead of a made-up number.
 *
 * Env: TOKENDROP_GITHUB_TOKEN (read-only contents on the repo), TOKENDROP_IG_TOKEN (the Page
 * token of The Token Drop), optional TOKENDROP_IG_USER_ID, TOKENDROP_REPO, GRAPH_VERSION.
 */

const REPO = process.env.TOKENDROP_REPO || "xdigitalhorizonx/thetokendrop";
const GRAPH = `https://graph.facebook.com/${process.env.GRAPH_VERSION || "v21.0"}`;
/** Reach that means Instagram showed the post to strangers in earnest (same line as tools/insights.py). */
export const HIT = 1000;
const TTL_MS = 5 * 60 * 1000;
const LIVE_CAP = 24; // posts whose numbers are fetched live per load

export interface TdNumbers {
  reach: number;
  views: number;
  likes: number;
  comments: number;
  saved: number;
  shares: number;
  watch_s?: number;
}

export interface TdPost {
  id: string;
  at: string;
  permalink: string;
  firstLine: string;
  thumb?: string;
  /** What the post was made of (format, layout, category, sound…), keyed like tools/insights.py. */
  f: Record<string, string>;
  n: TdNumbers | null;
  /** true = numbers fetched from Instagram just now; false = from the morning file. */
  live: boolean;
  fbUrl?: string;
}

export interface TdRun {
  at: string;
  message: string;
  sha: string;
}

export interface TdData {
  fetchedAt: string;
  account: { username: string; followers: number; follows: number; mediaCount: number } | null;
  config: { mode: string; maxPostsPerDay: number; sources: string[]; quietHours: number[]; timezone: string } | null;
  posts: TdPost[];
  /** Account reach per Pacific day, live from Instagram (last 30 days). */
  dailyReach: { date: string; reach: number }[];
  /** One row a day, written by the routine's morning run. */
  followerLog: { date: string; followers: number }[];
  insightsMd: string;
  runs: TdRun[];
  errors: { repo?: string; instagram?: string };
}

export interface TdRivalPost {
  id: string;
  at: string;
  permalink: string;
  firstLine: string;
  thumb?: string;
  kind: string;
  likes: number | null;
  comments: number | null;
  views: number | null;
  /** We posted our own take on this story. */
  posted: boolean;
  /** The routine has looked at it. */
  seen: boolean;
}

export interface TdRival {
  username: string;
  followers: number | null;
  posts: TdRivalPost[];
  error?: string;
}

export interface TdRivals {
  fetchedAt: string;
  days: number;
  rivals: TdRival[];
  error?: string;
}

// ───────────────────────── tiny TTL cache ─────────────────────────

const cache = new Map<string, { at: number; value: unknown }>();

async function cached<T>(key: string, fresh: boolean, make: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value as T;
  const value = await make();
  cache.set(key, { at: Date.now(), value });
  return value;
}

// ───────────────────────── GitHub (the routine's repo) ─────────────────────────

function githubToken(): string {
  // GH_TOKEN is only ever present on a developer machine; production sets the scoped token.
  return process.env.TOKENDROP_GITHUB_TOKEN || process.env.GH_TOKEN || "";
}

async function gh(path: string, accept: string): Promise<Response> {
  const token = githubToken();
  if (!token) throw new Error("TOKENDROP_GITHUB_TOKEN is not set on this deployment");
  const res = await fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" },
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  return res;
}

/** A file's text, or null when the repo has no such file (yet). */
async function repoFile(path: string): Promise<string | null> {
  const res = await gh(`contents/${path}`, "application/vnd.github.raw+json");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${res.status} reading ${path}`);
  return res.text();
}

function jsonl<T>(text: string | null): T[] {
  if (!text) return [];
  const rows: T[] = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try {
      rows.push(JSON.parse(s) as T);
    } catch {
      // a half-written line is skipped, never guessed at
    }
  }
  return rows;
}

interface PostedRow {
  at?: string;
  ig_media_id?: string;
  ig_user_id?: string;
  source_id?: string;
  kind?: string;
  format?: string;
  deleted?: boolean;
  meta?: Record<string, unknown>;
  facebook?: { url?: string };
}

interface InsightRow {
  id: string;
  at: string;
  permalink: string;
  first_line: string;
  f: Record<string, string>;
  n: Partial<TdNumbers>;
}

interface RepoBundle {
  config: TdData["config"];
  insights: InsightRow[];
  posted: PostedRow[];
  followerLog: TdData["followerLog"];
  insightsMd: string;
  runs: TdRun[];
  seen: string[];
}

async function loadRepo(): Promise<RepoBundle> {
  const [configRaw, insightsRaw, postedRaw, followersRaw, md, seenRaw, commitsRes] = await Promise.all([
    repoFile("config.json"),
    repoFile("state/insights.json"),
    repoFile("state/posted.jsonl"),
    repoFile("state/followers.jsonl"),
    repoFile("INSIGHTS.md"),
    repoFile("state/seen.json"),
    gh("commits?per_page=40", "application/vnd.github+json"),
  ]);

  let config: TdData["config"] = null;
  if (configRaw) {
    const c = JSON.parse(configRaw) as Record<string, unknown>;
    config = {
      mode: String(c.mode ?? ""),
      maxPostsPerDay: Number(c.maxPostsPerDay ?? 0),
      sources: Array.isArray(c.sources) ? c.sources.map(String) : [],
      quietHours: Array.isArray(c.quietHours) ? c.quietHours.map(Number) : [],
      timezone: String(c.timezone ?? "America/Los_Angeles"),
    };
  }

  const runs: TdRun[] = [];
  if (commitsRes.ok) {
    const commits = (await commitsRes.json()) as { sha: string; commit: { message: string; committer?: { date?: string }; author?: { date?: string } } }[];
    for (const c of commits) {
      // only the routine's own commits are runs ("Run <time>: …", "Insights <date>: …"); skill edits are not
      if (!/^(Run|Insights) /.test(c.commit.message)) continue;
      runs.push({
        sha: c.sha.slice(0, 7),
        message: c.commit.message.split("\n")[0],
        at: c.commit.committer?.date || c.commit.author?.date || "",
      });
    }
  }

  const followerLog = jsonl<{ date?: string; followers?: number }>(followersRaw)
    .filter((r): r is { date: string; followers: number } => typeof r.date === "string" && typeof r.followers === "number")
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    config,
    insights: insightsRaw ? (JSON.parse(insightsRaw) as InsightRow[]) : [],
    posted: jsonl<PostedRow>(postedRaw),
    followerLog,
    insightsMd: md || "",
    runs,
    seen: seenRaw ? (JSON.parse(seenRaw) as unknown[]).map(String) : [],
  };
}

// ───────────────────────── Instagram Graph API ─────────────────────────

function igToken(): string {
  return process.env.TOKENDROP_IG_TOKEN || "";
}

async function graph<T>(path: string, params: Record<string, string>): Promise<T> {
  const token = igToken();
  if (!token) throw new Error("TOKENDROP_IG_TOKEN is not set on this deployment");
  const url = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("access_token", token);
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(25_000) });
  const body = (await res.json()) as T & { error?: { message?: string } };
  if (body.error) throw new Error(`Instagram: ${body.error.message || res.status}`);
  return body;
}

interface IgMedia {
  id: string;
  timestamp: string;
  media_type: string;
  media_product_type?: string;
  caption?: string;
  permalink: string;
  thumbnail_url?: string;
  media_url?: string;
}

const METRICS_REEL = "reach,views,likes,comments,saved,shares,ig_reels_avg_watch_time";
const METRICS_FEED = "reach,views,likes,comments,saved,shares";

async function liveNumbers(m: IgMedia): Promise<TdNumbers | null> {
  try {
    const r = await graph<{ data: { name: string; values?: { value?: number }[] }[] }>(`${m.id}/insights`, {
      metric: m.media_product_type === "REELS" ? METRICS_REEL : METRICS_FEED,
    });
    const v: Record<string, number> = {};
    for (const d of r.data || []) v[d.name] = Number(d.values?.[0]?.value ?? 0);
    const n: TdNumbers = {
      reach: v.reach ?? 0,
      views: v.views ?? 0,
      likes: v.likes ?? 0,
      comments: v.comments ?? 0,
      saved: v.saved ?? 0,
      shares: v.shares ?? 0,
    };
    if ("ig_reels_avg_watch_time" in v) n.watch_s = Math.round(v.ig_reels_avg_watch_time / 100) / 10;
    return n;
  } catch {
    return null; // shown as "no numbers yet", never as zeros
  }
}

function cover(m: { media_type: string; thumbnail_url?: string; media_url?: string }): string | undefined {
  return m.thumbnail_url || (m.media_type !== "VIDEO" ? m.media_url : undefined);
}

function firstLine(caption: string | undefined): string {
  return (caption || "").split("\n")[0].slice(0, 160);
}

function isoZ(ts: string): string {
  return ts.replace(/\+0000$/, "Z");
}

/** Features for a post the morning file hasn't judged yet, from the routine's own post log. */
function liveFeatures(m: IgMedia, row: PostedRow | undefined): Record<string, string> {
  const meta = (row?.meta || {}) as Record<string, unknown>;
  const f: Record<string, string> = {
    format: row?.kind === "showcase" ? "showcase" : m.media_product_type === "REELS" ? "reel" : m.media_type.toLowerCase().replace("_album", ""),
  };
  const pick = (key: string, label: string) => {
    if (meta[key] != null && meta[key] !== "") f[label] = String(meta[key]);
  };
  pick("category", "category");
  pick("footage", "footage");
  pick("sound", "sound");
  pick("title_style", "title style");
  pick("frame1", "frame 1");
  pick("source", "watched source");
  return f;
}

interface IgBundle {
  account: NonNullable<TdData["account"]>;
  media: IgMedia[];
  dailyReach: TdData["dailyReach"];
}

async function loadInstagram(igUserId: string): Promise<IgBundle> {
  const now = Math.floor(Date.now() / 1000);
  const [me, media, reach] = await Promise.all([
    graph<{ username: string; followers_count: number; follows_count: number; media_count: number }>(igUserId, {
      fields: "username,followers_count,follows_count,media_count",
    }),
    graph<{ data: IgMedia[] }>(`${igUserId}/media`, {
      fields: "id,timestamp,media_type,media_product_type,caption,permalink,thumbnail_url,media_url",
      limit: "100",
    }),
    graph<{ data: { name: string; values: { value: number; end_time: string }[] }[] }>(`${igUserId}/insights`, {
      metric: "reach",
      period: "day",
      since: String(now - 29 * 86400),
      until: String(now),
    }).catch(() => ({ data: [] })),
  ]);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" });
  const dailyReach = (reach.data.find((d) => d.name === "reach")?.values || []).map((v) => ({
    // end_time is the Pacific midnight that closes the day, so the day itself is one second earlier
    date: day.format(new Date(new Date(v.end_time).getTime() - 1000)),
    reach: Number(v.value) || 0,
  }));
  return {
    account: { username: me.username, followers: me.followers_count, follows: me.follows_count, mediaCount: me.media_count },
    media: media.data || [],
    dailyReach,
  };
}

// ───────────────────────── joined view ─────────────────────────

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function build(): Promise<TdData> {
  const errors: TdData["errors"] = {};
  const repo = await loadRepo().catch((e) => {
    errors.repo = message(e);
    return null;
  });

  const igUserId = process.env.TOKENDROP_IG_USER_ID || repo?.posted.findLast((r) => r.ig_user_id)?.ig_user_id || "";
  const ig = igUserId
    ? await loadInstagram(igUserId).catch((e) => {
        errors.instagram = message(e);
        return null;
      })
    : null;
  if (!igUserId && !errors.instagram) errors.instagram = "Instagram account id unknown (set TOKENDROP_IG_USER_ID)";

  const postedById = new Map<string, PostedRow>();
  for (const r of repo?.posted || []) if (r.ig_media_id && !r.deleted) postedById.set(r.ig_media_id, r);
  const mediaById = new Map<string, IgMedia>((ig?.media || []).map((m) => [m.id, m]));

  const posts: TdPost[] = [];
  const judged = new Set<string>();
  for (const r of repo?.insights || []) {
    judged.add(r.id);
    const n = r.n && typeof r.n.reach === "number" ? ({ views: 0, likes: 0, comments: 0, saved: 0, shares: 0, ...r.n } as TdNumbers) : null;
    posts.push({
      id: r.id,
      at: isoZ(r.at),
      permalink: r.permalink,
      firstLine: r.first_line || "",
      thumb: mediaById.has(r.id) ? cover(mediaById.get(r.id)!) : undefined,
      f: r.f || {},
      n,
      live: false,
      fbUrl: postedById.get(r.id)?.facebook?.url,
    });
  }

  // Posts the morning file hasn't reached yet (under a day old, or posted since): numbers live.
  const young = (ig?.media || []).filter((m) => !judged.has(m.id)).slice(0, LIVE_CAP);
  const numbers = await Promise.all(young.map((m) => liveNumbers(m)));
  young.forEach((m, i) => {
    const row = postedById.get(m.id);
    posts.push({
      id: m.id,
      at: isoZ(m.timestamp),
      permalink: m.permalink,
      firstLine: firstLine(m.caption),
      thumb: cover(m),
      f: liveFeatures(m, row),
      n: numbers[i],
      live: true,
      fbUrl: row?.facebook?.url,
    });
  });
  posts.sort((a, b) => b.at.localeCompare(a.at));

  return {
    fetchedAt: new Date().toISOString(),
    account: ig?.account || null,
    config: repo?.config || null,
    posts,
    dailyReach: ig?.dailyReach || [],
    followerLog: repo?.followerLog || [],
    insightsMd: repo?.insightsMd || "",
    runs: repo?.runs || [],
    errors,
  };
}

export function loadTokenDrop(fresh = false): Promise<TdData> {
  return cached("main", fresh, build);
}

// ───────────────────────── watched accounts ─────────────────────────

interface BdMedia {
  id: string;
  caption?: string;
  like_count?: number;
  comments_count?: number;
  view_count?: number;
  timestamp: string;
  permalink: string;
  media_type: string;
  media_product_type?: string;
  thumbnail_url?: string;
  media_url?: string;
}

const RIVAL_DAYS = 7;

async function buildRivals(): Promise<TdRivals> {
  const fetchedAt = new Date().toISOString();
  let repo: RepoBundle;
  try {
    repo = await loadRepo();
  } catch (e) {
    return { fetchedAt, days: RIVAL_DAYS, rivals: [], error: message(e) };
  }
  const igUserId = process.env.TOKENDROP_IG_USER_ID || repo.posted.findLast((r) => r.ig_user_id)?.ig_user_id || "";
  const sources = repo.config?.sources || [];
  if (!igUserId) return { fetchedAt, days: RIVAL_DAYS, rivals: [], error: "Instagram account id unknown (set TOKENDROP_IG_USER_ID)" };
  if (!igToken()) return { fetchedAt, days: RIVAL_DAYS, rivals: [], error: "TOKENDROP_IG_TOKEN is not set on this deployment" };

  const posted = new Set(repo.posted.filter((r) => !r.deleted && r.source_id).map((r) => String(r.source_id)));
  const seen = new Set(repo.seen);
  const since = Date.now() - RIVAL_DAYS * 86400_000;

  const rivals = await Promise.all(
    sources.map(async (username): Promise<TdRival> => {
      // Business Discovery takes the handle inside the field expression; only handle characters go in.
      if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) return { username, followers: null, posts: [], error: "not a valid handle" };
      try {
        const r = await graph<{ business_discovery: { followers_count?: number; media?: { data: BdMedia[] } } }>(igUserId, {
          fields: `business_discovery.username(${username}){followers_count,media.limit(40){id,caption,like_count,comments_count,view_count,timestamp,permalink,media_type,media_product_type,thumbnail_url,media_url}}`,
        });
        const bd = r.business_discovery;
        const posts = (bd.media?.data || [])
          .filter((m) => new Date(m.timestamp).getTime() >= since)
          .map(
            (m): TdRivalPost => ({
              id: m.id,
              at: isoZ(m.timestamp),
              permalink: m.permalink,
              firstLine: firstLine(m.caption),
              thumb: cover(m),
              kind: m.media_product_type === "REELS" ? "reel" : m.media_type === "CAROUSEL_ALBUM" ? "carousel" : m.media_type.toLowerCase(),
              likes: typeof m.like_count === "number" ? m.like_count : null,
              comments: typeof m.comments_count === "number" ? m.comments_count : null,
              views: typeof m.view_count === "number" ? m.view_count : null,
              posted: posted.has(m.id),
              seen: seen.has(m.id),
            }),
          );
        return { username, followers: bd.followers_count ?? null, posts };
      } catch (e) {
        return { username, followers: null, posts: [], error: message(e) };
      }
    }),
  );
  return { fetchedAt, days: RIVAL_DAYS, rivals };
}

export function loadTokenDropRivals(fresh = false): Promise<TdRivals> {
  return cached("rivals", fresh, buildRivals);
}
