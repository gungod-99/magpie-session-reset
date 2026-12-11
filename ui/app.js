(() => {
  const config = globalThis.SessionResetConfig
  const apiToken = document.querySelector('meta[name="sr-token"]')?.getAttribute("content") || ""
  const el = {}
  for (const node of document.querySelectorAll("[id]")) el[node.id] = node

  let providers = [] // ONLY enabled providers from /api/providers
  let gatewayReachable = false
  let rules = []
  let savedRules = []
  let savedDiagnostics = false
  let selectedId = ""
  let filterMode = "all"
  let searchQuery = ""
  let loading = true
  let saving = false
  let loaded = false
  let migrated = false
  let lastSaveAttempt = 0
  let activeTab = "rules"

  // History & logs pagination state
  let historyKind = "all"
  let historyProvider = ""
  let historyPage = 1
  let historyPageSize = 10
  let historyData = {items: [], total: 0, page: 1, pageSize: 10, totalPages: 1, counts: {all: 0, rollover: 0, diagnostic: 0, error: 0}, providers: []}
  const expandedIds = new Set()

  const keyOf = id => config.providerKey(id)
  const findRuleIndex = id => rules.findIndex(r => keyOf(r.providerId) === keyOf(id))
  const findProvider = id => providers.find(p => keyOf(p.id) === keyOf(id))

  async function apiFetch(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: {
        Authorization: `Bearer ${apiToken}`,
        ...(options.headers || {}),
      },
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  }

  function dirty() {
    return JSON.stringify(rules) !== JSON.stringify(savedRules)
      || el.diagnostics.checked !== savedDiagnostics
  }

  function hasValidationError() {
    for (const rule of rules) {
      try { config.validateRule(rule) } catch { return true }
    }
    return false
  }

  function setStatus(text, isError = false) {
    el.status.textContent = text
    el.status.dataset.error = String(isError)
  }

  function updateTopIndicator(errorText) {
    const enabledCount = rules.filter(r => r.enabled).length
    el["rule-count"].textContent = String(rules.length)
    el["event-count"].textContent = String(historyData.counts?.all ?? 0)
    el["provider-count"].textContent = String(providers.length)

    if (errorText) {
      el["live-dot"].className = "dot err"
      el["live-text"].textContent = errorText
      return
    }
    if (!loaded) {
      el["live-dot"].className = "dot"
      el["live-text"].textContent = "正在连接…"
      return
    }
    if (dirty() || migrated) {
      el["live-dot"].className = "dot dirty"
      el["live-text"].textContent = `${enabledCount} 条已启用 · 未保存`
      return
    }
    if (!gatewayReachable) {
      el["live-dot"].className = "dot err"
      el["live-text"].textContent = "网关未连接"
      return
    }
    el["live-dot"].className = "dot ok"
    el["live-text"].textContent = enabledCount > 0 ? `服务已连接 · ${enabledCount} 条生效` : "服务已连接 · 未启用规则"
  }

  function updateControls() {
    const busy = loading || saving || !loaded
    const invalid = hasValidationError()
    el.refresh.disabled = loading || saving
    el["refresh-icon"].classList.toggle("spin", loading)
    el.diagnostics.disabled = busy
    el.discard.disabled = busy || !dirty()
    el.save.disabled = busy || invalid || (!dirty() && !migrated)
    el["max-turns"].disabled = busy
    el["keep-turns"].disabled = busy
    el["rule-enabled"].disabled = busy
    el["drop-reasoning"].disabled = busy
    el["add-selected"].disabled = busy
    el["remove-rule"].disabled = busy
    updateTopIndicator()
  }

  function svgIcon(d, size = 10, sw = 2) {
    const ns = "http://www.w3.org/2000/svg"
    const svg = document.createElementNS(ns, "svg")
    svg.setAttribute("width", String(size))
    svg.setAttribute("height", String(size))
    svg.setAttribute("viewBox", "0 0 16 16")
    svg.setAttribute("fill", "none")
    svg.setAttribute("stroke", "currentColor")
    svg.setAttribute("stroke-width", String(sw))
    svg.setAttribute("stroke-linecap", "round")
    svg.setAttribute("stroke-linejoin", "round")
    for (const seg of (Array.isArray(d) ? d : [d])) {
      const path = document.createElementNS(ns, "path")
      path.setAttribute("d", seg)
      svg.append(path)
    }
    return svg
  }

  function combinedProviders() {
    const list = []
    const seen = new Set()

    // 1. Configured rules whose provider IS enabled (pinned at top)
    const activeConfigured = []
    const offlineConfigured = []
    for (const rule of rules) {
      const p = findProvider(rule.providerId)
      const id = p ? p.id : rule.providerId
      const k = keyOf(id)
      if (seen.has(k)) continue
      seen.add(k)
      const entry = {
        id,
        name: p ? p.name : rule.providerId,
        enabledInMagpie: Boolean(p),
        modelCount: p?.modelCount || 0,
        supportsResponses: Boolean(p?.supportsResponses),
        rule,
      }
      if (p) activeConfigured.push(entry)
      else offlineConfigured.push(entry)
    }
    activeConfigured.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
    offlineConfigured.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
    list.push(...activeConfigured)

    // Offline/disabled-in-Magpie rules are only shown in "已配置" so the active list stays 100% clean
    if (filterMode === "configured") {
      list.push(...offlineConfigured)
    } else {
      for (const p of providers) {
        const k = keyOf(p.id)
        if (seen.has(k)) continue
        seen.add(k)
        list.push({
          id: p.id,
          name: p.name,
          enabledInMagpie: true,
          modelCount: p.modelCount,
          supportsResponses: p.supportsResponses,
          rule: null,
        })
      }
    }

    const q = searchQuery.trim().toLowerCase()
    if (!q) return list
    return list.filter(item =>
      item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)
    )
  }

  function renderProviderList() {
    const items = combinedProviders()
    el["provider-list"].replaceChildren()

    if (items.length === 0) {
      const empty = document.createElement("div")
      empty.className = "empty-list"
      empty.textContent = searchQuery.trim()
        ? "未找到匹配的已开启供应商。"
        : filterMode === "configured"
          ? "尚未配置任何供应商规则。"
          : gatewayReachable
            ? "当前没有已开启的 Magpie 供应商。"
            : "无法连接本机 Magpie 网关 /v1/models，请确认 Magpie 正在运行。"
      el["provider-list"].append(empty)
      return
    }

    for (const item of items) {
      const row = document.createElement("div")
      const isSelected = selectedId && keyOf(selectedId) === keyOf(item.id)
      row.className = "row" + (isSelected ? " selected" : "")
      row.setAttribute("role", "option")
      row.setAttribute("aria-selected", String(Boolean(isSelected)))

      const chk = document.createElement("button")
      chk.type = "button"
      chk.className = "chk" + (item.rule ? (item.rule.enabled ? " on" : " paused") : "")
      chk.setAttribute("aria-label", item.rule
        ? (item.rule.enabled ? `停用 ${item.name}` : `启用 ${item.name}`)
        : `为 ${item.name} 添加规则`)
      if (item.rule?.enabled) chk.append(svgIcon("M3.2 8.2L6.6 11.6L12.8 4.8", 10, 2.2))
      else if (item.rule) chk.append(svgIcon("M4 8h8", 10, 2.2))

      chk.addEventListener("click", event => {
        event.stopPropagation()
        if (loading || saving || !loaded) return
        const idx = findRuleIndex(item.id)
        if (idx < 0) {
          rules.push({providerId: item.id, enabled: true, ...config.defaults})
          selectedId = item.id
          setStatus("已添加规则，点击保存生效。")
        } else {
          rules[idx] = {...rules[idx], enabled: !rules[idx].enabled}
          selectedId = item.id
          setStatus("更改尚未保存。")
        }
        renderRulesView()
      })

      const info = document.createElement("div")
      info.className = "row-info"
      const nameLine = document.createElement("div")
      nameLine.className = "row-name-line"
      const nameNode = document.createElement("span")
      nameNode.className = "row-name"
      nameNode.textContent = item.name
      nameLine.append(nameNode)

      const idNode = document.createElement("div")
      idNode.className = "row-id"
      idNode.textContent = item.enabledInMagpie
        ? `${item.id} · ${item.modelCount} 模型`
        : `${item.id} · 当前已关闭或已移除`
      info.append(nameLine, idNode)

      const right = document.createElement("div")
      right.className = "row-right"

      if (!item.enabledInMagpie) {
        const warn = document.createElement("span")
        warn.className = "tag warn"
        warn.textContent = "已关闭"
        right.append(warn)
      } else if (item.supportsResponses && !item.rule) {
        const resp = document.createElement("span")
        resp.className = "tag"
        resp.textContent = "Responses"
        right.append(resp)
      }

      if (item.rule) {
        const badge = document.createElement("span")
        badge.className = "tag" + (item.rule.enabled ? " active" : "")
        badge.textContent = item.rule.enabled
          ? `${item.rule.maxModelTurns} / ${item.rule.keepRecentModelTurns}`
          : "已停用"
        right.append(badge)

        const del = document.createElement("button")
        del.type = "button"
        del.className = "row-del"
        del.title = "移除规则"
        del.setAttribute("aria-label", `移除 ${item.name} 的规则`)
        del.append(svgIcon(["M4 4l8 8", "M12 4l-8 8"], 11, 1.8))
        del.addEventListener("click", event => {
          event.stopPropagation()
          if (loading || saving || !loaded) return
          const idx = findRuleIndex(item.id)
          if (idx >= 0) {
            rules.splice(idx, 1)
            setStatus("规则已移除，保存后生效。")
            renderRulesView()
          }
        })
        right.append(del)
      }

      row.addEventListener("click", () => {
        selectedId = item.id
        renderRulesView()
      })

      row.append(chk, info, right)
      el["provider-list"].append(row)
    }
  }

  function updateEpochPreview(maxTurns, keepTurns) {
    try {
      const valid = config.validateRule({providerId: selectedId || "x", maxModelTurns: maxTurns, keepRecentModelTurns: keepTurns})
      const step = Math.max(1, valid.maxModelTurns - valid.keepRecentModelTurns - 1)
      el["epoch-preview"].textContent = `分段步长 ${step} 轮 · 触发后保留 ${valid.keepRecentModelTurns} 轮原生 + 1 条归档，连续 ${step} 轮共享缓存前缀。`
      el["form-error"].hidden = true
    } catch (error) {
      el["epoch-preview"].textContent = "请修正上方轮数范围后保存。"
      el["form-error"].textContent = error.message
      el["form-error"].hidden = false
    }
  }

  function renderDetail() {
    if (!selectedId) {
      el["empty-detail"].hidden = false
      el["detail-form"].hidden = true
      el["unconfigured-cta"].hidden = true
      el["rule-fields"].hidden = true
      el["remove-rule"].hidden = true
      return
    }

    const provider = findProvider(selectedId)
    const ruleIdx = findRuleIndex(selectedId)
    const rule = ruleIdx >= 0 ? rules[ruleIdx] : null

    el["empty-detail"].hidden = true
    el["detail-form"].hidden = false
    el["sel-name"].textContent = provider ? provider.name : selectedId
    el["sel-id"].textContent = provider ? `${selectedId} · ${provider.modelCount} 模型` : selectedId

    if (!provider) {
      el["sel-badge"].className = "tag warn"
      el["sel-badge"].textContent = "已关闭"
    } else if (!rule) {
      el["sel-badge"].className = "tag"
      el["sel-badge"].textContent = "未配置"
    } else if (rule.enabled) {
      el["sel-badge"].className = "tag active"
      el["sel-badge"].textContent = "已启用"
    } else {
      el["sel-badge"].className = "tag"
      el["sel-badge"].textContent = "已停用"
    }

    if (!rule) {
      el["unconfigured-cta"].hidden = false
      el["rule-fields"].hidden = true
      el["remove-rule"].hidden = true
      return
    }

    el["unconfigured-cta"].hidden = true
    el["rule-fields"].hidden = false
    el["remove-rule"].hidden = false

    if (document.activeElement !== el["max-turns"]) el["max-turns"].value = String(rule.maxModelTurns)
    if (document.activeElement !== el["keep-turns"]) el["keep-turns"].value = String(rule.keepRecentModelTurns)
    el["rule-enabled"].checked = rule.enabled
    el["drop-reasoning"].checked = rule.dropReasoning
    updateEpochPreview(rule.maxModelTurns, rule.keepRecentModelTurns)
  }

  function renderRulesView() {
    el["filter-all"].classList.toggle("active", filterMode === "all")
    el["filter-configured"].classList.toggle("active", filterMode === "configured")
    renderProviderList()
    renderDetail()
    updateControls()
  }

  // ===== History & Logs view (paginated + expandable + deletable) =====
  function formatTime(iso) {
    if (!iso) return "—"
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    const pad = n => String(n).padStart(2, "0")
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }

  function renderHistory() {
    const c = historyData.counts || {all: 0, rollover: 0, diagnostic: 0, error: 0}
    el["cnt-all"].textContent = String(c.all)
    el["cnt-rollover"].textContent = String(c.rollover)
    el["cnt-diagnostic"].textContent = String(c.diagnostic)
    el["cnt-error"].textContent = String(c.error)
    el["event-count"].textContent = String(c.all)

    for (const k of ["all", "rollover", "diagnostic", "error"]) {
      el["kind-" + k].classList.toggle("active", historyKind === k)
    }

    // Update provider dropdown while keeping current value
    const prevProv = historyProvider
    el["history-provider"].replaceChildren()
    const allOpt = document.createElement("option")
    allOpt.value = ""
    allOpt.textContent = "全部供应商"
    el["history-provider"].append(allOpt)
    for (const pid of (historyData.providers || [])) {
      const opt = document.createElement("option")
      opt.value = pid
      const p = findProvider(pid)
      opt.textContent = p ? `${p.name} (${pid})` : pid
      el["history-provider"].append(opt)
    }
    el["history-provider"].value = prevProv

    el["history-clear"].disabled = historyData.total === 0
    el["pager-summary"].textContent = `共 ${historyData.total} 条 · 第 ${historyData.page} / ${historyData.totalPages} 页`

    el["history-list"].replaceChildren()
    if (!historyData.items || historyData.items.length === 0) {
      const empty = document.createElement("div")
      empty.className = "empty-list"
      empty.textContent = "暂无记录。触发历史滚动、发生错误，或开启「记录全部诊断日志」后的请求统计将显示在这里。"
      el["history-list"].append(empty)
    } else {
      for (const item of historyData.items) {
        const wrap = document.createElement("div")
        wrap.className = "history-item"
        const isOpen = expandedIds.has(item.id)

        const row = document.createElement("div")
        row.className = "history-row"

        const dot = document.createElement("span")
        dot.className = "dot " + (
          item.kind === "error" || item.status === "failed" ? "err"
            : item.kind === "rollover" ? "ok"
              : "info"
        )

        const main = document.createElement("div")
        main.className = "history-main"

        const title = document.createElement("div")
        title.className = "history-title"
        const pInfo = findProvider(item.provider)
        const modelText = document.createElement("span")
        modelText.textContent = pInfo ? `${pInfo.name} · ${item.model || item.provider}` : (item.model || item.provider || "未知请求")
        title.append(modelText)

        const kindTag = document.createElement("span")
        kindTag.className = "tag " + (item.kind === "error" ? "warn" : item.kind === "rollover" ? "ok" : "active")
        kindTag.textContent = item.kind === "rollover"
          ? `Epoch ${item.epoch ?? 1} · 滚动`
          : item.kind === "error"
            ? (item.errorCode || "错误")
            : "诊断透传"
        title.append(kindTag)

        if (item.kind === "rollover") {
          const turnTag = document.createElement("span")
          turnTag.className = "tag"
          turnTag.textContent = `${item.modelItemsSentBefore ?? item.modelTurnsBefore ?? 0} → ${item.modelItemsSentAfter ?? 0} 项`
          title.append(turnTag)
        }

        if (item.usage && item.usage.input > 0 && item.usage.cached > 0) {
          const pct = Math.round((item.usage.cached / item.usage.input) * 100)
          const cacheTag = document.createElement("span")
          cacheTag.className = "tag ok"
          cacheTag.textContent = `缓存 ${pct}%`
          title.append(cacheTag)
        }

        const sub = document.createElement("div")
        sub.className = "history-sub"
        const parts = [formatTime(item.time)]
        if (item.agent) parts.push(item.agent)
        if (item.archivedItems > 0) parts.push(`归档 ${item.archivedItems} 条`)
        if (typeof item.durationMs === "number") parts.push(`${(item.durationMs / 1000).toFixed(1)}s`)
        if (item.error) parts.push(item.error)
        sub.textContent = parts.join(" · ")
        main.append(title, sub)

        const actions = document.createElement("div")
        actions.className = "history-actions"

        const delBtn = document.createElement("button")
        delBtn.type = "button"
        delBtn.className = "icon-btn"
        delBtn.title = "删除此条记录"
        delBtn.setAttribute("aria-label", "删除此条记录")
        delBtn.append(svgIcon(["M3.5 4.5h9", "M6 4.5V3.2h4v1.3", "M5 4.5l.5 8h5l.5-8"], 13, 1.4))
        delBtn.addEventListener("click", async event => {
          event.stopPropagation()
          try {
            await apiFetch(`api/events/${encodeURIComponent(item.id)}`, {method: "DELETE"})
            expandedIds.delete(item.id)
            await refreshHistory()
          } catch (err) {
            setStatus(`删除失败：${err.message}`, true)
          }
        })

        const caret = document.createElement("span")
        caret.className = "caret" + (isOpen ? " open" : "")
        caret.append(svgIcon("M4.5 6.5L8 10l3.5-3.5", 13, 1.6))

        actions.append(delBtn, caret)
        row.append(dot, main, actions)
        row.addEventListener("click", () => {
          if (expandedIds.has(item.id)) expandedIds.delete(item.id)
          else expandedIds.add(item.id)
          renderHistory()
        })
        wrap.append(row)

        if (isOpen) {
          const detail = document.createElement("div")
          detail.className = "history-detail"
          const grid = document.createElement("div")
          grid.className = "metrics-grid"
          const boxes = [
            ["模型项（前 → 后）", `${item.modelItemsSentBefore ?? item.modelTurnsBefore ?? "—"} → ${item.modelItemsSentAfter ?? "—"}`],
            ["用户轮次（前 → 后）", `${item.userTurnsBefore ?? "—"} → ${item.userTurnsAfter ?? "—"}`],
            ["归档记录 / 分段", `${item.archivedItems ?? 0} 条 · Epoch ${item.epoch ?? 0}`],
            ["Token（输入 / 缓存 / 输出）", item.usage ? `${item.usage.input} / ${item.usage.cached} / ${item.usage.output}` : "—"],
          ]
          for (const [label, val] of boxes) {
            const box = document.createElement("div")
            box.className = "metric-box"
            const s = document.createElement("span")
            s.textContent = label
            const st = document.createElement("strong")
            st.textContent = val
            box.append(s, st)
            grid.append(box)
          }
          detail.append(grid)

          const meta = document.createElement("div")
          meta.className = "detail-meta"
          const metaParts = [
            `ID: ${item.id}`,
            `状态: ${item.status || "—"}`,
            `缓存键轮换: ${item.promptCacheKeyRotated ? "是" : "否"}`,
            `阈值: ${item.maxModelTurns ?? "—"}/${item.keepRecentModelTurns ?? "—"}`,
          ]
          if (item.session) metaParts.push(`会话: ${item.session}`)
          if (item.error) metaParts.push(`错误: ${item.error}`)
          meta.textContent = metaParts.join("  |  ")
          detail.append(meta)
          wrap.append(detail)
        }

        el["history-list"].append(wrap)
      }
    }

    // Pagination buttons
    const pager = el["pager-controls"]
    pager.replaceChildren()
    const prevBtn = document.createElement("button")
    prevBtn.type = "button"
    prevBtn.className = "btn sm ghost"
    prevBtn.textContent = "上一页"
    prevBtn.disabled = historyData.page <= 1
    prevBtn.addEventListener("click", () => { historyPage = Math.max(1, historyData.page - 1); refreshHistory() })
    pager.append(prevBtn)

    const totalPages = historyData.totalPages
    const current = historyData.page
    const pages = new Set([1, totalPages, current - 1, current, current + 1].filter(n => n >= 1 && n <= totalPages))
    const sorted = [...pages].sort((a, b) => a - b)
    let last = 0
    for (const p of sorted) {
      if (last && p - last > 1) {
        const dots = document.createElement("span")
        dots.textContent = "…"
        dots.style.padding = "0 4px"
        pager.append(dots)
      }
      const btn = document.createElement("button")
      btn.type = "button"
      btn.className = "page-num" + (p === current ? " current" : "")
      btn.textContent = String(p)
      btn.addEventListener("click", () => { historyPage = p; refreshHistory() })
      pager.append(btn)
      last = p
    }

    const nextBtn = document.createElement("button")
    nextBtn.type = "button"
    nextBtn.className = "btn sm ghost"
    nextBtn.textContent = "下一页"
    nextBtn.disabled = historyData.page >= historyData.totalPages
    nextBtn.addEventListener("click", () => { historyPage = Math.min(historyData.totalPages, historyData.page + 1); refreshHistory() })
    pager.append(nextBtn)
  }

  async function refreshHistory() {
    const qs = new URLSearchParams({
      page: String(historyPage),
      pageSize: String(historyPageSize),
      kind: historyKind,
      provider: historyProvider,
    })
    historyData = await apiFetch(`api/events?${qs.toString()}`)
    historyPage = historyData.page
    renderHistory()
    updateTopIndicator()
  }

  async function refreshEnabledProviders() {
    const data = await apiFetch("api/providers")
    gatewayReachable = Boolean(data.gatewayReachable)
    providers = Array.isArray(data.providers) ? data.providers : []
  }

  function mutateSelected(patch) {
    const idx = findRuleIndex(selectedId)
    if (idx < 0) return
    rules[idx] = {...rules[idx], ...patch}
    setStatus("更改尚未保存。")
    renderRulesView()
  }

  el["max-turns"].addEventListener("input", () => {
    const val = el["max-turns"].valueAsNumber
    mutateSelected({maxModelTurns: Number.isNaN(val) ? el["max-turns"].value : val})
  })
  el["keep-turns"].addEventListener("input", () => {
    const val = el["keep-turns"].valueAsNumber
    mutateSelected({keepRecentModelTurns: Number.isNaN(val) ? el["keep-turns"].value : val})
  })
  el["rule-enabled"].addEventListener("change", () => mutateSelected({enabled: el["rule-enabled"].checked}))
  el["drop-reasoning"].addEventListener("change", () => mutateSelected({dropReasoning: el["drop-reasoning"].checked}))

  el["add-selected"].addEventListener("click", () => {
    if (!selectedId || findRuleIndex(selectedId) >= 0) return
    rules.push({providerId: selectedId, enabled: true, ...config.defaults})
    setStatus("已添加规则，点击保存生效。")
    renderRulesView()
  })

  el["remove-rule"].addEventListener("click", () => {
    const idx = findRuleIndex(selectedId)
    if (idx < 0) return
    rules.splice(idx, 1)
    setStatus("规则已移除，保存后生效。")
    renderRulesView()
  })

  el.search.addEventListener("input", () => { searchQuery = el.search.value; renderProviderList() })
  el["filter-all"].addEventListener("click", () => { filterMode = "all"; renderRulesView() })
  el["filter-configured"].addEventListener("click", () => { filterMode = "configured"; renderRulesView() })
  el.diagnostics.addEventListener("change", () => { setStatus("更改尚未保存。"); updateControls() })
  el.discard.addEventListener("click", () => {
    rules = savedRules.map(rule => ({...rule}))
    el.diagnostics.checked = savedDiagnostics
    setStatus("已恢复上次保存的配置。")
    renderRulesView()
  })

  // Tabs
  function switchTab(tab) {
    activeTab = tab
    el["tab-rules"].setAttribute("aria-selected", String(tab === "rules"))
    el["tab-history"].setAttribute("aria-selected", String(tab === "history"))
    el["tab-about"].setAttribute("aria-selected", String(tab === "about"))
    el["view-rules"].hidden = tab !== "rules"
    el["view-history"].hidden = tab !== "history"
    el["view-about"].hidden = tab !== "about"
    if (tab === "history") refreshHistory().catch(() => {})
  }
  el["tab-rules"].addEventListener("click", () => switchTab("rules"))
  el["tab-history"].addEventListener("click", () => switchTab("history"))
  el["tab-about"].addEventListener("click", () => switchTab("about"))

  // History filter & clear handlers
  for (const k of ["all", "rollover", "diagnostic", "error"]) {
    el["kind-" + k].addEventListener("click", () => {
      historyKind = k
      historyPage = 1
      refreshHistory().catch(() => {})
    })
  }
  el["history-provider"].addEventListener("change", () => {
    historyProvider = el["history-provider"].value
    historyPage = 1
    refreshHistory().catch(() => {})
  })
  el["page-size"].addEventListener("change", () => {
    historyPageSize = Number(el["page-size"].value) || 10
    historyPage = 1
    refreshHistory().catch(() => {})
  })
  el["history-refresh"].addEventListener("click", () => refreshHistory().catch(() => {}))
  el["history-clear"].addEventListener("click", async () => {
    const qs = new URLSearchParams({kind: historyKind, provider: historyProvider})
    try {
      await apiFetch(`api/events?${qs.toString()}`, {method: "DELETE"})
      expandedIds.clear()
      historyPage = 1
      await refreshHistory()
    } catch (err) {
      setStatus(`清空失败：${err.message}`, true)
    }
  })

  async function load() {
    loading = true
    updateControls()
    setStatus("正在加载…")
    try {
      if (!window.magpie?.options?.get || !window.magpie?.options?.set) {
        throw new Error("请从 Magpie 的插件页面打开本页。")
      }
      await window.magpie.ready
      document.documentElement.lang = "zh-CN"
      window.magpie.onTheme?.(() => { document.documentElement.lang = "zh-CN" })

      await Promise.all([refreshEnabledProviders(), refreshHistory().catch(() => {})])
      const currentOptions = await window.magpie.options.get()
      const state = config.loadOptions(currentOptions, providers)
      rules = state.rules
      savedRules = rules.map(rule => ({...rule}))
      savedDiagnostics = currentOptions.diagnostics === true
      el.diagnostics.checked = savedDiagnostics
      migrated = state.migrated
      el.migration.hidden = !migrated
      el.migration.textContent = state.wasAll
        ? "已将旧版「全部供应商」设置展开为独立规则，点击保存完成迁移。"
        : "已载入旧版供应商配置，点击保存完成迁移。"

      const requestedProvider = new URLSearchParams(location.search).get("provider")
      if (requestedProvider) selectedId = requestedProvider
      if (!selectedId) selectedId = rules[0]?.providerId || providers[0]?.id || ""

      loaded = true
      renderRulesView()
      renderHistory()
      setStatus(migrated ? "旧版配置已载入，保存后迁移。" : "配置已同步")
    } catch (error) {
      setStatus(`加载失败：${error.message}`, true)
      updateTopIndicator("加载失败")
    } finally {
      loading = false
      updateControls()
    }
  }

  el.refresh.addEventListener("click", async () => {
    if (!loaded) return load()
    loading = true
    updateControls()
    try {
      await Promise.all([refreshEnabledProviders(), refreshHistory().catch(() => {})])
      renderRulesView()
      setStatus(dirty() ? "已刷新（有未保存更改）" : "已刷新")
    } catch (error) {
      setStatus(`刷新失败：${error.message}`, true)
    } finally {
      loading = false
      updateControls()
    }
  })

  el.save.addEventListener("click", async () => {
    saving = true
    updateControls()
    setStatus("正在保存…")
    try {
      const delay = lastSaveAttempt + 1100 - Date.now()
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      const latest = await window.magpie.options.get()
      const next = config.saveOptions(latest, rules, el.diagnostics.checked)
      lastSaveAttempt = Date.now()
      const saved = await window.magpie.options.set(next)
      const state = config.loadOptions(saved, providers)
      rules = state.rules
      savedRules = rules.map(rule => ({...rule}))
      savedDiagnostics = saved.diagnostics === true
      el.diagnostics.checked = savedDiagnostics
      migrated = false
      el.migration.hidden = true
      renderRulesView()
      setStatus("已保存")
    } catch (error) {
      setStatus(`保存失败：${error.message}`, true)
    } finally {
      saving = false
      updateControls()
    }
  })

  load()
})()
