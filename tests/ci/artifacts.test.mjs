import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '../..')
const DIST = path.join(ROOT, 'packages/web/dist')
const ZIP = path.join(ROOT, 'dist-cf/musicweb-cf.zip')

describe('Cloudflare 建置產物與零音源守衛', () => {
  it('dist/ 包含前端、_worker.js 且絕不含任何音源目錄', () => {
    assert.equal(fs.existsSync(path.join(DIST, 'index.html')), true, '缺少 dist/index.html')
    assert.equal(fs.existsSync(path.join(DIST, '_worker.js')), true, '缺少 dist/_worker.js')
    assert.equal(fs.existsSync(path.join(DIST, 'sources')), false, 'dist/ 不得包含 sources/')
    assert.equal(fs.existsSync(path.join(DIST, 'plugins')), false, 'dist/ 不得包含 plugins/')

    const assetFiles = fs.readdirSync(path.join(DIST, 'assets')).filter((f) => f.endsWith('.js'))
    assert.ok(assetFiles.length > 0, 'dist/assets/ 應至少包含一份編譯後的 JS')
  })

  it('dist-cf/musicweb-cf.zip 符合 Cloudflare Pages Direct Upload 限制且結構正確', () => {
    assert.equal(fs.existsSync(ZIP), true, '缺少 dist-cf/musicweb-cf.zip（請先跑 pnpm build:zip）')
    const stat = fs.statSync(ZIP)
    assert.ok(stat.size > 1024, 'zip 產物不應為空')
    assert.ok(stat.size < 25 * 1024 * 1024, 'zip 總體積不應超過 CF 25 MiB 單檔上限')

    const entries = execFileSync('unzip', ['-Z1', ZIP], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean)

    assert.ok(entries.length < 1000, `檔案數 (${entries.length}) 超過 CF Pages 1000 上限`)
    assert.equal(entries.includes('index.html'), true, 'zip 根目錄必須直出 index.html')
    assert.equal(entries.includes('_worker.js'), true, 'zip 根目錄必須直出 _worker.js')
    assert.equal(entries.includes('README.txt'), true, 'zip 根目錄必須附帶 README.txt')

    for (const entry of entries) {
      assert.equal(
        /(^|\/)(plugins|sources)\//.test(entry),
        false,
        `zip 內發現禁止隨附的音源檔案：${entry}`,
      )
    }
  })
})

describe('_worker.js 執行期契約測試', () => {
  let worker

  it('可被合法 ESM 載入並回應 /api/version 與前端戳記一致', async () => {
    const mod = await import(pathToFileURL(path.join(DIST, '_worker.js')).href)
    worker = mod.default
    assert.equal(typeof worker?.fetch, 'function')

    const res = await worker.fetch(new Request('https://example.test/api/version'), {})
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(typeof data.worker, 'string')
    assert.ok(data.worker.length > 0 && data.worker !== 'unknown')
    assert.equal(data.sync, false)

    // 確認 worker 戳記與前端編譯產物一致
    const frontendJs = fs
      .readdirSync(path.join(DIST, 'assets'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => fs.readFileSync(path.join(DIST, 'assets', f), 'utf8'))
      .join('')
    const norm = (s) => s.replace(/\\xB7/g, '·').replace(/ · /g, '')
    assert.equal(
      norm(frontendJs).includes(data.worker.replace(' · ', '')),
      true,
      `前端 JS 找不到與 worker 一致的戳記：${data.worker}`,
    )
  })

  it('處理 CORS preflight 與未知端點 404', async () => {
    const opt = await worker.fetch(
      new Request('https://example.test/api/version', { method: 'OPTIONS' }),
      {},
    )
    assert.equal(opt.status, 204)
    assert.equal(opt.headers.get('Access-Control-Allow-Origin'), '*')

    const nf = await worker.fetch(new Request('https://example.test/api/does-not-exist'), {})
    assert.equal(nf.status, 404)
  })

  it('/api/proxy 阻擋缺參數與 SSRF 私有目標', async () => {
    const missing = await worker.fetch(new Request('https://example.test/api/proxy'), {})
    assert.equal(missing.status, 400)

    for (const target of [
      'http://127.0.0.1:8788/healthz',
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
    ]) {
      const res = await worker.fetch(
        new Request(`https://example.test/api/proxy?url=${encodeURIComponent(target)}`),
        {},
      )
      assert.equal(res.status, 403, `預期拒絕代理 ${target}`)
    }
  })

  it('/api/sync 在無 KV 回 501，有 KV 時可完整存取與驗證', async () => {
    const noKv = await worker.fetch(
      new Request('https://example.test/api/sync', {
        method: 'POST',
        body: JSON.stringify({ plugins: [{ name: 'p1', code: 'module.exports={}' }] }),
      }),
      {},
    )
    assert.equal(noKv.status, 501)

    const store = new Map()
    const env = {
      SYNC: {
        put: async (k, v) => { store.set(k, v) },
        get: async (k) => store.get(k) ?? null,
      },
    }

    const verWithKv = await worker.fetch(new Request('https://example.test/api/version'), env)
    assert.equal((await verWithKv.json()).sync, true)

    const create = await worker.fetch(
      new Request('https://example.test/api/sync', {
        method: 'POST',
        body: JSON.stringify({ plugins: [{ name: 'demo', code: 'module.exports={}' }] }),
      }),
      env,
    )
    assert.equal(create.status, 200)
    const { code } = await create.json()
    assert.equal(code.length, 8)

    const fetched = await worker.fetch(
      new Request(`https://example.test/api/sync?code=${code.toLowerCase()}`),
      env,
    )
    assert.equal(fetched.status, 200)
    const payload = await fetched.json()
    assert.equal(payload.plugins[0].name, 'demo')

    const bad = await worker.fetch(new Request('https://example.test/api/sync?code=123'), env)
    assert.equal(bad.status, 400)

    const miss = await worker.fetch(new Request('https://example.test/api/sync?code=22223333'), env)
    assert.equal(miss.status, 404)
  })

  it('非 /api 請求正確轉發至 ASSETS 並提供 SPA fallback', async () => {
    const env = {
      ASSETS: {
        fetch: async (req) => {
          const u = new URL(req.url)
          if (u.pathname === '/' || u.pathname === '/index.html') {
            return new Response('<html>ok</html>', { status: 200 })
          }
          return new Response('not found', { status: 404 })
        },
      },
    }
    const spa = await worker.fetch(new Request('https://example.test/playlist/123'), env)
    assert.equal(spa.status, 200)
    assert.equal(await spa.text(), '<html>ok</html>')

    const missingAsset = await worker.fetch(new Request('https://example.test/assets/missing.js'), env)
    assert.equal(missingAsset.status, 404)
  })
})
