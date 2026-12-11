// Bun-side Magpie gateway observer hooks for magpie-session-reset.
// Records rollover history, errors, and optional diagnostic stats to local JSONL storage
// without mutating the request body (all request mutations remain in index.middleware.js).
import {sanitize} from "./index.middleware.js"
import {appendEvent, updateEvent} from "./lib/store.js"

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function compactPath(ctx) {
  return /\/responses\/compact\/?(?:\?.*)?$/.test(ctx?.path || "")
}

function modelProviderPrefix(model) {
  const parts = String(model || "").split("/")
  if (parts.length >= 3 && parts[0].toLowerCase() === "magpie") return parts[1]
  return parts[0]
}

function matchRule(provider, options) {
  const source = isObject(options) ? options : {}
  const candidate = String(provider || "").toLowerCase().replace(/^magpie:/, "")
  if (!candidate) return undefined
  if (Array.isArray(source.rules)) {
    const rule = source.rules.find(entry => isObject(entry) && String(entry.providerId || "").toLowerCase().replace(/^magpie:/, "") === candidate)
    if (!rule || rule.enabled === false) return undefined
    return {...source, ...rule}
  }
  if (source.all === true) return source
  if (Array.isArray(source.providers)) {
    return source.providers.some(value => String(value).toLowerCase().replace(/^magpie:/, "") === candidate) ? source : undefined
  }
  return undefined
}

export function onRequest(body, ctx) {
  try {
    if (!isObject(body) || (ctx?.protocol && ctx.protocol !== "responses") || compactPath(ctx)) return
    const model = String(body.model || ctx?.model || "")
    const provider = modelProviderPrefix(model)
    const rule = matchRule(provider, ctx?.options)
    if (!rule) return

    const diagnostics = ctx?.options?.diagnostics === true
    const dataDir = typeof ctx?.options?.dataDir === "string" && ctx.options.dataDir ? ctx.options.dataDir : undefined
    const startedAt = Date.now()

    try {
      const {body: nextBody, stats} = sanitize(body, rule)
      const rolledOver = stats.epoch > 0 || stats.archivedItems > 0
      if (!rolledOver && !diagnostics) return

      const event = appendEvent({
        kind: rolledOver ? "rollover" : "diagnostic",
        provider,
        model,
        agent: typeof ctx?.agent === "string" ? ctx.agent : "",
        session: typeof ctx?.session === "string" ? ctx.session : "",
        epoch: stats.epoch,
        maxModelTurns: rule.maxModelTurns ?? 80,
        keepRecentModelTurns: rule.keepRecentModelTurns ?? 24,
        modelTurnsBefore: stats.modelTurnsBefore,
        modelTurnsAfter: stats.modelTurnsAfter,
        userTurnsBefore: stats.userTurnsBefore,
        userTurnsAfter: stats.userTurnsAfter,
        archivedItems: stats.archivedItems,
        modelItemsSentBefore: stats.modelItemsSentBefore,
        modelItemsSentAfter: stats.modelItemsSentAfter,
        archiveMessagesAfter: stats.archiveMessagesAfter,
        reasoningDropped: stats.reasoningItems,
        promptCacheKeyRotated: Boolean(body.prompt_cache_key && nextBody.prompt_cache_key && body.prompt_cache_key !== nextBody.prompt_cache_key),
        status: "pending",
      }, dataDir)

      if (isObject(ctx?.state)) {
        ctx.state.srEventId = event.id
        ctx.state.srStartedAt = startedAt
        ctx.state.srDataDir = dataDir
      }
    } catch (error) {
      appendEvent({
        kind: "error",
        provider,
        model,
        agent: typeof ctx?.agent === "string" ? ctx.agent : "",
        session: typeof ctx?.session === "string" ? ctx.session : "",
        errorCode: error?.code || "sanitize_error",
        error: String(error?.message || error),
        status: "rejected",
      }, dataDir)
    }
  } catch {
    // Always fail-open: never block agent requests
  }
}

export function onResponse(reply, ctx) {
  try {
    const id = ctx?.state?.srEventId
    if (!id) return
    const durationMs = ctx?.state?.srStartedAt ? Math.max(0, Date.now() - ctx.state.srStartedAt) : undefined
    const usageObj = reply?.usage || reply?.response?.usage
    const usage = usageObj ? {
      input: usageObj.input_tokens ?? usageObj.prompt_tokens ?? 0,
      cached: usageObj.input_tokens_details?.cached_tokens ?? 0,
      output: usageObj.output_tokens ?? usageObj.completion_tokens ?? 0,
      reasoning: usageObj.output_tokens_details?.reasoning_tokens ?? 0,
    } : undefined
    const errObj = reply?.error || reply?.response?.error
    updateEvent(id, {
      status: ctx?.success === false || errObj ? "failed" : "completed",
      durationMs,
      ...(usage ? {usage} : {}),
      ...(errObj ? {error: typeof errObj === "string" ? errObj : String(errObj.message || errObj.code || "upstream_error")} : {}),
    }, ctx?.state?.srDataDir)
  } catch {
    // Fail-open
  }
}
