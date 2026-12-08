(() => {
  const config = globalThis.SessionResetConfig
  const elements = {}
  for (const element of document.querySelectorAll("[id]")) elements[element.id] = element
  let providers = []
  let options = {}
  let rules = []
  let savedRules = []
  let savedDiagnostics = false
  let editing = null
  let loading = true
  let saving = false
  let loaded = false
  let migrated = false
  let lastSaveAttempt = 0

  function message(text, error = false) {
    elements.status.textContent = text
    elements.status.dataset.error = String(error)
  }

  function dirty() {
    return JSON.stringify(rules) !== JSON.stringify(savedRules)
      || elements.diagnostics.checked !== savedDiagnostics
  }

  function controls() {
    const busy = loading || saving || !loaded
    const editingRule = editing !== null
    elements.refresh.disabled = loading || saving || editingRule
    elements["add-rule"].disabled = busy || editingRule
      || !providers.some(provider => !rules.some(rule => config.providerKey(rule.providerId) === config.providerKey(provider.id)))
    elements.save.disabled = busy || editingRule || (!dirty() && !migrated)
    elements.discard.disabled = busy || (!dirty() && !editingRule)
    elements.diagnostics.disabled = busy
    for (const input of elements["rule-form"].querySelectorAll("button, input, select")) input.disabled = busy
    for (const input of elements.rules.querySelectorAll("button, input")) input.disabled = busy || editingRule
  }

  function providerName(providerId) {
    return providers.find(provider => config.providerKey(provider.id) === config.providerKey(providerId))
  }

  function create(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  function renderRules() {
    elements.rules.replaceChildren()
    elements["rule-count"].textContent = String(rules.length)
    elements.empty.hidden = rules.length !== 0
    rules.forEach((rule, index) => {
      const provider = providerName(rule.providerId)
      const row = create("article", "rule")
      const main = create("div", "rule-main")
      const heading = create("div", "rule-head")
      heading.append(create("span", "rule-name", provider?.name || rule.providerId || "未设置供应商"))
      if (!provider) heading.append(create("span", "badge", "供应商不可用"))
      main.append(heading, create("p", "rule-id muted", rule.providerId))
      main.append(create("p", "detail", `${rule.maxModelTurns} 轮触发 · 保留近期 ${rule.keepRecentModelTurns} 轮 · ${rule.dropReasoning ? "移除历史推理" : "保留历史推理"}`))
      const actions = create("div", "rule-actions")
      const toggle = create("label", "toggle")
      const enabled = create("input")
      enabled.type = "checkbox"
      enabled.checked = rule.enabled
      enabled.setAttribute("aria-label", `启用 ${provider?.name || rule.providerId} 的规则`)
      enabled.addEventListener("change", () => {
        rules[index] = {...rule, enabled: enabled.checked}
        message("更改尚未保存。")
        controls()
      })
      toggle.append(enabled, document.createTextNode("启用"))
      const edit = create("button", "quiet", "编辑")
      edit.type = "button"
      edit.addEventListener("click", () => openEditor(index))
      const remove = create("button", "quiet danger", "删除")
      remove.type = "button"
      remove.addEventListener("click", () => {
        rules.splice(index, 1)
        renderRules()
        message("规则已移除，保存后生效；可放弃更改恢复。")
      })
      actions.append(toggle, edit, remove)
      row.append(main, actions)
      elements.rules.append(row)
    })
    controls()
  }

  function closeEditor() {
    editing = null
    elements.editor.hidden = true
    elements["form-error"].hidden = true
    controls()
  }

  function openEditor(index) {
    editing = index
    const rule = index < 0 ? {...config.defaults, enabled: true, providerId: ""} : rules[index]
    elements.provider.replaceChildren()
    const entries = [...providers]
    if (rule.providerId && !providerName(rule.providerId)) entries.unshift({id: rule.providerId, name: "供应商不可用"})
    for (const provider of entries) {
      const option = create("option", "", `${provider.name} · ${provider.id}`)
      option.value = provider.id
      option.disabled = rules.some((existing, existingIndex) => existingIndex !== index
        && config.providerKey(existing.providerId) === config.providerKey(provider.id))
      elements.provider.append(option)
    }
    if (rule.providerId) elements.provider.value = providerName(rule.providerId)?.id || rule.providerId
    else elements.provider.value = [...elements.provider.options].find(option => !option.disabled)?.value || ""
    elements["max-turns"].value = rule.maxModelTurns
    elements["keep-turns"].value = rule.keepRecentModelTurns
    elements["rule-enabled"].checked = rule.enabled
    elements["drop-reasoning"].checked = rule.dropReasoning
    elements["editor-title"].textContent = index < 0 ? "添加规则" : "编辑规则"
    elements["apply-rule"].textContent = index < 0 ? "添加到规则" : "应用修改"
    elements["form-error"].hidden = true
    elements.editor.hidden = false
    controls()
    elements.provider.focus()
    elements.editor.scrollIntoView({block: "nearest", behavior: "smooth"})
  }

  elements["apply-rule"].addEventListener("click", event => {
    event.preventDefault()
    try {
      const previous = editing < 0 ? {} : rules[editing]
      const rule = config.validateRule({
        ...previous,
        providerId: elements.provider.value,
        enabled: elements["rule-enabled"].checked,
        maxModelTurns: elements["max-turns"].valueAsNumber,
        keepRecentModelTurns: elements["keep-turns"].valueAsNumber,
        dropReasoning: elements["drop-reasoning"].checked,
      })
      if (rules.some((existing, index) => index !== editing
        && config.providerKey(existing.providerId) === config.providerKey(rule.providerId))) {
        throw new Error("同一供应商只能有一条规则。")
      }
      if (editing < 0) rules.push(rule)
      else rules[editing] = rule
      closeEditor()
      renderRules()
      message("更改尚未保存。")
    } catch (error) {
      elements["form-error"].textContent = error.message
      elements["form-error"].hidden = false
    }
  })

  elements["rule-form"].addEventListener("keydown", event => {
    if (event.key === "Enter" && event.target.matches("input, select")) {
      event.preventDefault()
      elements["apply-rule"].click()
    }
  })

  elements["add-rule"].addEventListener("click", () => openEditor(-1))
  elements["cancel-rule"].addEventListener("click", closeEditor)
  elements.diagnostics.addEventListener("change", () => { message("更改尚未保存。"); controls() })
  elements.discard.addEventListener("click", () => {
    rules = savedRules.map(rule => ({...rule}))
    elements.diagnostics.checked = savedDiagnostics
    closeEditor()
    renderRules()
    message("已恢复为上次保存的配置。")
  })

  async function refreshProviders() {
    const result = await window.magpie.read("providers:list")
    if (!Array.isArray(result)) throw new Error("无法读取供应商列表，请更新 Magpie 后重试。")
    providers = result.filter(provider => provider && typeof provider.id === "string" && provider.id
      && typeof provider.name === "string").map(provider => ({id: provider.id, name: provider.name}))
      .sort((first, second) => first.name.localeCompare(second.name, "zh-CN"))
  }

  async function load() {
    loading = true
    controls()
    message("正在加载配置…")
    try {
      if (!window.magpie?.options?.get || !window.magpie?.options?.set || !window.magpie?.read) {
        throw new Error("请从 Magpie 的插件页面打开，并使用支持页面配置的 Magpie 版本。")
      }
      await window.magpie.ready
      document.documentElement.lang = "zh-CN"
      window.magpie.onTheme?.(() => { document.documentElement.lang = "zh-CN" })
      await refreshProviders()
      options = await window.magpie.options.get()
      const state = config.loadOptions(options, providers)
      rules = state.rules
      savedRules = rules.map(rule => ({...rule}))
      savedDiagnostics = options.diagnostics === true
      elements.diagnostics.checked = savedDiagnostics
      migrated = state.migrated
      elements.migration.hidden = !migrated
      elements.migration.textContent = state.wasAll
        ? "已将旧版的全部供应商设置展开为当前列表。保存后按规则逐一生效，新增供应商需另加规则。"
        : "已读取旧版供应商设置。保存后按下方规则管理，各供应商可分别调整。"
      loaded = true
      renderRules()
      message(migrated ? "旧版配置已载入，保存后完成迁移。" : "配置已加载。")
    } catch (error) {
      message(`加载失败：${error.message}`, true)
    } finally {
      loading = false
      controls()
    }
  }

  elements.refresh.addEventListener("click", async () => {
    if (!loaded) return load()
    loading = true
    controls()
    try {
      await refreshProviders()
      renderRules()
      message(dirty() ? "供应商已刷新，更改尚未保存。" : "供应商已刷新。")
    } catch (error) {
      message(`刷新失败：${error.message}`, true)
    } finally {
      loading = false
      controls()
    }
  })

  elements.save.addEventListener("click", async () => {
    saving = true
    controls()
    message("正在保存…")
    try {
      const delay = lastSaveAttempt + 1100 - Date.now()
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      const latest = await window.magpie.options.get()
      const next = config.saveOptions(latest, rules, elements.diagnostics.checked)
      lastSaveAttempt = Date.now()
      const saved = await window.magpie.options.set(next)
      const state = config.loadOptions(saved, providers)
      options = saved
      rules = state.rules
      savedRules = rules.map(rule => ({...rule}))
      savedDiagnostics = saved.diagnostics === true
      elements.diagnostics.checked = savedDiagnostics
      migrated = false
      elements.migration.hidden = true
      renderRules()
      message("已保存，后续请求将使用新规则。")
    } catch (error) {
      message(`保存失败：${error.message}；当前更改已保留，可重试。`, true)
    } finally {
      saving = false
      controls()
    }
  })

  load()
})()
