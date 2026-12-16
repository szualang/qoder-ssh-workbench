import { readFile } from "node:fs/promises"
import { listHosts, saveHost, deleteHost } from "./lib/ssh-config.mjs"
import {
  listFiles, readFile as readRemoteFile, writeFile as writeRemoteFile, downloadFile, uploadFile,
  makeDirectory, renamePath, deletePath, openTerminal as openTerminalSession,
} from "./lib/ssh-remote.mjs"

const resourceUri = "ui://ssh-workbench/main.html"
const pageScript = (await readFile(new URL("./app.js", import.meta.url), "utf8")).replaceAll("</script", "<\\/script")
const html = (await readFile(new URL("./app.html", import.meta.url), "utf8")).replace("/* APP_SCRIPT */", () => pageScript)

const emptySchema = { type: "object", properties: {}, additionalProperties: false }
const stringProp = (description, extra = {}) => ({ type: "string", description, ...extra })
const aliasProp = stringProp("~/.ssh/config 中的 Host 别名")

const appOnly = { ui: { visibility: ["app"] } }
const tools = [
  {
    name: "show_ssh_workbench",
    title: "打开 SSH 工作台",
    description: "在 Qoder 中打开 SSH 工作台，管理 ~/.ssh/config 主机、打开 macOS Terminal，并浏览、编辑远程文件。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri } },
  },
  {
    name: "ssh_workbench",
    title: "SSH 工作台",
    description: "SSH 工作台入口：管理 SSH 主机、打开终端并浏览远程文件。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri, visibility: ["app"] },
      "qoder/ui": { entrypoints: [{ type: "global" }, { type: "thread" }] },
    },
  },
  {
    name: "list_hosts",
    title: "列出 SSH 主机",
    description: "读取 ~/.ssh/config 中的具体主机条目。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: appOnly,
  },
  {
    name: "save_host",
    title: "保存 SSH 主机",
    description: "新增或更新 ~/.ssh/config 中的主机配置，保留其他主机和未修改的选项。",
    inputSchema: {
      type: "object",
      properties: {
        originalAlias: stringProp("编辑时的原别名；新增时省略"),
        alias: aliasProp,
        hostname: stringProp("HostName，可留空"),
        user: stringProp("User，可留空"),
        port: { type: "integer", minimum: 1, maximum: 65535, description: "Port，默认 22" },
        identityFile: stringProp("IdentityFile，可留空"),
        proxyJump: stringProp("ProxyJump，可留空"),
      },
      required: ["alias"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: appOnly,
  },
  {
    name: "delete_host",
    title: "删除 SSH 主机",
    description: "从 ~/.ssh/config 删除单个具体主机条目。",
    inputSchema: { type: "object", properties: { alias: aliasProp }, required: ["alias"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
    _meta: appOnly,
  },
  {
    name: "open_terminal",
    title: "打开 SSH 终端",
    description: "在 macOS Terminal 的新标签页中执行 ssh，并启用可复用的 ControlMaster 会话。",
    inputSchema: { type: "object", properties: { alias: aliasProp }, required: ["alias"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: appOnly,
  },
  {
    name: "list_files",
    title: "列远程目录",
    description: "通过系统 sftp 列出远程目录，空路径表示主目录。",
    inputSchema: {
      type: "object",
      properties: { alias: aliasProp, path: stringProp("远程目录路径；留空表示主目录") },
      required: ["alias"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: appOnly,
  },
  {
    name: "read_file",
    title: "读取远程文件",
    description: "读取远程文本或图片用于预览；文本最多 512 KiB，图片最多 2 MiB。",
    inputSchema: {
      type: "object",
      properties: { alias: aliasProp, path: stringProp("远程文件绝对路径") },
      required: ["alias", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: appOnly,
  },
  {
    name: "write_file",
    title: "保存远程文件",
    description: "在版本校验通过后，将文本内容写回远程文件。",
    inputSchema: {
      type: "object",
      properties: {
        alias: aliasProp,
        path: stringProp("远程文件绝对路径"),
        content: stringProp("新的文件内容"),
        baseHash: stringProp("打开文件时返回的 SHA-256"),
      },
      required: ["alias", "path", "content", "baseHash"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    _meta: appOnly,
  },
  {
    name: "download_file",
    title: "下载远程文件",
    description: "将远程文件下载到本机 ~/Downloads，自动避免重名覆盖。",
    inputSchema: {
      type: "object",
      properties: { alias: aliasProp, path: stringProp("远程文件绝对路径") },
      required: ["alias", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: appOnly,
  },
  {
    name: "upload_file",
    title: "上传本地文件",
    description: "将本机文件上传到指定的远程文件路径。",
    inputSchema: {
      type: "object",
      properties: {
        alias: aliasProp,
        remotePath: stringProp("远程目标文件绝对路径"),
        localPath: stringProp("本机源文件绝对路径"),
      },
      required: ["alias", "remotePath", "localPath"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    _meta: appOnly,
  },
  {
    name: "make_directory",
    title: "新建远程文件夹",
    description: "在远程创建单个新目录。",
    inputSchema: {
      type: "object",
      properties: { alias: aliasProp, path: stringProp("远程目录绝对路径") },
      required: ["alias", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: appOnly,
  },
  {
    name: "rename_path",
    title: "重命名远程路径",
    description: "重命名远程文件或目录；目标已存在时拒绝覆盖。",
    inputSchema: {
      type: "object",
      properties: { alias: aliasProp, from: stringProp("原路径"), to: stringProp("目标路径") },
      required: ["alias", "from", "to"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    _meta: appOnly,
  },
  {
    name: "delete_path",
    title: "删除远程路径",
    description: "删除远程文件或目录（目录递归删除）；根目录和主目录被拒绝。",
    inputSchema: {
      type: "object",
      properties: { alias: aliasProp, path: stringProp("远程路径") },
      required: ["alias", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    _meta: appOnly,
  },
]

const handlers = {
  list_hosts: async () => ({ hosts: await listHosts() }),
  save_host: async args => {
    const host = await saveHost(args)
    return { host, hosts: await listHosts() }
  },
  delete_host: async args => {
    const result = await deleteHost(args.alias)
    return { ...result, hosts: await listHosts() }
  },
  open_terminal: async args => openTerminalSession(args.alias),
  list_files: async args => listFiles(args.alias, args.path ?? ""),
  read_file: async args => readRemoteFile(args.alias, args.path),
  write_file: async args => writeRemoteFile(args.alias, args.path, args.content, args.baseHash),
  download_file: async args => downloadFile(args.alias, args.path),
  upload_file: async args => uploadFile(args.alias, args.remotePath, args.localPath),
  make_directory: async args => makeDirectory(args.alias, args.path),
  rename_path: async args => renamePath(args.alias, args.from, args.to),
  delete_path: async args => deletePath(args.alias, args.path),
}

let offersApps = false
const entryToolNames = new Set(tools.filter(tool => tool._meta["qoder/ui"]?.entrypoints).map(tool => tool.name))
const appOnlyToolNames = new Set(tools.filter(tool => {
  const visibility = tool._meta?.ui?.visibility
  return Array.isArray(visibility) && visibility.includes("app") && !visibility.includes("model")
}).map(tool => tool.name))

const reply = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

function summaryText(name, payload) {
  if (payload?.error) return payload.error
  switch (name) {
    case "list_hosts": return `找到 ${payload.hosts?.length ?? 0} 个主机。`
    case "save_host": return `已保存主机 ${payload.host?.alias}。`
    case "delete_host": return `已删除主机 ${payload.alias}。`
    case "open_terminal": return `已在 Terminal 中打开 ${payload.alias}。`
    case "list_files": return `${payload.path} 中共 ${payload.entries?.length ?? 0} 项。`
    case "read_file": return `已读取 ${payload.name || payload.path}（${payload.kind}）。`
    case "write_file": return payload.conflict ? payload.message : `已保存 ${payload.path}。`
    case "download_file": return `已下载到 ${payload.localPath}。`
    case "upload_file": return `已上传到 ${payload.path}。`
    case "make_directory": return `已创建目录 ${payload.path}。`
    case "rename_path": return `已重命名为 ${payload.to}。`
    case "delete_path": return `已删除 ${payload.path}。`
    default: return name === "show_ssh_workbench" || name === "ssh_workbench" ? "SSH 工作台已打开。" : "完成。"
  }
}

async function callTool(name, args) {
  if (name === "show_ssh_workbench" || name === "ssh_workbench") {
    const payload = { opened: true }
    return { content: [{ type: "text", text: summaryText(name, payload) }], structuredContent: payload }
  }
  const handler = handlers[name]
  if (!handler) {
    const payload = { error: "未知工具。", code: "UNKNOWN_TOOL" }
    return { isError: true, content: [{ type: "text", text: payload.error }], structuredContent: payload }
  }
  try {
    const payload = await handler(args)
    return { content: [{ type: "text", text: summaryText(name, payload) }], structuredContent: payload }
  } catch (error) {
    const payload = {
      error: error?.message || "操作失败。",
      code: error?.code || "ERROR",
      detail: error?.detail || "",
    }
    return { isError: true, content: [{ type: "text", text: payload.error }], structuredContent: payload }
  }
}

async function handle(request) {
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    reply({ id: null, error: { code: -32600, message: "Invalid request" } })
    return
  }
  if (request.id === undefined) return
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    reply({ id: null, error: { code: -32600, message: "Invalid request identifier" } })
    return
  }
  const { id, method, params = {} } = request
  const fail = (code, message) => reply({ id, error: { code, message } })
  if (!params || typeof params !== "object" || Array.isArray(params)) return fail(-32602, "Parameters must be an object")
  switch (method) {
    case "initialize": {
      const mimeTypes = params.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes
      offersApps = Array.isArray(mimeTypes) && mimeTypes.includes("text/html;profile=mcp-app")
      return reply({
        id,
        result: {
          protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params.protocolVersion)
            ? params.protocolVersion : "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "ssh-workbench", version: "0.1.1" },
        },
      })
    }
    case "ping": return reply({ id, result: {} })
    case "tools/list": {
      const visible = tools.filter(tool => {
        if (!offersApps && entryToolNames.has(tool.name)) return false
        if (!offersApps && appOnlyToolNames.has(tool.name)) return false
        return true
      })
      return reply({ id, result: { tools: visible } })
    }
    case "resources/list":
      return reply({ id, result: { resources: [{ uri: resourceUri, name: "SSH 工作台", mimeType: "text/html;profile=mcp-app" }] } })
    case "resources/read": {
      if (params.uri !== resourceUri) return fail(-32602, "Resource not found")
      return reply({
        id,
        result: {
          contents: [{
            uri: params.uri,
            mimeType: "text/html;profile=mcp-app",
            text: html,
            _meta: { "qoder/ui": { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" } },
          }],
        },
      })
    }
    case "tools/call": {
      const args = params.arguments ?? {}
      if (!args || typeof args !== "object" || Array.isArray(args)) return fail(-32602, "Tool arguments must be an object")
      if (!tools.some(tool => tool.name === params.name)) return reply({ id, result: await callTool("__missing__", args) })
      if (!offersApps && appOnlyToolNames.has(params.name)) {
        return reply({ id, result: { isError: true, content: [{ type: "text", text: "此工具只能在 Qoder 的 SSH 工作台页面中使用。" }], structuredContent: { error: "此工具只能在 Qoder 的 SSH 工作台页面中使用。", code: "APP_ONLY" } } })
      }
      return reply({ id, result: await callTool(params.name, args) })
    }
    default: return fail(-32601, "Method not supported")
  }
}

const maxLineBytes = 8 * 1024 * 1024
let buffer = Buffer.alloc(0)
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk])
  let end
  while ((end = buffer.indexOf(10)) !== -1) {
    const line = buffer.subarray(0, end)
    buffer = buffer.subarray(end + 1)
    if (line.length > maxLineBytes) {
      process.stderr.write("Request exceeds the ssh-workbench budget\n")
      process.exit(1)
    }
    const text = line.toString("utf8").trim()
    if (!text) continue
    let request
    try {
      request = JSON.parse(text)
    } catch {
      reply({ id: null, error: { code: -32700, message: "Invalid JSON" } })
      continue
    }
    handle(request).catch(error => {
      if (request?.id !== undefined) reply({ id: request.id, error: { code: -32603, message: error?.message || "Internal error" } })
    })
  }
  if (buffer.length > maxLineBytes) {
    process.stderr.write("Request exceeds the ssh-workbench budget\n")
    process.exit(1)
  }
})
