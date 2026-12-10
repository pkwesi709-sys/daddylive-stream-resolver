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
 * so the playlist rewrites each segment to /seg.ts?u=<png url>.
 */
import { inflateSync } from "node:zlib";
import type { ServerResponse } from "node:http";

const MANIFEST_TTL = 30; // seconds to cache a manifest (token lives 60-600s)
const SEG_CACHE_MAX = 32;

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

// --- manifest cache ---
const manifestCache = new Map<string, { at: number; text: string }>();

async function getManifest(channel: string): Promise<string> {
  const now = Date.now() / 1000;
  const ent = manifestCache.get(channel);
  if (ent && now - ent.at < MANIFEST_TTL) return ent.text;
  const referer = `https://matchora.pro/embed/channel/${channel}`;
  const html = (await fetchBuf(`https://matchora.pro/embed/channel/${channel}`, "https://daddylive.day/")).toString("utf-8");
  const mPP = html.match(/var PP="([^"]+)"/);
  const mFX = html.match(/\bFX="([^"]+)"/);
  if (!mPP || !mFX) throw new Error("embed page gave no PP/FX (channel may not exist)");
  const playUrl =
    `https://matchora.pro/api/play/${channel}` +
    `?fx=${encodeURIComponent(mFX[1])}&pp=${encodeURIComponent(mPP[1])}`;
  const d = JSON.parse((await fetchBuf(playUrl, referer)).toString("utf-8")) as {
    ready?: boolean;
    url?: string;
    reason?: string;
  };
  if (!d.ready || !d.url) throw new Error(`channel not ready: ${d.reason || "no stream URL"}`);
  const text = (await fetchBuf(d.url, referer)).toString("utf-8");
  if (!text.includes("#EXTM3U")) throw new Error("upstream manifest did not parse");
  manifestCache.set(channel, { at: now, text });
  return text;
}

function rewriteManifest(text: string): string {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      out.push(line);
    } else {
      out.push("/seg.ts?u=" + encodeURIComponent(line));
    }
  }
  return out.join("\n") + "\n";
}

// --- segment cache (one in-flight fetch per URL) ---
const segCache = new Map<string, Buffer>();
const segInflight = new Map<string, Promise<Buffer>>();

async function getSegment(pngUrl: string): Promise<Buffer> {
  const hit = segCache.get(pngUrl);
  if (hit) return hit;
  let p = segInflight.get(pngUrl);
  if (!p) {
    p = (async () => {
      const png = await fetchBuf(pngUrl, "https://matchora.pro/embed/channel/", 60000);
      const ts = unwrapPng(png);
      if (!ts.length || ts[0] !== 0x47) throw new Error("unwrapped data is not MPEG-TS");
      if (segCache.size >= SEG_CACHE_MAX) segCache.clear();
      segCache.set(pngUrl, ts);
      return ts;
    })();
    segInflight.set(pngUrl, p);
    p.finally(() => segInflight.delete(pngUrl));
  }
  return p;
}

function sendBuf(res: ServerResponse, status: number, body: Buffer, contentType: string): void {
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": body.byteLength, "Cache-Control": "no-cache" });
  res.end(body);
}

/** GET /live/<channel>.m3u8 — live playlist with segments rewritten to /seg.ts */
export async function handleMatchoraLive(res: ServerResponse, channel: string): Promise<void> {
  try {
    const text = await getManifest(channel);
    sendBuf(res, 200, Buffer.from(rewriteManifest(text)), "application/vnd.apple.mpegurl");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}

/** GET /seg.ts?u=<png url> — one unwrapped MPEG-TS segment */
export async function handleMatchoraSegment(res: ServerResponse, pngUrl: string | null): Promise<void> {
  try {
    if (!pngUrl) {
      sendBuf(res, 400, Buffer.from("missing ?u= png url\n"), "text/plain; charset=utf-8");
      return;
    }
    const ts = await getSegment(pngUrl);
    sendBuf(res, 200, ts, "video/mp2t");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sendBuf(res, 503, Buffer.from(`upstream unavailable: ${msg}\n`), "text/plain; charset=utf-8");
  }
}
