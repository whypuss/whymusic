import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  checkProxyTarget,
  isPrivateIp,
  parseAllowedHosts,
} from '../../packages/web/shared/proxy-guard.js'
import { RateLimiter } from '../../packages/web/shared/rate-limit.js'
import {
  SYNC_ALPHABET,
  SYNC_CODE_LEN,
  SYNC_MAX_PLUGINS,
  newSyncCode,
  normalizeSyncCode,
  validateSyncPayload,
} from '../../packages/web/shared/sync.js'
import { createWebdavHandler } from '../../packages/web/scripts/webdav.mjs'
import {
  RECOMMEND_CATEGORIES,
  DEFAULT_CATEGORY,
  getRecommendCaption,
  recommendWhyMusic,
  resolveWhyMusicUrl,
  searchWhyMusic,
} from '../../packages/web/worker/why.js'

describe('proxy-guard SSRF 防護', () => {
  it('封鎖 IPv4 與 IPv6 私有/保留網段', () => {
    const blocked = [
      '',
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '224.0.0.1',
      '240.0.0.1',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd00:ec2::254',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
    ]
    for (const ip of blocked) {
      assert.equal(isPrivateIp(ip), true, `預期應封鎖私有/保留位址：${ip}`)
    }
  })

  it('放行公開 IPv4 與 IPv6 位址', () => {
    for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
      assert.equal(isPrivateIp(ip), false, `預期應放行公網位址：${ip}`)
    }
  })

  it('驗證協定、字面私有 IP 與白名單後綴規則', () => {
    assert.equal(checkProxyTarget('not-a-url').ok, false)
    assert.equal(checkProxyTarget('file:///etc/passwd').ok, false)
    assert.equal(checkProxyTarget('ftp://example.com/a.mp3').ok, false)
    assert.equal(checkProxyTarget('http://127.0.0.1:8788/healthz').ok, false)
    assert.equal(checkProxyTarget('http://169.254.169.254/latest/meta-data/').ok, false)
    assert.equal(checkProxyTarget('http://[::1]:8080/').ok, false)

    const openOk = checkProxyTarget('https://cdn.example.com/song.mp3')
    assert.equal(openOk.ok, true)
    assert.equal(openOk.url.hostname, 'cdn.example.com')

    const allow = parseAllowedHosts(' gdstudio.xyz , Music.126.Net ')
    assert.deepEqual(allow, ['gdstudio.xyz', 'music.126.net'])
    assert.equal(checkProxyTarget('https://gdstudio.xyz/api', allow).ok, true)
    assert.equal(checkProxyTarget('https://music-api.gdstudio.xyz/api', allow).ok, true)
    assert.equal(checkProxyTarget('https://evil-gdstudio.xyz/api', allow).ok, false)
    assert.equal(checkProxyTarget('https://other.example.com/api', allow).ok, false)
  })
})

describe('sync 裝置配對碼規則', () => {
  it('產生 8 碼且排除易混淆字元 0/O/1/I', () => {
    const alphabetSet = new Set(SYNC_ALPHABET)
    for (let i = 0; i < 50; i++) {
      const code = newSyncCode()
      assert.equal(code.length, SYNC_CODE_LEN)
      for (const ch of code) {
        assert.equal(alphabetSet.has(ch), true, `出現不在字母表的字元：${ch}`)
      }
      assert.equal(/[01OI]/.test(code), false)
    }
  })

  it('正規化並防範路徑穿越字元', () => {
    assert.equal(normalizeSyncCode('ab-cd 23ef'), 'ABCD23EF')
    assert.equal(normalizeSyncCode('../../../etc/passwd'), 'ETCPASSWD')
    assert.equal(normalizeSyncCode(null), '')
  })

  it('驗證與清洗同步 payload', () => {
    assert.ok(validateSyncPayload(null).error)
    assert.ok(validateSyncPayload({ plugins: [] }).error)
    assert.ok(validateSyncPayload({ plugins: [{ name: 'a', code: '' }] }).error)

    const tooMany = Array.from({ length: SYNC_MAX_PLUGINS + 1 }, (_, i) => ({
      name: `src-${i}`,
      code: 'module.exports = {}',
    }))
    assert.ok(validateSyncPayload({ plugins: tooMany }).error)

    const valid = validateSyncPayload({
      plugins: [
        { name: 'demo', code: 'module.exports = {}', extra: 'strip-me' },
        { name: 'off', code: 'module.exports = {}', enabled: false },
      ],
    })
    assert.equal(valid.error, undefined)
    assert.deepEqual(valid.clean, [
      { name: 'demo', code: 'module.exports = {}', enabled: true },
      { name: 'off', code: 'module.exports = {}', enabled: false },
    ])
  })
})

describe('RateLimiter token bucket', () => {
  it('限制突發流量、隔離來源並支援回補與 maxKeys 驅逐', async () => {
    const limiter = new RateLimiter({ capacity: 3, refillPerSec: 100, maxKeys: 2 })
    assert.equal(limiter.take('1.1.1.1'), true)
    assert.equal(limiter.take('1.1.1.1'), true)
    assert.equal(limiter.take('1.1.1.1'), true)
    assert.equal(limiter.take('1.1.1.1'), false)

    // 另一來源互不影響
    assert.equal(limiter.take('2.2.2.2'), true)
    assert.equal(limiter.buckets.size, 2)

    // 第 3 個來源觸發 maxKeys 驅逐最舊 key
    assert.equal(limiter.take('3.3.3.3'), true)
    assert.equal(limiter.buckets.size, 2)

    // 等待回補後可再次放行
    limiter.take('2.2.2.2')
    limiter.take('2.2.2.2')
    assert.equal(limiter.take('2.2.2.2'), false)
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(limiter.take('2.2.2.2'), true)
  })
})

describe('WebDAV 唯讀門面契約', () => {
  function mockRes() {
    const res = new EventEmitter()
    res.statusCode = 0
    res.headers = {}
    res.chunks = []
    res.writeHead = (status, headers = {}) => {
      res.statusCode = status
      res.headers = headers
    }
    res.write = (chunk) => {
      res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      return true
    }
    res.end = (chunk) => {
      if (chunk !== undefined) res.write(chunk)
      res.body = Buffer.concat(res.chunks).toString('utf8')
    }
    return res
  }

  const basicAuth = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64')

  it('未設定帳密時停用整條 /dav 路由', async () => {
    const handler = createWebdavHandler({
      recommend: async () => [],
      resolveUrl: async () => null,
      getLyric: async () => ({ rawLrc: '' }),
    })
    const handled = await handler({ method: 'OPTIONS', headers: {} }, mockRes(), '/dav/')
    assert.equal(handled, false)
  })

  it('強制 Basic Auth、回應 DAV OPTIONS、阻擋寫入方法並回傳分類 PROPFIND XML', async () => {
    const handler = createWebdavHandler({
      user: 'tester',
      pass: 's3cr3t',
      recommend: async () => [{ id: '1', title: 'Test Song', artist: 'Artist', subSource: 'netease' }],
      resolveUrl: async () => null,
      getLyric: async () => ({ rawLrc: '[00:01.00]Hello' }),
    })

    // 未帶帳密 → 401
    const r401 = mockRes()
    assert.equal(await handler({ method: 'OPTIONS', headers: {} }, r401, '/dav/'), true)
    assert.equal(r401.statusCode, 401)
    assert.match(String(r401.headers['WWW-Authenticate'] || ''), /Basic/)

    // 錯誤帳密 → 401
    const rWrong = mockRes()
    await handler({ method: 'OPTIONS', headers: { authorization: basicAuth('tester', 'bad') } }, rWrong, '/dav/')
    assert.equal(rWrong.statusCode, 401)

    // 正確帳密 OPTIONS → 200 + DAV: 1
    const authHeaders = { authorization: basicAuth('tester', 's3cr3t') }
    const rOpt = mockRes()
    await handler({ method: 'OPTIONS', headers: authHeaders }, rOpt, '/dav/')
    assert.equal(rOpt.statusCode, 200)
    assert.equal(rOpt.headers.DAV, '1')

    // 寫入方法一律 405
    for (const method of ['PUT', 'DELETE', 'MKCOL', 'MOVE']) {
      const rRo = mockRes()
      await handler({ method, headers: authHeaders }, rRo, '/dav/test.mp3')
      assert.equal(rRo.statusCode, 405, `預期 ${method} 應回 405`)
    }

    // PROPFIND 根目錄列出五大分類
    const rProp = mockRes()
    await handler({ method: 'PROPFIND', headers: { ...authHeaders, depth: '1' } }, rProp, '/dav/')
    assert.equal(rProp.statusCode, 207)
    assert.match(rProp.body, /multistatus/)
    assert.match(rProp.body, /Kpop/)
  })
})

describe('推薦分類與說明契約', () => {
  it('包含五大分類並回傳非空來源說明，未知分類回退預設', () => {
    assert.equal(DEFAULT_CATEGORY, 'cantonese')
    assert.deepEqual(RECOMMEND_CATEGORIES, ['hot', 'cantonese', 'cpop', 'kpop', 'western'])
    for (const cat of RECOMMEND_CATEGORIES) {
      const caption = getRecommendCaption(cat)
      assert.equal(typeof caption, 'string')
      assert.ok(caption.length > 0, `分類 ${cat} 應有非空 caption`)
    }
    assert.equal(getRecommendCaption('unknown-cat'), getRecommendCaption(DEFAULT_CATEGORY))
  })

  it('worker/why.js 匯出完整的推薦、搜尋與解析函式契約', () => {
    assert.equal(typeof recommendWhyMusic, 'function')
    assert.equal(typeof resolveWhyMusicUrl, 'function')
    assert.equal(typeof searchWhyMusic, 'function')
  })
})
