import type { DashboardAccount, DashboardFormField, DashboardFormValue, DashboardIntegration } from "../../types"
import { dashboardApi } from "./api"
import { appendChildren, clearAndAppend, copyToClipboard, fmtDuration, fmtNum, fmtRelativeTime, fmtTokens, h, statusBadge } from "./dom"
import { icon } from "./icons"

export type ModalNotify = (kind: "ok" | "error", text: string) => void

function openModalContainer(onBeforeClose?: () => void): {
  readonly card: HTMLElement
  readonly close: () => void
} {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const backdrop = h("div", { className: "modal-backdrop", role: "dialog", "aria-modal": "true" })
  const card = h("div", { className: "modal-card" })
  backdrop.appendChild(card)
  document.body.appendChild(backdrop)

  const close = () => {
    window.removeEventListener("keydown", onKey)
    onBeforeClose?.()
    backdrop.remove()
    previousFocus?.focus()
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") close()
  }

  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close()
  })
  window.addEventListener("keydown", onKey)

  return { card, close }
}

function extractDeviceUserCode(instructions: string | undefined): string | null {
  if (!instructions) return null
  const match = /\b(?:enter\s+code|code)[:\s]+([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+|[A-Z0-9]{6,12})\b/i.exec(instructions)
  return match?.[1] ? match[1].toUpperCase() : null
}

function sortIntegrationsForConnect(integrations: ReadonlyArray<DashboardIntegration>): ReadonlyArray<DashboardIntegration> {
  const featuredOrder = new Map<string, number>([
    ["opencode", 0],
    ["opencode-go", 1],
    ["anthropic", 2],
    ["openai", 3],
    ["chatgpt", 4],
    ["google", 5],
    ["github-copilot", 6],
  ])
  return [...integrations]
    .filter((i) => i.methods.some((m) => m.type !== "env"))
    .sort((a, b) => {
      const hasOAuthA = a.methods.some((m) => m.type === "oauth") ? 1 : 0
      const hasOAuthB = b.methods.some((m) => m.type === "oauth") ? 1 : 0
      if (b.totalAccounts !== a.totalAccounts) return b.totalAccounts - a.totalAccounts
      const fa = featuredOrder.get(a.id) ?? 999
      const fb = featuredOrder.get(b.id) ?? 999
      if (fa !== fb) return fa - fb
      if (hasOAuthB !== hasOAuthA) return hasOAuthB - hasOAuthA
      return a.name.localeCompare(b.name)
    })
}

export function openConnectAccountModal(params: {
  readonly integrations: ReadonlyArray<DashboardIntegration>
  readonly defaultIntegrationID?: string
  readonly defaultMethodID?: string
  readonly publicMode: boolean
  readonly onConnected: () => Promise<void> | void
  readonly onNotify: ModalNotify
}) {
  if (params.publicMode) {
    params.onNotify("error", "Cannot connect accounts while PUBLIC/ANONYMOUS mode is active.")
    return
  }

  const connectable = sortIntegrationsForConnect(params.integrations)
  if (connectable.length === 0) {
    params.onNotify("error", "No interactive providers available to connect.")
    return
  }

  let pollTimer: number | undefined
  let countdownTimer: number | undefined
  let activeAttempt: { type: "oauth" | "command"; integrationID: string; attemptID: string } | null = null

  const stopTimers = () => {
    if (pollTimer !== undefined) {
      window.clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (countdownTimer !== undefined) {
      window.clearInterval(countdownTimer)
      countdownTimer = undefined
    }
  }

  const { card, close } = openModalContainer(() => {
    stopTimers()
    if (activeAttempt) {
      const cancelReq =
        activeAttempt.type === "oauth"
          ? dashboardApi.cancelOAuth(activeAttempt.integrationID, activeAttempt.attemptID)
          : dashboardApi.cancelCommand(activeAttempt.integrationID, activeAttempt.attemptID)
      void cancelReq.catch(() => {})
      activeAttempt = null
    }
  })

  let selectedId =
    connectable.find((i) => i.id === params.defaultIntegrationID)?.id ?? connectable[0]!.id
  let selectedMethodIndex = 0
  let filterQuery = ""

  const initialIntegration = connectable.find((i) => i.id === selectedId)!
  const initialMethods = initialIntegration.methods.filter((m) => m.type !== "env")
  if (params.defaultMethodID) {
    const idx = initialMethods.findIndex((m) => "id" in m && m.id === params.defaultMethodID)
    if (idx >= 0) selectedMethodIndex = idx
  } else {
    const oauthIdx = initialMethods.findIndex((m) => m.type === "oauth")
    if (oauthIdx >= 0) selectedMethodIndex = oauthIdx
  }

  const providerFilterInput = h("input", {
    className: "input",
    type: "search",
    placeholder: "Filter providers (e.g. opencode, google, openai, anthropic)...",
    value: "",
  }) as HTMLInputElement

  const integrationSelect = h("select", { className: "select" }) as HTMLSelectElement
  const methodSelect = h("select", { className: "select" }) as HTMLSelectElement
  const labelInput = h("input", {
    className: "input",
    type: "text",
    placeholder: "e.g. Personal, Team Workspace, Account B",
  }) as HTMLInputElement

  const dynamicFieldsWrap = h("div", { className: "stack-sm" })
  const statusArea = h("div", { className: "stack-sm" })
  const submitBtn = h("button", { className: "btn btn-primary", type: "submit" }, "Connect") as HTMLButtonElement

  const currentIntegration = () => connectable.find((i) => i.id === selectedId) ?? connectable[0]!
  const connectableMethods = () => currentIntegration().methods.filter((m) => m.type !== "env")

  type FieldControl = {
    readonly field: DashboardFormField
    readonly container: HTMLElement
    readonly getValue: () => DashboardFormValue | undefined
  }
  const fieldControls = new Map<string, FieldControl>()

  const computeAnswersSnapshot = (): Record<string, DashboardFormValue> => {
    const out: Record<string, DashboardFormValue> = {}
    for (const [id, ctrl] of fieldControls) {
      const val = ctrl.getValue()
      if (val !== undefined && val !== "") out[id] = val
    }
    return out
  }

  const updateConditionalVisibility = () => {
    const answers = computeAnswersSnapshot()
    for (const ctrl of fieldControls.values()) {
      const f = ctrl.field
      if (f.hidden) continue
      const active =
        !f.when ||
        f.when.every((w) => {
          const v = answers[w.key]
          if (v === undefined) return false
          const hit = Array.isArray(v) ? v.some((x) => x === w.value) : v === w.value
          return w.op === "eq" ? hit : !hit
        })
      ctrl.container.style.display = active ? "" : "none"
    }
  }

  const rebuildIntegrationOptions = () => {
    const q = filterQuery.trim().toLowerCase()
    const matching = connectable.filter(
      (item) => !q || item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q),
    )
    const list = matching.length > 0 ? matching : connectable
    if (!list.some((i) => i.id === selectedId)) {
      selectedId = list[0]!.id
      selectedMethodIndex = 0
    }
    clearAndAppend(
      integrationSelect,
      ...list.map((i) =>
        h(
          "option",
          { value: i.id, selected: i.id === selectedId },
          `${i.name} (${i.id})${i.totalAccounts > 0 ? ` · ${i.totalAccounts} connected` : ""}`,
        ),
      ),
    )
  }

  const renderFieldInput = (field: DashboardFormField): FieldControl => {
    if (field.type === "external") {
      const ackInput = h("input", { type: "checkbox" }) as HTMLInputElement
      const wrap = h(
        "div",
        { className: "form-panel" },
        h(
          "div",
          { className: "row-between" },
          h("span", { className: "form-label" }, field.label ?? field.id),
          field.url
            ? h(
                "a",
                { className: "btn btn-sm", href: field.url, target: "_blank", rel: "noopener noreferrer" },
                icon("external", 13),
                "Open Link",
              )
            : null,
        ),
        field.description ? h("div", { className: "form-help" }, field.description) : null,
        h("label", { className: "check-row" }, ackInput, "I have completed the external step"),
      )
      return {
        field,
        container: wrap,
        getValue: () => ackInput.checked,
      }
    }

    if (field.type === "boolean") {
      const checkbox = h("input", {
        type: "checkbox",
        checked: field.default === true,
      }) as HTMLInputElement
      checkbox.addEventListener("change", updateConditionalVisibility)
      const wrap = h(
        "div",
        { className: "form-field" },
        h("label", { className: "check-row" }, checkbox, field.label ?? field.id),
        field.description ? h("div", { className: "form-help" }, field.description) : null,
      )
      return {
        field,
        container: wrap,
        getValue: () => checkbox.checked,
      }
    }

    if (field.type === "multiselect" && field.options) {
      const defaults = Array.isArray(field.default) ? new Set(field.default) : new Set<string>()
      const checkboxes: Array<{ value: string; box: HTMLInputElement }> = []
      const listEl = h(
        "div",
        { className: "multiselect-list" },
        ...field.options.map((opt) => {
          const box = h("input", { type: "checkbox", checked: defaults.has(opt.value) }) as HTMLInputElement
          box.addEventListener("change", updateConditionalVisibility)
          checkboxes.push({ value: opt.value, box })
          return h("label", { className: "check-row" }, box, opt.label)
        }),
      )
      const wrap = h(
        "div",
        { className: "form-field" },
        h("label", { className: "form-label" }, `${field.label ?? field.id}${field.required ? " *" : ""}`),
        field.description ? h("div", { className: "form-help" }, field.description) : null,
        listEl,
      )
      return {
        field,
        container: wrap,
        getValue: () => checkboxes.filter((c) => c.box.checked).map((c) => c.value),
      }
    }

    if (field.type === "number" || field.type === "integer") {
      const input = h("input", {
        className: "input",
        type: "number",
        value: typeof field.default === "number" ? String(field.default) : "",
        ...(field.minimum !== undefined ? { min: String(field.minimum) } : {}),
        ...(field.maximum !== undefined ? { max: String(field.maximum) } : {}),
        ...(field.type === "integer" ? { step: "1" } : {}),
      }) as HTMLInputElement
      input.addEventListener("input", updateConditionalVisibility)
      const wrap = h(
        "div",
        { className: "form-field" },
        h("label", { className: "form-label" }, `${field.label ?? field.id}${field.required ? " *" : ""}`),
        input,
        field.description ? h("div", { className: "form-help" }, field.description) : null,
      )
      return {
        field,
        container: wrap,
        getValue: () => {
          const raw = input.value.trim()
          if (!raw) return typeof field.default === "number" ? field.default : undefined
          const parsed = Number(raw)
          return Number.isFinite(parsed) ? parsed : undefined
        },
      }
    }

    if (field.options && field.options.length > 0 && !field.custom) {
      const sel = h(
        "select",
        { className: "select" },
        ...field.options.map((opt) =>
          h("option", { value: opt.value, selected: field.default === opt.value }, opt.label),
        ),
      ) as HTMLSelectElement
      sel.addEventListener("change", updateConditionalVisibility)
      const wrap = h(
        "div",
        { className: "form-field" },
        h("label", { className: "form-label" }, `${field.label ?? field.id}${field.required ? " *" : ""}`),
        sel,
        field.description ? h("div", { className: "form-help" }, field.description) : null,
      )
      return {
        field,
        container: wrap,
        getValue: () => sel.value,
      }
    }

    const input = h("input", {
      className: `input${field.secret ? " mono" : ""}`,
      type: field.secret ? "password" : field.format === "email" ? "email" : field.format === "uri" ? "url" : "text",
      autocomplete: "off",
      placeholder: field.placeholder ?? (typeof field.default === "string" ? field.default : ""),
      value: typeof field.default === "string" ? field.default : "",
    }) as HTMLInputElement
    input.addEventListener("input", updateConditionalVisibility)
    const wrap = h(
      "div",
      { className: "form-field" },
      h("label", { className: "form-label" }, `${field.label ?? field.id}${field.required ? " *" : ""}`),
      input,
      field.description ? h("div", { className: "form-help" }, field.description) : null,
    )
    return {
      field,
      container: wrap,
      getValue: () => {
        const trimmed = input.value.trim()
        if (trimmed) return trimmed
        return typeof field.default === "string" ? field.default : undefined
      },
    }
  }

  const rebuildMethodFields = () => {
    fieldControls.clear()
    clearAndAppend(dynamicFieldsWrap)
    const methods = connectableMethods()
    const method = methods[selectedMethodIndex] ?? methods[0]
    if (!method) return

    if (method.type === "key") {
      submitBtn.replaceChildren(icon("key", 14), "Save API Key")
      const keyInput = h("input", {
        className: "input mono",
        type: "password",
        autocomplete: "off",
        placeholder: "Paste API key or token (stored locally, never echoed back)",
      }) as HTMLInputElement
      dynamicFieldsWrap.appendChild(
        h(
          "div",
          { className: "form-field" },
          h("label", { className: "form-label" }, "API Key *"),
          keyInput,
        ),
      )
      fieldControls.set("__key", {
        field: { id: "__key", type: "string", required: true },
        container: dynamicFieldsWrap.lastElementChild as HTMLElement,
        getValue: () => keyInput.value.trim(),
      })
    } else if (method.type === "oauth") {
      submitBtn.replaceChildren(icon("external", 14), "Start OAuth Authorization")
    } else if (method.type === "external") {
      submitBtn.replaceChildren(icon("shield", 14), "Connect External Identity")
    } else if (method.type === "command") {
      submitBtn.replaceChildren(icon("play", 14), "Run Connect Command")
    }

    if ("form" in method && method.form) {
      const visibleFields: DashboardFormField[] = []
      const hiddenFields: DashboardFormField[] = []
      for (const f of method.form) {
        if (f.hidden) hiddenFields.push(f)
        else visibleFields.push(f)
      }
      for (const f of visibleFields) {
        const ctrl = renderFieldInput(f)
        fieldControls.set(f.id, ctrl)
        dynamicFieldsWrap.appendChild(ctrl.container)
      }
      if (hiddenFields.length > 0) {
        const advFields: HTMLElement[] = []
        for (const f of hiddenFields) {
          const ctrl = renderFieldInput(f)
          fieldControls.set(f.id, ctrl)
          advFields.push(ctrl.container)
        }
        const details = h(
          "details",
          { className: "advanced-panel" },
          h("summary", { className: "advanced-summary" }, `Advanced provider options (${hiddenFields.length} default)`),
          h("div", { className: "stack-sm", style: "margin-top:10px" }, ...advFields),
        )
        dynamicFieldsWrap.appendChild(details)
      }
      updateConditionalVisibility()
    }
  }

  const rebuildMethods = () => {
    const methods = connectableMethods()
    if (selectedMethodIndex >= methods.length) selectedMethodIndex = 0
    clearAndAppend(
      methodSelect,
      ...methods.map((m, idx) =>
        h(
          "option",
          { value: String(idx), selected: idx === selectedMethodIndex },
          m.type === "oauth"
            ? `OAuth · ${m.label}`
            : m.type === "key"
              ? `API Key · ${m.label ?? "Credential key"}`
              : m.type === "external"
                ? `External · ${m.label}`
                : `Command · ${m.label}`,
        ),
      ),
    )
    rebuildMethodFields()
  }

  providerFilterInput.addEventListener("input", () => {
    filterQuery = providerFilterInput.value
    const prevId = selectedId
    rebuildIntegrationOptions()
    if (selectedId !== prevId) {
      const nextMethods = connectableMethods()
      const oauthIdx = nextMethods.findIndex((m) => m.type === "oauth")
      selectedMethodIndex = oauthIdx >= 0 ? oauthIdx : 0
      rebuildMethods()
    }
  })

  integrationSelect.addEventListener("change", () => {
    selectedId = integrationSelect.value
    const nextMethods = connectableMethods()
    const oauthIdx = nextMethods.findIndex((m) => m.type === "oauth")
    selectedMethodIndex = oauthIdx >= 0 ? oauthIdx : 0
    rebuildMethods()
  })

  methodSelect.addEventListener("change", () => {
    selectedMethodIndex = Number(methodSelect.value) || 0
    rebuildMethodFields()
  })

  rebuildIntegrationOptions()
  rebuildMethods()

  const renderOAuthStepUI = (input: {
    readonly integration: DashboardIntegration
    readonly attemptID: string
    readonly url: string
    readonly instructions?: string
    readonly mode: "auto" | "code"
    readonly paste?: boolean
    readonly expiresAt?: number
    readonly browserOpened?: boolean
    readonly browserError?: string
  }) => {
    const codeValue = extractDeviceUserCode(input.instructions)
    const expirySpan = h(
      "span",
      { className: "mono muted-text" },
      input.expiresAt ? `Expires in ${fmtDuration(Math.max(0, input.expiresAt - Date.now()))}` : "Session active",
    )
    if (input.expiresAt) {
      const target = input.expiresAt
      countdownTimer = window.setInterval(() => {
        const rem = Math.max(0, target - Date.now())
        expirySpan.textContent = rem > 0 ? `Expires in ${fmtDuration(rem)}` : "Expired"
      }, 1_000)
    }

    const liveBanner = h(
      "div",
      { className: "alert" },
      h("span", { style: "display:inline-flex;align-items:center;gap:8px" }, h("span", { className: "dot dot-pulse" }), "Waiting for browser authorization confirmation..."),
      expirySpan,
    )

    const stepPills = h(
      "div",
      { className: "oauth-steps" },
      h("span", { className: "oauth-step done" }, "1. Session Ready"),
      h("span", { className: "oauth-step active" }, "2. Browser Approval"),
      h("span", { className: "oauth-step" }, "3. Sync Pool"),
    )

    let copyCodeBtn: HTMLButtonElement | null = null
    const codeCard = codeValue
      ? (() => {
          copyCodeBtn = h(
            "button",
            {
              className: "btn btn-sm",
              type: "button",
              onClick: async () => {
                const ok = await copyToClipboard(codeValue)
                if (ok && copyCodeBtn) {
                  copyCodeBtn.replaceChildren(icon("check", 13), "Copied")
                  window.setTimeout(() => copyCodeBtn?.replaceChildren(icon("copy", 13), "Copy Code"), 1800)
                }
              },
            },
            icon("copy", 13),
            "Copy Code",
          ) as HTMLButtonElement
          return h(
            "div",
            { className: "oauth-code-box" },
            h(
              "div",
              { className: "stack-xs" },
              h("span", { className: "form-label" }, "One-Time Verification Code"),
              h("div", { className: "oauth-code-value mono" }, codeValue),
            ),
            copyCodeBtn,
          )
        })()
      : input.instructions
        ? h("div", { className: "alert" }, input.instructions)
        : null

    let copyUrlBtn: HTMLButtonElement
    copyUrlBtn = h(
      "button",
      {
        className: "btn btn-sm",
        type: "button",
        onClick: async () => {
          const ok = await copyToClipboard(input.url)
          if (ok) {
            copyUrlBtn.replaceChildren(icon("check", 13), "URL Copied")
            window.setTimeout(() => copyUrlBtn.replaceChildren(icon("copy", 13), "Copy URL"), 1800)
          }
        },
      },
      icon("copy", 13),
      "Copy URL",
    ) as HTMLButtonElement

    const launchExternalBtn = h(
      "button",
      {
        className: "btn btn-sm",
        type: "button",
        onClick: async () => {
          try {
            const opened = await dashboardApi.openExternalUrl(input.url)
            if (opened.opened) {
              params.onNotify("ok", "Opened authorization URL in your default browser.")
            } else {
              window.open(input.url, "_blank", "noopener,noreferrer")
            }
          } catch {
            window.open(input.url, "_blank", "noopener,noreferrer")
          }
        },
      },
      icon("globe", 13),
      "Open in Default Browser",
    )

    const browserHint = input.browserOpened
      ? h("div", { className: "form-help" }, "Default OS browser launched automatically. Approve access there, then return here.")
      : input.browserError
        ? h("div", { className: "alert alert-warn" }, `Automatic browser launch unavailable (${input.browserError}). Use "Open Authorization Page" below.`)
        : h("div", { className: "form-help" }, "Click \"Open Authorization Page\" below or copy the URL into a separate browser profile for multi-account login.")

    const codeSubmitGroup =
      input.mode === "code" || input.paste
        ? (() => {
            const codeInput = h("input", {
              className: "input mono",
              type: "text",
              placeholder: input.paste ? "Paste full callback URL or authorization code..." : "Paste authorization code...",
            }) as HTMLInputElement
            const completeBtn = h(
              "button",
              {
                className: "btn btn-primary btn-sm",
                type: "button",
                onClick: async () => {
                  const code = codeInput.value.trim()
                  if (!code) {
                    params.onNotify("error", "Enter the authorization code or callback URL first.")
                    return
                  }
                  completeBtn.disabled = true
                  try {
                    await dashboardApi.completeOAuth(input.integration.id, input.attemptID, code)
                    stopTimers()
                    activeAttempt = null
                    params.onNotify("ok", `Connected ${input.integration.name} via OAuth.`)
                    await params.onConnected()
                    close()
                  } catch (e) {
                    completeBtn.disabled = false
                    const msg = e instanceof Error ? e.message : "OAuth completion failed"
                    liveBanner.className = "alert alert-error"
                    liveBanner.textContent = msg
                    params.onNotify("error", msg)
                  }
                },
              },
              icon("check", 13),
              "Complete Login",
            ) as HTMLButtonElement
            return h(
              "div",
              { className: "stack-xs" },
              h("label", { className: "form-label" }, input.paste ? "Callback Redirect / Code" : "Authorization Code"),
              h("div", { className: "toolbar-group" }, codeInput, completeBtn),
            )
          })()
        : null

    clearAndAppend(
      statusArea,
      h(
        "div",
        { className: "oauth-panel" },
        stepPills,
        liveBanner,
        codeCard,
        browserHint,
        h(
          "div",
          { className: "toolbar-group" },
          h(
            "a",
            {
              className: "btn btn-primary btn-sm",
              href: input.url,
              target: "_blank",
              rel: "noopener noreferrer",
            },
            icon("external", 13),
            "Open Authorization Page",
          ),
          launchExternalBtn,
          copyUrlBtn,
        ),
        codeSubmitGroup,
      ),
    )

    return liveBanner
  }

  const form = h(
    "form",
    {
      className: "stack-md",
      onSubmit: async (e: Event) => {
        e.preventDefault()
        const integration = currentIntegration()
        const method = connectableMethods()[selectedMethodIndex] ?? connectableMethods()[0]
        if (!method) return
        const label = labelInput.value.trim() || undefined
        const answer: Record<string, DashboardFormValue> = {}
        for (const [key, ctrl] of fieldControls) {
          if (key === "__key") continue
          if (!ctrl.field.hidden && ctrl.container.style.display === "none") continue
          const val = ctrl.getValue()
          if (ctrl.field.required && (val === undefined || val === "" || (Array.isArray(val) && val.length === 0))) {
            params.onNotify("error", `Field "${ctrl.field.label ?? ctrl.field.id}" is required.`)
            return
          }
          if (val !== undefined && val !== "") answer[key] = val
        }

        submitBtn.disabled = true
        clearAndAppend(statusArea)
        try {
          if (method.type === "key") {
            const key = String(fieldControls.get("__key")?.getValue() ?? "").trim()
            if (!key) {
              params.onNotify("error", "API key is required.")
              submitBtn.disabled = false
              return
            }
            await dashboardApi.connectKey({
              integrationID: integration.id,
              key,
              label,
              ...(Object.keys(answer).length > 0 ? { answer } : {}),
            })
            params.onNotify("ok", `Connected ${integration.name}.`)
            await params.onConnected()
            close()
            return
          }

          if (method.type === "external") {
            await dashboardApi.connectExternal({
              integrationID: integration.id,
              methodID: method.id,
              label,
              ...(Object.keys(answer).length > 0 ? { answer } : {}),
            })
            params.onNotify("ok", `Connected ${integration.name}.`)
            await params.onConnected()
            close()
            return
          }

          if (method.type === "oauth") {
            const res = await dashboardApi.startOAuth({
              integrationID: integration.id,
              methodID: method.id,
              label,
              openBrowser: true,
              ...(Object.keys(answer).length > 0 ? { answer } : {}),
            })
            const attempt = res.data
            if (!attempt?.attemptID || !attempt?.url) {
              throw new Error("Server returned an incomplete OAuth attempt payload.")
            }
            activeAttempt = { type: "oauth", integrationID: integration.id, attemptID: attempt.attemptID }

            let fallbackPopupBlocked = false
            if (!res.browserOpened) {
              const pop = window.open(attempt.url, "_blank", "noopener,noreferrer")
              if (!pop) fallbackPopupBlocked = true
            }

            const liveBanner = renderOAuthStepUI({
              integration,
              attemptID: attempt.attemptID,
              url: attempt.url,
              instructions: attempt.instructions,
              mode: attempt.mode,
              paste: attempt.paste,
              expiresAt: attempt.time?.expires,
              browserOpened: Boolean(res.browserOpened) || !fallbackPopupBlocked,
              browserError: fallbackPopupBlocked
                ? res.browserError ?? "Browser blocked the popup window"
                : res.browserError,
            })

            pollTimer = window.setInterval(async () => {
              try {
                const stRes = await dashboardApi.oauthStatus(integration.id, attempt.attemptID)
                const st = stRes.data
                if (st.status === "complete") {
                  stopTimers()
                  activeAttempt = null
                  params.onNotify("ok", `OAuth connection verified and saved for ${integration.name}.`)
                  await params.onConnected()
                  close()
                } else if (st.status === "failed" || st.status === "expired") {
                  stopTimers()
                  activeAttempt = null
                  submitBtn.disabled = false
                  submitBtn.replaceChildren(icon("refresh", 14), "Retry OAuth Authorization")
                  liveBanner.className = "alert alert-error"
                  liveBanner.textContent = st.message || `OAuth authorization ${st.status}.`
                  params.onNotify("error", st.message || `OAuth ${st.status}`)
                }
              } catch (err) {
                stopTimers()
                submitBtn.disabled = false
                const msg = err instanceof Error ? err.message : "OAuth polling stopped"
                liveBanner.className = "alert alert-error"
                liveBanner.textContent = msg
              }
            }, 1_200)
            return
          }

          if (method.type === "command") {
            const res = await dashboardApi.startCommand({
              integrationID: integration.id,
              methodID: method.id,
              label,
            })
            const attempt = res.data
            activeAttempt = { type: "command", integrationID: integration.id, attemptID: attempt.attemptID }
            const cmdBanner = h("div", { className: "alert" }, attempt.message ?? "Running integration command...")
            clearAndAppend(statusArea, cmdBanner)

            pollTimer = window.setInterval(async () => {
              try {
                const stRes = await dashboardApi.commandStatus(integration.id, attempt.attemptID)
                const st = stRes.data
                if (st.status === "complete") {
                  stopTimers()
                  activeAttempt = null
                  params.onNotify("ok", `Command completed for ${integration.name}.`)
                  await params.onConnected()
                  close()
                } else if (st.status === "failed" || st.status === "expired") {
                  stopTimers()
                  activeAttempt = null
                  submitBtn.disabled = false
                  cmdBanner.className = "alert alert-error"
                  cmdBanner.textContent = st.message || `Command ${st.status}.`
                  params.onNotify("error", st.message || `Command ${st.status}`)
                }
              } catch {}
            }, 1_200)
          }
        } catch (err) {
          submitBtn.disabled = false
          const msg = err instanceof Error ? err.message : "Connection failed"
          clearAndAppend(statusArea, h("div", { className: "alert alert-error" }, icon("alert", 14), msg))
          params.onNotify("error", msg)
        }
      },
    },
    connectable.length > 6
      ? h(
          "div",
          { className: "form-field" },
          h("label", { className: "form-label" }, "Find Provider"),
          providerFilterInput,
        )
      : null,
    h(
      "div",
      { className: "form-grid-2" },
      h("div", { className: "form-field" }, h("label", { className: "form-label" }, "Provider / Integration"), integrationSelect),
      h("div", { className: "form-field" }, h("label", { className: "form-label" }, "Authentication Method"), methodSelect),
    ),
    h("div", { className: "form-field" }, h("label", { className: "form-label" }, "Account Label (Optional)"), labelInput),
    dynamicFieldsWrap,
    statusArea,
    h(
      "div",
      { className: "modal-footer" },
      h("button", { className: "btn", type: "button", onClick: close }, "Cancel"),
      submitBtn,
    ),
  )

  appendChildren(card, [
    h(
      "div",
      { className: "modal-header" },
      h(
        "div",
        { className: "stack-xs" },
        h("h3", { className: "card-title" }, "Connect Account"),
        h("p", { className: "card-subtitle" }, "Credentials are encrypted/stored locally in SansCode and shared across CLI and Control Center."),
      ),
      h(
        "button",
        { className: "btn btn-icon", type: "button", "aria-label": "Close modal", onClick: close },
        icon("x", 15),
      ),
    ),
    form,
  ])
}

export function openAccountDetailModal(params: {
  readonly account: DashboardAccount
  readonly publicMode: boolean
  readonly onChanged: () => Promise<void> | void
  readonly onNotify: ModalNotify
}) {
  const { account } = params
  const { card, close } = openModalContainer()

  const labelInput = h("input", {
    className: "input",
    type: "text",
    value: account.label,
    disabled: params.publicMode,
  }) as HTMLInputElement
  const enabledCheckbox = h("input", {
    type: "checkbox",
    checked: account.enabled,
    disabled: params.publicMode,
  }) as HTMLInputElement
  const priorityInput = h("input", {
    className: "input",
    type: "number",
    value: String(account.priority),
    disabled: params.publicMode,
  }) as HTMLInputElement
  const weightInput = h("input", {
    className: "input",
    type: "number",
    min: "1",
    value: String(account.weight),
    disabled: params.publicMode,
  }) as HTMLInputElement
  const maxConcInput = h("input", {
    className: "input",
    type: "number",
    min: "1",
    placeholder: "Unlimited",
    value: account.maxConcurrency !== null ? String(account.maxConcurrency) : "",
    disabled: params.publicMode,
  }) as HTMLInputElement

  const saveBtn = h(
    "button",
    {
      className: "btn btn-primary",
      disabled: params.publicMode,
      onClick: async () => {
        saveBtn.disabled = true
        try {
          const maxRaw = maxConcInput.value.trim()
          await dashboardApi.updateAccount(account.integrationID, {
            accountKey: account.accountKey,
            credentialID: account.credentialID,
            label: labelInput.value.trim() || account.label,
            enabled: enabledCheckbox.checked,
            priority: Number(priorityInput.value) || 0,
            weight: Math.max(1, Number(weightInput.value) || 1),
            maxConcurrency: maxRaw ? Math.max(1, Number(maxRaw)) : null,
          })
          params.onNotify("ok", `Updated settings for ${account.label}.`)
          await params.onChanged()
          close()
        } catch (err) {
          saveBtn.disabled = false
          params.onNotify("error", err instanceof Error ? err.message : "Failed to save account changes")
        }
      },
    },
    icon("check", 14),
    "Save Changes",
  ) as HTMLButtonElement

  let confirmRemoveArmed = false
  const removeBtn = account.credentialID
    ? (h(
        "button",
        {
          className: "btn btn-danger",
          disabled: params.publicMode,
          onClick: async () => {
            if (!confirmRemoveArmed) {
              confirmRemoveArmed = true
              removeBtn!.replaceChildren(icon("trash", 14), "Confirm Remove?")
              window.setTimeout(() => {
                if (confirmRemoveArmed) {
                  confirmRemoveArmed = false
                  removeBtn?.replaceChildren(icon("trash", 14), "Remove Account")
                }
              }, 3_500)
              return
            }
            removeBtn!.disabled = true
            try {
              await dashboardApi.removeAccount(account.integrationID, account.credentialID!)
              params.onNotify("ok", `Disconnected and removed ${account.label}.`)
              await params.onChanged()
              close()
            } catch (err) {
              removeBtn!.disabled = false
              params.onNotify("error", err instanceof Error ? err.message : "Failed to remove account")
            }
          },
        },
        icon("trash", 14),
        "Remove Account",
      ) as HTMLButtonElement)
    : null

  const scopedSection =
    account.scopedCooldowns.length > 0
      ? h(
          "div",
          { className: "stack-xs" },
          h("span", { className: "form-label" }, "Active Scoped Cooldowns"),
          ...account.scopedCooldowns.map((sc) =>
            h(
              "div",
              { className: "alert alert-warn" },
              h(
                "span",
                { className: "mono" },
                `${sc.scopeType}:${sc.scopeKey} (${sc.kind}) · `,
                h("span", { "data-cooldown-until": String(sc.cooldownUntil) }, fmtDuration(sc.cooldownUntil - Date.now())),
              ),
              h("span", { className: "muted-text" }, sc.message ?? ""),
            ),
          ),
        )
      : null

  appendChildren(card, [
    h(
      "div",
      { className: "modal-header" },
      h(
        "div",
        { className: "stack-xs" },
        h("h3", { className: "card-title" }, account.label),
        h("div", { className: "card-subtitle mono" }, `${account.providerName} · ${account.maskedAccountID}`),
      ),
      h(
        "button",
        { className: "btn btn-icon", type: "button", "aria-label": "Close modal", onClick: close },
        icon("x", 15),
      ),
    ),
    h(
      "div",
      { className: "detail-kv-grid" },
      h("div", { className: "detail-kv" }, h("span", { className: "form-label" }, "Auth Status"), statusBadge(account.authStatus)),
      h("div", { className: "detail-kv" }, h("span", { className: "form-label" }, "Pool Status"), statusBadge(account.status)),
      h(
        "div",
        { className: "detail-kv" },
        h("span", { className: "form-label" }, "Identity / Email"),
        h("span", { className: "mono" }, account.email ?? account.source),
      ),
      h(
        "div",
        { className: "detail-kv" },
        h("span", { className: "form-label" }, "Active / Sessions"),
        h("span", { className: "mono" }, `${account.inFlight} req · ${account.activeSessions} sess`),
      ),
      h(
        "div",
        { className: "detail-kv" },
        h("span", { className: "form-label" }, "Requests (OK / Fail)"),
        h("span", { className: "mono" }, `${fmtNum(account.totalRequests)} (${account.successfulRequests} / ${account.failedRequests})`),
      ),
      h(
        "div",
        { className: "detail-kv" },
        h("span", { className: "form-label" }, "Tokens (In / Out)"),
        h("span", { className: "mono" }, `${fmtTokens(account.totalInputTokens)} / ${fmtTokens(account.totalOutputTokens)}`),
      ),
      h(
        "div",
        { className: "detail-kv" },
        h("span", { className: "form-label" }, "Last Used"),
        h("span", { className: "mono" }, fmtRelativeTime(account.lastUsedAt)),
      ),
      h(
        "div",
        { className: "detail-kv" },
        h("span", { className: "form-label" }, "Remaining Rate Quota"),
        h("span", { className: "mono" }, account.rateLimitRemainingRequests !== null ? `${account.rateLimitRemainingRequests} req` : "-"),
      ),
    ),
    account.authMessage ? h("div", { className: "alert alert-warn" }, account.authMessage) : null,
    account.lastErrorMessage ? h("div", { className: "alert alert-error" }, account.lastErrorMessage) : null,
    scopedSection,
    h(
      "div",
      { className: "form-panel stack-md" },
      h("div", { className: "row-between" }, h("span", { className: "strong-text" }, "Pool Scheduling & Label"), h("label", { className: "check-row" }, enabledCheckbox, "Account enabled")),
      h("div", { className: "form-field" }, h("label", { className: "form-label" }, "Display Label"), labelInput),
      h(
        "div",
        { className: "form-grid-3" },
        h("div", { className: "form-field" }, h("label", { className: "form-label" }, "Priority"), priorityInput),
        h("div", { className: "form-field" }, h("label", { className: "form-label" }, "Weight"), weightInput),
        h("div", { className: "form-field" }, h("label", { className: "form-label" }, "Max Concurrency"), maxConcInput),
      ),
    ),
    h(
      "div",
      { className: "modal-footer-split" },
      h(
        "div",
        { className: "toolbar-group" },
        h(
          "button",
          {
            className: "btn",
            disabled: params.publicMode || !account.safeToReset,
            title: account.resetPolicyReason,
            onClick: async () => {
              try {
                await dashboardApi.resetAccountCooldownSafe(account.integrationID, account.accountKey)
                params.onNotify("ok", `Cooldown state cleared safely for ${account.label}.`)
                await params.onChanged()
                close()
              } catch (err) {
                params.onNotify("error", err instanceof Error ? err.message : "Reset blocked by provider cooldown policy")
              }
            },
          },
          icon("refresh", 14),
          "Safe Reset Cooldown",
        ),
        removeBtn,
      ),
      h(
        "div",
        { className: "toolbar-group" },
        h("button", { className: "btn", onClick: close }, "Close"),
        saveBtn,
      ),
    ),
  ])
}
