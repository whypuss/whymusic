import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '../..')
const SERVER_SCRIPT = path.join(ROOT, 'packages/web/scripts/server.mjs')
const STAMP = 'ci-test · 01-01 00:00'

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

async function waitForHealth(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`)
      if (res.ok) return
    } catch { /* 等待啟動 */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`伺服器在 ${timeoutMs}ms 內未就緒：${baseUrl}`)
}

describe('自架 Node 伺服器 (server.mjs) E2E 驗證', () => {
  let proc
  let baseUrl
  let syncDir
  let logs = ''

  before(async () => {
    const port = await getFreePort()
    baseUrl = `http://127.0.0.1:${port}`
    syncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whymusic-sync-'))

    proc = spawn(process.execPath, [SERVER_SCRIPT], {
      cwd: ROOT,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        SYNC_DIR: syncDir,
        BUILD_STAMP: STAMP,
        PROXY_RATE_CAPACITY: '3',
        PROXY_RATE_REFILL: '0',
        WEBDAV_USER: 'davuser',
        WEBDAV_PASS: 'davpass',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    proc.stdout.on('data', (d) => { logs += d.toString() })
    proc.stderr.on('data', (d) => { logs += d.toString() })

    await waitForHealth(baseUrl)
  })

  after(async () => {
    if (proc && proc.exitCode === null) {
      const exitPromise = new Promise((resolve) => proc.once('exit', resolve))
      proc.kill('SIGTERM')
      const code = await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 8000)),
      ])
      if (code === 'timeout') {
        proc.kill('SIGKILL')
        throw new Error(`SIGTERM 優雅關閉逾時\n${logs}`)
      }
      assert.equal(code, 0, `預期優雅關閉退出碼為 0，實際為 ${code}\n${logs}`)
    }
    if (syncDir) fs.rmSync(syncDir, { recursive: true, force: true })
  })

  it('健康檢查與 /api/version 回報正確建置戳記', async () => {
    const h = await fetch(`${baseUrl}/healthz`)
    assert.equal(h.status, 200)
    assert.equal(await h.text(), 'ok')

    const v = await fetch(`${baseUrl}/api/version`)
    assert.equal(v.status, 200)
    const body = await v.json()
    assert.equal(body.worker, STAMP)
    assert.equal(body.sync, true)
  })

  it('供應靜態首頁與 SPA fallback HTML', async () => {
    const home = await fetch(`${baseUrl}/`)
    assert.equal(home.status, 200)
    const html = await home.text()
    assert.match(html, /<!doctype html>/i)

    const spa = await fetch(`${baseUrl}/playlists/favorites`)
    assert.equal(spa.status, 200)
    assert.match(await spa.text(), /<!doctype html>/i)
  })

  it('/api/sync 支援寫入、讀取、大小寫容錯與錯誤邊界', async () => {
    const post = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugins: [{ name: 'test-src', code: 'module.exports = { platform: "test" }' }],
      }),
    })
    assert.equal(post.status, 200)
    const { code } = await post.json()
    assert.equal(code.length, 8)

    const formatted = `${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()}`
    const get = await fetch(`${baseUrl}/api/sync?code=${encodeURIComponent(formatted)}`)
    assert.equal(get.status, 200)
    const restored = await get.json()
    assert.equal(restored.plugins.length, 1)
    assert.equal(restored.plugins[0].name, 'test-src')

    const badFormat = await fetch(`${baseUrl}/api/sync?code=BAD`)
    assert.equal(badFormat.status, 400)

    const notFound = await fetch(`${baseUrl}/api/sync?code=22223333`)
    assert.equal(notFound.status, 404)

    const huge = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plugins: [{ name: 'big', code: 'x'.repeat(300 * 1024) }] }),
    })
    assert.equal(huge.status, 413)
  })

  it('/api/proxy 落實 SSRF 封鎖與限流 (400 / 403 / 429)', async () => {
    const missing = await fetch(`${baseUrl}/api/proxy`)
    assert.equal(missing.status, 400)

    // 前 3 次耗盡 PROXY_RATE_CAPACITY=3，同時全遭 SSRF 攔截回 403
    for (const target of [
      'http://127.0.0.1:8788/healthz',
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
    ]) {
      const r = await fetch(`${baseUrl}/api/proxy?url=${encodeURIComponent(target)}`)
      assert.equal(r.status, 403, `預期 ${target} 回 403`)
    }

    // 第 4 次觸發限流 429
    const limited = await fetch(`${baseUrl}/api/proxy?url=${encodeURIComponent('https://example.com')}`)
    assert.equal(limited.status, 429)
  })

  it('/dav/ 落實 Basic Auth、DAV OPTIONS、PROPFIND 與唯讀 405', async () => {
    const noAuth = await fetch(`${baseUrl}/dav/`, { method: 'OPTIONS' })
    assert.equal(noAuth.status, 401)

    const auth = 'Basic ' + Buffer.from('davuser:davpass').toString('base64')
    const opt = await fetch(`${baseUrl}/dav/`, {
      method: 'OPTIONS',
      headers: { Authorization: auth },
    })
    assert.equal(opt.status, 200)
    assert.equal(opt.headers.get('dav'), '1')

    const prop = await fetch(`${baseUrl}/dav/`, {
      method: 'PROPFIND',
      headers: { Authorization: auth, Depth: '1' },
    })
    assert.equal(prop.status, 207)
    assert.match(await prop.text(), /multistatus/)

    const put = await fetch(`${baseUrl}/dav/blocked.mp3`, {
      method: 'PUT',
      headers: { Authorization: auth },
      body: 'nope',
    })
    assert.equal(put.status, 405)
  })
})
