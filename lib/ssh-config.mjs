import { readFile, writeFile, rename, chmod, mkdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

const FIELD_KEYS = ["HostName", "User", "Port", "IdentityFile", "ProxyJump"]
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function configPath() {
  return process.env.SSH_WORKBENCH_CONFIG || path.join(homedir(), ".ssh", "config")
}

export function validateAlias(alias) {
  const value = String(alias ?? "").trim()
  if (!ALIAS_PATTERN.test(value)) throw new Error("主机别名只能包含字母、数字、点、下划线和连字符，且不能以连字符开头。")
  return value
}

function cleanValue(value, label) {
  const text = String(value ?? "").trim()
  if (/[\r\n\0]/.test(text)) throw new Error(`${label} 不能包含换行或控制字符。`)
  return text
}

function unquote(value) {
  const text = value.trim()
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\(["\\])/g, "$1")
  }
  return text
}

function formatValue(value) {
  const text = String(value)
  if (!/\s/.test(text)) return text
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

function parseDirective(line) {
  if (!line || /^\s*#/.test(line)) return null
  const match = line.match(/^(\s*)([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+?)\s*$/)
  if (!match) return null
  return { indent: match[1], key: match[2].toLowerCase(), canonical: match[2], value: match[3] }
}

function headerPattern(line) {
  if (!line || /^\s*#/.test(line)) return null
  const host = line.match(/^(\s*)host(?:\s*=\s*|\s+)(.+?)\s*$/i)
  if (host) return { kind: "host", indent: host[1], raw: host[2] }
  const match = line.match(/^(\s*)match(?:\s*=\s*|\s+)(.+?)\s*$/i)
  if (match) return { kind: "match", indent: match[1], raw: match[2] }
  return null
}

export function parseConfig(text) {
  const lines = String(text ?? "").split(/\r?\n/)
  const blocks = []
  let current = { kind: "global", startLine: 0, lines: [] }
  for (const line of lines) {
    const header = headerPattern(line)
    if (header) {
      blocks.push(current)
      current = { kind: header.kind, startLine: 0, lines: [line] }
    } else {
      current.lines.push(line)
    }
  }
  blocks.push(current)

  let cursor = 0
  return blocks.map(block => {
    const startLine = cursor
    cursor += block.lines.length
    if (block.kind !== "host") return { kind: block.kind, startLine, lines: block.lines, editable: false }
    const patterns = block.lines[0].trim().replace(/^host(?:\s*=\s*|\s+)/i, "").trim().split(/\s+/).filter(Boolean)
    const fields = { HostName: "", User: "", Port: "", IdentityFile: "", ProxyJump: "" }
    for (const line of block.lines.slice(1)) {
      const directive = parseDirective(line)
      if (!directive) continue
      const canonical = FIELD_KEYS.find(key => key.toLowerCase() === directive.key)
      if (canonical && !fields[canonical]) fields[canonical] = unquote(directive.value)
    }
    let coreLength = block.lines.length
    while (coreLength > 1) {
      const tail = block.lines[coreLength - 1].trim()
      if (tail === "" || tail.startsWith("#")) coreLength -= 1
      else break
    }
    const alias = patterns.length === 1 ? patterns[0] : patterns.join(" ")
    const editable = patterns.length === 1 && !/[*?!]/.test(patterns[0]) && ALIAS_PATTERN.test(patterns[0])
    const portNumber = Number(fields.Port)
    return {
      kind: "host",
      startLine,
      lines: block.lines,
      coreLength,
      patterns,
      alias,
      editable,
      hostname: fields.HostName,
      user: fields.User,
      port: Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535 ? portNumber : 22,
      identityFile: fields.IdentityFile,
      proxyJump: fields.ProxyJump,
    }
  })
}

function serializeHosts(blocks) {
  const lines = blocks.flatMap(block => block.lines)
  return lines.join("\n")
}

export async function readConfigText() {
  try {
    return await readFile(configPath(), "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return ""
    throw error
  }
}

export async function listHosts() {
  const blocks = parseConfig(await readConfigText())
  return blocks
    .filter(block => block.kind === "host" && block.editable)
    .map(block => ({
      alias: block.alias,
      hostname: block.hostname,
      user: block.user,
      port: block.port,
      identityFile: block.identityFile,
      proxyJump: block.proxyJump,
    }))
}

export async function getHost(alias) {
  const hosts = await listHosts()
  return hosts.find(host => host.alias === alias) || null
}

async function writeConfigText(text) {
  const target = configPath()
  const dir = path.dirname(target)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  let mode = 0o600
  try {
    mode = (await stat(target)).mode & 0o777
  } catch {}
  const temp = path.join(dir, `.config.qoder-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
  await writeFile(temp, text, { mode })
  await chmod(temp, mode)
  await rename(temp, target)
}

function ensureTrailingNewline(text) {
  if (!text) return ""
  return text.endsWith("\n") ? text : `${text}\n`
}

function normalizeHostInput(input) {
  const alias = validateAlias(input.alias)
  const hostname = cleanValue(input.hostname, "主机地址")
  if (/\s/.test(hostname)) throw new Error("主机地址不能包含空白字符。")
  const user = cleanValue(input.user, "用户名")
  if (/\s/.test(user)) throw new Error("用户名不能包含空白字符。")
  const identityFile = cleanValue(input.identityFile, "私钥路径")
  const proxyJump = cleanValue(input.proxyJump, "跳板机")
  if (/\s/.test(proxyJump)) throw new Error("跳板机不能包含空白字符。")
  const rawPort = String(input.port ?? "").trim()
  const port = rawPort === "" || rawPort === "22" ? "" : rawPort
  if (port !== "" && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error("端口必须是 1–65535 之间的整数。")
  }
  return { alias, hostname, user, port, identityFile, proxyJump }
}

function optionLine(indent, key, value) {
  return `${indent}${key} ${formatValue(value)}`
}

function replaceFields(block, oldValues, next) {
  const lines = [...block.lines]
  const inserts = []
  const pairs = [
    ["HostName", next.hostname, oldValues.hostname],
    ["User", next.user, oldValues.user],
    ["Port", next.port, oldValues.port === 22 ? "" : String(oldValues.port)],
    ["IdentityFile", next.identityFile, oldValues.identityFile],
    ["ProxyJump", next.proxyJump, oldValues.proxyJump],
  ]
  for (const [key, newValue, oldValue] of pairs) {
    if (newValue === oldValue) continue
    const matches = []
    for (let i = 1; i < lines.length; i += 1) {
      const directive = parseDirective(lines[i])
      if (directive && directive.key === key.toLowerCase()) matches.push(i)
    }
    if (newValue === "") {
      for (const index of matches.reverse()) lines.splice(index, 1)
      continue
    }
    if (matches.length === 0) {
      inserts.push(optionLine("    ", key, newValue))
      continue
    }
    const first = matches[0]
    const indent = parseDirective(lines[first]).indent || "    "
    lines[first] = optionLine(indent, key, newValue)
    for (const index of matches.slice(1).reverse()) lines.splice(index, 1)
  }
  if (inserts.length) lines.splice(1, 0, ...inserts)
  return { ...block, lines }
}

export async function saveHost(input) {
  const next = normalizeHostInput(input)
  const originalAlias = input.originalAlias ? validateAlias(input.originalAlias) : ""
  const text = await readConfigText()
  const blocks = parseConfig(text)

  if (!originalAlias) {
    const conflict = blocks.some(block => block.kind === "host" && block.patterns.includes(next.alias))
    if (conflict) throw new Error(`主机“${next.alias}”已存在。`)
    const newLines = [`Host ${next.alias}`]
    if (next.hostname) newLines.push(optionLine("    ", "HostName", next.hostname))
    if (next.user) newLines.push(optionLine("    ", "User", next.user))
    if (next.port) newLines.push(optionLine("    ", "Port", next.port))
    if (next.identityFile) newLines.push(optionLine("    ", "IdentityFile", next.identityFile))
    if (next.proxyJump) newLines.push(optionLine("    ", "ProxyJump", next.proxyJump))
    const prefix = ensureTrailingNewline(text)
    const nextText = `${prefix}${prefix ? "\n" : ""}${newLines.join("\n")}\n`
    await writeConfigText(nextText)
    return getHost(next.alias)
  }

  const index = blocks.findIndex(block => block.kind === "host" && block.editable && block.alias === originalAlias)
  if (index === -1) throw new Error(`未找到可编辑的主机“${originalAlias}”。`)
  if (next.alias !== originalAlias) {
    const conflict = blocks.some(block => block.kind === "host" && block.patterns.includes(next.alias))
    if (conflict) throw new Error(`主机“${next.alias}”已存在。`)
  }
  const block = blocks[index]
  const nextBlock = replaceFields(block, {
    hostname: block.hostname,
    user: block.user,
    port: block.port,
    identityFile: block.identityFile,
    proxyJump: block.proxyJump,
  }, next)
  if (next.alias !== originalAlias) {
    const indent = nextBlock.lines[0].match(/^\s*/)[0]
    nextBlock.lines[0] = `${indent}Host ${next.alias}`
  }
  blocks[index] = nextBlock
  await writeConfigText(serializeHosts(blocks))
  return getHost(next.alias)
}

export async function deleteHost(alias) {
  const target = validateAlias(alias)
  const text = await readConfigText()
  const blocks = parseConfig(text)
  const index = blocks.findIndex(block => block.kind === "host" && block.editable && block.alias === target)
  if (index === -1) throw new Error(`未找到可删除的主机“${target}”。`)
  const block = blocks[index]
  block.lines = block.lines.slice(block.coreLength)
  if (block.lines.length === 0) blocks.splice(index, 1)
  await writeConfigText(serializeHosts(blocks))
  return { alias: target, deleted: true }
}
