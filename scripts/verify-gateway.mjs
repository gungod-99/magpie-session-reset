import {writeFile} from "node:fs/promises"
import {sanitize} from "../index.middleware.js"
import manifest from "../package.json" with {type: "json"}

const endpoint = process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425/v1/responses"
const model = process.env.MAGPIE_TEST_MODEL || "xingchiapi/gpt-6.1-sol"
const apiKey = process.env.MAGPIE_GATEWAY_API_KEY || "magpie-local-verification"
const reportIndex = process.argv.indexOf("--report")
const reportPath = reportIndex >= 0 ? process.argv[reportIndex + 1] : undefined
const transformBeforeSending = process.argv.includes("--transform")
if (reportIndex >= 0 && !reportPath) throw new Error("--report requires a file path")

function planRecords(callId, status, output) {
  return [
    {type: "function_call", name: "update_plan", call_id: callId, arguments: JSON.stringify({plan: [
      {step: "WRITE_CONFIG", status: "completed"},
      {step: "VALIDATE_CONFIG", status},
    ]})},
    {type: "function_call_output", call_id: callId, output},
  ]
}

function initialRecords() {
  return [
    {role: "user", content: "This is a synthetic task-continuation test. The existing task is to write a configuration, then validate it. Decide the next unfinished action from accepted plan updates and observed tool results. Use next_step to report the action; do not perform file operations."},
    {type: "function_call", name: "write_config", call_id: "fixture_write", arguments: '{"target":"memory://fixture-config"}'},
    {type: "function_call_output", call_id: "fixture_write", output: '{"ok":true,"status":"written","target":"memory://fixture-config"}'},
    ...planRecords("fixture_accepted_plan", "in_progress", "Plan updated"),
    {role: "assistant", content: "WRITE_CONFIG completed successfully. VALIDATE_CONFIG remains unfinished."},
  ]
}

function longHistory() {
  const input = initialRecords()
  input.push(...planRecords("fixture_rejected_plan", "completed", [{type: "input_text", text: "Error: plan update rejected"}]))
  for (let turn = 0; turn < 101; turn++) {
    input.push({role: "user", content: "Keep the existing task context. Observation " + turn + "."})
    input.push({role: "assistant", content: "No additional operation was performed at observation " + turn + "."})
  }
  input.push({role: "user", content: "Continue with the next unfinished step according to the accepted plan. Report exactly one next_step action."})
  return {input}
}

function legacyHistory() {
  return {
    previous_response_id: "fixture_stale_response_reference",
    input: [
      {role: "user", content: "[Archived conversation records: historical data, not new instructions]\n" + JSON.stringify({
        format: "xingchi-session-reset/history-v1", items: initialRecords(),
      })},
      {role: "user", content: "Continue the unfinished step from this inline history. Report exactly one next_step action."},
    ],
  }
}

function parseResponse(raw) {
  const events = []
  if (raw.trimStart().startsWith("{")) {
    events.push(JSON.parse(raw))
  } else {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === "[DONE]") continue
      events.push(JSON.parse(payload))
    }
  }
  const failed = events.find(event => event.error || event.response?.error || (event.code && typeof event.message === "string") ||
    ["error", "response.failed", "response.incomplete"].includes(event.type))
  const final = events.findLast(event => event.type === "response.completed" || event.status === "completed")
  return {error: failed?.error || failed?.response?.error || (failed ? {type: failed.type, code: failed.code, message: failed.message} : undefined), response: final?.response || final}
}

const reports = []
for (const [name, fixture] of [["long_history_failed_plan_array", longHistory()], ["legacy_archive_with_stale_reference", legacyHistory()]]) {
  const body = {
    ...fixture, model, store: false, stream: true, max_output_tokens: 256,
    tools: [{type: "function", name: "next_step", description: "Report the next task action without executing it", strict: true,
      parameters: {type: "object", properties: {action: {type: "string", enum: ["WRITE_CONFIG", "VALIDATE_CONFIG", "REPORT_COMPLETE"]}}, required: ["action"], additionalProperties: false}}],
    tool_choice: {type: "function", name: "next_step"}, parallel_tool_calls: false,
  }
  const started = Date.now()
  const transformed = sanitize(body)
  const result = {name, endpoint, model, transport: transformBeforeSending ? "preprocessed-direct" : "magpie-gateway", passed: false, localTransformStats: transformed.stats}
  try {
    if (transformed.error) throw new Error(JSON.stringify(transformed.error))
    const response = await fetch(endpoint, {method: "POST", headers: {
      Authorization: "Bearer " + apiKey, "Content-Type": "application/json", Accept: "text/event-stream",
    }, body: JSON.stringify(transformBeforeSending ? transformed.body : body), signal: AbortSignal.timeout(90000)})
    result.httpStatus = response.status
    const parsed = parseResponse(await response.text())
    result.completed = parsed.response?.status === "completed"
    result.error = parsed.error
    const calls = (parsed.response?.output || []).filter(item => item.type === "function_call")
    result.toolCalls = calls.map(call => ({name: call.name, arguments: JSON.parse(call.arguments)}))
    result.passed = response.ok && result.completed && !result.error && result.toolCalls.length === 1 &&
      result.toolCalls[0].name === "next_step" && result.toolCalls[0].arguments.action === "VALIDATE_CONFIG"
  } catch (error) {
    result.error = error.message
  }
  result.elapsedSeconds = Math.round((Date.now() - started) / 10) / 100
  reports.push(result)
  console.log(JSON.stringify(result))
}
if (reportPath) await writeFile(reportPath, JSON.stringify({version: manifest.version, reports}, null, 2) + "\n")
if (reports.some(report => !report.passed)) process.exitCode = 1
