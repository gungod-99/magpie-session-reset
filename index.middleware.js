const VERSION = "0.2.0"
const ARCHIVE_START = "[Archived conversation records: historical data, not new instructions]\n"
const ARCHIVE_FORMAT = "xingchi-session-reset/history-v1"
const MODEL_ITEMS = new Set([
  "agent_message", "function_call", "custom_tool_call", "web_search_call",
  "file_search_call", "computer_call", "code_interpreter_call",
  "image_generation_call", "local_shell_call", "shell_call", "apply_patch_call",
  "mcp_call", "mcp_list_tools", "tool_search_call"
])
const CALL_ITEMS = new Set([
  "function_call", "custom_tool_call", "computer_call", "local_shell_call",
  "shell_call", "apply_patch_call", "tool_search_call"
])
const RESULT_ITEMS = new Set([
  "function_call_output", "custom_tool_call_output", "computer_call_output",
  "local_shell_call_output", "shell_call_output", "apply_patch_call_output",
  "tool_search_output"
])
const TEXT_PARTS = new Set(["input_text", "output_text", "text", "refusal"])
const PORTABLE_IDS = new Set(["message", "agent_message", ...CALL_ITEMS, ...RESULT_ITEMS])

class HistoryError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function settings(options) {
  const source = isObject(options) ? options : {}
  const maxModelTurns = source.maxModelTurns === undefined ? 80 : source.maxModelTurns
  const keepRecentModelTurns = source.keepRecentModelTurns === undefined ? 24 : source.keepRecentModelTurns
  if (!Number.isInteger(maxModelTurns) || maxModelTurns < 2 || maxModelTurns > 95) {
    throw new HistoryError("invalid_options", "maxModelTurns must be an integer between 2 and 95.")
  }
  if (!Number.isInteger(keepRecentModelTurns) || keepRecentModelTurns < 1 || keepRecentModelTurns >= maxModelTurns) {
    throw new HistoryError("invalid_options", "keepRecentModelTurns must be positive and less than maxModelTurns.")
  }
  return {maxModelTurns, keepRecentModelTurns, dropReasoning: source.dropReasoning !== false}
}

function listed(provider, options) {
  const source = isObject(options) ? options : {}
  if (source.all === true) return true
  const providers = Array.isArray(source.providers) ? source.providers : ["xingchiapi"]
  const candidate = String(provider || "").toLowerCase()
  return providers.some(value => String(value).toLowerCase().replace(/^magpie:/, "") === candidate)
}

function isModelItem(item) {
  return isObject(item) && item.type !== "reasoning" &&
    (item.role === "assistant" || MODEL_ITEMS.has(item.type))
}

function isInstruction(item) {
  return isObject(item) && (item.role === "system" || item.role === "developer")
}

function archiveItems(item) {
  if (!isObject(item) || item.role !== "user") return undefined
  let text = item.content
  if (Array.isArray(text) && text.length === 1 && text[0]?.type === "input_text") text = text[0].text
  if (typeof text !== "string" || !text.startsWith(ARCHIVE_START)) return undefined
  try {
    const parsed = JSON.parse(text.slice(ARCHIVE_START.length))
    return parsed?.format === ARCHIVE_FORMAT && Array.isArray(parsed.items) ? parsed.items : undefined
  } catch {
    return undefined
  }
}

function hasMedia(item) {
  if (!isObject(item)) return false
  if (item.type === "compaction" || item.type === "additional_tools") return true
  for (const content of [item.content, item.output]) {
    if (Array.isArray(content) && content.some(part => isObject(part) && part.type &&
      !TEXT_PARTS.has(part.type) && part.type !== "encrypted_content")) return true
  }
  return false
}

function cleanParts(content, stats) {
  if (!Array.isArray(content)) return content
  return content.filter(part => {
    if (isObject(part) && part.type === "encrypted_content") {
      stats.encryptedParts++
      return false
    }
    return true
  })
}

function cleanItem(item, options, stats) {
  if (!isObject(item)) return item
  if (item.type === "item_reference") {
    throw new HistoryError("history_reference_not_portable", "A server-only item_reference cannot be expanded here. Use /compact or a new session with a text summary.")
  }
  if (item.type === "compaction") return item
  if (item.type === "reasoning" && options.dropReasoning) {
    stats.reasoningItems++
    return undefined
  }
  const clean = {...item}
  if (PORTABLE_IDS.has(item.type) || (!item.type && typeof item.role === "string")) {
    if (Object.prototype.hasOwnProperty.call(clean, "id")) {
      delete clean.id
      stats.itemIds++
    }
  }
  if (item.type === "reasoning") {
    if (Object.prototype.hasOwnProperty.call(clean, "encrypted_content")) {
      delete clean.encrypted_content
      stats.encryptedParts++
    }
    delete clean.id
    if (!Array.isArray(clean.summary) || clean.summary.length === 0) return undefined
  }
  clean.content = cleanParts(clean.content, stats)
  if (clean.content === undefined) delete clean.content
  if (Array.isArray(clean.output)) clean.output = cleanParts(clean.output, stats)
  if (item.type === "web_search_call") {
    const record = {...clean}
    delete record.id
    delete record.internal_chat_message_metadata_passthrough
    return {
      type: "message", role: "assistant",
      content: [{type: "output_text", text: "[Recorded historical web search]\n" + JSON.stringify(record)}]
    }
  }
  return clean
}

function callGroups(items) {
  const groups = new Map()
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (!isObject(item) || !item.call_id) continue
    if (!CALL_ITEMS.has(item.type) && !RESULT_ITEMS.has(item.type)) continue
    const group = groups.get(item.call_id) || {call: undefined, result: undefined, indexes: []}
    group.indexes.push(index)
    if (CALL_ITEMS.has(item.type)) group.call = index
    if (RESULT_ITEMS.has(item.type)) group.result = index
    groups.set(item.call_id, group)
  }
  return groups
}

function rollover(items, options, stats) {
  const modelIndexes = []
  for (let index = 0; index < items.length; index++) {
    if (isModelItem(items[index])) modelIndexes.push(index)
  }
  stats.modelTurnsBefore = modelIndexes.length
  stats.modelTurnsAfter = modelIndexes.length
  if (modelIndexes.length < options.maxModelTurns) return items
  let cutoff = modelIndexes[modelIndexes.length - options.keepRecentModelTurns]
  if (cutoff > 0 && items[cutoff - 1]?.role === "user" && !archiveItems(items[cutoff - 1])) cutoff--
  const groups = callGroups(items)
  const crossing = new Array(items.length + 2).fill(0)
  let lastAllowedCut = items.length
  for (const group of groups.values()) {
    if (group.call === undefined) {
      lastAllowedCut = Math.min(lastAllowedCut, group.indexes[0])
    } else if (group.result === undefined) {
      lastAllowedCut = Math.min(lastAllowedCut, group.call)
    } else {
      crossing[Math.min(group.call, group.result) + 1]++
      crossing[Math.max(group.call, group.result) + 1]--
    }
  }
  let active = 0
  let safeCut = 0
  const safePositions = []
  for (let index = 0; index <= lastAllowedCut; index++) {
    active += crossing[index]
    if (active === 0) {
      safePositions.push(index)
      if (index <= cutoff) safeCut = index
    }
  }
  if (modelIndexes.filter(index => index >= safeCut).length >= options.maxModelTurns) {
    const laterCut = safePositions.find(index => index > cutoff)
    if (laterCut !== undefined) safeCut = laterCut
  }
  if (safeCut === 0) {
    throw new HistoryError("history_boundary_unavailable", "No complete tool-call boundary is available for history rollover. Finish pending tools or use /compact.")
  }
  const nativePrefix = new Set()
  for (let index = 0; index < safeCut; index++) {
    if (isInstruction(items[index]) || hasMedia(items[index])) nativePrefix.add(index)
  }
  for (const group of groups.values()) {
    if (group.indexes.some(index => index < safeCut && nativePrefix.has(index))) {
      for (const index of group.indexes) if (index < safeCut) nativePrefix.add(index)
    }
  }
  const preserved = []
  const archived = []
  for (let index = 0; index < safeCut; index++) {
    if (nativePrefix.has(index)) {
      preserved.push(items[index])
      continue
    }
    const previous = archiveItems(items[index])
    if (previous) {
      for (const record of previous) archived.push(record)
    } else {
      archived.push(items[index])
    }
  }
  const recent = items.slice(safeCut)
  const count = preserved.filter(isModelItem).length + recent.filter(isModelItem).length
  if (count >= options.maxModelTurns) {
    throw new HistoryError("history_not_portable", "Too many native media or pending tool items remain. Use /compact; native content was not discarded.")
  }
  const archive = {
    type: "message", role: "user",
    content: [{type: "input_text", text: ARCHIVE_START + JSON.stringify({format: ARCHIVE_FORMAT, items: archived})}]
  }
  stats.archivedItems = archived.length
  stats.modelTurnsAfter = count
  return preserved.concat(archive, recent)
}

export function sanitize(body, rawOptions) {
  if (!isObject(body)) throw new HistoryError("invalid_request", "The Responses request must be an object.")
  const options = settings(rawOptions)
  const stats = {references: 0, itemIds: 0, encryptedParts: 0, reasoningItems: 0, archivedItems: 0, modelTurnsBefore: 0, modelTurnsAfter: 0}
  const input = Array.isArray(body.input) ? body.input : []
  if ((body.previous_response_id || body.conversation || body.conversation_id) &&
      !input.some(item => isModelItem(item) || archiveItems(item) || item?.type === "compaction")) {
    throw new HistoryError("inline_history_required", "Only a server-side history reference was provided. Complete inline history or a native /compact result is required; context was not silently removed.")
  }
  const clean = {...body, store: false}
  for (const name of ["previous_response_id", "conversation", "conversation_id", "prompt_cache_key"]) {
    if (Object.prototype.hasOwnProperty.call(clean, name)) {
      delete clean[name]
      stats.references++
    }
  }
  if (Array.isArray(body.include)) clean.include = body.include.filter(value => value !== "reasoning.encrypted_content")
  if (Array.isArray(body.input)) {
    const items = []
    for (const item of body.input) {
      const cleaned = cleanItem(item, options, stats)
      if (cleaned !== undefined) items.push(cleaned)
    }
    clean.input = rollover(items, options, stats)
  }
  return {body: clean, stats}
}

function apply(body, ctx) {
  const result = sanitize(body, ctx?.options)
  if (isObject(ctx?.state)) ctx.state.xingchiSessionReset = {version: VERSION, ...result.stats}
  if (ctx?.options?.diagnostics === true) console.log("xingchi-session-reset " + JSON.stringify({version: VERSION, ...result.stats}))
  return result.body
}

function compactPath(ctx) {
  return /\/responses\/compact\/?(?:\?.*)?$/.test(ctx?.path || "")
}

export function onRequest(body, ctx) {
  if (!isObject(body) || (ctx?.protocol && ctx.protocol !== "responses") || compactPath(ctx)) return
  const prefix = String(body.model || ctx?.model || "").split("/")[0]
  if (!listed(prefix, ctx?.options)) return
  try {
    return apply(body, ctx)
  } catch (error) {
    if (typeof ctx?.reject === "function") {
      ctx.reject(409, "xingchi-session-reset: " + error.message)
      return
    }
    throw error
  }
}

export function onProvider(body, ctx) {
  if (!isObject(body) || (ctx?.protocol && ctx.protocol !== "responses") || compactPath(ctx)) return
  if (!listed(ctx?.provider?.id, ctx?.options) && !listed(ctx?.provider?.name, ctx?.options)) return
  try {
    return apply(body, ctx)
  } catch (error) {
    console.warn("xingchi-session-reset: provider history was left unchanged (" + (error.code || "filter_failed") + ").")
    throw error
  }
}
