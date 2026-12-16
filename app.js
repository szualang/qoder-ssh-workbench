const $ = id => document.getElementById(id)
const state = {
  ready: false, closed: false, hosts: [], activeAlias: "", host: null, search: "", initError: "",
  path: "", home: "", parent: "", entries: [], listSeq: 0, listing: false, listingError: null,
  selectedPath: "", file: null, draft: "", savedText: "", baseHash: "", dirty: false,
  viewSeq: 0, viewerLoading: false, viewerError: null, conflict: null, saving: false, downloading: false,
  context: {}, hostCapabilities: {},
}
const pending = new Map()
let sequence = 0
let confirmAction = null
let inputAction = null
let uploadTargetDir = ""

class AppError extends Error {
  constructor(message, code = "ERROR", detail = "") {
    super(message)
    this.code = code
    this.detail = detail
  }
}

const send = message => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*")

function request(method, params, timeout = 30000) {
  if (state.closed) return Promise.reject(new AppError("页面已关闭，请重新打开 SSH 工作台。", "CLOSED"))
  const id = `ssh-${++sequence}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new AppError("操作超时，结果尚未确认。请刷新后核实状态，不要自动重复写入。", "TIMEOUT"))
    }, timeout)
    pending.set(id, { resolve, reject, timer })
    try { send({ id, method, params }) }
    catch {
      clearTimeout(timer)
      pending.delete(id)
      reject(new AppError("无法连接到 Qoder 宿主，请重新打开页面。", "TRANSPORT"))
    }
  })
}

function errorFromResult(result) {
  const payload = result?.structuredContent || {}
  const text = result?.content?.find(item => item.type === "text")?.text
  return new AppError(payload.error || text || "操作失败。", payload.code || "ERROR", payload.detail || "")
}

async function callTool(name, args = {}, timeout = 40000) {
  const result = await request("tools/call", { name, arguments: args }, timeout)
  if (result?.isError) throw errorFromResult(result)
  return result?.structuredContent ?? {}
}

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue
    if (key === "class") node.className = value
    else if (key === "text") node.textContent = value
    else if (key === "dataset") Object.assign(node.dataset, value)
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value)
    else node.setAttribute(key, value === true ? "" : String(value))
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function toast(message, kind = "info", duration = 3600) {
  const node = $("toast")
  node.textContent = message
  node.dataset.kind = kind
  node.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => { node.hidden = true }, duration)
}

function joinRemote(dir, name) {
  return dir === "/" ? `/${name}` : `${dir.replace(/\/+$/, "")}/${name}`
}

function formatSize(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KiB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GiB`
}

function hostTarget(host) {
  if (!host) return ""
  const address = host.hostname || host.alias
  const withUser = host.user ? `${host.user}@${address}` : address
  return host.port && host.port !== 22 ? `${withUser}:${host.port}` : withUser
}

function openSidebar() {
  $("sidebar").classList.add("open")
  $("scrim").classList.add("show")
}

function closeSidebar() {
  $("sidebar").classList.remove("open")
  $("scrim").classList.remove("show")
}

function updateHeader() {
  const host = state.host
  const summary = $("host-summary")
  summary.replaceChildren(
    h("strong", { text: host ? host.alias : "SSH 工作台" }),
    h("span", { text: host ? `${hostTarget(host)} · ${host.identityFile ? "已配置私钥" : "使用 ssh/agent 认证"}${host.proxyJump ? " · ProxyJump" : ""}` : "选择或新建一台 SSH 主机" }),
  )
  const hasHost = Boolean(host) && state.ready
  $("open-terminal").disabled = !hasHost
  $("edit-host").disabled = !hasHost
  $("delete-host").disabled = !hasHost
}

function showEmptyState() {
  $("workspace").hidden = true
  $("empty-state").hidden = false
  const title = $("empty-title")
  const text = $("empty-text")
  const add = $("empty-add")
  if (state.initError) {
    title.textContent = "SSH 工作台不可用"
    text.textContent = state.initError
    add.hidden = true
  } else if (!state.hosts.length) {
    title.textContent = "添加第一台 SSH 主机"
    text.textContent = "主机写入 ~/.ssh/config，可一键在 Terminal 打开，并在右侧浏览、编辑远程文件。"
    add.hidden = false
  } else {
    title.textContent = "选择一台 SSH 主机"
    text.textContent = "从左侧选择主机开始浏览远程文件，或新建一台主机。"
    add.hidden = false
  }
}

function showWorkspace() {
  $("empty-state").hidden = true
  $("workspace").hidden = false
}

function renderHosts() {
  const list = $("host-list")
  list.replaceChildren()
  if (!state.hosts.length) {
    list.append(h("div", { class: "side-empty", text: state.initError ? "主机列表加载失败" : "还没有主机，点击上方“新建”添加。" }))
    return
  }
  const query = state.search.trim().toLowerCase()
  const hosts = state.hosts.filter(host => !query || [host.alias, host.hostname, host.user, host.proxyJump].some(value => String(value || "").toLowerCase().includes(query)))
  if (!hosts.length) {
    list.append(h("div", { class: "side-empty", text: "没有匹配的主机。" }))
    return
  }
  for (const host of hosts) {
    const initials = host.alias.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "SS"
    const button = h("button", {
      class: "host-item", type: "button", "aria-current": String(host.alias === state.activeAlias),
      title: `${host.alias} · ${hostTarget(host)}`, onclick: () => { void selectHost(host.alias) },
    },
      h("span", { class: "host-avatar", "aria-hidden": "true", text: initials }),
      h("span", { class: "host-main" },
        h("span", { class: "host-alias", text: host.alias }),
        h("span", { class: "host-target", text: hostTarget(host) }),
      ),
    )
    list.append(button)
  }
}

async function refreshHosts() {
  const result = await callTool("list_hosts", {})
  state.hosts = Array.isArray(result.hosts) ? result.hosts : []
  if (state.activeAlias) {
    const updated = state.hosts.find(host => host.alias === state.activeAlias)
    if (updated) state.host = updated
    else { state.activeAlias = ""; state.host = null }
  }
  renderHosts()
  updateHeader()
  return state.hosts
}

function resetViewer() {
  state.viewSeq += 1
  state.selectedPath = ""
  state.file = null
  state.draft = ""
  state.savedText = ""
  state.baseHash = ""
  state.dirty = false
  state.viewerLoading = false
  state.viewerError = null
  state.conflict = null
  state.saving = false
  $("browser").classList.remove("has-file")
  renderViewer()
}

async function selectHost(alias) {
  const host = state.hosts.find(item => item.alias === alias)
  if (!host) return
  closeSidebar()
  state.activeAlias = alias
  state.host = host
  state.entries = []
  state.path = ""
  state.home = ""
  state.parent = ""
  state.listing = false
  state.listingError = null
  state.listSeq += 1
  hideBanner()
  resetViewer()
  renderHosts()
  updateHeader()
  renderCrumbs()
  showWorkspace()
  await loadDirectory("")
}

function hideBanner() {
  $("auth-banner").hidden = true
}

function showBanner(error) {
  const banner = $("auth-banner")
  banner.hidden = false
  const code = error?.code || "ERROR"
  const titles = {
    AUTH: "需要先在 Terminal 中登录",
    CONNECT: "无法连接远程主机",
    HOST_KEY: "主机密钥校验失败",
    HOST_NOT_FOUND: "主机不存在",
  }
  $("banner-title").textContent = titles[code] || "读取远程目录失败"
  $("banner-message").textContent = error?.message || "请稍后重试。"
  $("banner-terminal").hidden = code === "HOST_NOT_FOUND"
}

function openHostDialog(host = null) {
  const editing = Boolean(host)
  $("host-form-title").textContent = editing ? `编辑主机 ${host.alias}` : "新建 SSH 主机"
  $("host-original").value = editing ? host.alias : ""
  $("host-alias").value = editing ? host.alias : ""
  $("host-alias").disabled = editing
  $("host-hostname").value = editing ? host.hostname || "" : ""
  $("host-user").value = editing ? host.user || "" : ""
  $("host-port").value = editing && host.port !== 22 ? String(host.port) : ""
  $("host-identity").value = editing ? host.identityFile || "" : ""
  $("host-proxy").value = editing ? host.proxyJump || "" : ""
  $("host-error").hidden = true
  $("host-save").disabled = false
  $("host-dialog").showModal()
  setTimeout(() => { (editing ? $("host-hostname") : $("host-alias")).focus() }, 30)
}

async function submitHostForm(event) {
  event.preventDefault()
  const originalAlias = $("host-original").value
  const alias = $("host-alias").value.trim()
  const hostname = $("host-hostname").value.trim()
  const user = $("host-user").value.trim()
  const portText = $("host-port").value.trim()
  const identityFile = $("host-identity").value.trim()
  const proxyJump = $("host-proxy").value.trim()
  const errorNode = $("host-error")
  const showError = message => { errorNode.textContent = message; errorNode.hidden = false }
  errorNode.hidden = true
  if (!alias) return showError("请填写主机别名。")
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(alias)) return showError("主机别名只能包含字母、数字、点、下划线和连字符，且不能以连字符开头。")
  if (portText && (!/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535)) return showError("端口必须是 1–65535 之间的整数。")
  const payload = { alias, hostname, user, port: portText ? Number(portText) : 22, identityFile, proxyJump }
  if (originalAlias) payload.originalAlias = originalAlias
  const button = $("host-save")
  button.disabled = true
  button.textContent = "保存中…"
  try {
    const result = await callTool("save_host", payload, 20000)
    $("host-dialog").close()
    await refreshHosts()
    await selectHost(result.host?.alias || alias)
    toast(originalAlias ? `已更新主机 ${alias}` : `已添加主机 ${alias}`)
  } catch (error) {
    showError(error.message)
  } finally {
    button.disabled = false
    button.textContent = "保存主机"
  }
}

function openConfirm({ title, desc, okText = "确认删除", onConfirm }) {
  $("confirm-title").textContent = title
  $("confirm-desc").textContent = desc
  $("confirm-ok").textContent = okText
  $("confirm-ok").disabled = false
  confirmAction = onConfirm
  $("confirm-dialog").showModal()
}

async function submitConfirm(event) {
  event.preventDefault()
  if (!confirmAction) return
  const button = $("confirm-ok")
  button.disabled = true
  try {
    await confirmAction()
    $("confirm-dialog").close()
  } catch (error) {
    toast(error.message, "error", 5500)
  } finally {
    button.disabled = false
  }
}

async function launchTerminal(silent = false) {
  if (!state.activeAlias) return false
  try {
    await callTool("open_terminal", { alias: state.activeAlias }, 20000)
    if (!silent) toast(`已在 Terminal 中打开 ${state.activeAlias}`)
    return true
  } catch (error) {
    toast(error.message, "error", 6500)
    return false
  }
}

async function confirmDeleteHost() {
  const host = state.host
  if (!host) return
  openConfirm({
    title: `删除主机 ${host.alias}？`,
    desc: "只会从 ~/.ssh/config 移除这一条 Host 配置，其他主机与注释保持不变。",
    okText: "删除主机",
    onConfirm: async () => {
      await callTool("delete_host", { alias: host.alias }, 20000)
      state.activeAlias = ""
      state.host = null
      hideBanner()
      state.listSeq += 1
      await refreshHosts()
      state.entries = []
      showEmptyState()
      toast(`已删除主机 ${host.alias}`)
    },
  })
}

const editorUi = { editor: null, saveBtn: null, dirtyNode: null, metaNode: null, downloadBtn: null }

const ICON_FOLDER = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>'
const ICON_FILE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>'
const ICON_CODE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/></svg>'
const ICON_IMAGE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5-8 8"/></svg>'
const ICON_ARCHIVE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M10 3v3h4V3M10 9h4M10 13h4M10 17h4"/></svg>'
const ICON_LINK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1.2 1.2M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1.2-1.2"/></svg>'
const ICON_RENAME = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4l10-10-4-4L4 16zM13 7l4 4"/></svg>'
const ICON_DELETE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg>'

function fileIcon(entry) {
  const name = entry.name.toLowerCase()
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : ""
  let category = "default"
  let svg = ICON_FILE
  if (entry.type === "dir") { category = "dir"; svg = ICON_FOLDER }
  else if (entry.type === "symlink") { category = "link"; svg = ICON_LINK }
  else if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg"].includes(ext)) { category = "image"; svg = ICON_IMAGE }
  else if (["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"].includes(ext)) { category = "archive"; svg = ICON_ARCHIVE }
  else if (["js", "mjs", "cjs", "ts", "tsx", "jsx", "json", "py", "rb", "go", "rs", "java", "c", "cc", "cpp", "h", "hpp", "css", "scss", "html", "xml", "yaml", "yml", "toml", "sh", "bash", "zsh", "sql", "php", "vue", "svelte", "md"].includes(ext)) { category = "code"; svg = ICON_CODE }
  const node = h("span", { class: `file-icon ${category}`, "aria-hidden": "true" })
  node.innerHTML = svg
  return node
}

function updateToolbar() {
  const noHost = !state.activeAlias || !state.host
  $("btn-up").disabled = noHost || state.listing || !state.path || state.path === state.parent
  $("btn-refresh").disabled = noHost || state.listing
  const blocked = noHost || state.listing || Boolean(state.listingError) || !state.path
  $("btn-upload").disabled = blocked
  $("btn-new-folder").disabled = blocked
}

function renderCrumbs() {
  const crumbs = $("crumbs")
  crumbs.replaceChildren()
  if (!state.activeAlias) return
  if (!state.path) {
    crumbs.append(h("span", { class: "crumb", text: state.listing ? "正在连接…" : "~" }))
    return
  }
  const segments = state.path.split("/").filter(Boolean)
  const root = h("button", { class: "crumb", type: "button", title: "/", "aria-current": String(state.path === "/"), text: "/", onclick: () => { if (state.path !== "/") void loadDirectory("/") } })
  crumbs.append(root)
  let current = ""
  segments.forEach((segment, index) => {
    current += `/${segment}`
    const target = current
    const isLast = index === segments.length - 1
    crumbs.append(
      h("span", { class: "crumb-sep", "aria-hidden": "true", text: "/" }),
      h("button", { class: "crumb", type: "button", title: target, "aria-current": String(isLast), text: segment, onclick: () => { if (!isLast) void loadDirectory(target) } }),
    )
  })
}

async function loadDirectory(path, { keepViewer = false } = {}) {
  const alias = state.activeAlias
  if (!alias) return
  const seq = ++state.listSeq
  if (!keepViewer) {
    resetViewer()
    state.entries = []
    state.listingError = null
  }
  state.listing = true
  renderCrumbs()
  renderFiles()
  updateToolbar()
  try {
    const result = await callTool("list_files", { alias, path: path || "" }, 45000)
    if (seq !== state.listSeq || alias !== state.activeAlias) return
    state.listing = false
    state.listingError = null
    state.path = result.path || "/"
    state.parent = result.parent || state.path
    state.home = result.home || state.home
    state.entries = Array.isArray(result.entries) ? result.entries : []
    hideBanner()
    renderCrumbs()
    renderFiles()
    updateToolbar()
  } catch (error) {
    if (seq !== state.listSeq || alias !== state.activeAlias) return
    state.listing = false
    state.listingError = error
    if (!keepViewer) state.entries = []
    showBanner(error)
    renderCrumbs()
    renderFiles()
    updateToolbar()
  }
}

function renderFiles() {
  const list = $("file-list")
  const status = $("file-status")
  list.replaceChildren()
  if (!state.listing && !state.listingError && state.activeAlias) {
    status.hidden = true
  }
  if (state.listing) {
    status.hidden = false
    status.textContent = state.activeAlias ? `正在读取 ${state.host?.alias || ""} 的远程目录…` : "正在连接…"
    for (let index = 0; index < 5; index += 1) list.append(h("div", { class: "skeleton", "aria-hidden": "true" }))
    return
  }
  if (state.listingError) {
    status.hidden = true
    const error = state.listingError
    list.append(h("div", { class: "list-error" },
      h("strong", { text: "无法读取远程目录" }),
      h("span", { text: error.message }),
      h("div", { style: "margin-top:10px" }, h("button", { class: "btn small", type: "button", text: "重试", onclick: () => { void loadDirectory(state.path || "") } })),
    ))
    return
  }
  if (!state.entries.length) {
    status.hidden = true
    list.append(h("div", { class: "list-empty", text: "这个目录是空的。可上传文件或新建文件夹。" }))
    return
  }
  status.hidden = true
  for (const entry of state.entries) {
    const childPath = joinRemote(state.path, entry.name)
    const isSelected = state.selectedPath === childPath
    const metaParts = []
    if (entry.type === "symlink") metaParts.push(`→ ${entry.linkTarget || "?"}`)
    metaParts.push(entry.modified || "")
    const row = h("button", {
      class: "file-row", type: "button", role: "option", "aria-selected": String(isSelected), title: entry.name,
      onclick: () => {
        if (entry.type === "dir") void loadDirectory(childPath)
        else void openFile(entry, childPath)
      },
    },
      fileIcon(entry),
      h("span", { style: "min-width:0" },
        h("span", { class: "file-name", text: entry.name }),
        h("span", { class: "file-meta", text: metaParts.filter(Boolean).join(" · ") }),
      ),
      h("span", { class: "file-size", text: entry.type === "dir" ? "—" : formatSize(entry.size) }),
    )
    const actions = h("div", { class: "file-actions" },
      h("button", {
        class: "file-action", type: "button", "aria-label": `重命名 ${entry.name}`, title: "重命名",
        onclick: event => { event.stopPropagation(); openInputDialog("rename", entry) },
      }),
      h("button", {
        class: "file-action danger", type: "button", "aria-label": `删除 ${entry.name}`, title: "删除",
        onclick: event => { event.stopPropagation(); confirmDeleteEntry(entry) },
      }),
    )
    actions.firstChild.innerHTML = ICON_RENAME
    actions.lastChild.innerHTML = ICON_DELETE
    list.append(h("div", { class: `file-item${isSelected ? " selected" : ""}` }, row, actions))
  }
}

function findEntry(remotePath) {
  const entry = state.entries.find(item => joinRemote(state.path, item.name) === remotePath)
  return entry || { name: remotePath.split("/").pop() || remotePath, type: "file", size: 0, modified: "" }
}

async function openFile(entry, childPath) {
  const alias = state.activeAlias
  if (!alias) return
  const seq = ++state.viewSeq
  state.selectedPath = childPath
  state.file = null
  state.draft = ""
  state.savedText = ""
  state.baseHash = ""
  state.dirty = false
  state.saving = false
  state.viewerLoading = true
  state.viewerError = null
  state.conflict = null
  $("browser").classList.add("has-file")
  renderFiles()
  renderViewer()
  try {
    const result = await callTool("read_file", { alias, path: childPath }, 70000)
    if (seq !== state.viewSeq || alias !== state.activeAlias) return
    state.viewerLoading = false
    state.file = result
    if (result.kind === "text") {
      state.draft = result.content || ""
      state.savedText = state.draft
      state.baseHash = result.sha256 || ""
    }
    state.dirty = false
    renderFiles()
    renderViewer()
  } catch (error) {
    if (seq !== state.viewSeq || alias !== state.activeAlias) return
    if (error.code === "IS_DIR") {
      state.viewerLoading = false
      resetViewer()
      await loadDirectory(childPath)
      return
    }
    state.viewerLoading = false
    state.viewerError = error
    if (["AUTH", "CONNECT", "HOST_KEY"].includes(error.code)) showBanner(error)
    renderViewer()
  }
}

function closePreviewOnNarrow() {
  $("browser").classList.remove("has-file")
}

function updateEditorChrome() {
  const { saveBtn, dirtyNode, metaNode, downloadBtn } = editorUi
  if (saveBtn) {
    saveBtn.hidden = !state.file?.editable
    saveBtn.disabled = !state.dirty || state.saving || Boolean(state.conflict)
    saveBtn.textContent = state.saving ? "保存中…" : "保存"
  }
  if (dirtyNode) dirtyNode.hidden = !state.dirty
  if (downloadBtn) {
    downloadBtn.disabled = state.downloading
    downloadBtn.textContent = state.downloading ? "下载中…" : "下载"
  }
  if (metaNode && state.file) {
    const bytes = state.file.kind === "text" ? new Blob([state.draft]).size : state.file.size
    metaNode.textContent = `${formatSize(bytes)} · ${state.file.modified || ""} · ${state.file.path}`
  }
}

function viewerBackButton() {
  const button = h("button", { class: "btn ghost small narrow-only", type: "button", text: "← 文件列表", onclick: closePreviewOnNarrow })
  return button
}

function renderViewer() {
  const empty = $("viewer-empty")
  const loading = $("viewer-loading")
  const content = $("viewer-content")
  editorUi.editor = null
  editorUi.saveBtn = null
  editorUi.dirtyNode = null
  editorUi.metaNode = null
  editorUi.downloadBtn = null
  content.replaceChildren()

  if (state.viewerLoading) {
    empty.hidden = true
    content.hidden = true
    loading.hidden = false
    return
  }
  loading.hidden = true

  if (state.viewerError) {
    empty.hidden = true
    content.hidden = false
    const error = state.viewerError
    const name = findEntry(state.selectedPath).name
    const notice = h("div", { class: "notice error" },
      h("strong", { text: "无法读取文件" }),
      h("p", { text: error.message }),
      error.detail ? h("p", { style: "font-family:ui-monospace,monospace;font-size:11.5px;white-space:pre-wrap", text: error.detail }) : null,
      h("div", { style: "display:flex;gap:8px;flex-wrap:wrap" },
        h("button", { class: "btn small", type: "button", text: "重试", onclick: () => { void openFile(findEntry(state.selectedPath), state.selectedPath) } }),
        ["AUTH", "CONNECT", "HOST_KEY"].includes(error.code)
          ? h("button", { class: "btn small primary", type: "button", text: "打开终端登录", onclick: async () => { await launchTerminal(true) } })
          : null,
      ),
    )
    content.append(
      h("div", { class: "viewer-head" }, viewerBackButton(), h("div", { class: "viewer-title" }, h("strong", { text: name }), h("span", { text: "读取失败" }))),
      h("div", { class: "viewer-body" }, notice),
    )
    return
  }

  const file = state.file
  if (!file) {
    loading.hidden = true
    content.hidden = true
    empty.hidden = false
    return
  }
  empty.hidden = true
  content.hidden = false

  const dirtyNode = h("span", { class: "dirty", text: "未保存", hidden: true })
  const downloadBtn = h("button", {
    class: "btn ghost small", type: "button", text: "下载", disabled: state.downloading,
    onclick: () => { void downloadCurrentFile() },
  })
  const saveBtn = h("button", {
    class: "btn primary small", type: "button", text: "保存", hidden: true, disabled: true,
    onclick: () => { void saveCurrentFile() },
  })
  const metaNode = h("span", { text: `${formatSize(file.size)} · ${file.modified || ""} · ${file.path}` })
  const head = h("div", { class: "viewer-head" },
    viewerBackButton(),
    h("div", { class: "viewer-title" }, h("strong", { text: file.name || file.path.split("/").pop(), title: file.path }), metaNode),
    h("div", { class: "viewer-actions" }, dirtyNode, downloadBtn, saveBtn),
  )
  content.append(head)
  editorUi.saveBtn = saveBtn
  editorUi.dirtyNode = dirtyNode
  editorUi.metaNode = metaNode
  editorUi.downloadBtn = downloadBtn

  const bodyChildren = []
  if (state.conflict) {
    bodyChildren.push(h("div", { class: "conflict" },
      h("span", { text: state.conflict.message || "远程文件已被修改。请重新加载后再编辑。" }),
      h("button", { class: "btn small primary", type: "button", text: "重新加载远程文件", onclick: () => { void openFile(findEntry(state.file.path), state.file.path) } }),
    ))
  }
  if (file.kind === "text" && file.editable) {
    const editor = h("textarea", { class: "editor", spellcheck: "false", "aria-label": `编辑 ${file.name}`, wrap: "off" })
    editor.value = state.draft
    editor.addEventListener("input", () => {
      state.draft = editor.value
      const dirty = state.draft !== state.savedText
      if (dirty !== state.dirty) {
        state.dirty = dirty
        updateEditorChrome()
      }
    })
    editor.addEventListener("keydown", event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault()
        if (state.dirty && !state.saving && !state.conflict) void saveCurrentFile()
      }
    })
    editorUi.editor = editor
    bodyChildren.push(h("div", { class: "viewer-body" }, ...bodyChildren.splice(0), editor))
  } else if (file.kind === "text") {
    bodyChildren.push(h("div", { class: "viewer-body" },
      ...bodyChildren.splice(0),
      h("div", { class: "notice" }, h("strong", { text: "只读预览" }), h("p", { text: "文件超过 1 MiB，暂不支持在线编辑，可下载到本地修改。" })),
      h("pre", { class: "code-view", text: state.draft }),
    ))
  } else if (file.kind === "image") {
    bodyChildren.push(h("div", { class: "viewer-body" },
      ...bodyChildren.splice(0),
      h("div", { class: "image-wrap" }, h("img", { src: file.dataUrl, alt: file.name || "远程图片预览" })),
    ))
  } else {
    bodyChildren.push(h("div", { class: "viewer-body" },
      ...bodyChildren.splice(0),
      h("div", { class: "notice" },
        h("strong", { text: file.kind === "too-large" ? "文件过大，未加载预览" : "二进制文件" }),
        h("p", { text: file.message || "暂不支持在线预览。" }),
        h("button", { class: "btn small", type: "button", text: "下载到本地", disabled: state.downloading, onclick: () => { void downloadCurrentFile() } }),
      ),
    ))
  }
  content.append(...bodyChildren)
  updateEditorChrome()
}

async function saveCurrentFile() {
  const file = state.file
  const alias = state.activeAlias
  if (!file || !file.editable || !alias || state.saving || state.conflict || !state.dirty) return
  const seq = state.viewSeq
  const draft = state.draft
  const baseHash = state.baseHash
  state.saving = true
  updateEditorChrome()
  try {
    const result = await callTool("write_file", { alias, path: file.path, content: draft, baseHash }, 130000)
    if (seq !== state.viewSeq || alias !== state.activeAlias) return
    if (result.conflict) {
      state.saving = false
      state.conflict = { message: result.message || "远程文件已被修改。请重新加载后再编辑。" }
      renderViewer()
      toast(state.conflict.message, "error", 6000)
      return
    }
    state.saving = false
    state.baseHash = result.sha256
    state.savedText = draft
    state.file.sha256 = result.sha256
    state.file.size = result.size
    state.dirty = state.draft !== draft
    updateEditorChrome()
    toast("已保存到远程主机")
    if (state.dirty) renderViewer()
    void loadDirectory(state.path, { keepViewer: true })
  } catch (error) {
    if (seq !== state.viewSeq || alias !== state.activeAlias) return
    state.saving = false
    updateEditorChrome()
    toast(error.message, "error", 6500)
  }
}

async function downloadCurrentFile() {
  const file = state.file
  const alias = state.activeAlias
  if (!file || !alias || state.downloading) return
  state.downloading = true
  updateEditorChrome()
  try {
    const result = await callTool("download_file", { alias, path: file.path }, 200000)
    toast(`已下载到 ${result.localPath}`, "info", 7000)
  } catch (error) {
    toast(error.message, "error", 6500)
  } finally {
    state.downloading = false
    updateEditorChrome()
  }
}

function confirmDeleteEntry(entry) {
  const alias = state.activeAlias
  const entryPath = joinRemote(state.path, entry.name)
  const isDir = entry.type === "dir"
  openConfirm({
    title: `删除 ${entry.name}？`,
    desc: isDir ? "将递归删除这个目录以及其中的所有文件和子目录，且无法恢复。" : "将永久删除这个远程文件，且无法恢复。",
    okText: isDir ? "删除目录" : "删除文件",
    onConfirm: async () => {
      await callTool("delete_path", { alias, path: entryPath }, 150000)
      if (state.file && (state.file.path === entryPath || state.file.path.startsWith(`${entryPath}/`))) resetViewer()
      toast(`已删除 ${entry.name}`)
      await loadDirectory(state.path, { keepViewer: true })
    },
  })
}

function openInputDialog(mode, entry = null) {
  if (!state.activeAlias || !state.path) return
  const alias = state.activeAlias
  const dir = state.path
  $("input-error").hidden = true
  const button = $("input-submit")
  if (mode === "mkdir") {
    $("input-title").textContent = "新建文件夹"
    $("input-desc").textContent = `在 ${dir} 下创建`
    $("input-label").textContent = "文件夹名称"
    $("input-value").value = ""
    button.textContent = "创建"
    inputAction = async value => {
      const target = joinRemote(dir, value)
      await callTool("make_directory", { alias, path: target }, 30000)
      toast(`已新建文件夹 ${value}`)
      await loadDirectory(dir, { keepViewer: true })
    }
  } else {
    const from = joinRemote(dir, entry.name)
    $("input-title").textContent = "重命名"
    $("input-desc").textContent = `当前路径：${from}`
    $("input-label").textContent = "新名称"
    $("input-value").value = entry.name
    button.textContent = "重命名"
    inputAction = async value => {
      const to = joinRemote(dir, value)
      if (to === from) return
      await callTool("rename_path", { alias, from, to }, 30000)
      toast(`已重命名为 ${value}`)
      if (state.file && (state.file.path === from || state.file.path.startsWith(`${from}/`))) resetViewer()
      await loadDirectory(dir, { keepViewer: true })
    }
  }
  $("input-dialog").showModal()
  setTimeout(() => { const input = $("input-value"); input.focus(); if (mode === "rename") input.select() }, 30)
}

async function submitInput(event) {
  event.preventDefault()
  const input = $("input-value")
  const errorNode = $("input-error")
  const showError = message => { errorNode.textContent = message; errorNode.hidden = false }
  errorNode.hidden = true
  const value = input.value.trim()
  if (!value) return showError("请填写名称。")
  if (/[\/\\\0\r\n]/.test(value) || value === "." || value === "..") return showError("名称不能包含 / 或 \\，也不能是 . 或 ..。")
  if (!inputAction) return
  const button = $("input-submit")
  const label = button.textContent
  button.disabled = true
  button.textContent = "处理中…"
  try {
    await inputAction(value)
    inputAction = null
    $("input-dialog").close()
  } catch (error) {
    showError(error.message)
  } finally {
    button.disabled = false
    button.textContent = label
  }
}

function hasPickCapability() {
  const capability = state.hostCapabilities?.experimental?.["qoder/files"]
  return Boolean(capability?.pick)
}

function openUploadDialog() {
  if (!state.activeAlias || !state.path || state.listingError) return
  uploadTargetDir = state.path
  $("upload-target-hint").textContent = `将上传到 ${uploadTargetDir}`
  $("upload-error").hidden = true
  $("upload-path").value = ""
  $("upload-pick").hidden = !hasPickCapability()
  $("upload-submit").disabled = false
  $("upload-dialog").showModal()
  setTimeout(() => $("upload-path").focus(), 30)
}

async function pickLocalFile() {
  try {
    const result = await request("qoder/files/pick", {
      extensions: ["txt", "md", "json", "yaml", "yml", "js", "ts", "tsx", "py", "sh", "conf", "cfg", "log", "csv", "png", "jpg"],
    }, 120000)
    const files = result?.files || result?.structuredContent?.files
    const file = Array.isArray(files) ? files[0] : null
    if (file?.path) $("upload-path").value = file.path
  } catch (error) {
    toast("无法打开文件选择器，请手动填写本地路径。", "error", 4500)
  }
}

async function submitUpload(event) {
  event.preventDefault()
  const input = $("upload-path")
  const errorNode = $("upload-error")
  const showError = message => { errorNode.textContent = message; errorNode.hidden = false }
  errorNode.hidden = true
  const localPath = input.value.trim()
  if (!localPath) return showError("请填写本机文件路径。")
  const name = localPath.replace(/\\/g, "/").split("/").filter(Boolean).pop()
  if (!name) return showError("无法从路径中识别文件名。")
  const remotePath = joinRemote(uploadTargetDir, name)
  const alias = state.activeAlias
  const button = $("upload-submit")
  button.disabled = true
  button.textContent = "上传中…"
  try {
    const result = await callTool("upload_file", { alias, remotePath, localPath }, 200000)
    $("upload-dialog").close()
    toast(`已上传 ${result.name || name}（${formatSize(result.size || 0)}）`)
    await loadDirectory(state.path, { keepViewer: true })
  } catch (error) {
    showError(error.message)
  } finally {
    button.disabled = false
    button.textContent = "上传"
  }
}

$("btn-up").addEventListener("click", () => {
  if (state.path && state.parent && state.parent !== state.path && !state.listing) void loadDirectory(state.parent)
})
$("btn-refresh").addEventListener("click", () => {
  if (!state.listing) void loadDirectory(state.path || "", { keepViewer: Boolean(state.file) })
})
$("btn-upload").addEventListener("click", openUploadDialog)
$("btn-new-folder").addEventListener("click", () => openInputDialog("mkdir"))
$("input-form").addEventListener("submit", submitInput)
$("input-cancel").addEventListener("click", () => { inputAction = null; $("input-dialog").close() })
$("upload-form").addEventListener("submit", submitUpload)
$("upload-cancel").addEventListener("click", () => $("upload-dialog").close())
$("upload-pick").addEventListener("click", () => { void pickLocalFile() })

function applyHostContext(value) {
  state.context = { ...state.context, ...(value || {}) }
  if (["light", "dark"].includes(state.context.theme)) document.documentElement.dataset.theme = state.context.theme
}

function dispose() {
  if (state.closed) return
  state.closed = true
  for (const task of pending.values()) {
    clearTimeout(task.timer)
    task.reject(new AppError("页面已关闭。", "CLOSED"))
  }
  pending.clear()
  window.removeEventListener("message", receive)
  window.removeEventListener("pagehide", dispose)
}

function receive(event) {
  if (event.source !== window.parent || state.closed) return
  const message = event.data
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return
  if (message.method === undefined && pending.has(message.id)) {
    if (!("error" in message) && !("result" in message)) return
    const task = pending.get(message.id)
    pending.delete(message.id)
    clearTimeout(task.timer)
    if (message.error) task.reject(new AppError(message.error.message || "宿主未完成请求，请重试。", "RPC"))
    else task.resolve(message.result)
    return
  }
  if (message.method === "ui/notifications/host-context-changed") {
    applyHostContext(message.params || {})
    return
  }
  if (message.method === "ui/notifications/tool-cancelled") {
    toast("宿主取消了本次操作，请刷新确认状态。", "error")
    return
  }
  if (message.id !== undefined) {
    if (message.method === "ping") {
      send({ id: message.id, result: {} })
    } else if (message.method === "ui/resource-teardown") {
      send({ id: message.id, result: {} })
      dispose()
    } else {
      send({ id: message.id, error: { code: -32601, message: "Method not supported" } })
    }
  }
}

async function initialize() {
  try {
    const result = await request("ui/initialize", {
      protocolVersion: "2026-01-26",
      appInfo: { name: "ssh-workbench", version: "0.1.0" },
      appCapabilities: { availableDisplayModes: ["fullscreen"] },
    }, 20000)
    if (state.closed) return
    if (result?.protocolVersion !== "2026-01-26") throw new AppError("宿主协议版本不兼容，请更新 Qoder 后重试。", "PROTOCOL")
    state.hostCapabilities = result.hostCapabilities || {}
    applyHostContext(result.hostContext || {})
    send({ method: "ui/notifications/initialized", params: {} })
    if (!state.hostCapabilities.serverTools) {
      state.initError = "当前宿主未提供页面工具调用能力，请在 Qoder Desktop 的本地会话中打开此插件。"
      renderHosts()
      showEmptyState()
      return
    }
    state.ready = true
    updateHeader()
    const hosts = await refreshHosts()
    if (state.closed) return
    if (hosts.length) await selectHost(hosts[0].alias)
    else showEmptyState()
  } catch (error) {
    if (state.closed) return
    state.initError = error?.message || "初始化失败。"
    state.ready = false
    renderHosts()
    showEmptyState()
  }
}

window.addEventListener("message", receive)
window.addEventListener("pagehide", dispose)
if (window.parent === window) {
  state.initError = "请通过 Qoder 的 SSH 工作台入口打开此页面；直接打开 HTML 无法连接宿主。"
  renderHosts()
  showEmptyState()
} else {
  void initialize()
}

$("toggle-sidebar").addEventListener("click", openSidebar)
$("close-sidebar").addEventListener("click", closeSidebar)
$("scrim").addEventListener("click", closeSidebar)
$("host-search").addEventListener("input", event => { state.search = event.target.value; renderHosts() })
$("add-host").addEventListener("click", () => openHostDialog(null))
$("empty-add").addEventListener("click", () => openHostDialog(null))
$("edit-host").addEventListener("click", () => { if (state.host) openHostDialog(state.host) })
$("delete-host").addEventListener("click", confirmDeleteHost)
$("open-terminal").addEventListener("click", () => { void launchTerminal() })
$("host-form").addEventListener("submit", submitHostForm)
$("host-cancel").addEventListener("click", () => $("host-dialog").close())
$("confirm-form").addEventListener("submit", submitConfirm)
$("confirm-cancel").addEventListener("click", () => { confirmAction = null; $("confirm-dialog").close() })
$("banner-terminal").addEventListener("click", async () => {
  const opened = await launchTerminal(true)
  if (opened) {
    $("banner-title").textContent = "请在 Terminal 中完成登录"
    $("banner-message").textContent = "登录成功后回到这里点击“重试”，面板会复用该终端会话。"
  }
})
$("banner-retry").addEventListener("click", () => { void loadDirectory(state.path || "") })
