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
 *   the playlist is re-fetched live (cached ~60s per name).
 * - Segment URLs MUST end in .ts (players whitelist segment extensions),
 *   so the playlist rewrites each segment to /cdnlive-seg?u=<abs seg url>.
 */
import type { ServerResponse } from "node:http";
import { extractCdnLiveTvM3u8 } from "../decrypt/extractors/cdnlivetv.js";

const MANIFEST_TTL = 60; // seconds to cache a playlist per channel name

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

async function getManifest(name: string): Promise<string> {
  const now = Date.now() / 1000;
  const ent = manifestCache.get(name);
  if (ent && now - ent.at < MANIFEST_TTL) return ent.text;
  const playerUrl =
    `https://cdnlivetv.tv/api/v1/channels/player/` +
    `?name=${encodeURIComponent(name)}&code=&user=cdnlivetv&plan=free`;
  const html = (await fetchBuf(playerUrl, "https://daddylive.day/")).toString("utf-8");
  const playlistUrl = extractCdnLiveTvM3u8(html);
  if (!playlistUrl) throw new Error("player page gave no stream URL (channel may not exist)");
  const text = (await fetchBuf(playlistUrl, undefined)).toString("utf-8");
  if (!text.includes("#EXTM3U")) throw new Error("upstream manifest did not parse");
  // Resolve relative segment lines against the playlist URL, then rewrite
  // them to go through this resolver.
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      out.push(line);
    } else {
      const abs = new URL(line, playlistUrl).toString();
      out.push("/cdnlive-seg?u=" + encodeURIComponent(abs));
    }
  }
  const rewritten = out.join("\n") + "\n";
  manifestCache.set(name, { at: now, text: rewritten });
  return rewritten;
}

function sendBuf(res: ServerResponse, status: number, body: Buffer, contentType: string): void {
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": body.byteLength, "Cache-Control": "no-cache" });
  res.end(body);
}

/** GET /cdnlive?name=<channel name> — live playlist with segments rewritten to /cdnlive-seg */
export async function handleCdnliveLive(res: ServerResponse, name: string): Promise<void> {
  try {
    const text = await getManifest(name);
    sendBuf(res, 200, Buffer.from(text), "application/vnd.apple.mpegurl");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}

/** GET /cdnlive-seg?u=<absolute cdnlivetv segment url> — one MPEG-TS segment */
export async function handleCdnliveSegment(res: ServerResponse, segUrl: string | null): Promise<void> {
  try {
    if (!segUrl) {
      sendBuf(res, 400, Buffer.from("missing ?u= segment url\n"), "text/plain; charset=utf-8");
      return;
    }
    const ts = await fetchBuf(segUrl, undefined, 60000);
    if (!ts.length || ts[0] !== 0x47) throw new Error("upstream segment is not MPEG-TS");
    sendBuf(res, 200, ts, "video/mp2t");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}
