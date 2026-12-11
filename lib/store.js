import {mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, appendFileSync, existsSync} from "node:fs"
import {homedir} from "node:os"
import {dirname, join} from "node:path"
import {randomUUID} from "node:crypto"

const MAX_EVENTS = 1000

export function defaultDataDir() {
  if (process.env.MAGPIE_SESSION_RESET_DATA_DIR) return process.env.MAGPIE_SESSION_RESET_DATA_DIR
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(base, "magpie", "session-reset")
}

export function eventsFile(dataDir = defaultDataDir()) {
  return join(dataDir, "events.jsonl")
}

function ensureDir(filePath) {
  mkdirSync(dirname(filePath), {recursive: true})
}

export function readAllEvents(dataDir = defaultDataDir()) {
  const file = eventsFile(dataDir)
  if (!existsSync(file)) return []
  try {
    const raw = readFileSync(file, "utf8")
    const out = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === "object" && typeof parsed.id === "string") out.push(parsed)
      } catch {}
    }
    return out
  } catch {
    return []
  }
}

function writeAllEvents(events, dataDir = defaultDataDir()) {
  const file = eventsFile(dataDir)
  ensureDir(file)
  const trimmed = events.length > MAX_EVENTS ? events.slice(-MAX_EVENTS) : events
  const content = trimmed.map(item => JSON.stringify(item)).join("\n") + (trimmed.length ? "\n" : "")
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content, {encoding: "utf8", mode: 0o600})
  try {
    renameSync(tmp, file)
  } catch {
    // Windows fallback if file is briefly locked
    writeFileSync(file, content, {encoding: "utf8", mode: 0o600})
    try { unlinkSync(tmp) } catch {}
  }
}

export function appendEvent(entry, dataDir = defaultDataDir()) {
  const file = eventsFile(dataDir)
  ensureDir(file)
  const record = {
    id: entry.id || randomUUID(),
    time: entry.time || new Date().toISOString(),
    ...entry,
  }
  const existing = readAllEvents(dataDir)
  if (existing.length >= MAX_EVENTS) {
    existing.push(record)
    writeAllEvents(existing, dataDir)
  } else {
    appendFileSync(file, JSON.stringify(record) + "\n", {encoding: "utf8", mode: 0o600})
  }
  return record
}

export function updateEvent(id, patch, dataDir = defaultDataDir()) {
  if (!id) return false
  const events = readAllEvents(dataDir)
  const idx = events.findIndex(item => item.id === id)
  if (idx < 0) return false
  events[idx] = {...events[idx], ...patch}
  writeAllEvents(events, dataDir)
  return true
}

export function deleteEvent(id, dataDir = defaultDataDir()) {
  if (!id) return false
  const events = readAllEvents(dataDir)
  const next = events.filter(item => item.id !== id)
  if (next.length === events.length) return false
  writeAllEvents(next, dataDir)
  return true
}

export function clearEvents({kind = "all", provider = ""} = {}, dataDir = defaultDataDir()) {
  const events = readAllEvents(dataDir)
  const normalizedProvider = String(provider || "").trim().toLowerCase()
  const shouldDelete = item => {
    const kindMatch = kind === "all" || item.kind === kind
    const providerMatch = !normalizedProvider || String(item.provider || "").toLowerCase() === normalizedProvider
    return kindMatch && providerMatch
  }
  const kept = events.filter(item => !shouldDelete(item))
  const deleted = events.length - kept.length
  if (deleted > 0) writeAllEvents(kept, dataDir)
  return {deleted, remaining: kept.length}
}

export function queryEvents({page = 1, pageSize = 15, kind = "all", provider = "", q = ""} = {}, dataDir = defaultDataDir()) {
  const all = readAllEvents(dataDir).reverse() // newest first
  const counts = {all: all.length, rollover: 0, diagnostic: 0, error: 0}
  const providerSet = new Set()
  for (const item of all) {
    if (item.kind === "rollover") counts.rollover++
    else if (item.kind === "diagnostic") counts.diagnostic++
    else if (item.kind === "error") counts.error++
    if (item.provider) providerSet.add(item.provider)
  }

  const normalizedProvider = String(provider || "").trim().toLowerCase()
  const search = String(q || "").trim().toLowerCase()
  const filtered = all.filter(item => {
    if (kind !== "all" && item.kind !== kind) return false
    if (normalizedProvider && String(item.provider || "").toLowerCase() !== normalizedProvider) return false
    if (search) {
      const hay = `${item.provider || ""} ${item.model || ""} ${item.agent || ""} ${item.error || ""} ${item.kind || ""}`.toLowerCase()
      if (!hay.includes(search)) return false
    }
    return true
  })

  const safeSize = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 15))
  const total = filtered.length
  const totalPages = Math.max(1, Math.ceil(total / safeSize))
  const safePage = Math.min(totalPages, Math.max(1, Number.parseInt(page, 10) || 1))
  const start = (safePage - 1) * safeSize

  return {
    items: filtered.slice(start, start + safeSize),
    total,
    page: safePage,
    pageSize: safeSize,
    totalPages,
    counts,
    providers: [...providerSet].sort((a, b) => a.localeCompare(b)),
  }
}
