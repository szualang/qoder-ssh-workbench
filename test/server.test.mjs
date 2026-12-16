import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

async function startServer(configFile) {
  const child = spawn(process.execPath, [path.join(root, "server.mjs")], {
    cwd: root,
    env: { ...process.env, SSH_WORKBENCH_CONFIG: configFile },
    stdio: ["pipe", "pipe", "pipe"],
  })
  const pending = new Map()
  let id = 0
  const stderr = []
  child.stderr.on("data", chunk => stderr.push(chunk))
  createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line)
    const task = pending.get(message.id)
    if (task) {
      pending.delete(message.id)
      if (message.error) task.reject(new Error(message.error.message))
      else task.resolve(message.result)
    }
  })
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id
    pending.set(requestId, { resolve, reject })
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`)
  })
  const close = async () => {
    child.stdin.end()
    child.kill()
    await new Promise(resolve => child.once("close", resolve))
  }
  return { request, close, stderr }
}

test("MCP server exposes fullscreen workbench, host tools, and stays usable without App host", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ssh-workbench-srv-"))
  const configFile = path.join(dir, "config")
  await writeFile(configFile, "Host existing\n    HostName 10.0.0.5\n    User root\n")
  const server = await startServer(configFile)
  try {
    const init = await server.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
      clientInfo: { name: "test", version: "1.0.0" },
    })
    assert.equal(init.serverInfo.name, "ssh-workbench")
    assert.equal(init.protocolVersion, "2025-11-25")

    const listed = await server.request("tools/list")
    const names = listed.tools.map(tool => tool.name)
    assert.ok(names.includes("ssh_workbench"))
    assert.ok(names.includes("show_ssh_workbench"))
    assert.ok(names.includes("list_hosts"))
    const entry = listed.tools.find(tool => tool.name === "ssh_workbench")
    assert.deepEqual(entry._meta["qoder/ui"].entrypoints, [{ type: "global" }, { type: "thread" }])
    assert.deepEqual(entry._meta.ui.visibility, ["app"])
    assert.equal(entry.title, "SSH 工作台")
    const show = listed.tools.find(tool => tool.name === "show_ssh_workbench")
    assert.equal(show._meta.ui.resourceUri, "ui://ssh-workbench/main.html")
    assert.equal(show._meta["qoder/ui"], undefined)
    assert.ok(!names.includes("read_file") === false)

    const resources = await server.request("resources/list")
    assert.equal(resources.resources[0].uri, "ui://ssh-workbench/main.html")
    const resource = await server.request("resources/read", { uri: "ui://ssh-workbench/main.html" })
    const content = resource.contents[0]
    assert.equal(content.mimeType, "text/html;profile=mcp-app")
    assert.deepEqual(content._meta["qoder/ui"], { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" })
    assert.ok(content.text.includes("SSH 工作台"))
    assert.ok(!content.text.includes("/* APP_SCRIPT */"))
    assert.ok(content.text.includes("function initialize()"))

    const save = await server.request("tools/call", { name: "save_host", arguments: { alias: "added", hostname: "10.0.0.6", user: "deploy", port: 22 } })
    assert.equal(save.isError, undefined)
    assert.equal(save.structuredContent.host.alias, "added")
    assert.equal(save.structuredContent.hosts.length, 2)
    const afterSave = await readFile(configFile, "utf8")
    assert.ok(afterSave.startsWith("Host existing\n    HostName 10.0.0.5\n    User root\n"))
    assert.match(afterSave, /Host added\n {4}HostName 10\.0\.0\.6\n {4}User deploy\n$/)

    const hosts = await server.request("tools/call", { name: "list_hosts", arguments: {} })
    assert.deepEqual(hosts.structuredContent.hosts.map(host => host.alias), ["existing", "added"])

    const removed = await server.request("tools/call", { name: "delete_host", arguments: { alias: "added" } })
    assert.equal(removed.structuredContent.deleted, true)
    assert.equal(removed.structuredContent.hosts.length, 1)

    const invalid = await server.request("tools/call", { name: "no_such_tool", arguments: {} })
    assert.equal(invalid.isError, true)
    assert.equal(invalid.structuredContent.code, "UNKNOWN_TOOL")

    const badAlias = await server.request("tools/call", { name: "save_host", arguments: { alias: "-bad" } })
    assert.equal(badAlias.isError, true)
    assert.match(badAlias.structuredContent.error, /主机别名/)

    await server.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cli", version: "1" } })
    const cliListed = await server.request("tools/list")
    const cliNames = cliListed.tools.map(tool => tool.name)
    assert.ok(cliNames.includes("show_ssh_workbench"))
    assert.ok(!cliNames.includes("ssh_workbench"))
    assert.ok(!cliNames.includes("list_hosts"))
    const blocked = await server.request("tools/call", { name: "list_hosts", arguments: {} })
    assert.equal(blocked.isError, true)
    assert.equal(blocked.structuredContent.code, "APP_ONLY")
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
