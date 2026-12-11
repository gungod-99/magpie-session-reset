(() => {
  const status = document.getElementById("status")
  return (async () => {
    const theme = await window.magpie?.ready
    const opts = (await window.magpie?.options?.get?.()) || {}
    const port = Number(opts.port ?? 3489)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("插件服务端口配置无效。")
    }

    let service = window.magpie?.service
    let localFallback = ""
    if (!service) {
      const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "")
      const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)
      if (!local) {
        status.textContent = "请升级 Magpie 以支持远程插件服务，或将服务端口通过 SSH 转发到本机。"
        return
      }
      service = `http://127.0.0.1:${port}/`
      localFallback = service
    }

    const url = new URL(service, location.href)
    url.searchParams.set("uiOrigin", url.origin)
    if (theme) {
      url.searchParams.set("theme", theme.dark ? "dark" : "light")
      if (theme.lang) url.searchParams.set("lang", theme.lang)
    }
    const ctxProvider = window.magpie?.context?.provider
    if (ctxProvider?.id) url.searchParams.set("provider", ctxProvider.id)

    window.magpie?.onAction?.(action => {
      if (action?.provider?.id) {
        url.searchParams.set("provider", action.provider.id)
        location.replace(url.href)
      }
    })

    if (localFallback) {
      setTimeout(() => {
        status.textContent = "若页面未能自动打开，请确认插件已启用，或复制下方地址在浏览器打开："
        const field = document.getElementById("service-url")
        field.value = localFallback
        field.onclick = () => field.select()
        document.getElementById("fallback").hidden = false
      }, 3500)
    }
    location.replace(url.href)
  })().catch(error => {
    status.textContent = `连接失败：${String(error?.message || error)}`
  })
})()
