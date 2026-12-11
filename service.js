// Local loopback service for magpie-session-reset page UI.
// Queries Magpie's /v1/models to list ONLY enabled providers, and serves paginated
// rollover history & diagnostic logs with single-row and bulk delete support.
import {createHash, randomBytes} from "node:crypto"
import {readFileSync} from "node:fs"
import {dirname, extname, join, relative, resolve} from "node:path"
import {fileURLToPath} from "node:url"
import {clearEvents, defaultDataDir, deleteEvent, queryEvents} from "./lib/store.js"

const APP_ID = "magpie-session-reset"
const PROTOCOL_VERSION = 1
const DEFAULT_PORT = 3489
const HERE = dirname(fileURLToPath(import.meta.url))
const UI_DIR = join(HERE, "ui")
const PAGE_CONFIG_PATH = join(HERE, "page", "config.js")

function resolveConfig(options = {}) {
  const addr = process.env.MAGPIE_ADDR?.replace(/^(0\.0\.0\.0|\[::\]):/, "127.0.0.1:")
  const gatewayRaw = (
    options.gateway ||
    process.env.MAGPIE_SESSION_RESET_GATEWAY ||
    (addr ? `http://${addr}` : "http://127.0.0.1:3425")
  ).replace(/\/+$/, "")
  const gatewayUrl = new URL(gatewayRaw)
  if (!["http:", "https:"].includes(gatewayUrl.protocol)) {
    throw new Error("Gateway must be an HTTP(S) URL.")
  }
  const port = Number(options.port ?? process.env.MAGPIE_SESSION_RESET_PORT ?? DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid session-reset service port.")
  }
  const dataDir = typeof options.dataDir === "string" && options.dataDir ? options.dataDir : defaultDataDir()
  const apiKey = typeof options.apiKey === "string" ? options.apiKey : (process.env.MAGPIE_SESSION_RESET_API_KEY || "")
  return {port, gateway: gatewayRaw, dataDir, apiKey}
}

function configFingerprint(cfg) {
  return createHash("sha256")
    .update(JSON.stringify({app: APP_ID, protocol: PROTOCOL_VERSION, gateway: cfg.gateway, dataDir: cfg.dataDir}))
    .digest("hex")
    .slice(0, 24)
}

export function parseEnabledProviders(modelsPayload) {
  const rows = Array.isArray(modelsPayload?.data) ? modelsPayload.data : []
  const byId = new Map()
  for (const item of rows) {
    if (!item || typeof item !== "object") continue
    const rawId = String(item.id || "")
    const slash = rawId.indexOf("/")
    const providerId = String(item.owned_by || (slash > 0 ? rawId.slice(0, slash) : "")).trim()
    if (!providerId) continue

    const label = String(item.magpie_label || "")
    const sep = label.lastIndexOf(" · ")
    const displayName = (sep >= 0 ? label.slice(sep + 3).trim() : "") || providerId
    const endpoints = Array.isArray(item.native_endpoints) ? item.native_endpoints : []
    const supportsResponses = endpoints.some(ep => String(ep).includes("/responses"))

    let entry = byId.get(providerId)
    if (!entry) {
      entry = {
        id: providerId,
        name: displayName,
        modelCount: 0,
        supportsResponses: false,
        models: [],
      }
      byId.set(providerId, entry)
    }
    if (entry.name === entry.id && displayName !== providerId) entry.name = displayName
    entry.modelCount++
    if (supportsResponses) entry.supportsResponses = true
    entry.models.push({
      id: rawId,
      name: String(item.display_name || (slash > 0 ? rawId.slice(slash + 1) : rawId)),
      supportsResponses,
    })
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
}

async function fetchEnabledProviders(cfg) {
  const headers = {Accept: "application/json"}
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
  const res = await fetch(`${cfg.gateway}/v1/models`, {
    headers,
    signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) throw new Error(`Gateway /v1/models returned HTTP ${res.status}`)
  const payload = await res.json()
  return parseEnabledProviders(payload)
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {"content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders},
  })
}

function validUiOrigin(raw) {
  if (!raw) return ""
  try {
    const u = new URL(raw)
    if (u.protocol === "http:" || u.protocol === "https:") return u.origin
  } catch {}
  return ""
}

export function startService(rawOptions = {}) {
  const cfg = resolveConfig(rawOptions)
  const token = randomBytes(24).toString("hex")
  const health = {app: APP_ID, protocol: PROTOCOL_VERSION, config: configFingerprint(cfg)}
  let server

  const mimeTypes = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
  }

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: cfg.port,
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url)
      const host = req.headers.get("host") || ""
      const expectedHost = `127.0.0.1:${server.port}`
      if (host !== expectedHost && host !== `localhost:${server.port}`) {
        return new Response("Invalid host", {status: 403})
      }

      const origin = req.headers.get("origin")
      const allowedOrigin = !origin || origin === "null" || origin === `http://${expectedHost}` || origin === `http://localhost:${server.port}`
      if (!allowedOrigin) return new Response("Invalid origin", {status: 403})

      const corsHeaders = {
        "access-control-allow-origin": origin || "*",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-allow-methods": "GET, DELETE, OPTIONS",
        "x-content-type-options": "nosniff",
      }
      if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: corsHeaders})

      if (url.pathname === "/_session-reset/health" && req.method === "GET") {
        return jsonResponse(health, 200, corsHeaders)
      }

      // API routes require the per-instance token injected into the HTML page
      if (url.pathname.startsWith("/api/")) {
        const auth = req.headers.get("authorization") || ""
        if (auth !== `Bearer ${token}`) {
          return jsonResponse({error: "Unauthorized"}, 401, corsHeaders)
        }
        try {
          if (url.pathname === "/api/providers" && req.method === "GET") {
            try {
              const providers = await fetchEnabledProviders(cfg)
              return jsonResponse({providers, gatewayReachable: true}, 200, corsHeaders)
            } catch (err) {
              return jsonResponse({providers: [], gatewayReachable: false, error: String(err?.message || err)}, 200, corsHeaders)
            }
          }
          if (url.pathname === "/api/events" && req.method === "GET") {
            const data = queryEvents({
              page: url.searchParams.get("page"),
              pageSize: url.searchParams.get("pageSize"),
              kind: url.searchParams.get("kind") || "all",
              provider: url.searchParams.get("provider") || "",
              q: url.searchParams.get("q") || "",
            }, cfg.dataDir)
            return jsonResponse(data, 200, corsHeaders)
          }
          if (url.pathname === "/api/events" && req.method === "DELETE") {
            const res = clearEvents({
              kind: url.searchParams.get("kind") || "all",
              provider: url.searchParams.get("provider") || "",
            }, cfg.dataDir)
            return jsonResponse(res, 200, corsHeaders)
          }
          const singleMatch = url.pathname.match(/^\/api\/events\/([A-Za-z0-9_-]+)$/)
          if (singleMatch && req.method === "DELETE") {
            const ok = deleteEvent(singleMatch[1], cfg.dataDir)
            return jsonResponse({deleted: ok}, ok ? 200 : 404, corsHeaders)
          }
          return jsonResponse({error: "Not found"}, 404, corsHeaders)
        } catch (err) {
          return jsonResponse({error: String(err?.message || err)}, 500, corsHeaders)
        }
      }

      // Main UI document with injected bearer token & safe CSP
      if ((url.pathname === "/" || url.pathname === "/index.html") && req.method === "GET") {
        const uiOrigin = validUiOrigin(url.searchParams.get("uiOrigin"))
        const selfSources = [`'self'`, `http://${expectedHost}`]
        if (uiOrigin && !selfSources.includes(uiOrigin)) selfSources.push(uiOrigin)
        const srcList = selfSources.join(" ")
        const csp = [
          `default-src ${srcList}`,
          `script-src ${srcList}`,
          `style-src ${srcList} 'unsafe-inline'`,
          `img-src ${srcList} data:`,
          `connect-src ${srcList}`,
          `form-action 'none'`,
        ].join("; ")
        const html = readFileSync(join(UI_DIR, "index.html"), "utf8")
          .replace("__SR_TOKEN__", token)
        return new Response(html, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": csp,
            "x-content-type-options": "nosniff",
          },
        })
      }

      // Shared config.js from page/config.js
      if (url.pathname === "/config.js" && req.method === "GET") {
        return new Response(readFileSync(PAGE_CONFIG_PATH, "utf8"), {
          headers: {"content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", ...corsHeaders},
        })
      }

      // Static UI assets under ui/
      const relPath = decodeURIComponent(url.pathname).replace(/^\/+/, "")
      const target = resolve(UI_DIR, relPath)
      const rel = relative(UI_DIR, target)
      if (!rel || rel.startsWith("..") || relPath.includes("..")) {
        return new Response("Not found", {status: 404})
      }
      const file = Bun.file(target)
      if (!(await file.exists())) return new Response("Not found", {status: 404})
      return new Response(file, {
        headers: {
          "content-type": mimeTypes[extname(target)] || "application/octet-stream",
          "cache-control": "no-store",
          ...corsHeaders,
        },
      })
    },
  })

  return {
    port: server.port,
    close() { server.stop(true) },
  }
}

let activeOwner
async function ensureService(options = {}) {
  const cfg = resolveConfig(options)
  const expectedConfig = configFingerprint(cfg)
  const checkHealthy = async () => {
    if (!cfg.port) return false
    try {
      const res = await fetch(`http://127.0.0.1:${cfg.port}/_session-reset/health`, {
        signal: AbortSignal.timeout(1000),
      })
      if (!res.ok) return false
      const body = await res.json()
      return body?.app === APP_ID && body?.protocol === PROTOCOL_VERSION && body?.config === expectedConfig
    } catch {
      return false
    }
  }

  if (activeOwner) return activeOwner
  if (await checkHealthy()) return {port: cfg.port, role: "attached"}
  try {
    activeOwner = startService(options)
    return activeOwner
  } catch (err) {
    if (err?.code === "EADDRINUSE" && await checkHealthy()) {
      return {port: cfg.port, role: "attached"}
    }
    throw err
  }
}

export default {
  id: APP_ID,
  server: async (_ctx, options = {}) => {
    await ensureService(options)
    return {}
  },
}
