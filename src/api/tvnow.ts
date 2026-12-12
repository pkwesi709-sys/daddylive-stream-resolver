/**
 * tvnow247 live resolver — TypeScript drop-in for the
 * daddylive-stream-resolver fork.
 *
 * Place this file at:  src/api/tvnow.ts
 * Then add the two route blocks to src/api/index.ts
 * (import + /tvnow/:id.m3u8 and /tvnow-seg handlers, before the
 * /api/stream/:id.m3u8 block). No new dependencies: Node 18+ built-ins
 * only (fetch). `npm run build` compiles it with the rest of src/.
 *
 * Flow (reverse-engineered 2026-12-10):
 * - Embed page is a Vite/React SPA; the stream-service JS calls
 *   GET https://chat.cfbu247.sbs/api/resolve-dlstream/<channelId>
 *   which returns JSON { channelId, m3u8, proxyPlaylistUrl,
 *   proxyPlayerUrl, referer }. The m3u8 is a tokenized playlist URL
 *   on chunk.tvnow247.today.
 * - The playlist is a live HLS manifest whose segments are
 *   https://chunk.tvnow247.today/api/proxy/seg?token=..&u=<upstream .ts>.
 *   Fetching a segment 302-redirects to cdn.tvnow247.today and returns
 *   real MPEG-TS video.
 * - Tokenized URLs expire, so the playlist is re-resolved live,
 *   never baked into a file.
 * - Segment URLs MUST end in .ts (players whitelist segment extensions),
 *   so the playlist rewrites each segment to /tvnow-seg?u=<full seg url>.
 * - Tokens expire in under 4 minutes, so a player holding segment URLs
 *   from a manifest fetched minutes ago gets 503s mid-stream. The
 *   playlist therefore carries the channel id (&ch=<id>) in every
 *   segment URL; when a segment fetch fails, the handler re-resolves
 *   the channel fresh and fetches the same segment (matched by its
 *   stable upstream `u` URL) under the new token instead of giving up.
 *   If the segment has aged out of the ~28s live window entirely, it
 *   serves the newest segment from the fresh manifest instead of a
 *   503 — a jump to the live edge beats a "source error".
 *
 * Slow-upstream hardening (2026-12-11, fight-night diagnosis):
 * - The upstream resolve + playlist fetch can take 9-16s under load.
 *   Manifests are therefore served stale-while-revalidate: a cached
 *   manifest is returned instantly while a single background refresh
 *   runs, so the player never waits on the slow upstream after the
 *   first load. Refreshes are single-flight per channel (concurrent
 *   player polls share one upstream call instead of stampeding it).
 * - Retries are fast and flat (no exponential backoff, no retrying
 *   4xx): a dead token fails identically on every retry, and long
 *   retry chains let segments age out of the live window.
 * - Segments are cached briefly and fetched single-flight, so a
 *   player retrying a segment does not re-download it.
 *
 * Segment prefetch (2026-12-11, fight-night stutter):
 * - Under load a single segment download can take longer than the
 *   segment's play time (measured: 3.84s segments taking 4.5-6.3s),
 *   so a player fetching strictly one-after-another drains its
 *   buffer every segment. On each manifest refresh the newest few
 *   segments are therefore prefetched into the segment cache in
 *   parallel, ahead of the player's requests: the player sits a few
 *   segments behind the live edge, so each segment gets a head
 *   start, and parallel connections lift aggregate throughput above
 *   realtime when the upstream throttles per connection. Prefetch is
 *   fire-and-forget with a single try; a failed prefetch leaves the
 *   player's own fetch (and its recovery path) untouched.
 */
import type { ServerResponse } from "node:http";

// Serve the cached manifest instantly; start a background refresh once
// it is this old. The player polls every few seconds, so the cache
// stays near-live without ever blocking on the upstream.
const REFRESH_AFTER = 3; // seconds
// Beyond this age a cached manifest is too stale to serve even while
// refreshing (its segments have all aged out); wait for the refresh.
// Generous on purpose: stale serving only kicks in while upstream
// refreshes are failing/slow (6-16s under load), and the live-edge
// trim below is what keeps the player near live. A tight cap here
// caused provider drops in King's player (2026-12-12 stats overlay:
// arriving 5.2Mbps vs 2.5 needed, buffer 15.6s, but 2 provider drops).
const SERVE_STALE_MAX = 60; // seconds
// Segments kept in the served manifest, newest only. Trimming the
// ~27s window to the last 3 segments puts the player at the live
// edge instead of buffering half a minute behind it.
const MANIFEST_SEGMENTS = 3;
const SEG_CACHE_MAX = 16;
// Newest segments prefetched into the cache on each manifest refresh.
const PREFETCH_SEGMENTS = 3;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36";

/** GET url -> Buffer. Fast flat retries; 4xx is final (dead token /
 *  gone segment fails the same way every time). The timeout covers
 *  the body read, not just the headers. */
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
const manifestCache = new Map<string, { at: number; text: string }>();
const manifestInflight = new Map<string, Promise<string>>();

function refreshManifest(channel: string): Promise<string> {
  let p = manifestInflight.get(channel);
  if (!p) {
    p = (async () => {
      const resolveUrl = `https://chat.cfbu247.sbs/api/resolve-dlstream/${channel}`;
      const d = JSON.parse((await fetchBuf(resolveUrl, undefined, 15000, 2)).toString("utf-8")) as {
        channelId?: number;
        m3u8?: string;
        proxyPlaylistUrl?: string;
        error?: string;
      };
      const playlistUrl = d.m3u8 || d.proxyPlaylistUrl;
      if (!playlistUrl) throw new Error(`channel not resolvable: ${d.error || "no playlist URL"}`);
      const text = (await fetchBuf(playlistUrl, undefined, 15000, 2)).toString("utf-8");
      if (!text.includes("#EXTM3U")) throw new Error("upstream manifest did not parse");
      // Timestamp at completion, not at fetch start: under load the
      // fetch itself takes seconds and must not eat the cache life.
      manifestCache.set(channel, { at: Date.now() / 1000, text });
      prefetchSegments(text);
      return text;
    })();
    manifestInflight.set(channel, p);
    p.then(
      () => manifestInflight.delete(channel),
      () => manifestInflight.delete(channel),
    );
  }
  return p;
}

async function getManifest(channel: string, force = false): Promise<string> {
  const ent = manifestCache.get(channel);
  if (ent && !force) {
    const age = Date.now() / 1000 - ent.at;
    if (age < SERVE_STALE_MAX) {
      if (age > REFRESH_AFTER) {
        // Background refresh; failures keep the stale copy serving.
        refreshManifest(channel).catch(() => {});
      }
      return ent.text;
    }
  }
  try {
    return await refreshManifest(channel);
  } catch (e) {
    // Upstream down: a stale manifest (whose segments can still be
    // recovered by channel id) beats a hard 503.
    if (ent) return ent.text;
    throw e;
  }
}

function rewriteManifest(text: string, channel: string): string {
  const header: string[] = [];
  const entries: { extinf: string | null; url: string }[] = [];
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
      entries.push({ extinf: pendingExtinf, url: line });
      pendingExtinf = null;
    }
  }
  // Live edge only: serve the newest segments, not the whole window.
  const kept = entries.slice(-MANIFEST_SEGMENTS);
  const dropped = entries.length - kept.length;
  const out: string[] = [...header];
  if (mediaSeq !== null && !Number.isNaN(mediaSeq)) {
    out.push(`#EXT-X-MEDIA-SEQUENCE:${mediaSeq + dropped}`);
  }
  for (const e of kept) {
    if (e.extinf) out.push(e.extinf);
    out.push("/tvnow-seg?u=" + encodeURIComponent(e.url) + "&ch=" + encodeURIComponent(channel));
  }
  return out.join("\n") + "\n";
}

function sendBuf(res: ServerResponse, status: number, body: Buffer, contentType: string): void {
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": body.byteLength, "Cache-Control": "no-cache" });
  res.end(body);
}

/** GET /tvnow/<channelId>.m3u8 — live playlist with segments rewritten to /tvnow-seg */
export async function handleTvnowLive(res: ServerResponse, channel: string): Promise<void> {
  try {
    const text = await getManifest(channel);
    sendBuf(res, 200, Buffer.from(rewriteManifest(text, channel)), "application/vnd.apple.mpegurl");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}

/** Stable identity of a segment URL: the upstream `u` param (same segment
 *  under a fresh token) or, if absent, the full URL. Null if unparseable. */
function segMatchKey(segUrl: string): string | null {
  try {
    const u = new URL(segUrl);
    return u.searchParams.get("u") ?? u.href;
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

/** Fire-and-forget prefetch of the newest segments in a fresh manifest
 *  into the segment cache, in parallel. Already-cached or in-flight
 *  segments are skipped by fetchSegment's single-flight cache, so a
 *  refresh that only adds one new segment starts one new download.
 *  One try only: if a prefetch fails, the player's own request still
 *  fetches (and recovers) as before. */
function prefetchSegments(manifestText: string): void {
  const segs: string[] = [];
  for (const raw of manifestText.split("\n")) {
    const line = raw.trim();
    if (line && !line.startsWith("#")) segs.push(line);
  }
  for (const segUrl of segs.slice(-PREFETCH_SEGMENTS)) {
    fetchSegment(segUrl, 1).catch(() => {});
  }
}

/** GET /tvnow-seg?u=<full chunk segment url>&ch=<channelId> — one MPEG-TS segment (follows 302 to cdn).
 *  If the tokenized URL has expired, re-resolve the channel fresh and fetch
 *  the same segment (matched by its stable upstream `u` URL) under the new
 *  token. If it aged out of the live window, serve the newest segment
 *  instead of failing. Without a channel id it 503s as before. */
export async function handleTvnowSegment(
  res: ServerResponse,
  segUrl: string | null,
  channel: string | null,
): Promise<void> {
  try {
    if (!segUrl) {
      sendBuf(res, 400, Buffer.from("missing ?u= segment url\n"), "text/plain; charset=utf-8");
      return;
    }
    try {
      // Fail fast: 2 tries only. A dead token fails on every retry, and
      // slow retries would let the segment age out of the 28s live
      // window before the fallback below can match it.
      const ts = await fetchSegment(segUrl, 2);
      sendBuf(res, 200, ts, "video/mp2t");
      return;
    } catch (firstErr) {
      if (!channel) throw firstErr;
      const key = segMatchKey(segUrl);
      if (!key) throw firstErr;
      const freshText = await getManifest(channel, true);
      let freshUrl: string | null = null;
      let newestUrl: string | null = null;
      for (const raw of freshText.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        newestUrl = line;
        if (segMatchKey(line) === key) freshUrl = line;
      }
      // Same segment under a fresh token if it is still in the window;
      // otherwise the newest segment, so playback jumps to the live
      // edge instead of dying with a source error.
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
