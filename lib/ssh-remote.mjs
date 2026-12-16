import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile as readLocalFile, rm, stat, writeFile as writeLocalFile } from "node:fs/promises"
import { accessSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { getHost } from "./ssh-config.mjs"

const TEXT_PREVIEW_LIMIT = 512 * 1024
const EDIT_LIMIT = 1024 * 1024
const IMAGE_PREVIEW_LIMIT = 2 * 1024 * 1024
const UPLOAD_LIMIT = 100 * 1024 * 1024
const IMAGE_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
}
const SFTP_TIMEOUT = 30000
const TRANSFER_TIMEOUT = 180000
const homeCache = new Map()

export class RemoteError extends Error {
  constructor(code, message, detail = "") {
    super(message)
    this.name = "RemoteError"
    this.code = code
    this.detail = detail
  }
}

function controlDir() {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user"
  return `/tmp/qoder-ssh-workbench-${uid}`
}

async function ensureControlDir() {
  const dir = controlDir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

function controlPath() {
  return `${controlDir()}/%C`
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function sftpQuote(value) {
  const text = String(value)
  if (/[\r\n\0]/.test(text)) throw new RemoteError("INVALID_PATH", "远程路径不能包含换行或控制字符。")
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

function cleanPath(value, label = "路径") {
  const text = String(value ?? "").trim()
  if (!text) throw new RemoteError("INVALID_PATH", `${label}不能为空。`)
  if (/[\r\n\0]/.test(text)) throw new RemoteError("INVALID_PATH", `${label}不能包含换行或控制字符。`)
  return text
}

function absoluteRemotePath(value, label = "路径") {
  const text = cleanPath(value, label)
  const normalized = path.posix.normalize(text)
  if (!normalized.startsWith("/")) throw new RemoteError("INVALID_PATH", `${label}必须是绝对路径。`)
  return normalized
}

function stickyPath(value, label) {
  const normalized = absoluteRemotePath(value, label)
  if (normalized === "/") throw new RemoteError("INVALID_PATH", "不能对根目录执行此操作。")
  return normalized
}

function friendlyError(stderr, alias, fallback) {
  const detail = String(stderr || "").split(/\r?\n/).filter(line => line.trim() && !/^Warning: Permanently added/.test(line.trim())).join("\n").trim()
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(detail)) {
    return new RemoteError("HOST_KEY", `“${alias}”的主机密钥校验失败。请确认服务器身份后更新 known_hosts。`, detail)
  }
  if (/Permission denied|Batch mode|no such identity|Load key|incorrect passphrase|Too many authentication failures|publickey/i.test(detail)) {
    return new RemoteError(
      "AUTH",
      `无法免密登录“${alias}”。如果该主机使用密码登录，请先点击“打开终端”完成登录，再回到面板点击“重试”。`,
      detail,
    )
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(detail)) {
    return new RemoteError("CONNECT", `无法解析主机地址“${alias}”。请检查 ~/.ssh/config 中的 HostName。`, detail)
  }
  if (/Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection closed|Connection reset|kex_exchange/i.test(detail)) {
    return new RemoteError("CONNECT", `无法连接到“${alias}”。请检查网络、端口或服务器状态。`, detail)
  }
  return new RemoteError("SFTP", fallback || `远程操作失败：${alias}`, detail)
}

function runSftp(alias, commands, timeoutMs = SFTP_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const args = [
      "-q",
      "-b", "-",
      "-o", "BatchMode=yes",
      "-o", "ControlMaster=no",
      "-o", `ControlPath=${controlPath()}`,
      "-o", "ConnectTimeout=10",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", "ServerAliveInterval=15",
      alias,
    ]
    const child = spawn("/usr/bin/sftp", args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } })
    const stdout = []
    const stderr = []
    let bytes = 0
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(friendlyError("Operation timed out", alias, `远程操作超时：${alias}`))
    }, timeoutMs)
    child.stdout.on("data", chunk => {
      bytes += chunk.length
      if (bytes > 32 * 1024 * 1024) {
        child.kill("SIGKILL")
        finish(new RemoteError("TOO_LARGE", "远程返回内容超过限制。"))
        return
      }
      stdout.push(chunk)
    })
    child.stderr.on("data", chunk => stderr.push(chunk))
    child.on("error", error => finish(new RemoteError("SFTP", "无法启动系统 sftp 命令。", error.message)))
    child.on("close", code => {
      const out = Buffer.concat(stdout).toString("utf8")
      const err = Buffer.concat(stderr).toString("utf8")
      if (code === 0) finish(null, out)
      else finish(friendlyError(err || out, alias))
    })
    child.stdin.on("error", () => {})
    child.stdin.end(`${commands.join("\n")}\n`)
  })
}

function stripPromptLines(output) {
  return String(output || "")
    .split(/\r?\n/)
    .map(line => line.replace(/^sftp>\s?/, ""))
    .filter(line => line.trim() !== "")
}

async function remoteHome(alias, useCache = true) {
  const cached = homeCache.get(alias)
  if (useCache && cached && Date.now() - cached.time < 60000) return cached.path
  const out = await runSftp(alias, ["pwd"])
  const lines = stripPromptLines(out)
  let home = ""
  for (const line of lines) {
    const match = line.match(/^Remote working directory:\s*(.+)$/)
    if (match) home = match[1].trim()
  }
  if (!home) home = lines.find(line => line.startsWith("/")) || ""
  if (!home.startsWith("/")) throw new RemoteError("SFTP", "无法解析远程主目录。")
  homeCache.set(alias, { path: home, time: Date.now() })
  return home
}

async function resolveRemotePath(alias, input) {
  const text = String(input ?? "").trim()
  if (text === "" || text === "~") return { path: await remoteHome(alias), home: await remoteHome(alias) }
  const home = await remoteHome(alias)
  if (text === "~/") return { path: home, home }
  if (text.startsWith("~/")) return { path: path.posix.normalize(`${home}/${text.slice(2)}`), home }
  return { path: absoluteRemotePath(text), home }
}

async function requireHost(alias) {
  const host = await getHost(String(alias ?? "").trim())
  if (!host) throw new RemoteError("HOST_NOT_FOUND", `未在 ~/.ssh/config 中找到主机“${alias}”。`)
  return host
}

const LS_LINE = /^([\-dlbcps])([rwxstST-]{9})[@+.]?\s+\d+\s+\S+\s+\S+\s+([\d,]+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/

function decodeSftpText(text) {
  if (!/\\[0-7]{3}/.test(text)) return text
  const bytes = []
  for (let index = 0; index < text.length;) {
    const octal = text.slice(index, index + 4).match(/^\\([0-7]{3})$/)
    if (octal) {
      bytes.push(Number.parseInt(octal[1], 8))
      index += 4
      continue
    }
    const code = text.codePointAt(index)
    const char = String.fromCodePoint(code)
    bytes.push(...Buffer.from(char, "utf8"))
    index += char.length
  }
  return Buffer.from(bytes).toString("utf8")
}

export function parseLsLine(line) {
  const text = String(line || "").replace(/^sftp>\s?/, "").trimEnd()
  const match = text.match(LS_LINE)
  if (!match) return null
  const type = match[1] === "d" ? "dir" : match[1] === "l" ? "symlink" : "file"
  let name = decodeSftpText(match[7])
  let linkTarget = null
  if (type === "symlink") {
    const arrow = name.indexOf(" -> ")
    if (arrow !== -1) {
      linkTarget = name.slice(arrow + 4)
      name = name.slice(0, arrow)
    }
  }
  return {
    name,
    type,
    permissions: `${match[1]}${match[2]}`,
    size: Number(match[3].replace(/,/g, "")) || 0,
    modified: `${match[4]} ${match[5]} ${match[6]}`,
    linkTarget,
  }
}

function parseListing(output) {
  const entries = []
  for (const line of stripPromptLines(output)) {
    if (/^sftp>/.test(line)) continue
    if (/^(Connected to|Changing to|Remote working directory)/.test(line)) continue
    const entry = parseLsLine(line)
    if (!entry) continue
    if (entry.name === "." || entry.name === ".." || entry.name === "") continue
    entries.push(entry)
  }
  entries.sort((a, b) => {
    if (a.type === "dir" && b.type !== "dir") return -1
    if (a.type !== "dir" && b.type === "dir") return 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
  })
  return entries
}

export async function listFiles(alias, remotePath) {
  await requireHost(alias)
  const { path: target, home } = await resolveRemotePath(alias, remotePath)
  const out = await runSftp(alias, [`ls -la ${sftpQuote(target)}`])
  const entries = parseListing(out)
  const parent = target === "/" ? "/" : path.posix.dirname(target)
  return { path: target, parent, home, entries }
}

async function lsEntry(alias, target) {
  if (target === "/") return { name: "/", type: "dir", permissions: "drwxr-xr-x", size: 0, modified: "", linkTarget: null }
  const parent = path.posix.dirname(target)
  const name = path.posix.basename(target)
  let out
  try {
    out = await runSftp(alias, [`ls -la ${sftpQuote(parent)}`])
  } catch (error) {
    if (error instanceof RemoteError && /No such file|not found|Failure|No such/i.test(error.detail || "")) {
      throw new RemoteError("NOT_FOUND", `远程路径不存在：${target}`, error.detail)
    }
    throw error
  }
  const entries = parseListing(out)
  const entry = entries.find(item => item.name === name)
  if (!entry) throw new RemoteError("NOT_FOUND", `远程路径不存在：${target}`)
  return entry
}

async function statRemote(alias, remotePath) {
  const target = absoluteRemotePath(remotePath)
  let entry = await lsEntry(alias, target)
  if (entry.type === "symlink") {
    const out = await runSftp(alias, [`realpath ${sftpQuote(target)}`])
    const resolved = stripPromptLines(out).map(line => line.trim()).find(line => line.startsWith("/"))
    if (resolved) {
      const followed = await lsEntry(alias, resolved)
      return { ...followed, path: resolved, requestedPath: target }
    }
  }
  return { ...entry, path: target, requestedPath: target }
}

async function withTempDir(task) {
  const dir = await mkdtemp(path.join(tmpdir(), "qoder-ssh-"))
  try {
    return await task(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function sftpGetToLocal(alias, remotePath, localPath) {
  await runSftp(alias, [`get ${sftpQuote(remotePath)} ${sftpQuote(localPath)}`], TRANSFER_TIMEOUT)
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex")
}

export async function readFile(alias, remotePath) {
  await requireHost(alias)
  const info = await statRemote(alias, remotePath)
  if (info.type === "dir") throw new RemoteError("IS_DIR", "这是一个目录，无法作为文件读取。")
  const ext = path.posix.extname(info.path).toLowerCase()
  const imageMime = IMAGE_MIMES[ext]
  const base = {
    path: info.path,
    name: info.name,
    size: info.size,
    modified: info.modified,
    mimeType: imageMime || "text/plain",
  }
  if (imageMime) {
    if (info.size > IMAGE_PREVIEW_LIMIT) {
      return { ...base, kind: "too-large", message: "图片超过 2 MiB 预览限制，可下载到本地查看。", editable: false }
    }
    const buffer = await withTempDir(async dir => {
      const local = path.join(dir, "file.bin")
      await sftpGetToLocal(alias, info.path, local)
      return readLocalFile(local)
    })
    return { ...base, kind: "image", size: buffer.length, dataUrl: `data:${imageMime};base64,${buffer.toString("base64")}`, editable: false }
  }
  if (info.size > TEXT_PREVIEW_LIMIT) {
    return { ...base, kind: "too-large", message: "文件超过 512 KiB 预览限制，可下载到本地查看。", editable: false }
  }
  const buffer = await withTempDir(async dir => {
    const local = path.join(dir, "file.bin")
    await sftpGetToLocal(alias, info.path, local)
    return readLocalFile(local)
  })
  const hash = sha256(buffer)
  if (buffer.includes(0)) {
    return { ...base, kind: "binary", size: buffer.length, sha256: hash, editable: false, message: "二进制文件暂不支持在线预览。" }
  }
  const content = buffer.toString("utf8")
  if (content.includes("\uFFFD")) {
    return { ...base, kind: "binary", size: buffer.length, sha256: hash, editable: false, message: "文件不是有效的 UTF-8 文本，暂不支持在线预览。" }
  }
  return { ...base, kind: "text", size: buffer.length, sha256: hash, content, editable: buffer.length <= EDIT_LIMIT }
}

export async function writeFile(alias, remotePath, content, baseHash) {
  await requireHost(alias)
  const target = absoluteRemotePath(remotePath)
  if (typeof content !== "string") throw new RemoteError("INVALID", "文件内容必须是文本。")
  if (typeof baseHash !== "string" || !/^[a-f0-9]{64}$/.test(baseHash)) {
    throw new RemoteError("INVALID", "缺少文件版本校验值，请重新打开文件后再编辑。")
  }
  const next = Buffer.from(content, "utf8")
  if (next.length > EDIT_LIMIT) throw new RemoteError("TOO_LARGE", "编辑内容不能超过 1 MiB。")
  return withTempDir(async dir => {
    const currentLocal = path.join(dir, "current.bin")
    await sftpGetToLocal(alias, target, currentLocal)
    const current = await readLocalFile(currentLocal)
    const currentHash = sha256(current)
    if (currentHash !== baseHash) {
      return { conflict: true, message: "远程文件已被修改。请重新打开文件后再编辑，当前草稿不会丢失。", currentHash }
    }
    const nextLocal = path.join(dir, "next.txt")
    await writeLocalFile(nextLocal, next)
    await runSftp(alias, [`put ${sftpQuote(nextLocal)} ${sftpQuote(target)}`], TRANSFER_TIMEOUT)
    return { saved: true, path: target, sha256: sha256(next), size: next.length }
  })
}

function uniqueLocalPath(dir, name) {
  const safeName = path.basename(name).replace(/[\0/]/g, "_") || "download"
  let candidate = path.join(dir, safeName)
  const ext = path.extname(safeName)
  const stem = safeName.slice(0, safeName.length - ext.length)
  for (let index = 1; ; index += 1) {
    try {
      accessSync(candidate)
      candidate = path.join(dir, `${stem} (${index})${ext}`)
    } catch {
      return candidate
    }
  }
}

export async function downloadFile(alias, remotePath) {
  await requireHost(alias)
  const info = await statRemote(alias, remotePath)
  if (info.type === "dir") throw new RemoteError("IS_DIR", "不能直接下载目录。")
  const dir = path.join(homedir(), "Downloads")
  await mkdir(dir, { recursive: true })
  const localPath = uniqueLocalPath(dir, info.name)
  await sftpGetToLocal(alias, info.path, localPath)
  const localInfo = await stat(localPath)
  return { localPath, name: info.name, size: localInfo.size }
}

export async function uploadFile(alias, remotePath, localPath) {
  await requireHost(alias)
  const target = absoluteRemotePath(remotePath)
  const sourceText = cleanPath(localPath, "本地文件路径")
  const expanded = sourceText.startsWith("~/") ? path.join(homedir(), sourceText.slice(2)) : sourceText
  const source = path.resolve(expanded)
  let localInfo
  try {
    localInfo = await stat(source)
  } catch {
    throw new RemoteError("LOCAL_NOT_FOUND", `本地文件不存在：${source}`)
  }
  if (!localInfo.isFile()) throw new RemoteError("LOCAL_NOT_FILE", "只能上传本地普通文件。")
  if (localInfo.size > UPLOAD_LIMIT) throw new RemoteError("TOO_LARGE", "上传文件不能超过 100 MiB。")
  await runSftp(alias, [`put ${sftpQuote(source)} ${sftpQuote(target)}`], TRANSFER_TIMEOUT)
  return { path: target, size: localInfo.size, name: path.basename(source) }
}

export async function makeDirectory(alias, remotePath) {
  await requireHost(alias)
  const target = stickyPath(remotePath)
  await runSftp(alias, [`mkdir ${sftpQuote(target)}`])
  return { path: target }
}

export async function renamePath(alias, fromPath, toPath) {
  await requireHost(alias)
  const from = stickyPath(fromPath, "原路径")
  const to = stickyPath(toPath, "目标路径")
  if (from === to) return { from, to }
  const parent = path.posix.dirname(to)
  const entries = parseListing(await runSftp(alias, [`ls -la ${sftpQuote(parent)}`]))
  if (entries.some(entry => entry.name === path.posix.basename(to))) {
    throw new RemoteError("EXISTS", `目标已存在：${to}`)
  }
  await runSftp(alias, [`rename ${sftpQuote(from)} ${sftpQuote(to)}`])
  return { from, to }
}

async function collectDeleteCommands(alias, target, commands, seen) {
  if (seen.has(target)) return
  seen.add(target)
  const info = await lsEntry(alias, target)
  if (info.type === "dir") {
    const children = parseListing(await runSftp(alias, [`ls -la ${sftpQuote(target)}`]))
    for (const child of children) {
      await collectDeleteCommands(alias, path.posix.join(target, child.name), commands, seen)
    }
    commands.push(`rmdir ${sftpQuote(target)}`)
  } else {
    commands.push(`rm ${sftpQuote(target)}`)
  }
}

export async function deletePath(alias, remotePath) {
  await requireHost(alias)
  const target = stickyPath(remotePath)
  const home = await remoteHome(alias)
  if (target === home) throw new RemoteError("INVALID_PATH", "不能删除远程主目录。")
  const commands = []
  await collectDeleteCommands(alias, target, commands, new Set())
  await runSftp(alias, commands, TRANSFER_TIMEOUT)
  return { path: target, removed: commands.length }
}

export async function openTerminal(alias) {
  const host = await requireHost(alias)
  await ensureControlDir()
  const sshCommand = [
    "ssh",
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${shellQuote(controlPath())}`,
    "-o", "ControlPersist=600",
    shellQuote(host.alias),
  ].join(" ")
  const script = [
    "on run argv",
    "set commandLine to item 1 of argv",
    "tell application \"Terminal\"",
    "activate",
    "if (count of windows) = 0 then",
    "do script commandLine",
    "else",
    "do script commandLine in front window",
    "end if",
    "end tell",
    "end run",
  ]
  const args = script.flatMap(line => ["-e", line])
  args.push(sshCommand)
  await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/osascript", args, { stdio: ["ignore", "pipe", "pipe"] })
    const stderr = []
    child.stderr.on("data", chunk => stderr.push(chunk))
    child.on("error", error => reject(new RemoteError("TERMINAL", "无法调用 osascript 打开 Terminal。", error.message)))
    child.on("close", code => {
      if (code === 0) resolve()
      else {
        const detail = Buffer.concat(stderr).toString("utf8").trim()
        reject(new RemoteError(
          "TERMINAL",
          "无法在 Terminal 中打开会话。请在系统设置中允许 Qoder 控制“终端”，然后重试。",
          detail,
        ))
      }
    })
  })
  return { alias: host.alias, opened: true, command: sshCommand }
}

export const __test = { parseLsLine, sftpQuote, shellQuote, uniqueLocalPath, resolveRemotePath }
