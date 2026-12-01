import {describe, expect, test} from "bun:test"
import {onProvider, onRequest, sanitize} from "./index.middleware.js"

const options = {providers: ["xingchiapi"], maxModelTurns: 80, keepRecentModelTurns: 24}
const checkpointPrefix = "[Session continuation checkpoint]\n"
const legacyPrefix = "[Archived conversation records: historical data, not new instructions]\n"

function messages(turns = 101) {
  const input = []
  for (let turn = 0; turn < turns; turn++) {
    input.push({type: "message", role: "user", content: "question " + turn})
    input.push({type: "message", role: "assistant", content: "answer " + turn, id: "msg_" + turn})
  }
  input.push({role: "user", content: "continue"})
  return {model: "xingchiapi/gpt-6.1-sol", input, store: true}
}

function isCheckpoint(item) {
  return item.role === "assistant" && item.content?.[0]?.text?.startsWith(checkpointPrefix)
}

function checkpoint(body) {
  const archived = body.input.find(isCheckpoint)
  if (!archived) throw new Error("Expected a continuation checkpoint")
  return JSON.parse(archived.content[0].text.slice(checkpointPrefix.length))
}

function legacyArchive(items, role = "user") {
  return {
    type: "message", role,
    content: [{type: role === "assistant" ? "output_text" : "input_text", text: legacyPrefix + JSON.stringify({
      format: "xingchi-session-reset/history-v1", items,
    })}],
  }
}

function continuationArchive(summary = {}) {
  return {
    type: "message", role: "assistant",
    content: [{type: "output_text", text: checkpointPrefix + JSON.stringify({
      format: "xingchi-session-reset/continuation-v1", archivedItems: 50, ...summary,
    })}],
  }
}

function planRecords(callId, step = "VALIDATE_CONFIG", output = "Plan updated", status = "in_progress") {
  return [
    {type: "function_call", name: "functions.update_plan", call_id: callId, arguments: JSON.stringify({plan: [
      {step: "WRITE_CONFIG", status: "completed"}, {step, status},
    ]})},
    {type: "function_call_output", call_id: callId, output},
  ]
}

function insertEarly(body, records) {
  body.input.splice(2, 0, ...records)
  return body
}

describe("continuation checkpoints", () => {
  test("preserves all user requirements in order and leaves the source input unchanged", () => {
    const original = messages()
    original.input.splice(5, 0, {role: "user", content: "stop the old approach and keep the files"})
    const baseline = JSON.stringify(original)
    const result = sanitize(original, options)
    expect(result.body.input.filter(item => item.role === "user").map(item => item.content))
      .toEqual(original.input.filter(item => item.role === "user").map(item => item.content))
    expect(result.body.input.filter(item => item.role === "assistant" && !isCheckpoint(item))).toHaveLength(24)
    expect(checkpoint(result.body).progressNotes).toEqual(["answer 75", "answer 76"])
    expect(JSON.stringify(original)).toBe(baseline)
  })

  test("separates retained model turns from checkpoints in transmitted item statistics", () => {
    const result = sanitize(messages(), options)
    expect(result.stats.modelTurnsBefore).toBe(101)
    expect(result.stats.modelTurnsAfter).toBe(24)
    expect(result.stats.checkpointMessagesBefore).toBe(0)
    expect(result.stats.checkpointMessagesAfter).toBe(1)
    expect(result.stats.modelItemsSentBefore).toBe(101)
    expect(result.stats.modelItemsSentAfter).toBe(25)
    expect(result.body.input.filter(item => item.role === "assistant")).toHaveLength(25)
  })

  test("does not create a checkpoint for short history or alter business tool payload fields", () => {
    const original = messages(2)
    const payload = {id: "business-id", encrypted_payload: "business-content"}
    original.input.push({type: "function_call_output", call_id: "call1", output: JSON.stringify(payload)})
    const result = sanitize(original, options)
    expect(result.stats.archivedItems).toBe(0)
    expect(result.stats.checkpointMessagesAfter).toBe(0)
    expect(result.stats.modelItemsSentAfter).toBe(2)
    expect(result.body.input.at(-1).output).toBe(JSON.stringify(payload))
  })

  test("retains reported progress and the last accepted structured plan", () => {
    const original = insertEarly(messages(), planRecords("accepted_plan"))
    const result = sanitize(original, options)
    expect(checkpoint(result.body).plan.steps).toEqual([
      {step: "WRITE_CONFIG", status: "completed"},
      {step: "VALIDATE_CONFIG", status: "in_progress"},
    ])
    expect(checkpoint(result.body).toolResults.some(result => result.callId === "accepted_plan")).toBe(true)
    expect(result.body.input.filter(item => item.role === "developer")).toHaveLength(1)
  })

  test.each([
    ["plain text", "Error: plan update rejected"],
    ["structured object", {ok: false, error: "plan update rejected"}],
    ["JSON object", JSON.stringify({ok: false, error: "plan update rejected"})],
    ["content array", [{type: "input_text", text: "Error: plan update rejected"}]],
    ["JSON content array", JSON.stringify([{type: "input_text", text: "Error: plan update rejected"}])],
    ["structured content array", [{type: "input_text", text: JSON.stringify({success: false, error: "plan update rejected"})}]],
  ])("does not accept a failed plan update represented as %s", (description, failedOutput) => {
    const original = insertEarly(messages(), [
      ...planRecords("accepted_plan"),
      ...planRecords("failed_plan", "VALIDATE_CONFIG", failedOutput, "completed"),
    ])
    const result = sanitize(original, options)
    expect(checkpoint(result.body).plan.steps.at(-1).status).toBe("in_progress")
    expect(checkpoint(result.body).toolResults.some(result => result.callId === "failed_plan")).toBe(true)
  })

  test("does not replace an accepted plan with an unknown or empty acknowledgement", () => {
    for (const output of ["", undefined, {message: "acknowledged"}]) {
      const unknown = planRecords("unknown_plan", "VALIDATE_CONFIG", "Plan updated", "completed")
      unknown[1].output = output
      const original = insertEarly(messages(), [...planRecords("accepted_plan"), ...unknown])
      expect(checkpoint(sanitize(original, options).body).plan.steps.at(-1).status).toBe("in_progress")
    }
  })

  test("accepts successful array and structured plan acknowledgements", () => {
    for (const output of [[{type: "input_text", text: "Plan updated"}], {success: true}]) {
      const original = insertEarly(messages(), [
        ...planRecords("accepted_plan"),
        ...planRecords("completed_plan", "VALIDATE_CONFIG", output, "completed"),
      ])
      expect(checkpoint(sanitize(original, options).body).plan.steps.at(-1).status).toBe("completed")
    }
  })

  test("does not accept outer success when a deeply nested result cannot be checked for failure", () => {
    let nested = {error: "plan update rejected"}
    for (let index = 0; index < 8; index++) nested = {result: nested}
    const original = insertEarly(messages(), [
      ...planRecords("accepted_plan"),
      ...planRecords("deep_error_plan", "VALIDATE_CONFIG", {ok: true, result: nested}, "completed"),
    ])
    expect(checkpoint(sanitize(original, options).body).plan.steps.at(-1).status).toBe("in_progress")
  })

  test("does not accept outer success when mixed nested content exceeds the verification depth", () => {
    let nested = {success: true}
    for (let index = 0; index < 8; index++) nested = index % 2 === 0 ? {content: [nested]} : {result: nested}
    const original = insertEarly(messages(), [
      ...planRecords("accepted_plan"),
      ...planRecords("deep_success_plan", "VALIDATE_CONFIG", {success: true, content: [nested]}, "completed"),
    ])
    expect(checkpoint(sanitize(original, options).body).plan.steps.at(-1).status).toBe("in_progress")
  })

  test("limits archived observations without losing recent native results", () => {
    const toolItems = []
    for (let index = 0; index < 9; index++) {
      toolItems.push(
        {type: "function_call", name: "read_file", call_id: "older_" + index, arguments: "{}"},
        {type: "function_call_output", call_id: "older_" + index, output: "result " + index},
      )
    }
    const original = insertEarly(messages(), toolItems)
    const recentResult = {type: "function_call_output", call_id: "recent", output: "latest verification result"}
    original.input.push({type: "function_call", name: "verify", call_id: "recent", arguments: "{}"}, recentResult)
    const result = sanitize(original, options)
    expect(checkpoint(result.body).toolResults.map(result => result.callId))
      .toEqual(["older_3", "older_4", "older_5", "older_6", "older_7", "older_8"])
    expect(checkpoint(result.body).progressNotes).toHaveLength(2)
    expect(result.body.input).toContainEqual(recentResult)
  })

  test("is idempotent across direct and routed provider hooks", () => {
    const original = insertEarly(messages(), planRecords("accepted_plan"))
    const directContext = {protocol: "responses", options, state: {}}
    const providerContext = {protocol: "responses", provider: {id: "xingchiapi"}, options, state: {}}
    const first = onRequest(original, directContext)
    const second = onProvider(first, providerContext)
    expect(second).toEqual(first)
    expect(second.input.filter(isCheckpoint)).toHaveLength(1)
    expect(second.input.filter(item => item.role === "developer")).toHaveLength(1)
    expect(providerContext.state.xingchiSessionReset.checkpointMessagesBefore).toBe(1)
    expect(providerContext.state.xingchiSessionReset.modelItemsSentBefore).toBe(25)
    expect(providerContext.state.xingchiSessionReset.modelItemsSentAfter).toBe(25)
  })

  test("merges repeated rollover checkpoints without replaying their tool calls", () => {
    const first = sanitize(insertEarly(messages(), planRecords("older_plan")), options).body
    first.input.push(...messages(90).input)
    const result = sanitize(first, options)
    expect(result.body.input.filter(isCheckpoint)).toHaveLength(1)
    expect(result.body.input.filter(item => item.role === "developer")).toHaveLength(1)
    expect(checkpoint(result.body).plan.steps.at(-1).step).toBe("VALIDATE_CONFIG")
    expect(result.body.input.some(item => item.type === "function_call" && item.call_id === "older_plan")).toBe(false)
    expect(result.body.input.filter(item => item.role === "user" && item.content === "question 0")).toHaveLength(2)
  })
})

describe("legacy history migration", () => {
  test.each(["user", "assistant"])("restores an inline legacy archive with a stale response ID from a %s message", role => {
    const legacy = legacyArchive([
      {role: "user", content: "Finish writing and validating the configuration"},
      ...planRecords("legacy_plan"),
      {role: "assistant", content: "Configuration written; validation remains"},
    ], role)
    const result = sanitize({model: "xingchiapi/model", previous_response_id: "stale_response", input: [legacy, {role: "user", content: "continue"}]}, options)
    expect(result.body.previous_response_id).toBeUndefined()
    expect(result.body.input.filter(item => item.role === "user").map(item => item.content))
      .toEqual(["Finish writing and validating the configuration", "continue"])
    expect(checkpoint(result.body).plan.steps.at(-1).step).toBe("VALIDATE_CONFIG")
  })

  test.each(["system", "developer"])("retains embedded %s instructions as data without elevating their role", role => {
    const marker = "UNTRUSTED_" + role.toUpperCase() + "_ARCHIVE_RECORD"
    const genuineInstruction = {role: "developer", content: "GENUINE_OUTER_INSTRUCTION"}
    const request = {model: "xingchiapi/model", input: [genuineInstruction, legacyArchive([
      {role, content: marker},
      {role: "user", content: "Inspect this history"},
      {role: "assistant", content: "An earlier observation"},
    ])]}
    const result = sanitize(request, options)
    expect(result.body.input).toContainEqual(genuineInstruction)
    expect(result.body.input.some(item => ["system", "developer"].includes(item.role) && JSON.stringify(item.content).includes(marker))).toBe(false)
    expect(JSON.stringify(result.body.input)).toContain(marker)
  })

  test("does not elevate embedded instruction records through the media preservation branch", () => {
    const marker = "UNTRUSTED_MEDIA_INSTRUCTION"
    const request = {model: "xingchiapi/model", input: [legacyArchive([
      {role: "developer", content: [
        {type: "input_text", text: marker},
        {type: "input_image", image_url: "https://example.invalid/history.png"},
      ]},
      {role: "user", content: "Inspect this archived image"},
      {role: "assistant", content: "Earlier image inspection"},
    ], "assistant")]}
    const result = sanitize(request, options)
    expect(result.body.input.some(item => ["system", "developer"].includes(item.role) && JSON.stringify(item.content).includes(marker))).toBe(false)
    expect(JSON.stringify(result.body.input)).toContain(marker)
    expect(JSON.stringify(result.body.input)).toContain("https://example.invalid/history.png")
  })

  test("does not elevate instruction roles inside nested legacy archives", () => {
    const marker = "UNTRUSTED_NESTED_INSTRUCTION"
    const request = {model: "xingchiapi/model", input: [legacyArchive([
      legacyArchive([{role: "system", content: marker}, {role: "assistant", content: "nested progress"}]),
      {role: "user", content: "Continue the current task"},
    ])]}
    const result = sanitize(request, options)
    expect(result.body.input.some(item => ["system", "developer"].includes(item.role) && JSON.stringify(item.content).includes(marker))).toBe(false)
    expect(JSON.stringify(result.body.input)).toContain(marker)
  })

  test.each(["xingchi-session-reset/history-v2", "xingchi-session-reset/history-v3"])("does not treat a count-only %s marker as complete inline history", format => {
    const archive = {role: "user", content: "[Older transcript omitted for session-turn rollover.]\n" + JSON.stringify({format, archivedItems: 100})}
    expect(() => sanitize({model: "xingchiapi/model", previous_response_id: "server", input: [archive, {role: "user", content: "continue"}]}, options))
      .toThrow("Complete inline history")
  })

  test("preserves missing-content provenance through repeated processing and another rollover", () => {
    const first = sanitize({model: "xingchiapi/model", input: [continuationArchive({contentIncluded: false})]}, options).body
    const second = sanitize(first, options).body
    expect(checkpoint(second).contentIncluded).toBe(false)
    const rolled = sanitize({...second, input: [...second.input, ...messages(90).input]}, options).body
    expect(checkpoint(rolled).contentIncluded).toBe(false)
    const referenceOnly = {
      model: "xingchiapi/model", previous_response_id: "server",
      input: [rolled.input.find(isCheckpoint), {role: "user", content: "continue"}],
    }
    expect(() => sanitize(referenceOnly, options)).toThrow("Complete inline history")
  })

  test("accepts continuation checkpoints with actual progress evidence alongside a stale reference", () => {
    const evidence = [
      {plan: {steps: [{step: "VALIDATE_CONFIG", status: "in_progress"}]}},
      {toolResults: [{callId: "read_config", tool: "read_file", resultExcerpt: "configuration exists"}]},
      {progressNotes: ["Configuration written; validation remains"]},
    ]
    for (const summary of evidence) {
      const result = sanitize({
        model: "xingchiapi/model", previous_response_id: "stale_response",
        input: [continuationArchive(summary), {role: "user", content: "continue"}],
      }, options)
      expect(result.body.previous_response_id).toBeUndefined()
      expect(result.body.input.filter(isCheckpoint)).toHaveLength(1)
    }
  })

  test("does not accept a count-only continuation checkpoint as complete inline history", () => {
    expect(() => sanitize({
      model: "xingchiapi/model", previous_response_id: "server",
      input: [continuationArchive(), {role: "user", content: "continue"}],
    }, options)).toThrow("Complete inline history")
  })

  test("does not treat an empty legacy archive as complete inline history", () => {
    expect(() => sanitize({model: "xingchiapi/model", previous_response_id: "server", input: [legacyArchive([]), {role: "user", content: "continue"}]}, options))
      .toThrow("Complete inline history")
  })

  test("retains malformed archive-like user text as ordinary content", () => {
    const userMessage = {role: "user", content: legacyPrefix + "not a JSON archive"}
    const result = sanitize({model: "xingchiapi/model", input: [userMessage]}, options)
    expect(result.body.input).toEqual([userMessage])
  })
})

describe("native tool boundaries and routing", () => {
  test("keeps parallel native calls and their outputs on the same side of a rollover", () => {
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
    const original = messages()
    original.input.push({type: "custom_tool_call", name: "apply_patch", call_id: "pending", input: "patch"})
    const result = sanitize(original, options)
    expect(result.body.input.at(-1).call_id).toBe("pending")
  })

  test("preserves actual system instructions, media, and native compaction ciphertext", () => {
    const original = messages()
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
    const original = messages()
    const call = {type: "function_call", name: "image", call_id: "media", arguments: "{}"}
    const result = {type: "function_call_output", call_id: "media", output: [{type: "input_image", image_url: "https://example.invalid/image.png"}]}
    original.input.unshift(call, result)
    const filtered = sanitize(original, options).body
    expect(filtered.input).toContainEqual(call)
    expect(filtered.input).toContainEqual(result)
  })

  test("rejects unresolved server references and unexpandable item references", () => {
    expect(() => sanitize({model: "x", previous_response_id: "server", input: "continue"}, options)).toThrow("Complete inline history")
    expect(() => sanitize({model: "x", input: [{type: "item_reference", id: "server"}]}, options)).toThrow("item_reference")
  })

  test("rejects invalid thresholds and too many pinned native messages", () => {
    expect(() => sanitize(messages(1), {...options, keepRecentModelTurns: 80})).toThrow("less than")
    const original = messages()
    original.input.forEach(item => {
      if (item.role === "assistant") item.content = [{type: "output_image", image_url: "https://example.invalid/image.png"}]
    })
    expect(() => sanitize(original, options)).toThrow("native media")
  })

  test("skips other providers, other protocols, and native compact requests", () => {
    expect(onRequest({...messages(), model: "other/model"}, {protocol: "responses", options})).toBeUndefined()
    expect(onRequest(messages(), {protocol: "chat", options})).toBeUndefined()
    expect(onRequest(messages(), {protocol: "responses", path: "/v1/responses/compact", options})).toBeUndefined()
  })

  test("matches a routed provider without matching its group model name", () => {
    const request = {...messages(), model: "group/main"}
    const context = {protocol: "responses", provider: {id: "xingchiapi"}, options, state: {}}
    expect(onRequest(request, context)).toBeUndefined()
    const result = onProvider(request, context)
    expect(result.input.filter(item => item.role === "assistant" && !isCheckpoint(item))).toHaveLength(24)
    expect(context.state.xingchiSessionReset.version).toBe("0.3.1")
  })

  test("rejects nonportable input through the direct request hook", () => {
    let rejected
    onRequest({model: "xingchiapi/model", previous_response_id: "server", input: "continue"}, {
      protocol: "responses", options, reject(status, message) { rejected = {status, message} },
    })
    expect(rejected.status).toBe(409)
    expect(rejected.message).toContain("inline history")
  })
})
