const ALLOWED_HOSTS = new Set([
  "smn.gob.ar",
  "www.smn.gob.ar",
  "ssl.smn.gob.ar",
  "ws.smn.gob.ar",
  "alertas.smn.gob.ar",
  "alerts.smn.gob.ar",
  "cap-sources.s3.amazonaws.com",
  "severeweather.wmo.int",
]);

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const ACCEPT_HEADER =
  "application/xml, application/atom+xml, text/xml, application/json, */*";

const CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutos
const MAX_CACHE_ITEMS = 50;
const MAX_BYTES = 4 * 1024 * 1024; // 4 MB raw (~5.3 MB en base64, bajo el tope de 6 MB)
const UPSTREAM_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;

const cache = new Map();

function isAllowedHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return ALLOWED_HOSTS.has(h) || h.endsWith(".smn.gob.ar");
}

function validateTargetUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, statusCode: 400, error: "URL inválida." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, statusCode: 400, error: "Solo se permiten URLs HTTP/HTTPS." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, statusCode: 400, error: "No se permiten credenciales en la URL." };
  }
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    return { ok: false, statusCode: 403, error: `Puerto no permitido: ${parsed.port}` };
  }
  if (!isAllowedHost(parsed.hostname)) {
    return { ok: false, statusCode: 403, error: `Dominio no permitido: ${parsed.hostname}` };
  }
  return { ok: true, parsed };
}

function baseCorsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function jsonResponse(statusCode, payload, extraHeaders = {}) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...baseCorsHeaders(),
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
}

async function fetchWithSafeRedirects(initialUrl) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          "Accept": ACCEPT_HEADER,
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return res;
      const nextUrl = new URL(location, currentUrl).href;
      const check = validateTargetUrl(nextUrl);
      if (!check.ok) {
        const err = new Error(`Redirección bloqueada: ${check.error}`);
        err.statusCode = 403;
        throw err;
      }
      currentUrl = check.parsed.href;
      continue;
    }

    return res;
  }

  const err = new Error("Demasiadas redirecciones al consultar el SMN.");
  err.statusCode = 502;
  throw err;
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 204,
      headers: {
        ...baseCorsHeaders(),
        "Cache-Control": "no-store",
      },
      body: "",
    };
  }

  if (event.httpMethod !== "GET") {
    return jsonResponse(405, { ok: false, error: "Método no permitido." });
  }

  const params = event.queryStringParameters || {};
  const reqPath = String(event.path || event.rawUrl || "");

  // Endpoint liviano para que index.html detecte si la función está desplegada
  if (params.status === "1" || /\/api\/smn-status(\?|$)/.test(reqPath)) {
    return jsonResponse(200, {
      ok: true,
      mode: "netlify",
      service: "smn-proxy",
      timestamp: new Date().toISOString(),
    });
  }

  const rawUrl = (params.url || "").trim();
  if (!rawUrl) {
    return jsonResponse(400, { ok: false, error: "Falta el parámetro ?url=" });
  }

  const validation = validateTargetUrl(rawUrl);
  if (!validation.ok) {
    return jsonResponse(validation.statusCode, { ok: false, error: validation.error });
  }

  const cacheKey = validation.parsed.href;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      statusCode: 200,
      headers: {
        "Content-Type": cached.contentType,
        "Cache-Control": "public, max-age=120",
        "X-Proxy-Cache": "HIT",
        ...baseCorsHeaders(),
      },
      body: cached.bodyBase64,
      isBase64Encoded: true,
    };
  }
  if (cached) cache.delete(cacheKey);

  try {
    const upstream = await fetchWithSafeRedirects(cacheKey);

    if (!upstream.ok) {
      return jsonResponse(upstream.status, {
        ok: false,
        error: `SMN respondió HTTP ${upstream.status} ${upstream.statusText || ""}`.trim(),
      });
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (buffer.length > MAX_BYTES) {
      return jsonResponse(502, {
        ok: false,
        error: "La respuesta del feed excede el límite permitido (4 MB).",
      });
    }

    const contentType =
      upstream.headers.get("content-type") || "application/xml; charset=utf-8";
    const bodyBase64 = buffer.toString("base64");

    if (cache.size >= MAX_CACHE_ITEMS) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
    cache.set(cacheKey, {
      expiresAt: Date.now() + CACHE_TTL_MS,
      contentType,
      bodyBase64,
    });

    return {
      statusCode: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=120",
        "X-Proxy-Cache": "MISS",
        ...baseCorsHeaders(),
      },
      body: bodyBase64,
      isBase64Encoded: true,
    };
  } catch (err) {
    if (err && err.statusCode) {
      return jsonResponse(err.statusCode, { ok: false, error: err.message });
    }
    const isTimeout = err && (err.name === "AbortError" || err.name === "TimeoutError");
    return jsonResponse(isTimeout ? 504 : 502, {
      ok: false,
      error: isTimeout
        ? "Tiempo de espera agotado al consultar el SMN."
        : `No se pudo consultar el feed: ${err && err.message ? err.message : err}`,
    });
  }
};
