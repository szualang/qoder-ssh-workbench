import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseConfig, listHosts, saveHost, deleteHost, configPath } from "../lib/ssh-config.mjs"

async function withConfig(initial, run) {
  const dir = await mkdtemp(path.join(tmpdir(), "ssh-workbench-cfg-"))
  const file = path.join(dir, "config")
  if (initial !== null) await writeFile(file, initial, { mode: 0o600 })
  const previous = process.env.SSH_WORKBENCH_CONFIG
  process.env.SSH_WORKBENCH_CONFIG = file
  try {
    await run(file)
  } finally {
    if (previous === undefined) delete process.env.SSH_WORKBENCH_CONFIG
    else process.env.SSH_WORKBENCH_CONFIG = previous
    await rm(dir, { recursive: true, force: true })
  }
}

const SAMPLE = `# global comment
Include /opt/ssh/extra.conf

Host prod-web
    HostName 10.0.0.10
    User deploy
    Port 2222
    IdentityFile ~/.ssh/id_ed25519
    ForwardAgent yes # keep me

# staging comment
Host staging
    HostName staging.example.com
    User ubuntu

Host *
    ServerAliveInterval 30

Host db1 db2
    HostName 10.0.0.20

Match exec "true"
    User nobody`

test("parseConfig lists concrete editable hosts and fields", () => {
  const blocks = parseConfig(SAMPLE)
  const hosts = blocks.filter(block => block.kind === "host" && block.editable)
  assert.deepEqual(hosts.map(host => host.alias), ["prod-web", "staging"])
  assert.equal(hosts[0].hostname, "10.0.0.10")
  assert.equal(hosts[0].user, "deploy")
  assert.equal(hosts[0].port, 2222)
  assert.equal(hosts[0].identityFile, "~/.ssh/id_ed25519")
  assert.equal(hosts[1].port, 22)
  assert.equal(blocks.find(block => block.alias === "db1 db2").editable, false)
})

test("saveHost appends a new host without disturbing existing content", async () => {
  await withConfig(SAMPLE, async file => {
    const host = await saveHost({ alias: "new-box", hostname: "192.168.1.9", user: "root", port: 2200, identityFile: "~/.ssh/my key", proxyJump: "staging" })
    assert.equal(host.alias, "new-box")
    assert.equal(host.port, 2200)
    const text = await readFile(file, "utf8")
    assert.ok(text.startsWith(SAMPLE))
    assert.match(text, /Host new-box\n {4}HostName 192\.168\.1\.9\n {4}User root\n {4}Port 2200\n {4}IdentityFile "~\/\.ssh\/my key"\n {4}ProxyJump staging\n$/)
    const hosts = await listHosts()
    assert.deepEqual(hosts.map(item => item.alias), ["prod-web", "staging", "new-box"])
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  })
})

test("saveHost defaults port 22 to omitted and rejects duplicate aliases", async () => {
  await withConfig(SAMPLE, async file => {
    await saveHost({ alias: "simple", hostname: "simple.lan", port: 22 })
    const text = await readFile(file, "utf8")
    assert.match(text, /Host simple\n {4}HostName simple\.lan\n$/)
    await assert.rejects(() => saveHost({ alias: "prod-web", hostname: "x" }), /已存在/)
    await assert.rejects(() => saveHost({ alias: "db1", hostname: "x" }), /已存在/)
    assert.equal(await readFile(file, "utf8"), text)
  })
})

test("saveHost edits only changed fields and keeps unknown options", async () => {
  await withConfig(SAMPLE, async file => {
    const host = await saveHost({ originalAlias: "prod-web", alias: "prod-web", hostname: "10.0.0.11", user: "deploy", port: 2222, identityFile: "~/.ssh/id_ed25519", proxyJump: "" })
    assert.equal(host.hostname, "10.0.0.11")
    const text = await readFile(file, "utf8")
    assert.match(text, /Host prod-web\n {4}HostName 10\.0\.0\.11\n {4}User deploy\n {4}Port 2222\n {4}IdentityFile ~\/\.ssh\/id_ed25519\n {4}ForwardAgent yes # keep me\n/)
    assert.match(text, /Host \*\n {4}ServerAliveInterval 30/)
    assert.match(text, /# staging comment\nHost staging/)
  })
})

test("saveHost inserts new options, clears removed ones, and supports alias rename", async () => {
  await withConfig(SAMPLE, async file => {
    const renamed = await saveHost({ originalAlias: "staging", alias: "stage-2", hostname: "staging.example.com", user: "", port: 22, identityFile: "~/.ssh/stage", proxyJump: "bastion" })
    assert.equal(renamed.alias, "stage-2")
    assert.equal(renamed.user, "")
    assert.equal(renamed.proxyJump, "bastion")
    const text = await readFile(file, "utf8")
    assert.doesNotMatch(text, /Host staging\n/)
    assert.match(text, /Host stage-2\n {4}IdentityFile ~\/\.ssh\/stage\n {4}ProxyJump bastion\n {4}HostName staging\.example\.com\n/)
    assert.match(text, /Host \*\n {4}ServerAliveInterval 30/)
    assert.deepEqual(parseConfig(text).filter(block => block.kind === "host" && block.editable).map(host => host.alias), ["prod-web", "stage-2"])
  })
})

test("deleteHost removes only the selected block and keeps trailing comments", async () => {
  await withConfig(SAMPLE, async file => {
    await deleteHost("prod-web")
    const text = await readFile(file, "utf8")
    assert.doesNotMatch(text, /Host prod-web/)
    assert.doesNotMatch(text, /ForwardAgent/)
    assert.match(text, /# staging comment\nHost staging/)
    await deleteHost("staging")
    const after = await readFile(file, "utf8")
    assert.doesNotMatch(after, /Host staging/)
    assert.match(after, /Host \*/)
    assert.match(after, /Match exec/)
    await assert.rejects(() => deleteHost("prod-web"), /未找到/)
    await assert.rejects(() => deleteHost("db1 db2"), /只能包含/)
  })
})

test("config validation rejects invalid aliases and ports", async () => {
  await withConfig("", async () => {
    await assert.rejects(() => saveHost({ alias: "-bad" }), /主机别名/)
    await assert.rejects(() => saveHost({ alias: "bad name" }), /主机别名/)
    await assert.rejects(() => saveHost({ alias: "ok", hostname: "a b" }), /空白/)
    await assert.rejects(() => saveHost({ alias: "ok", port: 70000 }), /端口/)
    await assert.rejects(() => saveHost({ alias: "ok", port: "abc" }), /端口/)
  })
})

test("missing config file is treated as empty and created with 0600", async () => {
  await withConfig(null, async file => {
    assert.deepEqual(await listHosts(), [])
    await saveHost({ alias: "first", hostname: "1.2.3.4", user: "me" })
    const text = await readFile(file, "utf8")
    assert.equal(text, "Host first\n    HostName 1.2.3.4\n    User me\n")
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal(configPath(), file)
  })
})
