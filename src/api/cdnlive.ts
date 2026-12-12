/**
 * cdnlivetv live resolver (name-keyed) — TypeScript drop-in for the
 * daddylive-stream-resolver fork.
 *
 * Place this file at:  src/api/cdnlive.ts
 * Then add the two route blocks to src/api/index.ts
 * (import + /cdnlive?name=... and /cdnlive-seg handlers, before the
 * /api/stream/:id.m3u8 block). No new dependencies: Node 18+ built-ins
 * only (fetch). `npm run build` compiles it with the rest of src/.
 *
 * Flow (reverse-engineered 2026-12-10):
 * - Player page: GET https://cdnlivetv.tv/api/v1/channels/player/
 *   ?name=<NAME>&code=&user=cdnlivetv&plan=free (Chrome UA, Referer
 *   https://daddylive.day/). The stream URL is obfuscated in the page:
 *   base64url chunks + a decoder function; joining them yields
 *   https://cdnlivetv.tv/secure/api/v1/<hash>/playlist.m3u8?token=...
 * - The existing extractor src/decrypt/extractors/cdnlivetv.ts
 *   (extractCdnLiveTvM3u8) does the decoding. The token is base64 of
 *   <hash>:<expiryMillis>:cdnlivetv.tv:<signature>, ~4h lifetime.
 * - The playlist is a live media playlist; segments are relative
 *   /stream-segment/<hash>?d=..&token=.. on cdnlivetv.tv.
 * - Because the mirror's cdnlivetv entries carry names only (no numeric
 *   DaddyLive IDs), this route is keyed by channel NAME, unlike the
 *   existing /api/live?channel=<id> route. Tokenized URLs expire, so
 *   the playlist is re-fetched live, never baked into a file.
 * - Segment URLs MUST end in .ts (players whitelist segment extensions),
 *   so the playlist rewrites each segment to /cdnlive-seg?u=<abs seg url>
 *   and carries the channel name (&ch=<name>) so a failed segment can
 *   be re-resolved fresh (same segment matched by its /stream-segment/
 *   path, else the newest segment) instead of dying with a 503.
 *
 * Slow-upstream hardening (2026-12-11, same as tvnow.ts):
 * - Manifests are served stale-while-revalidate with single-flight
 *   background refresh, so the player never waits on a slow upstream
 *   after the first load and concurrent polls share one upstream call.
 * - Retries are fast and flat; 4xx is final. Segments are cached
 *   briefly and fetched single-flight.
 *
 * Live edge + prefetch (2026-12-12, same as tvnow.ts; King reported
 * ALL channels struggling, not just tvnow):
 * - Served manifest trimmed to the newest 3 segments so the player
 *   joins at the live edge instead of buffering behind it. The cache
 *   keeps the full rewritten window so segment recovery can still
 *   match an aged segment by path; trimming happens at serve time.
 * - On each manifest refresh the newest 3 segments are prefetched
 *   into the segment cache in parallel, fire-and-forget, one try:
 *   under load a segment download can take longer than its play
 *   time, so fetching strictly one-after-another drains the buffer.
 */
import type { ServerResponse } from "node:http";
import { extractCdnLiveTvM3u8 } from "../decrypt/extractors/cdnlivetv.js";

// Serve the cached manifest instantly; start a background refresh once
// it is this old. The player polls every few seconds, so the cache
// stays near-live without ever blocking on the upstream.
const REFRESH_AFTER = 3; // seconds
// Beyond this age a cached manifest is too stale to serve even while
// refreshing; wait for the refresh. Generous on purpose: stale
// serving only kicks in while upstream refreshes are failing/slow,
// and the live-edge trim below is what keeps the player near live.
// A tight cap caused provider drops in King's player (see tvnow.ts).
const SERVE_STALE_MAX = 60; // seconds
// Segments kept in the served manifest, newest only. Trimming the
// window to the last 3 segments puts the player at the live edge
// instead of buffering half a minute behind it.
const MANIFEST_SEGMENTS = 3;
const SEG_CACHE_MAX = 16;
// Newest segments prefetched into the cache on each manifest refresh.
const PREFETCH_SEGMENTS = 3;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36";

/** GET url -> Buffer. Fast flat retries; 4xx is final. The timeout
 *  covers the body read, not just the headers. */
async function fetchBuf(url: string, referer: string | undefined, timeoutMs = 15000, tries = 3): Promise<Buffer> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, ...(referer ? { Referer: referer } : {}) },
        signal: ctrl.signal,
      });
      if (res.status >= 400) {
        const err = new Error(`HTTP ${res.status} for ${url.slice(0, 120)}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      const status = (e as { status?: number })?.status;
      if (status !== undefined && status < 500) break; // 4xx: retrying cannot help
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 300));
    } finally {
      clearTimeout(t);
    }
  }
  throw new Error(`fetch failed after ${tries} tries: ${url.slice(0, 120)}: ${lastErr}`);
}

// --- manifest cache (stale-while-revalidate, single-flight) ---
// Cached text is the REWRITTEN manifest (segments via /cdnlive-seg).
const manifestCache = new Map<string, { at: number; text: string }>();
const manifestInflight = new Map<string, Promise<string>>();

function refreshManifest(name: string): Promise<string> {
  let p = manifestInflight.get(name);
  if (!p) {
    p = (async () => {
      const playerUrl =
        `https://cdnlivetv.tv/api/v1/channels/player/` +
        `?name=${encodeURIComponent(name)}&code=&user=cdnlivetv&plan=free`;
      const html = (await fetchBuf(playerUrl, "https://daddylive.day/", 15000, 2)).toString("utf-8");
      const playlistUrl = extractCdnLiveTvM3u8(html);
      if (!playlistUrl) throw new Error("player page gave no stream URL (channel may not exist)");
      const text = (await fetchBuf(playlistUrl, undefined, 15000, 2)).toString("utf-8");
      if (!text.includes("#EXTM3U")) throw new Error("upstream manifest did not parse");
      // Resolve relative segment lines against the playlist URL, then
      // rewrite them to go through this resolver, carrying the channel
      // name so segment failures can re-resolve.
      const out: string[] = [];
      for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith("#")) {
          out.push(line);
        } else {
          const abs = new URL(line, playlistUrl).toString();
          out.push("/cdnlive-seg?u=" + encodeURIComponent(abs) + "&ch=" + encodeURIComponent(name));
        }
      }
      const rewritten = out.join("\n") + "\n";
      manifestCache.set(name, { at: Date.now() / 1000, text: rewritten });
      prefetchSegments(rewritten);
      return rewritten;
    })();
    manifestInflight.set(name, p);
    p.then(
      () => manifestInflight.delete(name),
      () => manifestInflight.delete(name),
    );
  }
  return p;
}

async function getManifest(name: string, force = false): Promise<string> {
  const ent = manifestCache.get(name);
  if (ent && !force) {
    const age = Date.now() / 1000 - ent.at;
    if (age < SERVE_STALE_MAX) {
      if (age > REFRESH_AFTER) {
        refreshManifest(name).catch(() => {});
      }
      return ent.text;
    }
  }
  try {
    return await refreshManifest(name);
  } catch (e) {
    if (ent) return ent.text;
    throw e;
  }
}

function sendBuf(res: ServerResponse, status: number, body: Buffer, contentType: string): void {
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": body.byteLength, "Cache-Control": "no-cache" });
  res.end(body);
}

/** Trim a rewritten manifest to its newest segments (live edge),
 *  adjusting #EXT-X-MEDIA-SEQUENCE by the dropped count. The cache
 *  keeps the full window for segment recovery; only serving trims. */
function trimManifest(text: string): string {
  const header: string[] = [];
  const entries: { extinf: string | null; line: string }[] = [];
  let mediaSeq: number | null = null;
  let pendingExtinf: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSeq = parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10);
    } else if (line.startsWith("#EXTINF")) {
      pendingExtinf = line;
    } else if (line.startsWith("#")) {
      header.push(line);
    } else {
      entries.push({ extinf: pendingExtinf, line });
      pendingExtinf = null;
    }
  }
  const kept = entries.slice(-MANIFEST_SEGMENTS);
  const dropped = entries.length - kept.length;
  const out: string[] = [...header];
  if (mediaSeq !== null && !Number.isNaN(mediaSeq)) {
    out.push(`#EXT-X-MEDIA-SEQUENCE:${mediaSeq + dropped}`);
  }
  for (const e of kept) {
    if (e.extinf) out.push(e.extinf);
    out.push(e.line);
  }
  return out.join("\n") + "\n";
}

/** GET /cdnlive?name=<channel name> — live playlist with segments rewritten to /cdnlive-seg */
export async function handleCdnliveLive(res: ServerResponse, name: string): Promise<void> {
  try {
    const text = await getManifest(name);
    sendBuf(res, 200, Buffer.from(trimManifest(text)), "application/vnd.apple.mpegurl");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}

/** Stable identity of a segment URL: its path (the /stream-segment/<hash>
 *  part survives a fresh token; the query does not). */
function segMatchKey(segUrl: string): string | null {
  try {
    return new URL(segUrl).pathname;
  } catch {
    return null;
  }
}

// --- segment cache (brief, single-flight) ---
const segCache = new Map<string, Buffer>();
const segInflight = new Map<string, Promise<Buffer>>();

async function fetchSegment(segUrl: string, tries = 2): Promise<Buffer> {
  const key = segMatchKey(segUrl) ?? segUrl;
  const hit = segCache.get(key);
  if (hit) return hit;
  let p = segInflight.get(key);
  if (!p) {
    p = (async () => {
      const ts = await fetchBuf(segUrl, undefined, 20000, tries);
      if (!ts.length || ts[0] !== 0x47) throw new Error("upstream segment is not MPEG-TS");
      // Evict oldest first (Map keeps insertion order); clearing the
      // whole cache would throw away just-prefetched segments.
      while (segCache.size >= SEG_CACHE_MAX) {
        const oldest = segCache.keys().next().value;
        if (oldest === undefined) break;
        segCache.delete(oldest);
      }
      segCache.set(key, ts);
      return ts;
    })();
    segInflight.set(key, p);
    p.then(
      () => segInflight.delete(key),
      () => segInflight.delete(key),
    );
  }
  return p;
}

/** Fire-and-forget prefetch of the newest segments in a fresh
 *  (rewritten) manifest into the segment cache, in parallel.
 *  Already-cached or in-flight segments are skipped by fetchSegment's
 *  single-flight cache, so a refresh that only adds one new segment
 *  starts one new download. One try only: if a prefetch fails, the
 *  player's own request still fetches (and recovers) as before. */
function prefetchSegments(rewrittenText: string): void {
  const urls: string[] = [];
  for (const raw of rewrittenText.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const u = new URLSearchParams(line.split("?")[1] ?? "").get("u");
    if (u) urls.push(u);
  }
  for (const segUrl of urls.slice(-PREFETCH_SEGMENTS)) {
    fetchSegment(segUrl, 1).catch(() => {});
  }
}

/** GET /cdnlive-seg?u=<absolute cdnlivetv segment url>&ch=<channel name> —
 *  one MPEG-TS segment. On failure with a channel name, re-resolve fresh
 *  and fetch the same segment (matched by path) under the new token, or
 *  the newest segment if it aged out, instead of failing. */
export async function handleCdnliveSegment(
  res: ServerResponse,
  segUrl: string | null,
  name: string | null = null,
): Promise<void> {
  try {
    if (!segUrl) {
      sendBuf(res, 400, Buffer.from("missing ?u= segment url\n"), "text/plain; charset=utf-8");
      return;
    }
    try {
      const ts = await fetchSegment(segUrl, 2);
      sendBuf(res, 200, ts, "video/mp2t");
      return;
    } catch (firstErr) {
      if (!name) throw firstErr;
      const key = segMatchKey(segUrl);
      if (!key) throw firstErr;
      const freshText = await getManifest(name, true);
      let freshUrl: string | null = null;
      let newestUrl: string | null = null;
      for (const raw of freshText.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const u = new URLSearchParams(line.split("?")[1] ?? "").get("u");
        if (!u) continue;
        newestUrl = u;
        if (segMatchKey(u) === key) freshUrl = u;
      }
      const target = freshUrl ?? newestUrl;
      if (!target) throw firstErr;
      const ts = await fetchSegment(target, 3);
      sendBuf(res, 200, ts, "video/mp2t");
      return;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}
