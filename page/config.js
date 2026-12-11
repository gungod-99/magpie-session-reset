(() => {
  const defaults = {maxModelTurns: 80, keepRecentModelTurns: 24, dropReasoning: true}
  const providerKey = value => String(value).replace(/^magpie:/i, "").toLowerCase()
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value)

  function normalizeRule(rule) {
    if (!object(rule)) throw new Error("规则格式无效，请检查插件配置。")
    return {
      ...rule,
      providerId: typeof rule.providerId === "string" ? rule.providerId.trim() : "",
      enabled: rule.enabled !== false,
      maxModelTurns: rule.maxModelTurns === undefined ? defaults.maxModelTurns : rule.maxModelTurns,
      keepRecentModelTurns: rule.keepRecentModelTurns === undefined ? defaults.keepRecentModelTurns : rule.keepRecentModelTurns,
      dropReasoning: rule.dropReasoning !== false,
    }
  }

  function loadOptions(options, providers) {
    if (!object(options)) throw new Error("插件配置格式无效。")
    if (Object.hasOwn(options, "rules")) {
      if (!Array.isArray(options.rules)) throw new Error("规则列表格式无效，请检查插件配置。")
      return {rules: options.rules.map(normalizeRule), migrated: false, wasAll: false}
    }
    if (options.all !== true && !Array.isArray(options.providers)) {
      return {rules: [], migrated: false, wasAll: false}
    }
    const selected = options.all === true
      ? providers.map(provider => provider.id)
      : options.providers
    const rules = []
    const seen = new Set()
    for (const selectedId of selected) {
      if (typeof selectedId !== "string" || !selectedId.trim()) throw new Error("旧版供应商标识格式无效。")
      const provider = providers.find(entry => providerKey(entry.id) === providerKey(selectedId)
        || providerKey(entry.name) === providerKey(selectedId))
      const providerId = provider ? provider.id : String(selectedId).replace(/^magpie:/i, "")
      const identity = providerKey(providerId)
      if (seen.has(identity)) continue
      seen.add(identity)
      rules.push(normalizeRule({
        providerId,
        maxModelTurns: options.maxModelTurns,
        keepRecentModelTurns: options.keepRecentModelTurns,
        dropReasoning: options.dropReasoning,
      }))
    }
    return {rules, migrated: true, wasAll: options.all === true}
  }

  function validateRule(rule) {
    const normalized = normalizeRule(rule)
    if (!normalized.providerId) throw new Error("请选择供应商。")
    if (!Number.isInteger(normalized.maxModelTurns) || normalized.maxModelTurns < 2 || normalized.maxModelTurns > 95) {
      throw new Error("触发轮数必须是 2 到 95 之间的整数。")
    }
    if (!Number.isInteger(normalized.keepRecentModelTurns) || normalized.keepRecentModelTurns < 1
      || normalized.keepRecentModelTurns >= normalized.maxModelTurns) {
      throw new Error("保留轮数必须是正整数，并小于触发轮数。")
    }
    return normalized
  }

  function saveOptions(options, rules, diagnostics) {
    if (!object(options)) throw new Error("插件配置格式无效。")
    const identities = new Set()
    const validated = rules.map(rule => {
      const normalized = validateRule(rule)
      const identity = providerKey(normalized.providerId)
      if (identities.has(identity)) throw new Error("同一供应商只能有一条规则。")
      identities.add(identity)
      return normalized
    })
    const saved = {...options, all: false, diagnostics: diagnostics === true, rules: validated}
    delete saved.providers
    return saved
  }

  globalThis.SessionResetConfig = {defaults, providerKey, loadOptions, validateRule, saveOptions}
})()
