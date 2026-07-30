import { config } from "./config.js";

/**
 * Inputs for {@link request}. Mirrors the Atlassian REST conventions:
 *
 * - `path` is the URL fragment after `apiBase` (typically starts with `/rest/3/...`).
 *   The base URL is `https://api.atlassian.com/marketplace` so a fully qualified
 *   URL would be `${apiBase}${path}`.
 * - `query` values are coerced via `String(v)`; `undefined`/`null` entries are
 *   dropped (so callers can spread optional filters without guarding each one).
 *   Repeated keys are NOT supported — set `URLSearchParams` manually if needed.
 * - `body` is JSON-stringified when defined; `Content-Type: application/json`
 *   is set automatically.
 * - `accept` defaults to `application/json`. Use `text/csv` for sync exports.
 *
 * @example
 * ```ts
 * // GET /rest/3/reporting/.../licenses?text=SEN-123&limit=10
 * const data = await request({
 *   path: `${REPORTING_BASE}/licenses`,
 *   query: { text: "SEN-123", limit: 10 },
 * });
 *
 * // POST with body
 * const result = await request({
 *   method: "POST",
 *   path: `${PROMO_BASE}`,
 *   body: { name: "Demo", discountPercent: 1 },
 * });
 *
 * // Long-running CSV export with bumped timeout
 * const csv = await request<string>({
 *   path: `${REPORTING_BASE}/licenses/export`,
 *   accept: "text/csv",
 *   timeoutMs: EXPORT_TIMEOUT_MS, // 10 minutes
 * });
 * ```
 */
export interface RequestOptions {
  /** HTTP method. Defaults to `GET`. */
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** URL path appended to `config.apiBase`. Typically starts with `/rest/3/...`. */
  path: string;
  /** Query string params. `undefined`/`null` values are dropped. */
  query?: Record<string, string | number | boolean | undefined>;
  /** Request body. JSON-stringified automatically when defined. */
  body?: unknown;
  /** Response Accept header. Defaults to `application/json`. */
  accept?: string;
  /**
   * Override the default per-request timeout (60s default; configurable via
   * `HTTP_TIMEOUT_MS` env). Used by sync exports and async-export downloads
   * where the response body itself can take minutes to stream.
   */
  timeoutMs?: number;
  /**
   * Quirk escape hatch: a few endpoints (search-keyword exports) select CSV
   * output via an `accept` QUERY param while still REQUIRING
   * `Accept: application/json` (a `text/csv` header gets HTTP 406). With this
   * flag a non-JSON body is returned as raw text instead of throwing.
   */
  lenientJson?: boolean;
}

// Env overrides fall back to the default on non-numeric/non-positive values —
// a typo'd HTTP_MAX_ATTEMPTS would otherwise make every request fail opaquely
// (`while (attempt < NaN)` never runs) or abort instantly (setTimeout(cb, NaN)).
function positiveEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const MAX_ATTEMPTS = positiveEnvInt("HTTP_MAX_ATTEMPTS", 4);
const DEFAULT_TIMEOUT_MS = positiveEnvInt("HTTP_TIMEOUT_MS", 60_000);
const BACKOFF_CAP_MS = 10_000;

function basicAuthHeader(): string {
  const token = Buffer.from(`${config.email}:${config.apiToken}`).toString("base64");
  return `Basic ${token}`;
}

function buildUrl({ path, query }: { path: string; query?: RequestOptions["query"] }): string {
  const url = new URL(`${config.apiBase}${path}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Returns wait time in ms for a retryable response (429 or transient 5xx).
// Honors Retry-After when present (both delta-seconds and HTTP-date forms);
// otherwise exponential backoff capped at 10s.
function retryDelayMs(res: Response, attempt: number): number {
  const ra = res.headers.get("Retry-After");
  if (ra) {
    const n = Number(ra);
    if (Number.isFinite(n) && n > 0) return Math.min(n * 1000, BACKOFF_CAP_MS);
    const dateMs = Date.parse(ra) - Date.now();
    if (Number.isFinite(dateMs) && dateMs > 0) return Math.min(dateMs, BACKOFF_CAP_MS);
  }
  return Math.min(2 ** attempt * 1000, BACKOFF_CAP_MS);
}

function isRetryableStatus(status: number): boolean {
  // 429 (rate-limited), 502 (bad gateway), 503 (service unavailable), 504 (gateway timeout)
  return status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * Authenticated HTTP request to the Atlassian Marketplace API with retry,
 * exponential backoff, and per-request timeout.
 *
 * Resilience built in:
 * - **Auth**: HTTP Basic from `config.email` + `config.apiToken`.
 * - **Retry**: up to `HTTP_MAX_ATTEMPTS` (default 4) for `429`, `502`, `503`, `504`.
 *   Honors `Retry-After` when present; else exponential backoff capped at 10s.
 *   Timeouts and network errors (where the server may have already applied the
 *   request) are retried for GET only — never for POST/PATCH/PUT/DELETE.
 * - **Timeout**: `AbortController`-based; default 60s, override via `opts.timeoutMs`.
 *   Covers the full request INCLUDING the response-body read, so it bounds
 *   multi-minute CSV export downloads too.
 * - **Truncation**: handled downstream by `jsonResult()` in `tools/_shared.ts`, not here.
 *
 * Throws an `Error` with the upstream status + body on non-retryable failures
 * and after the final retry of a retryable failure.
 *
 * @template T  Expected response shape. Defaults to `unknown` — pass an explicit
 *   type when you know the JSON shape, or `string` when `accept` is `text/csv`.
 * @param opts  See {@link RequestOptions}.
 * @returns Parsed JSON (for `application/json`) or raw text (otherwise).
 *
 * @example
 * ```ts
 * // Returns: { items: [...], _links: {...} }
 * type ListLicensesResp = { items: License[]; _links: { next?: string } };
 * const page = await request<ListLicensesResp>({
 *   path: `${REPORTING_BASE}/licenses`,
 *   query: { startDate: "2026-05-01", limit: 50 },
 * });
 * ```
 */
export async function request<T = unknown>(opts: RequestOptions): Promise<T> {
  const { method = "GET", body, accept = "application/json" } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = buildUrl(opts);

  const headers: Record<string, string> = {
    Authorization: basicAuthHeader(),
    Accept: accept,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  // Only GETs are retried after an AMBIGUOUS failure (timeout / network error /
  // aborted body read) — the server may already have processed a timed-out
  // POST/PATCH/PUT/DELETE, and a blind retry would e.g. create a duplicate
  // promotion. Retrying on a 429/5xx RESPONSE is fine for any method: the
  // server answered, so the request was not applied.
  const retryAmbiguous = method === "GET";

  let attempt = 0;
  let lastError: Error | null = null;
  while (attempt < MAX_ATTEMPTS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let text: string;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (isRetryableStatus(res.status) && attempt < MAX_ATTEMPTS - 1) {
        clearTimeout(timer);
        // Drain the discarded response so undici returns its connection to the
        // keep-alive pool — unconsumed bodies pin sockets until GC.
        await res.body?.cancel().catch(() => {});
        const wait = retryDelayMs(res, attempt);
        attempt++;
        await sleep(wait);
        continue;
      }

      // Read the body under the same abort timer: for CSV exports the body
      // stream is the multi-minute part, and a stalled stream would otherwise
      // hang the tool call forever.
      text = await res.text();
    } catch (err) {
      const aborted = (err as Error)?.name === "AbortError";
      const msg = aborted
        ? `Request timeout after ${timeoutMs}ms: ${method} ${url}`
        : `Network error: ${method} ${url}: ${(err as Error)?.message}`;
      lastError = new Error(msg);
      attempt++;
      if (!retryAmbiguous || attempt >= MAX_ATTEMPTS) throw lastError;
      await sleep(Math.min(2 ** attempt * 1000, BACKOFF_CAP_MS));
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${method} ${url}: ${text.slice(0, 500)}`);
    }

    if (accept !== "application/json") {
      return text as unknown as T;
    }
    if (!text) return undefined as unknown as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      // Some endpoints legitimately answer with CSV despite the JSON Accept
      // header (see RequestOptions.lenientJson).
      if (opts.lenientJson) return text as unknown as T;
      // Otherwise an HTML error page from a proxy or a truncated body must not
      // flow downstream typed as T — callers would silently treat it as valid data.
      throw new Error(
        `Non-JSON response from ${method} ${url} (HTTP ${res.status}): ${text.slice(0, 200)}`
      );
    }
  }
  throw lastError ?? new Error(`Exhausted ${MAX_ATTEMPTS} attempts for ${method} ${url}`);
}
