/**
 * pw_access.js - PW App Kit v2 client for browser, Node, Vercel, and edge apps.
 *
 * The app ships no provider keys. All paid provider calls go through the PW
 * proxy, which verifies the signed-in PW user, checks the app whitelist, calls
 * the provider with proxy-held keys, and writes trusted raw usage logs.
 *
 * Usage logging model:
 *   - One successful proxy/provider call is recorded by the proxy. You do not
 *     log anything yourself.
 *   - The proxy ROLLS UP those calls server-side into one row per
 *     (task, app, user, file, model) and the cost sheet reads the finished
 *     rows. Apps and dashboards no longer combine raw rows themselves.
 *   - ALWAYS pass a task_id. It is the only thing tying a job's calls
 *     together; without one the job's volume cannot be totalled at all.
 *   - `count` = what THIS call processed. See CONNECT-TO-PW-PROXY.md section 6.
 *   - `filename` = the user's input file (never a step name); `input_unit` =
 *     the tool's Unit in the Key Map; no new input -> leave `count` blank.
 */

export const APP_NAME = "Question Modifier";
// PW App Kit release with the app’s request-scoped sessions and deadlines.
export const KIT_VERSION = "2026-11-27.1";
export const PROXY_BASE_URL = "https://pw-apps-proxy.vercel.app";

const TIMEOUT_MS = 30_000;
const AI_TIMEOUT_MS = 240_000;
const LARGE_REQUEST_CHARS = 3_500_000;

/** status: the proxy's HTTP status (undefined when no reply came back), so an
 *  app can tell "busy, try later" (429/529) from "budget used up" (422) from a
 *  bad request (400). retryAfter: the server's wait hint in seconds, if any. */
export class PWAccessError extends Error {
  constructor(message, { status, retryAfter, provider = "" } = {}) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
    this.provider = provider;
  }
}

// Optional settings, changed in the app's own code (never in this file):
//   import { settings } from "./pw_access.js";
//   settings.capacityRetries = 4;   // retry "busy" replies up to 4 times
// capacityRetries (default 0 = off): a call answered 429 (rate limited; a
// used-up key budget comes back as 422 and is never retried) or 529 (model
// overloaded) was REJECTED before anything ran, so retrying it never bills
// twice. Waits are jittered and honour Retry-After. Each app decides.
export const settings = { capacityRetries: 0 };
const CAPACITY_STATUSES = new Set([429, 529]);
const CAPACITY_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;

function retryAfterSeconds(r) {
  const header = r.headers.get("Retry-After");
  if (!header) return undefined;
  const v = Number(header);
  return Number.isFinite(v) && v >= 0 ? Math.min(v, MAX_BACKOFF_MS / 1000) : undefined;
}

function backoffMs(r, attempt) {
  const told = retryAfterSeconds(r);
  if (told !== undefined) return told * 1000;
  return Math.min(CAPACITY_BACKOFF_MS * 2 ** attempt * (0.75 + Math.random() * 0.5), MAX_BACKOFF_MS);
}

// LOCAL: a dev-only override (set by /api/diag/jee-compare) lets slow
// high-effort models be measured past the 4-minute cap. Read per call.
function aiTimeoutCap() {
  const env = globalThis.process?.env || {};
  const override = Number(env.PW_AI_TIMEOUT_MS);
  return env.NODE_ENV !== "production" && Number.isFinite(override) && override > 0 ? override : AI_TIMEOUT_MS;
}

function aiTimeout(value) {
  const cap = aiTimeoutCap();
  const timeout = Number(value);
  // Every helper defaults timeout_ms to AI_TIMEOUT_MS; that default means "the cap".
  return Number.isFinite(timeout) && timeout > 0 && timeout !== AI_TIMEOUT_MS ? Math.min(Math.floor(timeout), cap) : cap;
}

export function newTaskId(prefix = "task") {
  const safe = String(prefix || "task").replace(/[^a-zA-Z0-9_-]/g, "") || "task";
  const c = globalThis.crypto;
  const id = c?.randomUUID
    ? c.randomUUID().replace(/-/g, "")
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `${safe}-${id}`;
}

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function resolveToken(googleToken) {
  return typeof googleToken === "function" ? await googleToken() : googleToken;
}

// A warm serverless instance serves many users. A single module-global session
// pass would therefore let the next request reuse the previous user's proxy
// identity. Provider functions are request/user scoped, so cache against their
// identity without retaining raw Google-token strings in memory.
const sessionPasses = new WeakMap();

function sessionState(googleToken) {
  if (typeof googleToken !== "function") return { token: "", expiry: 0, pending: null };
  let state = sessionPasses.get(googleToken);
  if (!state) {
    state = { token: "", expiry: 0, pending: null };
    sessionPasses.set(googleToken, state);
  }
  return state;
}

async function timedFetch(url, init, timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    requestSignal.throwIfAborted();
    return await fetch(url, { ...init, signal: requestSignal });
  } finally {
    clearTimeout(timer);
  }
}

function postOnce(path, token, body, timeoutMs, signal) {
  return timedFetch(`${PROXY_BASE_URL}${path}`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ ...body, pw_kit: `js/${KIT_VERSION}` }),
  }, timeoutMs, signal);
}

async function authToken(googleToken, state, rejectedToken) {
  if (rejectedToken !== undefined && state.token === rejectedToken) {
    state.token = "";
    state.expiry = 0;
  }
  if (state.pending) return await state.pending;
  if (state.token && Date.now() < state.expiry - 60_000) return state.token;

  const mint = async () => {
    const google = await resolveToken(googleToken);
    try {
      const r = await postOnce("/api/session", google, {}, TIMEOUT_MS);
      if (r.status === 200) {
        const data = await r.json();
        if (data.session_token) {
          state.token = data.session_token;
          state.expiry = Number(data.expires_at_ms) || 0;
          return state.token;
        }
      }
    } catch {
      // Network blip: fall back to the Google token for this call.
    }
    return google;
  };

  // Coalesce simultaneous calls made with the same request-scoped provider.
  state.pending = mint();
  try {
    return await state.pending;
  } finally {
    state.pending = null;
  }
}

async function waitForRetry(delay, signal) {
  signal?.throwIfAborted();
  let timer, abort;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(resolve, delay);
      abort = () => reject(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function postJSON(path, googleToken, body, timeoutMs, signal) {
  const state = sessionState(googleToken);
  const retries = Math.max(0, Math.floor(Number(settings.capacityRetries) || 0));
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const token = await authToken(googleToken, state);
    let r = await postOnce(path, token, body, timeoutMs, signal);
    if (r.status === 401) {
      signal?.throwIfAborted();
      r = await postOnce(path, await authToken(googleToken, state, token), body, timeoutMs, signal);
    }
    if (!CAPACITY_STATUSES.has(r.status) || attempt >= retries) return r;
    const wait = backoffMs(r, attempt);
    console.log(`[pw_access] ${path}: ${r.status === 529 ? "the model is overloaded" : "rate limited"}, `
      + `waiting ${Math.round(wait / 1000)}s then retrying (${retries - attempt - 1} retries left)`);
    await waitForRetry(wait, signal);
  }
}

export async function checkAllowedStatus(googleToken, app = APP_NAME) {
  if (!googleToken) return "denied";
  try {
    const r = await postJSON("/api/allowlist", googleToken, { app }, TIMEOUT_MS);
    if (r.status === 200) return (await r.json()).allowed ? "allowed" : "denied";
    if (r.status === 403) return "denied";
    return "error";
  } catch {
    return "error";
  }
}

export async function checkAllowed(googleToken, app = APP_NAME) {
  return (await checkAllowedStatus(googleToken, app)) === "allowed";
}

export async function logUsage(
  googleToken,
  { filename, input_unit, count, items, task_id = "", taskId = "", video_duration = "", app = APP_NAME }
) {
  try {
    const r = await postJSON(
      "/api/usage-log",
      googleToken,
      { app, filename, input_unit, count, items, task_id: task_id || taskId, video_duration },
      TIMEOUT_MS,
    );
    return r.status === 200 ? await r.json() : null;
  } catch {
    return null;
  }
}

export class UsageSession {
  constructor(
    googleToken,
    {
      filename = "",
      input_unit = "",
      count = null,
      video_duration = "",
      app = APP_NAME,
      task_id = "",
      taskId = "",
    } = {},
  ) {
    this.token = googleToken;
    this.task_id = task_id || taskId || newTaskId();
    this.filename = filename;
    this.input_unit = input_unit;
    this.count = count;
    this.video_duration = video_duration;
    this.app = app;
  }
  add() {
    return null;
  }
  async flush() {
    return {
      ok: true,
      task_id: this.task_id,
      note: "raw provider calls already logged by proxy",
    };
  }
}

function applyTaskContext(body, session = null, taskIdValue = "") {
  let id = taskIdValue;
  if (session) {
    if (!id) id = session.task_id || "";
    if (body.app === APP_NAME && session.app && session.app !== APP_NAME) body.app = session.app;
    for (const key of ["filename", "input_unit", "video_duration"]) {
      if (!body[key] && session[key]) body[key] = session[key];
    }
    if ((body.count == null || body.count === "") && session.count != null) body.count = session.count;
  }
  if (id) body.task_id = id;
}

async function raiseProxyError(name, r) {
  if (r.status === 200) return;
  // With retries off the message stays exactly as it always was.
  const retries = Math.max(0, Math.floor(Number(settings.capacityRetries) || 0));
  if (CAPACITY_STATUSES.has(r.status) && retries > 0) {
    throw new PWAccessError(
      `The ${name} model ${r.status === 529 ? "is busy right now" : "is rate limiting us"} and did not recover `
      + `after ${retries + 1} attempts. Nothing is wrong with the input - try again in a few minutes.`,
      { status: r.status, retryAfter: retryAfterSeconds(r), provider: name });
  }
  throw new PWAccessError(`${name} proxy ${r.status}: ${(await r.text()).slice(0, 300)}`,
    { status: r.status, provider: name });
}

async function uploadLargeJson(googleToken, app, request, providerName, timeoutMs, signal) {
  const requestJson = JSON.stringify(request);
  if (requestJson.length <= LARGE_REQUEST_CHARS) return "";

  const up = await postJSON("/api/gemini/upload-url", googleToken, { app }, TIMEOUT_MS, signal);
  if (up.status !== 200) {
    throw new PWAccessError(`${providerName} upload-url ${up.status}: ${(await up.text()).slice(0, 300)}`);
  }
  const { upload_url } = await up.json();
  const pr = await timedFetch(upload_url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: requestJson,
  }, timeoutMs, signal);
  if (pr.status !== 200) {
    throw new PWAccessError(`${providerName} upload ${pr.status}: ${(await pr.text()).slice(0, 300)}`);
  }
  return (await pr.json()).url || "";
}

// ---------------------------------------------------------------------------
// Media offload. Vercel bills every byte an app sends INTO the proxy, so
// pushing base64 images, PDFs and video *through* it is the largest line on the
// hosting bill. We upload the raw bytes once, straight to the proxy's private
// Google storage bucket, and send only a link:
//   Gemini       reads the file from Google storage itself
//   GPT, Claude  the proxy fetches it from storage (not billed as transfer)
// Files delete themselves after 7 days. Apps change nothing — keep sending
// inline data as before and this swaps it underneath. With an older proxy, or
// on any failure, the request goes inline exactly as before.
// ---------------------------------------------------------------------------
const MEDIA_OFFLOAD_MIN_BYTES = 40_000;    // real payloads are many small crops
const MEDIA_OFFLOAD_MIN_TOTAL = 300_000;   // two round trips per part must be worth it
const MEDIA_OFFLOAD_MAX_PARTS = 24;        // bound the added latency
const MEDIA_UPLOAD_WORKERS = 6;
// What Google storage takes. Gemini reads all of these; GPT and Claude take the
// images and PDFs.
const STORAGE_TYPES = new Set([
  "application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif",
  "video/mp4", "video/quicktime", "video/webm", "video/mpeg",
  "audio/mpeg", "audio/wav", "audio/mp4", "audio/aac", "audio/ogg", "audio/flac",
]);
const IMAGE_PDF_TYPES = new Set(["application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif"]);
// The older proxy store (Vercel Blob): Gemini only, used when the proxy has no
// storage route yet, and only for these types.
const OFFLOADABLE = new Set(["application/pdf", "image/png", "image/jpeg", "image/webp"]);
const DATA_URL = /^data:([\w/+.-]+);base64,([\s\S]*)$/;
let storageRouteMissing = false;

/** One line so an offload that does nothing is visible instead of silent. */
function offloadNote(msg) {
  try { console.log(`[pw_access] media offload: ${msg}`); } catch { /* ignore */ }
}

function b64ToBytes(b64) {
  if (typeof Buffer !== "undefined") return Buffer.from(b64, "base64");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Same bytes again (the same video in two calls of one question): reuse the
// earlier upload instead of sending the file again. That saves the upload and
// gives the provider the same gs:// link every time, which its cache needs.
// Files delete themselves after 7 days, so a link is reused for 24 hours only.
const UPLOAD_REUSE_MS = 24 * 3600 * 1000;
const UPLOAD_REUSE_MAX = 2000;
const recentUploads = new Map();   // key -> { gsUri, at }, oldest first

/** app|type|sha256 of the bytes, or "" where this runtime has no SHA-256. */
async function uploadKey(app, bytes, contentType) {
  try {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle) return "";
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
    let hex = "";
    for (const b of digest) hex += b.toString(16).padStart(2, "0");
    return `${app}|${contentType}|${hex}`;
  } catch (_) {
    return "";
  }
}

/** The gs:// link of an earlier upload of the same bytes, or "". */
function reusableUpload(key) {
  const hit = key && recentUploads.get(key);
  if (hit && Date.now() - hit.at < UPLOAD_REUSE_MS) return hit.gsUri;
  if (hit) recentUploads.delete(key);
  return "";
}

function rememberUpload(key, gsUri) {
  if (!key) return;
  recentUploads.delete(key);
  recentUploads.set(key, { gsUri, at: Date.now() });   // time of the UPLOAD
  while (recentUploads.size > UPLOAD_REUSE_MAX) {
    recentUploads.delete(recentUploads.keys().next().value);
  }
}

/** Upload one file straight to Google storage; return its gs:// link, or ""
 *  when the proxy has no storage route (older proxy) or the upload fails.
 *  The same bytes uploaded in the last 24 hours get the earlier link back. */
async function uploadToStorage(googleToken, app, bytes, contentType, signal, key) {
  if (key === undefined) key = await uploadKey(app, bytes, contentType);
  const earlier = reusableUpload(key);
  if (earlier) return earlier;
  if (storageRouteMissing) return "";
  const up = await postJSON("/api/files/upload-url", googleToken,
    { app, content_type: contentType }, TIMEOUT_MS, signal);
  if (up.status === 404) { storageRouteMissing = true; return ""; }  // older proxy
  if (up.status !== 200) return "";
  const info = await up.json();
  if (!info.gs_uri) return "";
  const pr = await timedFetch(info.upload_url, {
    method: "PUT", headers: { "Content-Type": contentType }, body: bytes,
  }, TIMEOUT_MS, signal);
  if (pr.status !== 200 && pr.status !== 201) {
    offloadNote(`storage upload failed ${pr.status}: ${(await pr.text()).slice(0, 120)}`);
    return "";
  }
  rememberUpload(key, info.gs_uri);
  return info.gs_uri;
}

/** Upload one file to the older proxy store (Gemini fallback). */
async function uploadMedia(googleToken, app, bytes, contentType, signal) {
  const up = await postJSON("/api/gemini/upload-url", googleToken,
    { app, content_type: contentType }, TIMEOUT_MS, signal);
  if (up.status !== 200) return "";
  const info = await up.json();
  if (!info.pathname) return "";
  const pr = await timedFetch(info.upload_url, {
    method: "PUT", headers: { "Content-Type": contentType }, body: bytes,
  }, TIMEOUT_MS, signal);
  if (pr.status !== 200) {
    throw new PWAccessError(`media upload ${pr.status}: ${(await pr.text()).slice(0, 200)}`);
  }
  // The store returns where the object actually landed; that can differ from the
  // pathname we requested. uploadLargeJson has always used this value.
  let body = {};
  try { body = await pr.json(); } catch { /* non-JSON */ }
  return body.url || body.pathname || info.pathname;
}

/** `found` lists every inline media part as { bytes, mime, apply }. Uploads the
 *  ones worth moving (size rules above), several at a time, and calls
 *  apply(ref) with { gs_uri | pathname, mime_type }. Returns how many moved.
 *  A part that cannot be moved stays inline unless the call deadline expires. */
async function offloadAll(googleToken, app, found, label, signal, blobFallback = false) {
  const small = found.filter((f) => f.bytes.length < MEDIA_OFFLOAD_MIN_BYTES).length;
  let cands = found.filter((f) => f.bytes.length >= MEDIA_OFFLOAD_MIN_BYTES);
  if (!cands.length) {
    if (small) offloadNote(`${label}: nothing offloaded — ${small} media part(s) below ${MEDIA_OFFLOAD_MIN_BYTES / 1000} KB`);
    return 0;
  }
  const total = cands.reduce((n, c) => n + c.bytes.length, 0);
  if (total < MEDIA_OFFLOAD_MIN_TOTAL) {
    offloadNote(`${label}: skipped — only ${Math.round(total / 1024)} KB of media, below the ${Math.round(MEDIA_OFFLOAD_MIN_TOTAL / 1024)} KB floor`);
    return 0;
  }
  // Biggest first, so a capped request still sheds the most bytes.
  cands.sort((a, b) => b.bytes.length - a.bytes.length);
  if (cands.length > MEDIA_OFFLOAD_MAX_PARTS) {
    offloadNote(`${label}: capping at ${MEDIA_OFFLOAD_MAX_PARTS} of ${cands.length} parts to bound latency`);
    cands = cands.slice(0, MEDIA_OFFLOAD_MAX_PARTS);
  }

  let reused = 0;
  const store = async (c) => {
    try {
      const key = await uploadKey(app, c.bytes, c.mime);
      if (reusableUpload(key)) reused++;
      const gsUri = await uploadToStorage(googleToken, app, c.bytes, c.mime, signal, key);
      if (gsUri) return { gs_uri: gsUri, mime_type: c.mime };
      if (blobFallback && OFFLOADABLE.has(c.mime)) {
        const pathname = await uploadMedia(googleToken, app, c.bytes, c.mime, signal);
        if (pathname) return { pathname, mime_type: c.mime };
      }
    } catch (e) {
      signal?.throwIfAborted();
      offloadNote(`${label}: a part stayed inline after an error: ${e.message}`);
    }
    return null;
  };
  const refs = [];
  for (let i = 0; i < cands.length; i += MEDIA_UPLOAD_WORKERS) {
    refs.push(...await Promise.all(cands.slice(i, i + MEDIA_UPLOAD_WORKERS).map(store)));
  }
  let moved = 0, bytes = 0, where = "";
  cands.forEach((c, i) => {
    if (!refs[i]) return;
    c.apply(refs[i]);
    moved++; bytes += c.bytes.length;
    where = where || (refs[i].gs_uri ? "Google storage" : "the proxy store");
  });
  offloadNote(moved
    ? `${label}: offloaded ${moved} part(s), ${Math.round(bytes / 1024)} KB now read from ${where}${reused ? ` (${reused} reused an earlier upload)` : ""}`
    : `${label}: nothing offloaded (older proxy or upload failed); sending inline as before`);
  return moved;
}

/** Gemini: replace large inlineData parts with file_ref parts. */
async function offloadMediaParts(googleToken, app, request, signal) {
  const contents = (request || {}).contents || [];
  if (!contents.length) return request;
  try {
    const out = JSON.parse(JSON.stringify(contents));
    const found = [];
    for (const content of out) {
      for (const part of content.parts || []) {
        const blob = (part || {}).inlineData || (part || {}).inline_data;
        if (!blob || !blob.data) continue;
        const mime = blob.mimeType || blob.mime_type || "";
        if (!STORAGE_TYPES.has(mime)) continue;
        found.push({
          bytes: b64ToBytes(blob.data), mime,
          apply: (ref) => { delete part.inlineData; delete part.inline_data; part.file_ref = ref; },
        });
      }
    }
    if (!(await offloadAll(googleToken, app, found, "gemini", signal, true))) return request;
    return { ...request, contents: out };
  } catch (e) {
    signal?.throwIfAborted();
    offloadNote(`gemini: fell back to inline after an error: ${e.message}`);
    return request;
  }
}

/** Claude: base64 image/document sources become gs:// url sources. */
async function offloadClaudeMedia(googleToken, app, request, signal) {
  const messages = (request || {}).messages || [];
  try {
    const out = JSON.parse(JSON.stringify(messages));
    const found = [];
    for (const m of out) {
      if (!m || !Array.isArray(m.content)) continue;
      for (const part of m.content) {
        const src = (part || {}).source || {};
        if (!["image", "document"].includes(part.type) || src.type !== "base64") continue;
        if (!IMAGE_PDF_TYPES.has(src.media_type) || !src.data) continue;
        found.push({
          bytes: b64ToBytes(src.data), mime: src.media_type,
          apply: (ref) => { part.source = { type: "url", url: ref.gs_uri }; },
        });
      }
    }
    if (!(await offloadAll(googleToken, app, found, "claude", signal))) return request;
    return { ...request, messages: out };
  } catch (e) {
    signal?.throwIfAborted();
    offloadNote(`claude: fell back to inline after an error: ${e.message}`);
    return request;
  }
}

/** GPT: data-URL images and PDF files become gs:// links. */
async function offloadOpenAIMedia(googleToken, app, request, signal) {
  const messages = (request || {}).messages || [];
  try {
    const out = JSON.parse(JSON.stringify(messages));
    const found = [];
    for (const m of out) {
      if (!m || !Array.isArray(m.content)) continue;
      for (const part of m.content) {
        if (part && part.type === "image_url") {
          const d = DATA_URL.exec(((part.image_url || {}).url) || "");
          if (!d || !IMAGE_PDF_TYPES.has(d[1])) continue;
          found.push({
            bytes: b64ToBytes(d[2]), mime: d[1],
            apply: (ref) => { part.image_url = { ...part.image_url, url: ref.gs_uri }; },
          });
        } else if (part && part.type === "file") {
          const f = part.file || {};
          const d = DATA_URL.exec(f.file_data || "");
          if (!d || !IMAGE_PDF_TYPES.has(d[1])) continue;
          found.push({
            bytes: b64ToBytes(d[2]), mime: d[1],
            apply: (ref) => { part.file = { file_id: ref.gs_uri, ...(f.filename ? { filename: f.filename } : {}) }; },
          });
        }
      }
    }
    if (!(await offloadAll(googleToken, app, found, "gpt", signal))) return request;
    return { ...request, messages: out };
  } catch (e) {
    signal?.throwIfAborted();
    offloadNote(`gpt: fell back to inline after an error: ${e.message}`);
    return request;
  }
}

// Media negotiation, uploads and generation share the caller's time budget.
async function withRequestDeadline(timeoutMs, run) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function generateWithMedia(googleToken, body, provider, endpoint, offload, timeoutMs) {
  return withRequestDeadline(timeoutMs, async (signal) => {
    body.request = await offload(googleToken, body.app, body.request, signal);
    const blobUrl = await uploadLargeJson(googleToken, body.app, body.request, provider, timeoutMs, signal);
    if (blobUrl) {
      delete body.request;
      body.request_blob_url = blobUrl;
    }
    const response = await postJSON(endpoint, googleToken, body, timeoutMs, signal);
    await raiseProxyError(provider, response);
    return await response.json();
  });
}

export async function geminiGenerate(
  googleToken,
  {
    model,
    request,
    filename = "",
    input_unit = "",
    count = /** @type {number | null} */ (null),
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
    timeout_ms = AI_TIMEOUT_MS,
  },
) {
  const body = { app, model, request, filename, input_unit, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  return generateWithMedia(googleToken, body, "gemini", "/api/gemini/generate", offloadMediaParts, aiTimeout(timeout_ms));
}

export async function mathpixOcr(
  googleToken,
  { request, filename = "", count = 1, task_id = "", taskId = "", video_duration = "", app = APP_NAME, session = null, timeout_ms = AI_TIMEOUT_MS },
) {
  const body = { app, request, filename, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  const timeout = aiTimeout(timeout_ms);
  return withRequestDeadline(timeout, async (signal) => {
    const sent = await offloadMathpixSrc(googleToken, body.app, request, signal);
    let r = await postJSON("/api/mathpix/ocr", googleToken, { ...body, request: sent }, timeout, signal);
    if (sent !== request && await mathpixNeedsInlineRetry(r)) {
      offloadNote("mathpix: proxy cannot read storage yet, sent inline");
      r = await postJSON("/api/mathpix/ocr", googleToken, body, timeout, signal);
    }
    await raiseProxyError("mathpix", r);
    return await r.json();
  });
  await raiseProxyError("mathpix", r);
  return await r.json();
}

const MATHPIX_IMAGE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([\s\S]*)$/;

/** The request with a big data: URI `src` swapped for a gs:// link, or the
 *  same object unchanged (small image, URL src, or upload failed). */
async function offloadMathpixSrc(googleToken, app, request, signal) {
  try {
    const src = request && typeof request.src === "string" ? request.src : "";
    const m = MATHPIX_IMAGE.exec(src);
    if (!m) return request;
    // base64 is 4/3 of the bytes; skip decoding small images entirely.
    if (Math.floor(m[2].length * 3 / 4) < MEDIA_OFFLOAD_MIN_TOTAL) return request;
    const bytes = b64ToBytes(m[2]);
    const gsUri = await uploadToStorage(googleToken, app, bytes, m[1], signal);
    if (!gsUri) return request;
    offloadNote(`mathpix: 1 image (${Math.round(bytes.length / 1024)} KB) sent via storage`);
    return { ...request, src: gsUri };
  } catch (e) {
    signal?.throwIfAborted();
    offloadNote(`mathpix: kept inline (${e && e.message})`);
    return request;
  }
}

/** True when the proxy did not read the storage link itself (older proxy) and
 *  the call failed or Mathpix could not fetch the image. */
async function mathpixNeedsInlineRetry(r) {
  if (r.status === 422 || CAPACITY_STATUSES.has(r.status)) return false;
  let data;
  try { data = await r.clone().json(); } catch { return r.status !== 200; }
  if (!data || typeof data !== "object" || data.src_from_storage) return false;
  const result = data.result && typeof data.result === "object" ? data.result : {};
  return r.status !== 200 || Boolean(result.error);
}

export async function sarvamTts(
  googleToken,
  { request, filename = "", count = null, task_id = "", taskId = "", video_duration = "", app = APP_NAME, session = null, timeout_ms = AI_TIMEOUT_MS },
) {
  const body = { app, request, filename, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  const r = await postJSON("/api/sarvam/tts", googleToken, body, aiTimeout(timeout_ms));
  await raiseProxyError("sarvam", r);
  return await r.json();
}

/**
 * Call a Sarvam chat model through the proxy.
 *
 * `request` is the raw Sarvam chat body - OpenAI-compatible, so
 * { messages: [...], temperature: 0.2, max_tokens: 2048 }. It is sent
 * unchanged and the reply comes back unchanged under result.result.
 *
 * Models: sarvam-105b (default), gemma4, glm5.3, glm5.3-flash,
 * deepseekv4.1-flash. api_version "v2" opts into Sarvam's beta API and needs
 * beta access on the account; leave it at "v1" unless you know otherwise.
 *
 * Streaming is not supported - the proxy answers with one JSON object.
 */
export async function sarvamChat(
  googleToken,
  {
    request,
    model = "sarvam-105b",
    api_version = "v1",
    apiVersion = "",
    filename = "",
    input_unit = "",
    count = null,
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
  },
) {
  const body = {
    app, model, api_version: apiVersion || api_version,
    request, filename, input_unit, count, video_duration,
  };
  applyTaskContext(body, session, task_id || taskId);
  const blobUrl = await uploadLargeJson(googleToken, body.app, request, "sarvam");
  if (blobUrl) {
    delete body.request;
    body.request_blob_url = blobUrl;
  }
  const r = await postJSON("/api/sarvam/chat", googleToken, body, AI_TIMEOUT_MS);
  await raiseProxyError("sarvam", r);
  return await r.json();
}

export async function elevenLabsTts(
  googleToken,
  {
    voice_id,
    request,
    output_format = "mp3_44100_128",
    filename = "",
    count = null,
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
    timeout_ms = AI_TIMEOUT_MS,
  },
) {
  const body = { app, voice_id, request, output_format, filename, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  const r = await postJSON("/api/elevenlabs/tts", googleToken, body, aiTimeout(timeout_ms));
  await raiseProxyError("elevenlabs", r);
  return await r.json();
}

// Over this, an inline clip would brush Vercel's ~4.5 MB inbound body cap once
// base64 adds its third, so we refuse instead of letting it fail as a 413.
const INLINE_AUDIO_LIMIT = 3 * 1024 * 1024;

function bytesToB64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let bin = "";
  const u8 = new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin);
}

/**
 * One caller-supplied clip -> a reference the proxy accepts.
 *
 * This module stays isomorphic (browser, Node, edge), so it never reads from
 * disk: pass a File/Blob, or { bytes, mime_type }, or a reference already
 * shaped for the proxy ({ gs_uri } / { audio_base64, mime_type }). A Node
 * caller reads the file itself and passes the bytes.
 *
 * The storage link is preferred every time — those bytes go straight to the
 * bucket and are never billed as Vercel origin transfer. Inline base64 is only
 * a fallback for a small clip against an older proxy.
 */
async function audioRef(googleToken, app, item, label) {
  let bytes;
  let mime = "";
  let name = "";

  if (item && typeof item === "object" && (item.gs_uri || item.audio_base64)) {
    return item;                                   // already a proxy reference
  }
  if (typeof Blob !== "undefined" && item instanceof Blob) {
    bytes = new Uint8Array(await item.arrayBuffer());
    mime = item.type || "";
    name = item.name || "";
    if (!mime) throw new PWAccessError(`${label}: this Blob has no type — set it, or pass { bytes, mime_type }`);
  } else if (item && typeof item === "object" && item.bytes) {
    bytes = item.bytes;
    mime = item.mime_type || "";
    name = item.filename || "";
    if (!mime) throw new PWAccessError(`${label}: 'mime_type' is required with 'bytes'`);
  } else {
    throw new PWAccessError(
      `${label}: pass a File/Blob, { bytes, mime_type }, or { gs_uri } — `
      + "this module cannot read file paths",
    );
  }

  const gsUri = await uploadToStorage(googleToken, app, bytes, mime);
  if (gsUri) return { gs_uri: gsUri, mime_type: mime, ...(name ? { filename: name } : {}) };

  const size = bytes.byteLength ?? bytes.length ?? 0;
  if (size > INLINE_AUDIO_LIMIT) {
    throw new PWAccessError(
      `${label}: ${(size / 1048576).toFixed(1)} MB cannot be sent inline and the `
      + "proxy storage route is unavailable — update the proxy",
    );
  }
  offloadNote(`${label}: storage unavailable, sending ${size} bytes inline`);
  return {
    audio_base64: bytesToB64(bytes),
    mime_type: mime,
    ...(name ? { filename: name } : {}),
  };
}

/** Upload one audio clip to Google storage and return its gs:// link.
 *  Exported for apps that want to upload once and reuse the link. */
export async function uploadAudio(googleToken, { audio, app = APP_NAME }) {
  const ref = await audioRef(googleToken, app, audio, "audio");
  if (!ref.gs_uri) throw new PWAccessError("proxy storage upload failed — cannot send this clip");
  return ref.gs_uri;
}

/**
 * Find the closest Voice Library matches for a reference clip.
 *
 * Returns the upstream body under `.result`: { voices: [...], has_more }. Each
 * voice has a voice_id and a preview_url, so you can audition candidates and
 * then pass the chosen voice_id to elevenLabsTts().
 *
 * similarity_threshold is 0-2 and SMALLER means more similar; top_k is 1-100.
 */
export async function elevenLabsSimilarVoices(
  googleToken,
  {
    audio,
    similarity_threshold = null,
    top_k = null,
    filename = "",
    task_id = "",
    taskId = "",
    app = APP_NAME,
    session = null,
  },
) {
  const ref = await audioRef(googleToken, app, audio, "audio");
  const body = {
    app,
    audio: ref,
    similarity_threshold,
    top_k,
    filename: filename || ref.filename || "",
  };
  applyTaskContext(body, session, task_id || taskId);
  const r = await postJSON("/api/elevenlabs/similar-voices", googleToken, body, AI_TIMEOUT_MS);
  await raiseProxyError("elevenlabs", r);
  return await r.json();
}

/**
 * Create an Instant Voice Clone in PW's ElevenLabs workspace.
 *
 * `files` is one clip or an array of them (File/Blob, { bytes, mime_type }, or
 * { gs_uri }). `consent` must say whose voice this is and who confirmed they
 * agreed; the proxy records both against the new voice_id:
 *
 *   consent: { speaker: "Atul Kumar (Physics faculty)",
 *              authorized_by: "atul.kumar@pw.live" }
 *
 * Returns { voice_id, requires_verification, ... }. CHECK requires_verification
 * before using the voice: when it is true, ElevenLabs will not synthesise with
 * it until it has been verified in the dashboard, and elevenLabsTts() will
 * fail. The response then carries a `note` saying so.
 */
export async function elevenLabsAddVoice(
  googleToken,
  {
    name,
    files,
    consent,
    description = "",
    labels = null,
    remove_background_noise = null,
    filename = "",
    task_id = "",
    taskId = "",
    app = APP_NAME,
    session = null,
  },
) {
  const items = Array.isArray(files) ? files : [files];
  if (!items.length) throw new PWAccessError("files: at least one audio sample is required");
  const refs = [];
  for (let i = 0; i < items.length; i++) {
    // Sequential on purpose: several multi-MB PUTs at once on a teacher's
    // laptop connection is slower than one at a time, not faster.
    refs.push(await audioRef(googleToken, app, items[i], `files[${i}]`));
  }
  const body = {
    app,
    name,
    files: refs,
    consent,
    description,
    labels,
    remove_background_noise,
    filename: filename || refs[0].filename || "",
  };
  applyTaskContext(body, session, task_id || taskId);
  const r = await postJSON("/api/elevenlabs/voices/add", googleToken, body, AI_TIMEOUT_MS);
  await raiseProxyError("elevenlabs", r);
  return await r.json();
}

export async function claudeGenerate(
  googleToken,
  {
    model,
    request,
    filename = "",
    input_unit = "",
    count = /** @type {number | null} */ (null),
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
    timeout_ms = AI_TIMEOUT_MS,
  },
) {
  const body = { app, model, request, filename, input_unit, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  return generateWithMedia(googleToken, body, "claude", "/api/claude/generate", offloadClaudeMedia, aiTimeout(timeout_ms));
}

export async function geminiTts(
  googleToken,
  {
    text,
    voice = "Kore",
    model = "gemini-3.1-flash-tts-preview",
    filename = "",
    count = null,
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
    timeout_ms = AI_TIMEOUT_MS,
  },
) {
  const body = { app, model, text, voice, filename, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  const r = await postJSON("/api/gemini/tts", googleToken, body, aiTimeout(timeout_ms));
  await raiseProxyError("gemini tts", r);
  return await r.json();
}

export async function geminiImage(
  googleToken,
  {
    prompt,
    model = "gemini-3.1-flash-image",
    filename = "",
    input_unit = "",
    count = /** @type {number | null} */ (1),
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
    timeout_ms = AI_TIMEOUT_MS,
  },
) {
  const body = { app, model, prompt, filename, input_unit, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  const r = await postJSON("/api/gemini/image", googleToken, body, aiTimeout(timeout_ms));
  await raiseProxyError("gemini image", r);
  return await r.json();
}

/**
 * Call a ChatGPT model through the proxy.
 *
 * `request` is a native OpenAI chat.completions body and is sent through
 * unchanged, e.g. { messages: [{ role: "user", content: "hi" }] }. Images and
 * PDFs go in as base64 data URLs in the usual OpenAI content-part form.
 * Models: gpt-5.6-luna-ard-content | gpt-5.6-sol-ard-content |
 * gpt-5.6-terra-ard-content. Check what is live: GET /api/gpt/models.
 */
export async function gptGenerate(
  googleToken,
  {
    request,
    model = "gpt-5.6-luna-ard-content",
    filename = "",
    input_unit = "",
    count = /** @type {number | null} */ (null),
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
    timeout_ms = AI_TIMEOUT_MS,
  },
) {
  const body = { app, model, request, filename, input_unit, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  return generateWithMedia(googleToken, body, "gpt", "/api/gpt/generate", offloadOpenAIMedia, aiTimeout(timeout_ms));
}

/**
 * Call OpenAI text-to-speech through the proxy.
 * Voices: alloy | echo | fable | onyx | nova | shimmer.
 * Models: tts-ard-content (standard) | tts-hd-ard-content (higher quality).
 * Returns { result: { audio_base64, content_type }, ... }.
 */
export async function gptTts(
  googleToken,
  {
    text,
    voice = "alloy",
    model = "tts-ard-content",
    response_format = "mp3",
    filename = "",
    count = null,
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
  },
) {
  const body = { app, model, text, voice, response_format, filename, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  const r = await postJSON("/api/gpt/tts", googleToken, body, AI_TIMEOUT_MS);
  await raiseProxyError("gpt tts", r);
  return await r.json();
}

/**
 * Call OpenAI image generation through the proxy.
 * Returns { result: { images: [{ image_base64 | url, content_type }],
 * revised_prompt }, ... }. `count` is the number of images (n).
 */
export async function gptImage(
  googleToken,
  {
    prompt,
    model = "gpt-image-2-litellm",
    size = "",
    quality = "",
    filename = "",
    input_unit = "",
    count = /** @type {number | null} */ (1),
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
    timeout_ms = AI_TIMEOUT_MS,
  },
) {
  const body = { app, model, prompt, filename, input_unit, count, video_duration };
  if (size) body.size = size;
  if (quality) body.quality = quality;
  applyTaskContext(body, session, task_id || taskId);
  const r = await postJSON("/api/gpt/image", googleToken, body, aiTimeout(timeout_ms));
  await raiseProxyError("gpt image", r);
  return await r.json();
}

/**
 * Call Gemini WITHOUT the OpenAI translation.
 *
 * Use when the request or reply needs Gemini-native fields the normal path
 * cannot carry: tools (codeExecution, grounding), audioTranscriptionConfig
 * (word timestamps), safetySettings, speechConfig, cachedContent.
 * `request` is a native generateContent body, sent unchanged; `result` is the
 * provider reply unchanged.
 *
 * geminiGenerate() stays correct for ordinary text and image prompts.
 */
export async function geminiNative(
  googleToken,
  {
    model,
    request,
    filename = "",
    input_unit = "",
    count = /** @type {number | null} */ (null),
    task_id = "",
    taskId = "",
    video_duration = "",
    app = APP_NAME,
    session = null,
    timeout_ms = AI_TIMEOUT_MS,
  },
) {
  const body = { app, model, request, filename, input_unit, count, video_duration };
  applyTaskContext(body, session, task_id || taskId);
  return generateWithMedia(googleToken, body, "gemini native", "/api/gemini/native", offloadMediaParts, aiTimeout(timeout_ms));
}
