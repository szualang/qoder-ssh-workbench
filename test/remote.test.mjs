import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { __test } from "../lib/ssh-remote.mjs"

const { parseLsLine, sftpQuote, shellQuote, uniqueLocalPath } = __test

test("parseLsLine parses files, directories, and symlinks", () => {
  assert.deepEqual(parseLsLine("drwxr-xr-x    5 deploy staff      4096 Dec 15 12:00 my dir"), {
    name: "my dir", type: "dir", permissions: "drwxr-xr-x", size: 4096, modified: "Dec 15 12:00", linkTarget: null,
  })
  assert.deepEqual(parseLsLine("-rw-r--r--@   1 root   admin      1234 Dec 15  2025 file name.txt"), {
    name: "file name.txt", type: "file", permissions: "-rw-r--r--", size: 1234, modified: "Dec 15 2025", linkTarget: null,
  })
  assert.deepEqual(parseLsLine("lrwxrwxrwx    1 me     staff        15 Dec 15 12:00 latest -> releases/1.0"), {
    name: "latest", type: "symlink", permissions: "lrwxrwxrwx", size: 15, modified: "Dec 15 12:00", linkTarget: "releases/1.0",
  })
  assert.equal(parseLsLine("sftp> ls -la /tmp"), null)
  assert.equal(parseLsLine("Connected to host."), null)
})

test("parseLsLine decodes sftp octal escapes for non-ASCII names", () => {
  const file = parseLsLine("-rw-rw-r--    1 devtech devtech 1 Dec 16 08:55 \\346\\265\\213\\350\\257\\225 \\346\\226\\207\\344\\273\\266.txt")
  assert.equal(file.name, "测试 文件.txt")
  assert.equal(file.type, "file")
  const dir = parseLsLine("drwxrwxr-x    2 devtech devtech 4096 Dec 16 08:55 \\344\\270\\255\\346\\226\\207")
  assert.equal(dir.name, "中文")
  assert.equal(dir.type, "dir")
  const link = parseLsLine("lrwxrwxrwx    1 me staff 11 Dec 16 08:56 \\351\\223\\276\\346\\216\\245 -> \\347\\233\\256\\346\\240\\207")
  assert.equal(link.name, "链接")
  assert.equal(link.linkTarget, "目标")
  assert.equal(link.type, "symlink")
})

test("sftp and shell quoting protect special characters", () => {
  assert.equal(sftpQuote('/tmp/a "b" \\ c'), '"/tmp/a \\"b\\" \\\\ c"')
  assert.equal(sftpQuote("/tmp/normal file"), '"/tmp/normal file"')
  assert.throws(() => sftpQuote("/tmp/a\nb"), /换行/)
  assert.equal(shellQuote("it's"), "'it'\\''s'")
})

test("uniqueLocalPath avoids overwriting existing downloads", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ssh-workbench-dl-"))
  try {
    await writeFile(path.join(dir, "report.txt"), "a")
    const first = uniqueLocalPath(dir, "report.txt")
    assert.equal(first, path.join(dir, "report (1).txt"))
    await writeFile(first, "b")
    assert.equal(uniqueLocalPath(dir, "report.txt"), path.join(dir, "report (2).txt"))
    assert.equal(uniqueLocalPath(dir, "fresh"), path.join(dir, "fresh"))
    assert.equal(uniqueLocalPath(dir, "../../evil.sh"), path.join(dir, "evil.sh"))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
