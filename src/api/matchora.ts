/**
 * Matchora live resolver — TypeScript drop-in for the
 * daddylive-stream-resolver fork.
 *
 * Place this file at:  src/api/matchora.ts
 * Then add the two route blocks from ROUTES_SNIPPET.md to src/api/index.ts
 * (import + /live/:channel.m3u8 and /seg.ts handlers, before the
 * /api/stream/:id.m3u8 block). No new dependencies: Node 18+ built-ins
 * only (fetch, zlib). `npm run build` compiles it with the rest of src/.
 *
 * Flow (reverse-engineered 2026-12-10):
 * - Embed page stamps a page pass (PP) + FX into its HTML.
 * - GET /api/play/{channel}?fx=..&pp=.. returns a manifest URL on
 *   matchora-edge. Token expires in 60-600s, so the manifest is
 *   re-fetched live (cached ~30s per channel), never baked into a file.
 * - The manifest lists ".image" segments (64x64 PNGs on a TikTok CDN).
 *   Each PNG hides the real video in iTXt chunks labelled payload-NNNN;
 *   each chunk's text is zlib-compressed base64. Decompress + concatenate
 *   in order + base64-decode = real MPEG-TS (H.264 + AAC).
 * - Turnstile is DISABLED for these pages (TSK empty). No captcha.
 *
 * Segment URLs MUST end in .ts (players whitelist segment extensions),
 * so the playlist rewrites each segment to /seg.ts?u=<png url> and
 * carries the channel id (&ch=<id>) so a failed segment can be
 * re-resolved fresh (same segment matched by URL path, else the
 * newest segment) instead of dying with a 503.
 *
 * Slow-upstream hardening (2026-12-11, same as tvnow.ts): manifests
 * are served stale-while-revalidate with single-flight background
 * refresh, retries are fast and flat, 4xx is final.
 *
 * Live edge + prefetch (2026-12-12, same as tvnow.ts; King reported
 * ALL channels struggling, not just tvnow): served manifest trimmed
 * to the newest 3 segments so the player joins at the live edge;
 * on each manifest refresh the newest 3 segments are prefetched
 * through the same PNG-unwrap path into the segment cache (unwrapped
 * TS cached), in parallel, fire-and-forget, one try.
 */
import { inflateSync } from "node:zlib";
import type { ServerResponse } from "node:http";

const REFRESH_AFTER = 4; // seconds before a background manifest refresh
const SERVE_STALE_MAX = 60; // seconds a cached manifest may still serve (token lives 60-600s)
// Segments kept in the served manifest, newest only: live edge, not
// half a minute behind it (see tvnow.ts).
const MANIFEST_SEGMENTS = 5;
// Unwrapped TS buffers are full segments; 16 caps memory like tvnow.
const SEG_CACHE_MAX = 16;
// Newest segments prefetched (through unwrap) on each manifest refresh.
const PREFETCH_SEGMENTS = 2;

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

/** Extract hidden TS bytes from a matchora .image PNG. */
export function unwrapPng(data: Buffer): Buffer {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (data.length < 8 || !data.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("not a PNG");
  }
  let off = 8;
  const parts = new Map<number, Buffer>();
  while (off + 8 <= data.length) {
    const len = data.readUInt32BE(off);
    const type = data.subarray(off + 4, off + 8).toString("latin1");
    if (type === "iTXt") {
      const payload = data.subarray(off + 8, off + 8 + len);
      const nul = payload.indexOf(0);
      const keyword = payload.subarray(0, nul).toString("latin1");
      const rest = payload.subarray(nul + 1);
      const rest2 = rest.subarray(2); // skip flag + method
      const nul2 = rest2.indexOf(0); // language
      const rest3 = rest2.subarray(nul2 + 1);
      const nul3 = rest3.indexOf(0); // translated keyword
      const text = rest3.subarray(nul3 + 1);
      let dec = Buffer.alloc(0);
      try {
        dec = inflateSync(text);
      } catch {
        dec = Buffer.alloc(0);
      }
      const m = keyword.match(/payload-(\d+)/);
      if (m) parts.set(Number(m[1]), dec);
    }
    off += 12 + len;
    if (type === "IEND") break;
  }
  if (parts.size === 0) throw new Error("no payload chunks in PNG");
  const concat = Buffer.concat([...parts.keys()].sort((a, b) => a - b).map((k) => parts.get(k)!));
  return Buffer.from(concat.toString("utf-8"), "base64");
}

// --- manifest cache (stale-while-revalidate, single-flight) ---
const manifestCache = new Map<string, { at: number; text: string }>();
const manifestInflight = new Map<string, Promise<string>>();

function refreshManifest(channel: string): Promise<string> {
  let p = manifestInflight.get(channel);
  if (!p) {
    p = (async () => {
      const referer = `https://matchora.pro/embed/channel/${channel}`;
      const html = (await fetchBuf(`https://matchora.pro/embed/channel/${channel}`, "https://daddylive.day/", 15000, 2)).toString("utf-8");
      const mPP = html.match(/var PP="([^"]+)"/);
      const mFX = html.match(/\bFX="([^"]+)"/);
      if (!mPP || !mFX) throw new Error("embed page gave no PP/FX (channel may not exist)");
      const playUrl =
        `https://matchora.pro/api/play/${channel}` +
        `?fx=${encodeURIComponent(mFX[1])}&pp=${encodeURIComponent(mPP[1])}`;
      const d = JSON.parse((await fetchBuf(playUrl, referer, 15000, 2)).toString("utf-8")) as {
        ready?: boolean;
        url?: string;
        reason?: string;
      };
      if (!d.ready || !d.url) throw new Error(`channel not ready: ${d.reason || "no stream URL"}`);
      const text = (await fetchBuf(d.url, referer, 15000, 2)).toString("utf-8");
      if (!text.includes("#EXTM3U")) throw new Error("upstream manifest did not parse");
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
        refreshManifest(channel).catch(() => {});
      }
      return ent.text;
    }
  }
  try {
    return await refreshManifest(channel);
  } catch (e) {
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
    out.push("/seg.ts?u=" + encodeURIComponent(e.url) + "&ch=" + encodeURIComponent(channel));
  }
  return out.join("\n") + "\n";
}

// --- segment cache (one in-flight fetch per URL) ---
const segCache = new Map<string, Buffer>();
const segInflight = new Map<string, Promise<Buffer>>();

async function getSegment(pngUrl: string, tries = 3): Promise<Buffer> {
  const hit = segCache.get(pngUrl);
  if (hit) return hit;
  let p = segInflight.get(pngUrl);
  if (!p) {
    p = (async () => {
      const png = await fetchBuf(pngUrl, "https://matchora.pro/embed/channel/", 20000, tries);
      const ts = unwrapPng(png);
      if (!ts.length || ts[0] !== 0x47) throw new Error("unwrapped data is not MPEG-TS");
      // Evict oldest first (Map keeps insertion order); clearing the
      // whole cache would throw away just-prefetched segments.
      while (segCache.size >= SEG_CACHE_MAX) {
        const oldest = segCache.keys().next().value;
        if (oldest === undefined) break;
        segCache.delete(oldest);
      }
      segCache.set(pngUrl, ts);
      return ts;
    })();
    segInflight.set(pngUrl, p);
    p.then(
      () => segInflight.delete(pngUrl),
      () => segInflight.delete(pngUrl),
    );
  }
  return p;
}

/** Fire-and-forget prefetch of the newest segments in a fresh raw
 *  manifest, through the same PNG-unwrap path the segment handler
 *  uses (unwrapped TS is what gets cached), in parallel.
 *  Already-cached or in-flight segments are skipped by getSegment's
 *  single-flight cache, so a refresh that only adds one new segment
 *  starts one new download/unwrap. One try only: if a prefetch
 *  fails, the player's own request still fetches (and recovers). */
function prefetchSegments(manifestText: string): void {
  const segs: string[] = [];
  for (const raw of manifestText.split("\n")) {
    const line = raw.trim();
    if (line && !line.startsWith("#")) segs.push(line);
  }
  for (const pngUrl of segs.slice(-PREFETCH_SEGMENTS)) {
    getSegment(pngUrl, 1).catch(() => {});
  }
}

function sendBuf(res: ServerResponse, status: number, body: Buffer, contentType: string): void {
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": body.byteLength, "Cache-Control": "no-cache" });
  res.end(body);
}

/** GET /live/<channel>.m3u8 — live playlist with segments rewritten to /seg.ts */
export async function handleMatchoraLive(res: ServerResponse, channel: string): Promise<void> {
  try {
    const text = await getManifest(channel);
    sendBuf(res, 200, Buffer.from(rewriteManifest(text, channel)), "application/vnd.apple.mpegurl");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}

/** Stable identity of a segment URL: its path (survives a fresh token). */
function segMatchKey(segUrl: string): string | null {
  try {
    return new URL(segUrl).pathname;
  } catch {
    return null;
  }
}

/** GET /seg.ts?u=<png url>&ch=<channel id> — one unwrapped MPEG-TS segment.
 *  On failure with a channel id, re-resolve fresh and fetch the same
 *  segment (matched by path) under the new token, or the newest segment
 *  if it aged out, instead of failing. */
export async function handleMatchoraSegment(
  res: ServerResponse,
  pngUrl: string | null,
  channel: string | null = null,
): Promise<void> {
  try {
    if (!pngUrl) {
      sendBuf(res, 400, Buffer.from("missing ?u= png url\n"), "text/plain; charset=utf-8");
      return;
    }
    try {
      const ts = await getSegment(pngUrl);
      sendBuf(res, 200, ts, "video/mp2t");
      return;
    } catch (firstErr) {
      if (!channel) throw firstErr;
      const key = segMatchKey(pngUrl);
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
      const target = freshUrl ?? newestUrl;
      if (!target) throw firstErr;
      const ts = await getSegment(target);
      sendBuf(res, 200, ts, "video/mp2t");
      return;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}
