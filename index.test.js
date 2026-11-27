import {describe, expect, test} from "bun:test"
import {onProvider, onRequest, sanitize} from "./index.middleware.js"

const options = {providers: ["xingchiapi"], maxModelTurns: 80, keepRecentModelTurns: 24}

function messages(turns) {
  const input = []
  for (let turn = 0; turn < turns; turn++) {
    input.push({type: "message", role: "user", content: "question " + turn})
    input.push({type: "message", role: "assistant", content: "answer " + turn, id: "msg_" + turn})
  }
  input.push({role: "user", content: "continue"})
  return {model: "xingchiapi/gpt-6.1-sol", input, store: true}
}

function archive(body) {
  const archived = body.input.find(item => item.role === "user" && Array.isArray(item.content) &&
    item.content[0]?.text?.startsWith("[Archived conversation records:"))
  return JSON.parse(archived.content[0].text.split("\n").slice(1).join("\n"))
}

describe("portable history rollover", () => {
  test("retains all early textual records and the newest 24 native replies", () => {
    const original = messages(101)
    const baseline = JSON.stringify(original)
    const result = sanitize(original, options)
    expect(result.stats.modelTurnsBefore).toBe(101)
    expect(result.stats.modelTurnsAfter).toBe(24)
    expect(result.body.input.filter(item => item.role === "assistant")).toHaveLength(24)
    expect(archive(result.body).items[0].content).toBe("question 0")
    expect(archive(result.body).items.filter(item => item.role === "assistant")).toHaveLength(77)
    expect(JSON.stringify(original)).toBe(baseline)
  })

  test("does not archive a short conversation or alter tool payload fields", () => {
    const original = messages(2)
    const payload = {id: "business-id", encrypted_payload: "business-content"}
    original.input.push({type: "function_call_output", call_id: "call1", output: JSON.stringify(payload)})
    const result = sanitize(original, options)
    expect(result.stats.archivedItems).toBe(0)
    expect(result.body.input.at(-1).output).toBe(JSON.stringify(payload))
  })

  test("keeps parallel tool calls and their outputs on the same side", () => {
    const original = messages(100)
    const toolItems = []
    for (let index = 0; index < 12; index++) toolItems.push({type: "function_call", name: "read_file", call_id: "parallel_" + index, arguments: "{}"})
    for (let index = 0; index < 12; index++) toolItems.push({type: "function_call_output", call_id: "parallel_" + index, output: "ok"})
    original.input.push(...toolItems, {role: "user", content: "continue"})
    const result = sanitize(original, {...options, keepRecentModelTurns: 6})
    for (const call of result.body.input.filter(item => item.type === "function_call")) {
      expect(result.body.input.some(item => item.type === "function_call_output" && item.call_id === call.call_id)).toBe(true)
    }
    expect(result.body.input.filter(item => item.type === "function_call")).toHaveLength(12)
  })

  test("keeps pending tool calls native", () => {
    const original = messages(101)
    original.input.push({type: "custom_tool_call", name: "apply_patch", call_id: "pending", input: "patch"})
    const result = sanitize(original, options)
    expect(result.body.input.at(-1).call_id).toBe("pending")
  })

  test("merges an existing archive rather than nesting archive strings", () => {
    const first = sanitize(messages(101), options).body
    first.input.push(...messages(90).input)
    const second = sanitize(first, options)
    const records = archive(second.body).items
    expect(records.some(item => item.content === "question 0")).toBe(true)
    expect(records.some(item => Array.isArray(item.content) && item.content[0]?.text?.startsWith("[Archived conversation records:"))).toBe(false)
    expect(second.body.input.filter(item => item.role === "assistant")).toHaveLength(24)
  })

  test("preserves system instructions, image contents, and compaction ciphertext", () => {
    const original = messages(101)
    const system = {role: "system", content: "keep instruction"}
    const image = {role: "user", content: [{type: "input_image", image_url: "https://example.invalid/image.png"}]}
    const compact = {type: "compaction", encrypted_content: "opaque-native-context"}
    original.input.unshift(system, image, compact)
    const result = sanitize(original, options)
    expect(result.body.input).toContainEqual(system)
    expect(result.body.input).toContainEqual(image)
    expect(result.body.input).toContainEqual(compact)
  })

  test("retains native call pairs when an older result contains media", () => {
    const original = messages(101)
    const call = {type: "function_call", name: "image", call_id: "media", arguments: "{}"}
    const result = {type: "function_call_output", call_id: "media", output: [{type: "input_image", image_url: "https://example.invalid/image.png"}]}
    original.input.unshift(call, result)
    const filtered = sanitize(original, options).body
    expect(filtered.input).toContainEqual(call)
    expect(filtered.input).toContainEqual(result)
  })

  test("refuses unresolved server references instead of dropping history", () => {
    expect(() => sanitize({model: "x", previous_response_id: "server", input: "continue"}, options)).toThrow("Complete inline history")
    expect(() => sanitize({model: "x", input: [{type: "item_reference", id: "server"}]}, options)).toThrow("item_reference")
  })

  test("rejects invalid thresholds and too many pinned native messages", () => {
    expect(() => sanitize(messages(1), {...options, keepRecentModelTurns: 80})).toThrow("less than")
    const original = messages(101)
    original.input.forEach(item => {
      if (item.role === "assistant") item.content = [{type: "output_image", image_url: "https://example.invalid/image.png"}]
    })
    expect(() => sanitize(original, options)).toThrow("native media")
  })

  test("does not match unrelated providers or modify native compact requests", () => {
    expect(onRequest({...messages(101), model: "other/model"}, {protocol: "responses", options})).toBeUndefined()
    expect(onRequest(messages(101), {protocol: "responses", path: "/v1/responses/compact", options})).toBeUndefined()
  })

  test("filters a routed provider without matching its group model name", () => {
    const request = {...messages(101), model: "group/main"}
    const context = {protocol: "responses", provider: {id: "xingchiapi"}, options, state: {}}
    expect(onRequest(request, context)).toBeUndefined()
    expect(onProvider(request, context).input.filter(item => item.role === "assistant")).toHaveLength(24)
    expect(context.state.xingchiSessionReset.version).toBe("0.2.0")
  })

  test("rejects nonportable input through the direct request hook", () => {
    let rejected
    onRequest({model: "xingchiapi/model", previous_response_id: "server", input: "continue"}, {
      protocol: "responses", options, reject(status, message) { rejected = {status, message} }
    })
    expect(rejected.status).toBe(409)
    expect(rejected.message).toContain("inline history")
  })
})
