import {describe, expect, test} from "bun:test"
import {mkdtempSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {appendEvent, clearEvents, deleteEvent, queryEvents, updateEvent} from "./lib/store.js"
import {onRequest as hookOnRequest, onResponse as hookOnResponse} from "./hooks.js"
import {parseEnabledProviders, startService} from "./service.js"

function tempDir() {
  return mkdtempSync(join(tmpdir(), "magpie-sr-test-"))
}

describe("event store pagination and deletion", () => {
  test("paginates newest-first, filters by kind/provider, deletes single and clears filtered", () => {
    const dir = tempDir()
    try {
      for (let i = 1; i <= 15; i++) {
        appendEvent({
          id: `ev-${i}`,
          time: new Date(1700000000000 + i * 1000).toISOString(),
          kind: i % 3 === 0 ? "error" : i % 2 === 0 ? "diagnostic" : "rollover",
          provider: i % 2 === 0 ? "omni" : "xingchiapi",
          model: i % 2 === 0 ? "omni/gpt-6.1-sol" : "xingchiapi/gpt-6.1-sol",
          epoch: i % 2 === 0 ? 0 : 1,
        }, dir)
      }

      const page1 = queryEvents({page: 1, pageSize: 6}, dir)
      expect(page1.total).toBe(15)
      expect(page1.totalPages).toBe(3)
      expect(page1.items).toHaveLength(6)
      expect(page1.items[0].id).toBe("ev-15")
      expect(page1.counts).toEqual({all: 15, rollover: 5, diagnostic: 5, error: 5})

      const page3 = queryEvents({page: 3, pageSize: 6}, dir)
      expect(page3.items.map(x => x.id)).toEqual(["ev-3", "ev-2", "ev-1"])

      expect(updateEvent("ev-15", {status: "completed", durationMs: 420}, dir)).toBe(true)
      expect(queryEvents({page: 1, pageSize: 1}, dir).items[0].durationMs).toBe(420)

      expect(deleteEvent("ev-15", dir)).toBe(true)
      expect(deleteEvent("missing", dir)).toBe(false)
      expect(queryEvents({}, dir).total).toBe(14)

      const clearedErrors = clearEvents({kind: "error"}, dir)
      expect(clearedErrors.deleted).toBe(4)
      expect(queryEvents({kind: "error"}, dir).total).toBe(0)

      const clearedOmni = clearEvents({provider: "omni"}, dir)
      expect(clearedOmni.deleted).toBeGreaterThan(0)
      expect(queryEvents({provider: "omni"}, dir).total).toBe(0)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe("gateway observer hooks", () => {
  test("records rollovers and response usage without mutating request body", () => {
    const dir = tempDir()
    try {
      const input = []
      for (let i = 0; i < 82; i++) {
        input.push({role: "user", content: "q " + i})
        input.push({role: "assistant", content: "a " + i})
      }
      const body = {model: "omni/gpt-6.1-sol", input, prompt_cache_key: "sess-1"}
      const state = {}
      const options = {dataDir: dir, diagnostics: false, rules: [{providerId: "omni", enabled: true, maxModelTurns: 80, keepRecentModelTurns: 24}]}

      const ret = hookOnRequest(body, {protocol: "responses", agent: "codex", session: "s1", options, state})
      expect(ret).toBeUndefined()
      expect(state.srEventId).toBeDefined()

      hookOnResponse({usage: {input_tokens: 5000, input_tokens_details: {cached_tokens: 4500}, output_tokens: 50}}, {success: true, state})
      const rows = queryEvents({}, dir)
      expect(rows.total).toBe(1)
      expect(rows.items[0].kind).toBe("rollover")
      expect(rows.items[0].epoch).toBe(1)
      expect(rows.items[0].status).toBe("completed")
      expect(rows.items[0].usage).toEqual({input: 5000, cached: 4500, output: 50, reasoning: 0})
      expect(rows.items[0].promptCacheKeyRotated).toBe(true)

      // Short request with diagnostics=false is not logged
      const shortState = {}
      hookOnRequest({model: "omni/gpt-6.1-sol", input: [{role: "user", content: "hi"}]}, {protocol: "responses", options, state: shortState})
      expect(shortState.srEventId).toBeUndefined()
      expect(queryEvents({}, dir).total).toBe(1)

      // Short request with diagnostics=true IS logged as diagnostic
      const diagState = {}
      hookOnRequest({model: "omni/gpt-6.1-sol", input: [{role: "user", content: "hi"}]}, {protocol: "responses", options: {...options, diagnostics: true}, state: diagState})
      expect(diagState.srEventId).toBeDefined()
      expect(queryEvents({kind: "diagnostic"}, dir).total).toBe(1)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe("local loopback service", () => {
  test("parses only enabled providers from Magpie /v1/models", () => {
    const parsed = parseEnabledProviders({
      data: [
        {id: "ai-chatflowsai/gpt-6.1-sol", owned_by: "ai-chatflowsai", display_name: "GPT-6.1 Sol", magpie_label: "GPT-6.1 Sol · Chat", native_endpoints: ["/v1/responses"]},
        {id: "ai-chatflowsai/gpt-6-astra", owned_by: "ai-chatflowsai", display_name: "GPT-6 Astra", magpie_label: "GPT-6 Astra · Chat", native_endpoints: ["/v1/chat/completions", "/v1/responses"]},
        {id: "omni/gpt-6-astra", owned_by: "omni", display_name: "GPT-6 Astra", magpie_label: "GPT-6 Astra · Omni", native_endpoints: ["/v1/responses"]},
        {id: "xiao/deepseek-v4.1", owned_by: "xiao", display_name: "DeepSeek V4.1", magpie_label: "DeepSeek V4.1 · xiao", native_endpoints: ["/v1/chat/completions"]},
      ],
    })
    expect(parsed.map(p => ({id: p.id, name: p.name, modelCount: p.modelCount, supportsResponses: p.supportsResponses}))).toEqual([
      {id: "ai-chatflowsai", name: "Chat", modelCount: 2, supportsResponses: true},
      {id: "omni", name: "Omni", modelCount: 1, supportsResponses: true},
      {id: "xiao", name: "xiao", modelCount: 1, supportsResponses: false},
    ])
  })

  test("serves authenticated provider list, paginated events, and delete endpoints", async () => {
    const dir = tempDir()
    const mockGateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/v1/models") {
          return Response.json({
            data: [{id: "xingchiapi/gpt-6.1-sol", owned_by: "xingchiapi", magpie_label: "GPT-6.1 Sol · 星驰", native_endpoints: ["/v1/responses"]}],
          })
        }
        return new Response("Not found", {status: 404})
      },
    })
    const svc = startService({port: 0, gateway: `http://127.0.0.1:${mockGateway.port}`, dataDir: dir})
    try {
      const base = `http://127.0.0.1:${svc.port}`

      // Unauthorized API call rejected
      const unauth = await fetch(`${base}/api/providers`)
      expect(unauth.status).toBe(401)

      // Fetch HTML and extract per-instance token
      const htmlRes = await fetch(`${base}/`)
      expect(htmlRes.status).toBe(200)
      const html = await htmlRes.text()
      const token = html.match(/name="sr-token" content="([a-f0-9]+)"/)?.[1]
      expect(token).toBeDefined()
      const headers = {Authorization: `Bearer ${token}`}

      // Enabled providers from mock gateway
      const provRes = await fetch(`${base}/api/providers`, {headers})
      const provData = await provRes.json()
      expect(provData.gatewayReachable).toBe(true)
      expect(provData.providers).toHaveLength(1)
      expect(provData.providers[0]).toMatchObject({id: "xingchiapi", name: "星驰", modelCount: 1, supportsResponses: true})

      // Paginated events + single delete + clear
      appendEvent({id: "e1", kind: "rollover", provider: "xingchiapi", model: "xingchiapi/gpt-6.1-sol", epoch: 1}, dir)
      appendEvent({id: "e2", kind: "diagnostic", provider: "omni", model: "omni/gpt-6.1-sol", epoch: 0}, dir)

      const evData = await (await fetch(`${base}/api/events?page=1&pageSize=1`, {headers})).json()
      expect(evData.total).toBe(2)
      expect(evData.totalPages).toBe(2)
      expect(evData.items[0].id).toBe("e2")

      const delOne = await fetch(`${base}/api/events/e2`, {method: "DELETE", headers})
      expect(delOne.status).toBe(200)
      expect((await (await fetch(`${base}/api/events`, {headers})).json()).total).toBe(1)

      const delAll = await fetch(`${base}/api/events?kind=all`, {method: "DELETE", headers})
      expect((await delAll.json()).deleted).toBe(1)
      expect((await (await fetch(`${base}/api/events`, {headers})).json()).total).toBe(0)
    } finally {
      svc.close()
      mockGateway.stop(true)
      rmSync(dir, {recursive: true, force: true})
    }
  })
})
