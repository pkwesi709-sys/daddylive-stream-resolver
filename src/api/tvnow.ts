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
 * - Tokenized URLs expire, so the playlist is re-resolved live
 *   (cached ~30s per channel), never baked into a file.
 * - Segment URLs MUST end in .ts (players whitelist segment extensions),
 *   so the playlist rewrites each segment to /tvnow-seg?u=<full seg url>.
 * - Tokens expire in under 4 minutes, so a player holding segment URLs
 *   from a manifest fetched minutes ago gets 503s mid-stream. The
 *   playlist therefore carries the channel id (&ch=<id>) in every
 *   segment URL; when a segment fetch fails, the handler re-resolves
 *   the channel fresh and fetches the same segment (matched by its
 *   stable upstream `u` URL) under the new token instead of giving up.
 * - The first fetch fails FAST (2 tries): the live window is only ~28s
 *   (7 x 4s segments), so burning ~16s on 5 slow retries would let the
 *   segment age out of the window before the fallback can match it.
 *   The fallback's own fetch keeps the full 5 retries, since it uses
 *   a fresh token and is worth retrying.
 */
import type { ServerResponse } from "node:http";

const MANIFEST_TTL = 30; // seconds to cache a resolved playlist

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36";

/** GET url -> Buffer. Retries on transient failures. */
async function fetchBuf(url: string, referer: string | undefined, timeoutMs = 30000, tries = 5): Promise<Buffer> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(url, {
        headers: { "User-Agent": UA, ...(referer ? { Referer: referer } : {}) },
        signal: ctrl.signal,
      });
      clearTimeout(t);
      if (res.status >= 400) throw new Error(`HTTP ${res.status} for ${url.slice(0, 120)}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw new Error(`fetch failed after ${tries} tries: ${url.slice(0, 120)}: ${lastErr}`);
}

// --- manifest cache ---
const manifestCache = new Map<string, { at: number; text: string }>();

async function getManifest(channel: string, force = false): Promise<string> {
  const now = Date.now() / 1000;
  const ent = manifestCache.get(channel);
  if (!force && ent && now - ent.at < MANIFEST_TTL) return ent.text;
  const resolveUrl = `https://chat.cfbu247.sbs/api/resolve-dlstream/${channel}`;
  const d = JSON.parse((await fetchBuf(resolveUrl, undefined)).toString("utf-8")) as {
    channelId?: number;
    m3u8?: string;
    proxyPlaylistUrl?: string;
    error?: string;
  };
  const playlistUrl = d.m3u8 || d.proxyPlaylistUrl;
  if (!playlistUrl) throw new Error(`channel not resolvable: ${d.error || "no playlist URL"}`);
  const text = (await fetchBuf(playlistUrl, undefined)).toString("utf-8");
  if (!text.includes("#EXTM3U")) throw new Error("upstream manifest did not parse");
  manifestCache.set(channel, { at: now, text });
  return text;
}

function rewriteManifest(text: string, channel: string): string {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      out.push(line);
    } else {
      out.push("/tvnow-seg?u=" + encodeURIComponent(line) + "&ch=" + encodeURIComponent(channel));
    }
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

/** GET /tvnow-seg?u=<full chunk segment url>&ch=<channelId> — one MPEG-TS segment (follows 302 to cdn).
 *  If the tokenized URL has expired, re-resolve the channel fresh and fetch
 *  the same segment (matched by its stable upstream `u` URL) under the new
 *  token instead of failing. Without a channel id, or if the segment aged
 *  out of the live window, it 503s as before. */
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
      // the ~16s of 5 slow retries would let the segment age out of the
      // 28s live window before the fallback below can match it.
      const ts = await fetchBuf(segUrl, undefined, 15000, 2);
      if (!ts.length || ts[0] !== 0x47) throw new Error("upstream segment is not MPEG-TS");
      sendBuf(res, 200, ts, "video/mp2t");
      return;
    } catch (firstErr) {
      // Token probably expired: re-resolve for a fresh token and retry the
      // same segment (matched by its stable upstream `u` URL).
      if (!channel) throw firstErr;
      const key = segMatchKey(segUrl);
      if (!key) throw firstErr;
      const freshText = await getManifest(channel, true);
      let freshUrl: string | null = null;
      for (const raw of freshText.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        if (segMatchKey(line) === key) {
          freshUrl = line;
          break;
        }
      }
      if (!freshUrl) throw firstErr;
      const ts = await fetchBuf(freshUrl, undefined, 60000);
      if (!ts.length || ts[0] !== 0x47) throw new Error("upstream segment is not MPEG-TS");
      sendBuf(res, 200, ts, "video/mp2t");
      return;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}
