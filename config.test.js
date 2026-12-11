import {test, expect} from "bun:test"
import {readFileSync} from "node:fs"
import {runInNewContext} from "node:vm"

const environment = {}
runInNewContext(readFileSync(new URL("./page/config.js", import.meta.url), "utf8"), environment)
const config = environment.SessionResetConfig
const providers = [{id: "xingchi-live", name: "XingchiAPI"}, {id: "other", name: "其他供应商"}]

test("legacy provider names migrate to exact provider IDs and keep thresholds", () => {
  const loaded = config.loadOptions({providers: ["magpie:xingchiapi"], maxModelTurns: 70, keepRecentModelTurns: 18, dropReasoning: false}, providers)
  expect(loaded.migrated).toBe(true)
  expect(loaded.rules).toEqual([{providerId: "xingchi-live", enabled: true, maxModelTurns: 70, keepRecentModelTurns: 18, dropReasoning: false}])
})

test("legacy all providers and unavailable provider IDs remain visible", () => {
  const all = config.loadOptions({all: true}, providers)
  expect(all.wasAll).toBe(true)
  expect(all.rules.map(rule => rule.providerId)).toEqual(["xingchi-live", "other"])
  const unavailable = config.loadOptions({providers: ["retired-provider", "retired-provider"]}, providers)
  expect(unavailable.rules).toHaveLength(1)
  expect(unavailable.rules[0].providerId).toBe("retired-provider")
})

test("empty options without legacy selectors default to empty rules without migration notice", () => {
  expect(config.loadOptions({}, providers)).toEqual({rules: [], migrated: false, wasAll: false})
})

test("explicit rules override legacy selectors and empty rules disable all", () => {
  expect(config.loadOptions({all: true, providers: ["other"], rules: []}, providers))
    .toEqual({rules: [], migrated: false, wasAll: false})
  const loaded = config.loadOptions({all: true, rules: [{providerId: "other", enabled: false}]}, providers)
  expect(loaded.rules).toEqual([{providerId: "other", enabled: false, maxModelTurns: 80, keepRecentModelTurns: 24, dropReasoning: true}])
})

test("saving migrates selectors without changing unknown options or unavailable rules", () => {
  const original = {all: true, providers: ["other"], custom: {preserved: true}, diagnostics: false}
  const saved = config.saveOptions(original, [{providerId: "retired-provider", enabled: false, customRule: "kept"}], true)
  expect(saved.all).toBe(false)
  expect(saved.providers).toBeUndefined()
  expect(saved.custom).toEqual({preserved: true})
  expect(saved.diagnostics).toBe(true)
  expect(saved.rules[0].customRule).toBe("kept")
  expect(saved.rules[0].enabled).toBe(false)
  expect(original.providers).toEqual(["other"])
  expect(config.saveOptions(original, [], false).rules).toEqual([])
})

test("invalid thresholds and duplicate providers cannot be saved", () => {
  for (const maxModelTurns of [1, 96, 80.5, "80", NaN]) {
    expect(() => config.validateRule({providerId: "other", maxModelTurns})).toThrow()
  }
  for (const keepRecentModelTurns of [0, 80, 81, 24.5, "24", NaN]) {
    expect(() => config.validateRule({providerId: "other", keepRecentModelTurns})).toThrow()
  }
  expect(() => config.validateRule({providerId: " "})).toThrow()
  expect(() => config.saveOptions({}, [{providerId: "other"}, {providerId: "MAGPIE:Other"}], false)).toThrow()
  expect(() => config.loadOptions({rules: {}}, providers)).toThrow()
  expect(() => config.loadOptions({providers: [{}]}, providers)).toThrow()
})
