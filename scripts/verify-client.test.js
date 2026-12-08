import {describe, expect, test} from "bun:test"
import {buildFixtures, forwardedHeaders, parseResponse, prepareFixture} from "./verify-client.mjs"

const completed = result => ({type: "response.completed", response: {status: "completed", output: [{type: "message", content: [{type: "output_text", text: JSON.stringify(result)}]}]}})
const sse = events => events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("")

describe("real client verification boundaries", () => {
  test("requires a real completion and checks semantic values", () => {
    const semantic = {action: "REPORT_COMPLETE", target: "fixture", evidence: "finished"}
    expect(parseResponse(sse([completed(semantic)]))).toMatchObject({completed: true, semantic, forbiddenTools: false})
    expect(parseResponse('data: {"type":"response.output_text.delta","delta":"done"}\n\n').completed).toBe(false)
    const response = completed(semantic)
    response.response.usage = {input_tokens: 20, output_tokens: 10, total_tokens: 30, output_tokens_details: {reasoning_tokens: 4}, input_tokens_details: {per_item_attribution: [{extra: "omitted"}]}}
    expect(parseResponse(sse([response])).usage).toEqual({input_tokens: 20, output_tokens: 10, reasoning_tokens: 4, total_tokens: 30})
  })

  test("does not hide stream errors behind a later completion", () => {
    const result = parseResponse(sse([{type: "error", error: {code: "synthetic_failure"}}, completed({})]))
    expect(result.completed).toBe(true)
    expect(result.error.code).toBe("synthetic_failure")
  })

  test("blocks native tool calls even when a final answer is also present", () => {
    const result = parseResponse(sse([
      {type: "response.output_item.added", item: {type: "function_call", name: "shell", arguments: "{}"}}, completed({}),
    ]))
    expect(result.forbiddenTools).toBe(true)
    expect(parseResponse(sse([{type: "response.function_call_arguments.delta", delta: "{}"}, completed({})])).forbiddenTools).toBe(true)
  })

  test("passes real client identity unchanged and replaces only transport headers", () => {
    const headers = forwardedHeaders(["User-Agent", "real-codex-version", "Originator", "codex_cli_rs", "Authorization", "Bearer synthetic-test-key", "Host", "127.0.0.1:1", "Content-Length", "1", "Connection", "keep-alive"], new URL("https://api.example.invalid/v1/responses"), 123)
    expect(headers).toEqual(["User-Agent", "real-codex-version", "Originator", "codex_cli_rs", "Authorization", "Bearer synthetic-test-key", "Host", "api.example.invalid", "Content-Length", "123"])
  })

  test("uses at most three scenarios and performs both configured rollover phases", () => {
    const fixtures = buildFixtures()
    expect(fixtures).toHaveLength(3)
    let transforms = 0
    const sanitize = body => { transforms++; return {body, stats: {transforms}} }
    const prepared = prepareFixture(fixtures.at(-1), sanitize, "fixture-model")
    expect(transforms).toBe(2)
    expect(prepared.transforms).toHaveLength(2)
    expect(prepared.body.tools).toEqual([])
    expect(prepared.body.tool_choice).toBe("none")
    expect(prepared.body.input.at(-1).content).toBe("继续。")
    expect(prepared.body.input.some(item => Array.isArray(item.output) && item.output[0].text.includes("rejected"))).toBe(true)
  })
})
