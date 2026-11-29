import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Player, PluginManager, MusicItem, SearchType } from './core'
import { isNative, viaProxy } from './core/native'
import { t } from './core/i18n'
import { syncNativeMedia, stopNativeMedia, onNativeControl } from './core/background'
import { LyricLine, parseLrc, currentLyricIndex, lyricsToText } from './core/lyrics'
import {
  DownloadedTrack, readDownloads, saveTrack, exportTrack, exportTextFile, deleteTrack, downloadKey,
} from './core/downloads'

const player = new Player()
export const pluginManager = new PluginManager()

/**
 * 官方音源插件：不打包進 app，改由 URL 安裝，但那個 URL 是**本站自己的**
 * /plugins/whymusic.js（後端從 repo 的 plugins/ 直接供應）。
 *
 * 為什麼不是 GitHub raw：執行時不該依賴 GitHub。先前指向 raw.githubusercontent.com
 * 造成兩個實際故障 —— 使用者網路連不到 GitHub 時整站沒有音源（瀏覽器層
 * Failed to fetch），以及 GitHub 的 max-age=300 CDN 快取讓「重新載入」抓回舊碼。
 * 改成同源後兩者都不存在，也不必再經 /api/proxy 繞道。
 * GitHub 仍是這支插件在版控裡的位置，但只在部署時參與，不在執行時。
 *
 * 插件呼叫本站後端的 /api/why-* 端點（子音源扇出、OAuth 簽名、跨源救援都在
 * 後端），所以它是為這個播放器寫的，貼到別的客戶端不一定能動。
 */
/**
 * 匯入舊格式歌單時，沒記錄 platform 的曲目要掛在哪個音源名下。
 * 這只是個後備字串，不代表本專案隨附任何音源 —— 產物裡沒有任何音源檔。
 */
export const FALLBACK_PLATFORM = 'WhyMusic'

/**
 * 前端的建置戳記（vite define 注入）。顯示在「音源」頁，用來判斷線上跑的是哪一版 ——
 * 換版後看到的是舊行為時，先看這個就知道是「沒部署成功」還是「快取沒更新」。
 */
export const APP_VERSION =
  typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'

const STORAGE_CODES = 'musicfree-plugin-codes'
const STORAGE_PLUGINS = 'musicfree-plugins'
const STORAGE_PLAY_MODE = 'musicfree-play-mode'
const STORAGE_FAVORITES = 'musicfree-favorites'
/**
 * 最近播放。推薦頁最上面那排方塊就是它 —— 使用者要回到剛剛在聽的東西，
 * 不該回去榜單裡重新找一次。只存 app 已經有的欄位（標題／歌手／封面／id），
 * 不多存任何東西，所以離線也能顯示、點下去照樣能播（播放位址是當下才解析的）。
 */
const STORAGE_RECENT = 'whymusic-recent'
/** 留幾首。畫面上是一排橫捲的方塊，20 首捲起來剛好，再多只是佔 localStorage */
const RECENT_LIMIT = 20
const STORAGE_RECOMMEND_CAT = 'musicfree-recommend-category'
const STORAGE_QUALITY = 'musicfree-quality'

/**
 * 音質，直接用 kbps 當值。上游（GD）實測支援五檔：128 / 192 / 320 / 740 / 999
 * —— 前三檔各自回不同大小的檔，740 與 999 都解到同一個無損檔（回報 br=986、
 * 約 33MB），所以最高兩檔是同一個來源。
 *
 * 為什麼用數字而不是 low/standard/super 這種名稱：使用者想的是 kbps，而且名稱
 * 只能對應三檔、把上游的階梯壓扁了。這個值原樣傳給音源，由它決定怎麼用 ——
 * 播放器不假設任何音源的階梯（換音源時可能完全不同）。
 *
 * 播放與下載共用同一個設定：選了 999，下載也是 999。
 */
export type Quality = '128' | '192' | '320' | '740' | '999'
export const QUALITIES: { value: Quality; label: string; hint: string }[] = [
  { value: '128', label: '128 kbps', hint: '最省流量' },
  { value: '192', label: '192 kbps', hint: '省流量' },
  { value: '320', label: '320 kbps', hint: '標準，一般聽感已足夠' },
  { value: '740', label: '740 kbps', hint: '高解析（實際取到無損）' },
  { value: '999', label: '999 kbps', hint: '無損，檔案最大' },
]
const DEFAULT_QUALITY: Quality = '320'

/** 舊版存的是 low/standard/super，換成對應的 kbps，別讓使用者的設定憑空重置 */
const QUALITY_MIGRATION: Record<string, Quality> = {
  low: '128', standard: '320', super: '999',
}

/**
 * 一個分類要幾首。粵語會把「最新」與「熱門」兩種順序交錯塞進同一份清單，
 * 40 首會讓每一種只剩 20 首 —— 給到 80 兩邊都還有原本的量。
 * 回應仍然只有二十幾 KB（榜單原始資料在後端就裁掉了）。
 */
const RECOMMEND_LIMIT = 80

/**
 * 跟音源要幾首（池子）。畫面只顯示 RECOMMEND_LIMIT 首，多要的那些是「刷新」
 * 的本錢：按刷新時直接從池子裡重洗出另外 80 首，不必再打網路、也**不必音源
 * 配合** —— 音源只要認得 limit 就行，多舊的版本都吃這一套。
 *
 * 之前把換批的責任交給音源（傳 seed 給它），結果是使用者不更新音源就等於沒有
 * 這個功能，按了完全沒反應。責任放在 app 這邊才是對的。
 *
 * 200 是後端對 limit 的上限，也是 localStorage 存得下的量（一個分類約 60KB）。
 */
const RECOMMEND_POOL = 200

/**
 * 從池子裡挑出這次要顯示的 limit 首：以「日期＋分類＋刷新次數」為種子洗牌。
 * 同一天不按刷新看到的就是同一批（清單不會在眼皮底下跳動），按一次刷新換一批，
 * 隔天日期變了也自動換。與後端／音源同一套洗牌，只是這裡吃的是已經到手的池子。
 */
const pickRecommendWindow = (
  pool: MusicItem[], category: string, seed: number, limit = RECOMMEND_LIMIT,
): MusicItem[] => {
  if (pool.length <= limit) return pool.slice(0, limit)
  const key = `${category}:${seed}`
  let s = Math.floor(Date.now() / (24 * 60 * 60 * 1000))
  for (let i = 0; i < key.length; i++) s = (s * 31 + key.charCodeAt(i)) | 0
  let a = s >>> 0
  const rand = () => {
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const arr = pool.slice()
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp
  }
  return arr.slice(0, limit)
}

/**
 * 推薦分類。一排五個標籤，沒有第二個軸 —— 要在一個分類裡呈現不同面向
 * （粵語的最新與熱門）是把同一份榜單排兩次後交錯，由音源那邊處理，
 * 不必在畫面上多一行按鈕、也不必多抓一次上游。
 *
 * 名稱只是傳給音源插件的字串，實際對應哪份榜單、怎麼排由插件與後端決定
 * （見 plugins/whymusic.js 與 worker/why.js 的 CATEGORIES）—— 換榜單不必動前端。
 *
 * 粵語是預設：這個 app 主要在聽港樂，而粵語曲庫在各家榜單裡本來就是少數，
 * 混進「中文」只會被國語歌淹掉，所以它自己一欄。
 */
export type RecommendCategory = 'hot' | 'cantonese' | 'cpop' | 'kpop' | 'western'
export const DEFAULT_RECOMMEND_CATEGORY: RecommendCategory = 'cantonese'
/**
 * 標籤只是分類名，**刻意不附任何來源說明**。
 *
 * 這裡原本寫著「香港叱咤903專業推介」「網易雲熱歌榜」這種副標 —— 那是某個特定
 * 音源的實作細節。換一個音源之後畫面還在說它給你叱咤榜，實際上誰知道，等於騙人。
 * 分類對應哪份榜單是音源的事，要顯示就得由音源自己回報（見 recommendCaption）。
 */
export const RECOMMEND_CATEGORIES: { value: RecommendCategory; label: string }[] = [
  { value: 'hot', label: '熱門' },
  { value: 'cantonese', label: '粵語' },
  { value: 'cpop', label: '中文' },
  { value: 'kpop', label: 'Kpop' },
  { value: 'western', label: '歐美' },
]

/**
 * 各分類的關鍵字探索備援池。
 * 當新音源不實作 getRecommend、或單一榜單上游暫時取不到資料時，從此表
 * 依日期與刷新次數輪流挑關鍵字交給已啟用音源 search() 探索曲目。
 */
const RECOMMEND_FALLBACK_QUERIES: Record<RecommendCategory, string[]> = {
  hot: ['周杰倫', '陳奕迅', '林俊傑', '鄧紫棋', 'Taylor Swift', 'IU', '流行熱歌', '熱門單曲'],
  cantonese: ['陳奕迅', '張敬軒', 'Beyond', '張學友', '林家謙', '容祖兒', '楊千嬅', '古巨基'],
  cpop: ['周杰倫', '林俊傑', '鄧紫棋', '五月天', '告五人', '薛之謙', '毛不易', '孫燕姿'],
  kpop: ['IU', 'BLACKPINK', 'NewJeans', 'aespa', 'BTS', 'TWICE', 'BIGBANG', 'SEVENTEEN'],
  western: ['Taylor Swift', 'The Weeknd', 'Coldplay', 'Bruno Mars', 'Ed Sheeran', 'Adele', 'Maroon 5', 'Billie Eilish'],
}

/** 歸一化歌名/歌手用於去重與比對：去括號註記、去標點空白、轉小寫 */
const normalizeTitle = (text: string): string =>
  String(text || '')
    .toLowerCase()
    .replace(/[（([【].*?[)）\]】]/g, '')
    .replace(/[\s\-_·・,，.。!！?？'"'"、/\\|&+]/g, '')

const dedupeRecommendSongs = (items: MusicItem[]): MusicItem[] => {
  const seenIds = new Set<string>()
  const seenNames = new Set<string>()
  const out: MusicItem[] = []
  for (const item of items) {
    if (!item || !item.id) continue
    const idKey = `${item.platform || ''}::${item.id}`
    const nameKey = `${normalizeTitle(item.title)}::${normalizeTitle(item.artist)}`
    if (seenIds.has(idKey)) continue
    if (item.title && seenNames.has(nameKey)) continue
    seenIds.add(idKey)
    if (item.title) seenNames.add(nameKey)
    out.push(item)
  }
  return out
}

/** 輪流從各搜尋結果桶中各取一首交錯合併並去重，避免同一歌手霸佔前段清單 */
const interleaveRecommendBuckets = (buckets: MusicItem[][]): MusicItem[] => {
  const interleaved: MusicItem[] = []
  const maxLen = Math.max(0, ...buckets.map(b => b.length))
  for (let idx = 0; idx < maxLen; idx++) {
    for (const bucket of buckets) {
      if (bucket[idx]) interleaved.push(bucket[idx])
    }
  }
  return dedupeRecommendSongs(interleaved)
}

export type PlayMode = 'auto' | 'one' | 'off'
const PLAY_MODE_ORDER: PlayMode[] = ['auto', 'one', 'off']
export const PLAY_MODE_ICON: Record<PlayMode, string> = { auto: '🔁', one: '🔂', off: '➡️' }
export const PLAY_MODE_LABEL: Record<PlayMode, string> = {
  auto: '自動續播（清單依序，推薦頁隨機）',
  one: '單曲循環',
  off: '播完即停',
}

/**
 * 播放佇列：這首歌來自哪個清單、在第幾位、播完要依序還是隨機。
 *
 * order 由呼叫端決定而非猜測：專輯與搜尋結果依序（使用者看到的順序就是
 * 播放順序），推薦頁隨機（那是一份榜單，依序播會永遠停在前幾首）。
 */
export type PlayOrder = 'sequential' | 'shuffle'
export type PlayQueue = { list: MusicItem[]; index: number; order: PlayOrder }

/** 自動續播時連續失敗的上限。超過就停手，不要無止境地打上游 */
const MAX_AUTO_SKIP = 8

/** 曲目的唯一鍵。同一首歌在不同子音源 id 不同，故連同 platform 一起 */
function queueKey(item: MusicItem): string {
  return `${item.platform || ''}::${item.id}`
}
/** 同一首歌最多換幾次子音源。子源只有兩三個，超過就是真的沒有可播的來源 */
const MAX_SOURCE_RETRY = 2

/**
 * 依播放順序挑下一首的索引，跳過 skip 裡的（已知播不出來的）。
 * 沒有可播的下一首時回 -1。
 * 依序模式播到清單尾端就停，不繞回開頭 —— 繞回去會變成無限循環，
 * 而使用者要的循環是用播放模式按鈕控制的。
 */
function pickNextIndex(queue: PlayQueue, skip: Set<number>): number {
  const total = queue.list.length
  if (total === 0) return -1
  if (queue.order === 'sequential') {
    for (let i = queue.index + 1; i < total; i++) {
      if (!skip.has(i)) return i
    }
    return -1
  }
  const pool: number[] = []
  for (let i = 0; i < total; i++) {
    if (i !== queue.index && !skip.has(i)) pool.push(i)
  }
  if (pool.length === 0) return -1
  return pool[Math.floor(Math.random() * pool.length)]
}

let pluginsInitialized = false
let pluginsReady = false  // ← 只有當插件真正加載完成後才設為 true

/**
 * 推薦清單的快取。用途是**瞬間有東西看**，不是省請求：開 app 與切分類先秀上次的
 * 結果（不轉圈），同時在背景重抓最新的 —— 取一次很貴（APK 沒有後端，粵語那份是
 * 裝置直抓 2.4MB），但畫面不必等它。
 *
 * 曾經是「新鮮就不重抓」，TTL 六小時 —— 清單被凍結六小時，開十次 app 看到
 * 同一批歌。現在改為過了最小間隔（或跨日）就重抓，TTL 只用來判斷舊資料還
 * 值不值得拿來墊檔。
 *
 * 一個分類 80 首約 24KB，五個分類共約 120KB，在 localStorage 的容量裡微不足道。
 */
const STORAGE_RECOMMEND_CACHE = 'musicfree-recommend-cache'
/**
 * 快取多舊就不值得再拿來顯示。
 *
 * 這**不是**「多久更新一次」—— 每次載入都會在背景重抓（見 loadRecommend）。
 * 它只決定「開 app 的瞬間要不要先拿舊資料墊檔」：一天內的榜單先顯示出來，
 * 比空白畫面有用；再舊就寧可轉圈等新的。
 */
const RECOMMEND_TTL = 24 * 60 * 60 * 1000

type RecommendCacheEntry = { at: number; songs: MusicItem[]; caption?: string; pluginSig?: string }

const enabledPluginsSignature = (): string =>
  pluginManager
    .getEnabledPlugins()
    .map(p => `${p.name}@${(p as any).version || ''}`)
    .sort()
    .join('|')

/**
 * 背景重抓的最小間隔。
 *
 * 「每次開都重抓」在網頁版很便宜（後端回裁好的 80 首約 24KB），但 **APK 沒有
 * 後端** —— 音源是裝置直抓整份榜單，粵語那份 2.4MB。一天開二十次就是 48MB
 * 行動數據，為了一份一天只變一次的榜單。
 *
 * 30 分鐘完全不影響新鮮度：榜單一天更新一次、輪替也是一天換一段，而下面還有
 * 一條「換日就立刻重抓」的規則兜住真正該換的時刻。使用者要立即更新有重新整理鍵。
 */
const RECOMMEND_REVALIDATE_MS = 30 * 60 * 1000

/** 今天是第幾個輪替桶。與音源／後端的 rotateWindow 同一套（UTC 日） */
const rotateBucketOf = (ms: number) => Math.floor(ms / (24 * 60 * 60 * 1000))

const readRecommendCache = (
  category: RecommendCategory,
): { songs: MusicItem[]; caption?: string; usable: boolean; shouldRevalidate: boolean } | null => {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_RECOMMEND_CACHE) || '{}')
    const hit: RecommendCacheEntry | undefined = all[category]
    if (!hit || !Array.isArray(hit.songs) || hit.songs.length === 0) return null
    const age = Date.now() - hit.at
    // 快取裡的歌指向已經不存在的音源就作廢 —— 顯示出來也是每首都
    // 「找不到音源」，不如轉圈重抓，讓現在裝著的音源重建清單。
    // 整批歌來自同一個音源，驗第一首就夠。
    const producer = hit.songs[0]?.platform
    const producerInstalled = !producer || !!pluginManager.getPlugin(producer)
    const sig = enabledPluginsSignature()
    const sigChanged = !!(hit.pluginSig && sig && hit.pluginSig !== sig)
    return {
      songs: hit.songs,
      caption: hit.caption,
      // 太舊或來源音源不存在就不拿來墊檔了，寧可轉圈等新的
      usable: age < RECOMMEND_TTL && producerInstalled,
      // 過了最小間隔、換日、或啟用中的音源清單變動 → 重抓
      shouldRevalidate: age > RECOMMEND_REVALIDATE_MS
        || rotateBucketOf(hit.at) !== rotateBucketOf(Date.now())
        || sigChanged,
    }
  } catch {
    return null
  }
}

/**
 * 刷新種子。傳給音源，讓它換一批歌 —— 不然「刷新」只是把同一批重抓一次：
 * 輪替是按日期算的，同一天算出來的必然一樣，使用者按了看不出任何變化。
 * 一個分類一個計數，按一次加一；隔天日期本身也會換，兩者相加就是「一天自動
 * 換一次，想現在換就按刷新」。
 */
const STORAGE_RECOMMEND_SEED = 'whymusic-recommend-seed'

const readRecommendSeed = (category: RecommendCategory): number => {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_RECOMMEND_SEED) || '{}')
    return Number(all[category]) || 0
  } catch {
    return 0
  }
}

const bumpRecommendSeed = (category: RecommendCategory): number => {
  const next = readRecommendSeed(category) + 1
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_RECOMMEND_SEED) || '{}')
    all[category] = next
    localStorage.setItem(STORAGE_RECOMMEND_SEED, JSON.stringify(all))
  } catch { /* 存不進去也還是回新值：這次刷新照樣換得到一批 */ }
  return next
}

/** 清掉整份推薦快取。換音源時必須做 —— 快取內容是「某個音源給的」 */
const clearRecommendCache = () => {
  try {
    localStorage.removeItem(STORAGE_RECOMMEND_CACHE)
  } catch { /* 清不掉也無妨，TTL 到了自然會換 */ }
}

const writeRecommendCache = (
  category: RecommendCategory, songs: MusicItem[], caption?: string,
) => {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_RECOMMEND_CACHE) || '{}')
    all[category] = { at: Date.now(), songs, caption, pluginSig: enabledPluginsSignature() }
    localStorage.setItem(STORAGE_RECOMMEND_CACHE, JSON.stringify(all))
  } catch (e) {
    // 配額滿或關閉了儲存：快取只是加速，寫不進去不該影響功能
    console.warn('[recommend] 快取寫入失敗:', e)
  }
}

/** 讀 localStorage 快取的插件（含使用者自行安裝的第三方插件） */
const readCachedPlugins = (): { name: string; code: string; enabled: boolean }[] => {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_PLUGINS) || '[]')
    if (!Array.isArray(raw)) return []
    return raw.filter((p: any) => p && p.name && p.code)
  } catch {
    return []
  }
}

const writeCachedPlugin = (name: string, code: string, enabled = true) => {
  try {
    const codes = JSON.parse(localStorage.getItem(STORAGE_CODES) || '{}')
    codes[name] = code
    localStorage.setItem(STORAGE_CODES, JSON.stringify(codes))
    const list = readCachedPlugins().filter(p => p.name !== name)
    list.push({ name, code, enabled })
    localStorage.setItem(STORAGE_PLUGINS, JSON.stringify(list))
  } catch (e) {
    console.error('[plugin] cache write failed:', e)
  }
}

/**
 * 從 URL 取插件原始碼。
 *
 * 同源 URL（官方音源 /plugins/*.js）直接抓：沒有 CORS 問題，也不必經代理。
 * 外部 URL（使用者自行安裝的第三方插件）才走 /api/proxy 由後端代抓 —— 讓
 * 瀏覽器直連第三方託管站，等於要求每個使用者的網路都連得到那個站，而
 * raw.githubusercontent.com 這類站點在部分地區並不穩定，失敗時是瀏覽器層的
 * `Failed to fetch`，連狀態碼都拿不到。
 *
 * bustCache：手動「重新載入」時加，換掉快取鍵，避免抓回過期副本。
 */
const fetchPluginCode = async (url: string, bustCache = false): Promise<string> => {
  const target = bustCache
    ? `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`
    : url
  // 原生 App 沒有後端可代抓，直接抓第三方插件 URL（WebView 允許跨域）
  const request = viaProxy(target)
  const response = await fetch(request, { cache: 'no-store' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const code = await response.text()
  if (!code.trim()) throw new Error(t('回應為空'))
  // 代理把上游錯誤也當內容回傳，這裡確認真的是插件碼而不是錯誤頁
  if (!code.includes('module.exports') && !code.includes('exports.')) {
    throw new Error(t('回應不是插件代碼（可能是上游錯誤頁）'))
  }
  return code
}

/** 載入並啟用插件，回傳實際註冊的名稱（可能是插件自己宣告的 platform） */
const loadPluginCode = (code: string, fallbackName?: string): string => {
  const registered = pluginManager.loadPlugin(code, fallbackName)
  pluginManager.setPluginEnabled(registered, true)
  return registered
}

const initPlugins = async () => {
  // StrictMode guard：React 18 會執行兩次，防止重複初始化
  if (pluginsInitialized) return
  pluginsInitialized = true

  // 1) 先載入快取。第一次之後就能離線啟動，不必每次都等 GitHub
  const cached = readCachedPlugins()
  for (const p of cached) {
    try {
      loadPluginCode(p.code, p.name)
      if (!p.enabled) pluginManager.setPluginEnabled(p.name, false)
      console.log(`[init] ${p.name} 從快取載入 (${p.code.length} chars)`)
    } catch (e) {
      console.error(`[init] 快取的 ${p.name} 載入失敗:`, e)
    }
  }

  // 預設不附音源：不在這裡自動安裝任何插件。使用者到插件頁自行匯入
  // （內置音源列在那裡可一鍵安裝，也可貼任意第三方插件 URL）。
  // 裝過一次就進 localStorage 快取，之後開啟即載入。
  pluginsReady = true

  // 這裡刻意不自動去抓任何音源。app 不隨附音源，也不知道任何音源的位址 ——
  // 使用者裝過的那份存在 localStorage，要換版就自己重貼一次網址。
}


// 公開的等待方法
const waitForPlugins = async (): Promise<boolean> => {
  if (pluginsReady) return true
  // 等待最多 10 秒
  const start = Date.now()
  while (!pluginsReady && Date.now() - start < 10000) {
    await new Promise(r => setTimeout(r, 100))
  }
  return pluginsReady
}

// 自動啟動插件初始化
initPlugins()

/**
 * 把曲目資訊交給系統的媒體工作階段（鎖定畫面／通知欄顯示的東西）。
 *
 * 抽成模組層函式而不是只放在 effect 裡，是因為**呼叫時機很重要**：Chrome 在
 * 取得 Android audio focus 的那一刻讀當下的 metadata，而 React 的 effect 要等
 * commit 之後才跑 —— 也就是 player.play() 已經開始播了才設，Android 那邊可能
 * 已經拿當時還是 null 的 metadata 建好通知了。所以 play() 裡會在真正播放前先
 * 呼叫一次，effect 再負責之後的同步。重複設定是無害的。
 */
function applyMediaMetadata(item: MusicItem | null): void {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined
  if (!ms) return
  if (!item) {
    ms.metadata = null
    ms.playbackState = 'none'
    return
  }
  ms.metadata = new MediaMetadata({
    title: item.title || t('未知曲目'),
    artist: item.artist || '未知歌手',
    album: item.album || 'WhyMusic',
    // Chrome for Android 媒體通知的目標尺寸是 512x512。搜尋結果只帶 picId、
    // 沒有 artwork（封面要另外解析），那時明確給站台圖示，別留空讓系統自己猜
    artwork: item.artwork
      ? [{ src: item.artwork, sizes: '512x512', type: 'image/jpeg' }]
      : [{ src: '/favicon-512.png', sizes: '512x512', type: 'image/png' }],
  })
}

/**
 * 整個 app 的狀態與行為。抽成 hook 是為了讓多套 UI 共用同一份邏輯 ——
 * 換皮不必動任何音源、播放或插件的程式碼。
 */
export function useMusicApp() {
  const [keyword, setKeyword] = useState('')
  const [results, setResults] = useState<MusicItem[]>([])
  const [playingItem, setPlayingItem] = useState<MusicItem | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [notification, setNotification] = useState<{ message: string; type: 'success' | 'error' | 'info' } | null>(null)
  const [pluginUrl, setPluginUrl] = useState('')
  const [pluginName, setPluginName] = useState('')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [lockedItem, setLockedItem] = useState<{ title: string; artist: string } | null>(null)
  /** lockedItem 的自動關閉計時器。重複彈出時要換掉舊的，否則前一個會提早關掉新的 */
  const lockedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /**
   * 已下載的曲目（只有 App 版有清單 —— 網頁版存到哪裡是瀏覽器的事，我們管不到）。
   * 音訊本體在檔案系統，這裡只有 metadata。
   */
  const [downloads, setDownloads] = useState<DownloadedTrack[]>(() => readDownloads())
  /** 正在下載的那一首的 key。一次只下一首：手機頻寬有限，並行只會互相拖慢 */
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null)
  /**
   * 歌詞。lines 已解析（去時間戳、濾掉製作人員名單），index 是目前該高亮哪一行。
   *
   * 不進 localStorage：一首歌的詞取一次約 500ms，而後端對 lyric 本來就有 24 小時
   * 快取，值不到為它再疊一層前端持久化。同一首重播時的 ref 快取夠用了。
   */
  const [lyricLines, setLyricLines] = useState<LyricLine[]>([])
  const [lyricLoading, setLyricLoading] = useState(false)
  /** 上次取詞的曲目 key，避免同一首重複抓（換元素輪播時 playingItem 會重設） */
  const lyricKeyRef = useRef<string>('')
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [currentView, setCurrentView] = useState<'search' | 'plugins' | 'recommend' | 'favorites'>('recommend')
  /**
   * 收藏的曲目。整個 MusicItem 存下來（不只 id）—— 收藏頁要能在沒有搜尋過、
   * 也沒有載入推薦的情況下直接列出並播放，只存 id 的話還得回頭去問音源。
   * 順序就是收藏的先後，收藏頁依這個順序依序播。
   */
  const [favorites, setFavorites] = useState<MusicItem[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_FAVORITES) || '[]')
      return Array.isArray(raw) ? raw : []
    } catch {
      return []
    }
  })
  /** 最近播放（新到舊）。同一首再播會被移到最前面而不是重複一筆 */
  const [recentSongs, setRecentSongs] = useState<MusicItem[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_RECENT) || '[]')
      return Array.isArray(raw) ? raw.slice(0, RECENT_LIMIT) : []
    } catch {
      return []
    }
  })
  /**
   * 記一筆最近播放。在「開始播這首」時就記，而不是等播成功 —— 使用者的認知是
   * 「我點了它」，就算那首當下解析失敗，回頭在最近播放裡再點一次也合理。
   * 同一首重播是移到最前面，不是多一筆。
   */
  const pushRecent = useCallback((item: MusicItem) => {
    if (!item?.id) return
    setRecentSongs(prev => {
      const key = `${item.platform || ''}:${item.id}`
      const next = [item, ...prev.filter(s => `${s.platform || ''}:${s.id}` !== key)]
        .slice(0, RECENT_LIMIT)
      try {
        localStorage.setItem(STORAGE_RECENT, JSON.stringify(next))
      } catch { /* 存不進去也無妨，這輪還是看得到 */ }
      return next
    })
  }, [])

  /**
   * 這一輪的隨機種子。沒有最近播放時，上面那排改放隨機粵語推薦 —— 種子固定在
   * 「這次開 app」，所以同一輪不會在眼皮底下換人，下次開才是另一批。
   */
  const showcaseSeedRef = useRef(Math.floor(Math.random() * 1e9))

  const [isPlaying, setIsPlaying] = useState(false)
  const [pluginToggles, setPluginToggles] = useState<Record<string, boolean>>({})
  const [pluginKey, setPluginKey] = useState(0)
  // 安裝／重新載入音源失敗的原因（預設不自動安裝，所以這只在使用者主動操作後才有值）
  const [pluginError, setPluginError] = useState<string | null>(null)
  const [reloadingPlugin, setReloadingPlugin] = useState(false)
  /** 後端（worker）回報的建置戳記。與 APP_VERSION 不一致就代表只部署了一半 */
  const [serverVersion, setServerVersion] = useState<string | null>(null)
  /** 這份部署有沒有綁 SYNC KV。沒有就不顯示同步區塊（zip 自行部署的情況） */
  const [syncAvailable, setSyncAvailable] = useState(false)
  /** 產生出來的配對碼，顯示給使用者抄到另一台裝置 */
  const [syncCode, setSyncCode] = useState<string | null>(null)
  const [syncInput, setSyncInput] = useState('')
  const [syncBusy, setSyncBusy] = useState(false)
  /** 匯入歌單的進度（「3 / 20」）。純文字清單要逐首搜尋，會跑一陣子 */
  const [importBusy, setImportBusy] = useState(false)
  const [importProgress, setImportProgress] = useState('')
  const [importText, setImportText] = useState('')
  const [searchType, setSearchType] = useState<SearchType>('music')
  const [searchPage, setSearchPage] = useState(1)
  const [hasMore, setHasMore] = useState(true)
  // 推薦頁：分類（粵語／中文／Kpop／歐美）× 排序（最新／熱門）。
  // 分類記在 localStorage：常聽粵語的人不該每次開 app 都要再點一次
  // 宣告在音質設定之前：setQuality 換音質時要作廢已預取的位址（詳見下方註解）
  const prefetchRef = useRef<{ key: string; url: string; source?: string; index: number } | null>(null)

  /** 音質偏好。播放與下載共用，記在 localStorage */
  const [quality, setQualityState] = useState<Quality>(() => {
    const saved = localStorage.getItem(STORAGE_QUALITY) || ''
    if (QUALITIES.some(q => q.value === saved)) return saved as Quality
    return QUALITY_MIGRATION[saved] || DEFAULT_QUALITY
  })
  /**
   * 音質也放進 ref：play() 會被 ended 事件的處理函式呼叫，那個函式只註冊一次，
   * 直接讀 state 會鎖住第一次渲染的值 —— 換了音質之後自動續播還是用舊的。
   */
  const qualityRef = useRef<Quality>(quality)
  qualityRef.current = quality

  const setQuality = (q: Quality) => {
    setQualityState(q)
    localStorage.setItem(STORAGE_QUALITY, q)
    // 已預取的下一首是舊音質解出來的位址，作廢它，否則換了音質下一首還是舊的
    prefetchRef.current = null
    showNotification(t('音質：{label}', { label: QUALITIES.find(x => x.value === q)?.label || q }), 'info')
  }

  const [recommendCategory, setRecommendCategory] = useState<RecommendCategory>(() => {
    const saved = localStorage.getItem(STORAGE_RECOMMEND_CAT) as RecommendCategory | null
    return RECOMMEND_CATEGORIES.some(c => c.value === saved)
      ? (saved as RecommendCategory)
      : DEFAULT_RECOMMEND_CATEGORY
  })
  const [recommendSongs, setRecommendSongs] = useState<MusicItem[]>([])

  /**
   * 推薦頁最上面那排要顯示什麼。
   *   有最近播放 → 就放最近播放
   *   沒有（全新安裝、剛清過資料）→ 隨機挑一批粵語推薦頂上
   * 不然新使用者第一次開 app，上面會是一塊空白 —— 那是最需要給東西看的時候。
   * 粵語是預設分類，它的池子通常已經在快取裡，所以這批是現成的、不必多打網路；
   * 真的沒有才退回目前這個分類的清單。
   */
  const showcaseSongs = useMemo(() => {
    if (recentSongs.length > 0) return recentSongs.slice(0, RECENT_LIMIT)
    const pool = readRecommendCache('cantonese')?.songs || recommendSongs
    if (!pool?.length) return []
    return pickRecommendWindow(pool, `showcase:${showcaseSeedRef.current}`, 0, RECENT_LIMIT)
  }, [recentSongs, recommendSongs])
  /**
   * 目前這批推薦的來源說明，由音源回報（見插件的 getRecommend）。
   * app 自己不知道任何音源用了什麼榜單，所以音源沒給就不顯示。
   */
  const [recommendCaption, setRecommendCaption] = useState('')
  const [recommendLoading, setRecommendLoading] = useState(false)
  // 沒有任何已啟用插件、或插件不提供推薦 → 要能區分於「推薦回空清單」
  const [recommendUnsupported, setRecommendUnsupported] = useState(false)
  // 防止快速切換分類時舊請求晚到覆蓋新分類的狀態
  const recommendReqIdRef = useRef(0)
  // 專輯/歌單詳情頁
  const [albumDetail, setAlbumDetail] = useState<MusicItem | null>(null)
  const [albumTracks, setAlbumTracks] = useState<MusicItem[]>([])
  const [albumLoading, setAlbumLoading] = useState(false)

  /**
   * 播放模式：
   *   auto — 播完自動續播（專輯內依序、其他清單隨機挑一首）
   *   one  — 單曲循環
   *   off  — 播完即停
   */
  const [playMode, setPlayMode] = useState<PlayMode>(() => {
    const saved = localStorage.getItem(STORAGE_PLAY_MODE)
    return PLAY_MODE_ORDER.includes(saved as PlayMode) ? (saved as PlayMode) : 'auto'
  })
  /**
   * 目前的播放佇列：這首歌是從哪個清單點進來的、在第幾位。
   * 用 ref 而非 state：ended 事件的處理函式只註冊一次，讀 state 會拿到舊值。
   * 不靠 item._albumDetail.musicList —— 專輯曲目是經 getAlbumInfo 另外載入的，
   * albumDetail 上的 musicList 可能是空的。
   */
  const queueRef = useRef<PlayQueue>({ list: [], index: -1, order: 'sequential' })
  /**
   * 預取好的下一首播放位址。換歌時若命中就省掉一次網路解析 ——
   * 手機在背景時網路請求最容易失敗，少一步就少一個中斷點。
   *
   * index 必須一起記下來：隨機模式的 pickNextIndex 每次呼叫結果都不同，播完再挑
   * 一次會挑到另一首歌，於是預取的位址與預載進閒置元素的音訊全部作廢（實測推薦頁
   * 幾乎每次都不命中）。而預載是 iOS 鎖屏換歌唯一穩的路徑，不命中就等於沒修。
   */
  /**
   * 實際播放過的曲目堆疊（不含當前這首）。
   * 「上一首」不能用 index-1 —— 隨機模式下清單索引與播放順序無關，
   * 那樣按上一首會跳到另一首沒聽過的歌。要回到真正剛聽過的那首得靠歷史。
   */
  const historyRef = useRef<{ item: MusicItem; index: number }[]>([])
  /** 當前曲目的 ref。play() 要讀「上一首是誰」來推歷史，讀 state 會拿到舊值 */
  const playingItemRef = useRef<MusicItem | null>(null)

  useEffect(() => {
    const initializeState = async () => {
      await waitForPlugins()
      const plugins = pluginManager.getPlugins()
      const toggles: Record<string, boolean> = {}
      for (const p of plugins) {
        toggles[p.name] = pluginManager.isPluginEnabled(p.name)
      }
      setPluginToggles(toggles)
      setPluginKey(k => k + 1)

    }
    initializeState()
  }, [])

  // 取後端的建置戳記。失敗就留 null，UI 顯示「無法取得」而不是假裝一致。
  // 原生 App（APK）沒有後端，這件事不是異常 —— 不去打、也不顯示前後端比對，
  // 否則版本區塊會永遠掛著一個假的「只部署了一半」警示。
  useEffect(() => {
    if (isNative()) {
      setServerVersion(null)
      setSyncAvailable(false)
      return
    }
    fetch('/api/version', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        setServerVersion(d?.worker || 'unknown')
        setSyncAvailable(!!d?.sync)
      })
      .catch(() => setServerVersion(null))
  }, [])

  // 進入推薦頁時自動載入
  useEffect(() => {
    if (currentView === 'recommend' && recommendSongs.length === 0) {
      loadRecommend(recommendCategory)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentView])

  // ended 的處理放在 ref 裡：事件只註冊一次，直接寫閉包會鎖住第一次渲染的
  // playMode 與佇列。每次渲染更新 ref，事件就能讀到最新值。
  const handleEndedRef = useRef<() => void>(() => {})
  handleEndedRef.current = () => {
    setIsPlaying(false)
    setCurrentTime(0)
    // one 由 audio 原生 loop 處理，根本不會發 ended；off 就是播完即停
    if (playMode !== 'auto') return

    const q = queueRef.current
    // 用預取時挑好的那一首，不要重新挑。隨機模式下重挑會挑到另一首歌，
    // 預取的位址與預載進閒置元素的音訊就全白做了 —— 而預載是背景換歌唯一穩的路徑。
    // 佇列可能在這期間被換掉（使用者去搜尋了），所以要驗證那個索引還是同一首歌。
    const pre = prefetchRef.current
    const nextIdx = pre && q.list[pre.index] && queueKey(q.list[pre.index]) === pre.key
      ? pre.index
      : pickNextIndex(q, new Set())
    if (nextIdx < 0) return
    // auto: true —— 下一首若也放不出來，play() 會自己繼續往後跳
    play(q.list[nextIdx], { ...q, index: nextIdx }, { auto: true })
  }

  useEffect(() => {
    const unsubPlay = player.on('play', () => setIsPlaying(true))
    const unsubPause = player.on('pause', () => setIsPlaying(false))
    const unsubTime = player.on('timeupdate', (t: number, d: number) => {
      setCurrentTime(t)
      setDuration(d)
    })
    const unsubEnd = player.on('ended', () => handleEndedRef.current())
    return () => {
      unsubPlay()
      unsubPause()
      unsubTime()
      unsubEnd()
    }
  }, [])

  // 單曲循環交給 audio 原生 loop；模式記在 localStorage，重開仍保留
  useEffect(() => {
    player.setLoop(playMode === 'one')
    localStorage.setItem(STORAGE_PLAY_MODE, playMode)
  }, [playMode])

  /**
   * 換歌時取歌詞。
   *
   * 取詞失敗一律當成「這首沒詞」，不彈通知也不設 errorMessage —— 歌詞是附加
   * 資訊，取不到就不顯示那一區，沒有理由打斷正在聽歌的人。
   *
   * 依 platform::id 判斷是否同一首：雙元素輪播換歌時 playingItem 物件會換，
   * 但重播同一首不該再抓一次。
   */
  useEffect(() => {
    if (!playingItem) {
      setLyricLines([])
      lyricKeyRef.current = ''
      return
    }
    const key = `${playingItem.platform || ''}::${playingItem.id}`
    if (key === lyricKeyRef.current) return
    lyricKeyRef.current = key

    let cancelled = false
    setLyricLines([])
    setLyricLoading(true)
    void (async () => {
      try {
        const plugin = pluginManager.getPlugin(playingItem.platform || '')
        const raw = plugin ? await pluginManager.getLyric(plugin, playingItem) : ''
        if (!cancelled) setLyricLines(parseLrc(raw))
      } catch (e) {
        // 沒詞就是沒詞，不必吵
        console.warn('[lyric] 取歌詞失敗:', e)
        if (!cancelled) setLyricLines([])
      } finally {
        if (!cancelled) setLyricLoading(false)
      }
    })()
    // 換歌時把前一次的請求結果丟掉，否則慢的那個回來會蓋掉新歌的詞
    return () => { cancelled = true }
  }, [playingItem])

  /** 目前該高亮的行。-1 = 還在前奏 */
  const lyricIndex = useMemo(
    () => currentLyricIndex(lyricLines, currentTime),
    [lyricLines, currentTime],
  )

  /** 複製完整歌詞（純文字，不含時間戳與製作人員名單） */
  const copyLyrics = async () => {
    if (lyricLines.length === 0) return
    const text = lyricsToText(lyricLines)
    try {
      // Clipboard API 在 WebView 與 https 頁面都可用；失敗時退到 execCommand
      // （舊 WebView、或非安全來源時 navigator.clipboard 是 undefined）
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      }
      showNotification(t('已複製歌詞'), 'success')
    } catch (e) {
      showNotification(t('複製失敗：{msg}', { msg: e instanceof Error ? e.message : String(e) }), 'error')
    }
  }

  /**
   * MediaSession：告訴作業系統「這是一個音樂播放器」。
   *
   * 這是手機背景播放能不能撐住的關鍵。手機瀏覽器會凍結背景頁面的 JS，而我們
   * 「切下一首」需要 JS 跑起來（挑下一首 → 解析音源 → 設 audio.src）。註冊
   * MediaSession 之後：
   *   - 系統把這個頁面當成活躍的媒體工作階段，較不會被回收
   *   - 鎖定畫面／通知欄／耳機按鈕能直接控制，不必回到瀏覽器
   *   - 上一首／下一首由系統轉發，不依賴頁面自己的計時器
   *
   * metadata 與 positionState 分開更新：前者只在換歌時，後者要跟著進度走。
   */
  useEffect(() => {
    applyMediaMetadata(playingItem)
  }, [playingItem])

  useEffect(() => {
    const ms = navigator.mediaSession
    if (!ms) return
    ms.playbackState = isPlaying ? 'playing' : 'paused'
  }, [isPlaying])

  // 鎖定畫面的進度條。duration 尚未就緒時不要設，否則會丟 TypeError
  useEffect(() => {
    const ms = navigator.mediaSession
    if (!ms?.setPositionState) return
    if (!Number.isFinite(duration) || duration <= 0) return
    try {
      ms.setPositionState({
        duration,
        position: Math.min(currentTime, duration),
        playbackRate: 1,
      })
    } catch { /* 某些瀏覽器對數值範圍較嚴格，設不了就算了 */ }
  }, [currentTime, duration])

  // 系統控制項的處理函式。用 ref 讀最新的 handler，避免每次換歌都重新註冊
  const mediaActionsRef = useRef({
    play: () => {}, pause: () => {}, next: () => {}, prev: () => {}, seek: (_t: number) => {},
  })
  mediaActionsRef.current = {
    play: () => { player.resume(); setIsPlaying(true) },
    pause: () => { player.pause(); setIsPlaying(false) },
    next: () => playNext(),
    prev: () => playPrev(),
    seek: (t: number) => { player.seekTo(t); setCurrentTime(t) },
  }

  /**
   * App 版的原生 MediaSession（core/background，網頁版整段是 no-op）。
   *
   * 為什麼 navigator.mediaSession 不夠：WebView 的 mediaSession 不會產生系統的
   * 媒體通知，vivo／一加這些 ROM 也就不把 App 當音樂播放器 —— 沒有鎖屏控制，
   * 還會在關屏後把 CPU 睡掉，歌與歌的交界過不去（播完一首就停，開屏才續）。
   * 原生側是前台服務 + 真的 MediaSession，這裡只負責兩件事：狀態推過去、
   * 按鍵事件接回來（餵給與 navigator.mediaSession 同一組 mediaActions）。
   */
  const currentTimeRef = useRef(0)
  currentTimeRef.current = currentTime
  useEffect(() => {
    if (!isNative()) return
    if (!playingItem) {
      stopNativeMedia()
      return
    }
    syncNativeMedia({
      title: playingItem.title || '',
      artist: playingItem.artist || '',
      playing: isPlaying,
      positionSec: currentTimeRef.current,
      durationSec: Number.isFinite(duration) ? duration : 0,
    })
  }, [playingItem, isPlaying, duration])

  useEffect(() => {
    if (!isNative()) return
    onNativeControl(({ action, seekTime }) => {
      const a = mediaActionsRef.current
      if (action === 'play') a.play()
      else if (action === 'pause') a.pause()
      else if (action === 'next') a.next()
      else if (action === 'previous') a.prev()
      else if (action === 'seek' && typeof seekTime === 'number') a.seek(seekTime)
    })
  }, [])

  /**
   * 註冊系統控制項（鎖定畫面／通知欄的上一首、播放、下一首）。
   *
   * 依賴 playingItem 而不是只在掛載時註冊一次：系統的「現在播放」工作階段是在
   * 播放真正開始時才建立的，而掛載時還沒有任何曲目。換歌時也可能重建（雙元素輪替
   * 會換掉發聲的元素）。重新註冊是無副作用的，而少了 previoustrack/nexttrack 的
   * handler，鎖定畫面上就不會出現那兩顆箭頭按鈕 —— 寧可多註冊幾次。
   *
   * handler 內容仍透過 mediaActionsRef 轉發，所以呼叫到的永遠是最新的閉包。
   */
  useEffect(() => {
    const ms = navigator.mediaSession
    if (!ms?.setActionHandler) return
    ms.setActionHandler('play', () => mediaActionsRef.current.play())
    ms.setActionHandler('pause', () => mediaActionsRef.current.pause())
    ms.setActionHandler('nexttrack', () => mediaActionsRef.current.next())
    ms.setActionHandler('previoustrack', () => mediaActionsRef.current.prev())
    ms.setActionHandler('seekto', (d: any) => {
      if (typeof d?.seekTime === 'number') mediaActionsRef.current.seek(d.seekTime)
    })
  }, [playingItem])

  // 頁面真正卸載時才清掉 handler。放在換歌的那個 effect 裡會製造一段沒有 handler
  // 的空窗，鎖定畫面的按鈕會閃掉。
  useEffect(() => () => {
    const ms = navigator.mediaSession
    if (!ms?.setActionHandler) return
    for (const action of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekto'] as const) {
      try { ms.setActionHandler(action, null) } catch { /* 忽略不支援的動作 */ }
    }
  }, [])

  const cyclePlayMode = () => {
    setPlayMode(prev => {
      const next = PLAY_MODE_ORDER[(PLAY_MODE_ORDER.indexOf(prev) + 1) % PLAY_MODE_ORDER.length]
      showNotification(t(PLAY_MODE_LABEL[next]), 'info')
      return next
    })
  }

  /**
   * 搜尋。type 可即時指定 —— 切換「歌曲／專輯」時要立刻用新的類型重搜，
   * 而 setSearchType 要等下一次 render 才生效，這裡讀 state 會拿到舊值。
   */
  const search = useCallback(async (
    pageNum: number = 1, append = false, type?: SearchType,
  ) => {
    if (!keyword.trim()) return
    const useType = type ?? searchType
    if (pageNum === 1) {
      setLoading(true)
      setResults([])
      setErrorMessage(null)
      setHasMore(true)
    } else {
      setLoadingMore(true)
    }
    
    // 確保插件已初始化
    const ready = await waitForPlugins()
    if (!ready) {
      setLoading(false)
      setLoadingMore(false)
      setErrorMessage(t('插件尚未載入，請稍後再試。'))
      return
    }
    
    try {
      let newResults: any[] = []
      const enabledPlugins = pluginManager.getEnabledPlugins()
      console.log('[App] Searching page:', pageNum, 'plugins:', enabledPlugins.map(p => p.name))
      
      for (const plugin of enabledPlugins) {
        try {
          const pluginResults = await pluginManager.searchForPlugin(plugin.name, keyword, useType, pageNum)
          if (pluginResults && pluginResults.length > 0) {
            newResults = newResults.concat(pluginResults)
            console.log('[App] Plugin results from', plugin.name, 'page', pageNum, ':', pluginResults.length)
          }
        } catch (e) {
          console.error('[App] Plugin search failed:', plugin.name, e)
        }
      }
      
      if (append) {
        setResults(prev => prev.concat(newResults))
      } else {
        setResults(newResults)
      }
      
      // 判斷是否還有更多結果（每頁結果少於預期 → 沒有更多了）
      if (newResults.length < 20) {
        setHasMore(false)
      }
      
      if (pageNum === 1 && newResults.length === 0) {
        setErrorMessage(t('沒有找到關鍵字「{keyword}」的搜尋結果。', { keyword }))
      }
    } catch (e: any) {
      const msg = t('搜尋失敗: {msg}', { msg: e.message || String(e) })
      console.error('Search error:', e)
      setErrorMessage(msg)
      showNotification(msg, 'error')
    } finally {
      setLoading(false)
      setLoadingMore(false)
    }
  }, [keyword, searchType, pluginManager])

  /**
   * 下載。與播放同一條路：先問音源要 URL，再把資料抓下來存檔。
   * 不含任何平台判斷；存到哪裡、怎麼存由 core/downloads 依宿主決定
   * （APK 寫進檔案系統並留清單，網頁走瀏覽器另存）。
   */
  const handleDownload = async (item: MusicItem) => {
    const platform = item.platform || ''
    const plugin = pluginManager.getPlugin(platform)
    if (!plugin) {
      showNotification(t('找不到音源「{platform}」，請到「設置」頁安裝', { platform: platform || '?' }), 'error')
      return
    }
    const key = downloadKey(platform, item.id)
    if (downloadingKey) {
      showNotification(t('已有一首在下載，請稍候'), 'info')
      return
    }
    setDownloadingKey(key)
    // 失敗重試（502 通常是暫時性上游錯誤，重試一次即可）
    const attempts = [1, 2]
    try {
      for (const attempt of attempts) {
        try {
          const media = await pluginManager.getMediaSource(plugin, item, quality)
          if (!media?.url) throw new Error(t('音源沒有回傳可下載的 URL'))
          // 原生模式直抓（沒有後端可代抓，WebView 也允許跨域）
          const response = await fetch(viaProxy(media.url))
          if (!response.ok) {
            const msg = `HTTP ${response.status}`
            if (attempt < attempts.length) {
              await new Promise(r => setTimeout(r, 800))
              continue
            }
            throw new Error(msg)
          }
          const contentType = response.headers.get('content-type') || ''
          const data = await response.arrayBuffer()
          const saved = await saveTrack({
            key,
            title: item.title || t('未知曲目'),
            artist: item.artist || '',
            // 記錄音源實際給的音質，不是使用者要求的 —— 沒有高音質版本時會降級
            bitrate: media.bitrate,
            data,
            contentType,
          })
          if (saved) {
            setDownloads(readDownloads())
            showNotification(
              t('已下載：{title}', { title: saved.title }) + (saved.bitrate ? ` · ${saved.bitrate} kbps` : ''),
              'success',
            )
          } else {
            showNotification(t('已開始下載'), 'success')
          }
          return
        } catch (e) {
          if (attempt >= attempts.length) throw e
          await new Promise(r => setTimeout(r, 800))
        }
      }
    } catch (e) {
      console.error('Download failed:', e)
      const msg = e instanceof Error ? e.message : String(e)
      if (/Not authorized|1005/i.test(msg) || /Failed to get media/i.test(msg)) {
        showLocked(item)
        return
      }
      showNotification(t('下載失敗: {msg}', { msg }), 'error')
    } finally {
      setDownloadingKey(null)
    }
  }

  /**
   * 「這首沒有可用音源」的提示。3 秒自動關 —— 使用者不必為了一首放不出來的歌
   * 多按一下，而且這個提示只是說明，不需要任何決定。
   *
   * 它刻意只在**使用者主動點**某首歌時出現。自動續播遇到無源曲目是直接跳下一首
   * （見 play() 的 auto 分支），不彈任何東西 —— 續播中途蹦出視窗才是真的擾人。
   * 彈窗本身也不會影響音訊：它只是覆蓋層，正在播的歌繼續播。
   */
  /** 把已下載的檔案交給系統分享面板，使用者自己決定存去哪 */
  const exportDownload = async (track: DownloadedTrack) => {
    try {
      await exportTrack(track)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // 使用者自己取消分享面板不是錯誤，不要報成失敗
      if (/cancel/i.test(msg)) return
      showNotification(t('匯出失敗：{msg}', { msg }), 'error')
    }
  }

  /** 刪掉下載的檔案與清單裡那一筆 */
  const removeDownload = async (track: DownloadedTrack) => {
    try {
      await deleteTrack(track)
      setDownloads(readDownloads())
      showNotification(t('已刪除：{title}', { title: track.title }), 'success')
    } catch (e) {
      showNotification(t('刪除失敗: {msg}', { msg: e instanceof Error ? e.message : String(e) }), 'error')
    }
  }

  const showLocked = (item: { title?: string; artist?: string }) => {
    if (lockedTimerRef.current) clearTimeout(lockedTimerRef.current)
    setLockedItem({ title: item.title || '', artist: item.artist || '' })
    lockedTimerRef.current = setTimeout(() => {
      setLockedItem(null)
      lockedTimerRef.current = null
    }, 3000)
  }

  const showNotification = (message: string, type: 'success' | 'error' | 'info') => {
    setNotification({ message, type })
    setTimeout(() => setNotification(null), 3000)
  }

  /**
   * 預取下一首的播放位址。
   *
   * 為什麼需要：手機切到背景（或鎖屏）後瀏覽器會凍結頁面的 JS 與網路，而換歌
   * 需要「挑下一首 → 解析音源 → 設 audio.src」。解析那步要打網路，正是背景中
   * 最容易失敗的環節 —— 失敗就停在那裡，使用者看到的就是「播幾首就不動了」。
   * 提前在前一首還在播時把位址拿好，換歌時就只剩設定 src 這個純本地動作。
   */
  const prefetchNext = async () => {
    if (playMode !== 'auto') return
    const q = queueRef.current
    const nextIdx = pickNextIndex(q, new Set())
    if (nextIdx < 0) return
    const next = q.list[nextIdx]
    if (!next) return
    const key = queueKey(next)
    if (prefetchRef.current?.key === key) return
    try {
      const plugin = pluginManager.getPlugin(next.platform || '')
      if (!plugin) return
      const media = await pluginManager.getMediaSource(plugin, next, qualityRef.current)
      if (media?.url) {
        prefetchRef.current = { key, url: media.url, source: media.source, index: nextIdx }
        // 光是拿到 URL 還不夠 —— 還要把它載進播放器閒置的那個 audio 元素。
        // 鎖屏換歌時只對已載好的元素呼叫 play()，不動 src 也不碰網路，
        // 這是 iOS 背景續播唯一穩的做法（詳見 player.ts 開頭）
        player.preload(media.url)
      }
    } catch {
      // 預取失敗不是問題，換歌時會正常走一次解析
      prefetchRef.current = null
    }
  }

  /**
   * 播放。播放器只做一件事：問音源要一個可播的 URL，然後播。
   * 這裡刻意沒有任何平台名稱的判斷 —— 音源怎麼解析、要不要跨源救援、
   * 要不要簽名，全是插件（與其後端）的事，加新音源不必改這個函式。
   *
   * opts.auto     這次播放是自動續播觸發的（而非使用者點的）
   * opts.skip     本輪已知播不出來的索引，跨遞迴共用同一個 Set
   * opts.exclude  這首歌已知播不出來的子音源，換源重試時累積
   *
   * 另見 prefetchNext()：換歌時會盡量用預取好的位址，少一次網路往返。
   */
  const play = async (
    item: MusicItem,
    queue?: PlayQueue,
    opts?: { auto?: boolean; skip?: Set<number>; exclude?: string[]; skipHistory?: boolean },
  ) => {
    // 必須是這個函式的第一個同步動作。使用者點下曲目時這裡還在手勢的同步階段，
    // 一旦 await 過去手勢就過期了 —— 而 iOS 要求每個 audio 元素的首次播放來自
    // 手勢，第二個元素沒在這裡解鎖，之後在背景就永遠喚不起來。
    player.unlock()

    const prevQueue = queueRef.current
    const prevItem = playingItemRef.current
    if (queue) queueRef.current = queue
    const auto = opts?.auto ?? false
    const skip = opts?.skip ?? new Set<number>()
    const exclude = opts?.exclude ?? []
    // 換到不同曲目時把前一首推進歷史。exclude 非空代表是同一首換子源重試，
    // skipHistory 代表這次本身就是回退 —— 兩種都不該記錄。
    if (
      !opts?.skipHistory && exclude.length === 0 && prevItem
      && queueKey(prevItem) !== queueKey(item)
    ) {
      historyRef.current.push({ item: prevItem, index: prevQueue.index })
      // 只留最近 50 首，避免長時間播放後無上限成長
      if (historyRef.current.length > 50) historyRef.current.shift()
    }
    setPlayingItem(item)
    playingItemRef.current = item
    pushRecent(item)
    // 這次實際用的是哪個子源。要在 catch 裡讀，所以宣告在 try 外面
    let usedSource: string | undefined
    try {
      const platform = item.platform || ''
      const plugin = pluginManager.getPlugin(platform)
      if (!plugin) {
        showNotification(t('找不到音源「{platform}」，請到「設置」頁安裝', { platform: platform || '?' }), 'error')
        return
      }
      // 若這首正是先前預取過的，直接用那個 URL，省掉一次網路往返。
      // 手機切到背景後 JS 與網路都會被節流，換歌時能少一個網路步驟就少一個失敗點。
      const prefetched = exclude.length === 0 && prefetchRef.current?.key === queueKey(item)
        ? prefetchRef.current
        : null
      let media: { url: string; source?: string } | null = null
      let mediaError: unknown = null
      if (prefetched) {
        media = { url: prefetched.url, source: prefetched.source }
      } else {
        try {
          media = await pluginManager.getMediaSource(
            plugin,
            exclude.length > 0 ? { ...item, _exclude: exclude } : item,
            qualityRef.current,
          )
        } catch (err) {
          mediaError = err
        }
      }
      // 異源 ID 播放救援：若曲目來自跨源推薦或舊收藏導致原 ID 在當前音源失效，
      // 以歌名＋歌手在當前音源重新搜尋匹配曲目再取得播放網址
      if (!media?.url && exclude.length === 0 && typeof plugin.search === 'function' && item.title) {
        try {
          const searchKw = [item.title, item.artist].filter(Boolean).join(' ')
          const candidates = await pluginManager.searchForPlugin(plugin.name, searchKw, 'music', 1)
          const normTitle = normalizeTitle(item.title)
          const normArtist = normalizeTitle(item.artist)
          const top = candidates.slice(0, 5)
          const matched =
            top.find(c => normalizeTitle(c.title) === normTitle && (!normArtist || !c.artist || normalizeTitle(c.artist).includes(normArtist) || normArtist.includes(normalizeTitle(c.artist))))
            || top.find(c => normalizeTitle(c.title) === normTitle)
            || top.find(c => {
              const ct = normalizeTitle(c.title)
              const ca = normalizeTitle(c.artist)
              const titleOk = !!normTitle && !!ct && (ct.includes(normTitle) || normTitle.includes(ct))
              const artistOk = !normArtist || !ca || ca.includes(normArtist) || normArtist.includes(ca)
              return titleOk && artistOk
            })
          if (matched) {
            const rescued = await pluginManager.getMediaSource(plugin, matched, qualityRef.current)
            if (rescued?.url) {
              media = rescued
              mediaError = null
            }
          }
        } catch (rescueErr) {
          console.warn(`[play] 異源重搜救援失敗 (${item.title}):`, rescueErr)
        }
      }
      prefetchRef.current = null
      if (!media?.url) {
        if (mediaError) throw mediaError
        throw new Error(t('音源沒有回傳可播放的 URL'))
      }
      usedSource = media.source || item.subSource

      // 播放前就把 metadata 設好 —— Android 是在取得 audio focus 的那一刻讀它，
      // 等 React effect 跑就太晚了（詳見 applyMediaMetadata）
      applyMediaMetadata(item)
      await player.play(media.url)
      setIsPlaying(true)
      // 開始播了才預取下一首 —— 播放本身優先，預取只是背景準備
      void prefetchNext()
    } catch (e: any) {
      const errMsg = e?.message || e || ''
      console.error(`[play] ${item.title} 失敗:`, errMsg)

      // 音源給了 URL 但實際播不出來（CDN 對該地區回 403、容器格式不支援…）→
      // 排除這個子源，請音源換一個再試同一首歌。這是伺服器端看不到的失敗，
      // 它那邊只知道「解析成功」。
      if (usedSource && !exclude.includes(usedSource) && exclude.length < MAX_SOURCE_RETRY) {
        const nextExclude = [...exclude, usedSource]
        console.log(`[play] 子源 ${usedSource} 播不出來，排除後重試：${item.title}`)
        return await play(item, undefined, { auto, skip, exclude: nextExclude })
      }

      const q = queueRef.current
      if (q.index >= 0) skip.add(q.index)

      // 自動續播中遇到播不出來的歌 → 跳過它繼續，不要讓整輪停在一首壞歌上。
      // （這是先前的 bug：非專輯曲目一失敗就彈窗並停止播放）
      if (auto && skip.size <= MAX_AUTO_SKIP) {
        const nextIdx = pickNextIndex(q, skip)
        if (nextIdx >= 0) {
          const next = q.list[nextIdx]
          console.log(`[play] 跳過無源曲目，改播：${next.title}`)
          return await play(next, { ...q, index: nextIdx }, { auto: true, skip })
        }
      }

      if (auto) {
        // 跳不動了才收手，並說清楚為什麼停下來
        showNotification(
          skip.size > MAX_AUTO_SKIP
            ? t('連續 {n} 首無可用音源，已停止續播', { n: skip.size })
            : t('清單裡沒有其他可播的曲目了'),
          'error',
        )
        setIsPlaying(false)
        return
      }

      // 使用者自己點的那首放不出來 → 明確告知（3 秒自動關），不要默默跳走
      showLocked(item)
    }
  }

  const togglePlay = () => {
    // 先問「現在是暫停嗎」，再 toggle。不能 toggle 完才讀狀態：play() 是非同步的，
    // 剛換到還沒緩衝好的音源時當下讀到的還不是最終狀態，按鈕就會顯示錯。
    const willPlay = player.paused
    player.toggle()
    setIsPlaying(willPlay)
  }

  /** 下一首。鎖定畫面／耳機按鈕會呼叫，UI 也可用 */
  const playNext = () => {
    const q = queueRef.current
    const nextIdx = pickNextIndex(q, new Set())
    if (nextIdx < 0) return
    play(q.list[nextIdx], { ...q, index: nextIdx }, { auto: true })
  }

  /**
   * 上一首。從播放歷史回退，而不是用清單索引 —— 隨機模式下索引與實際播放
   * 順序無關。沒有歷史時把當前這首重頭播（與一般播放器的行為一致）。
   */
  const playPrev = () => {
    const prev = historyRef.current.pop()
    if (!prev) {
      player.seekTo(0)
      setCurrentTime(0)
      return
    }
    const q = queueRef.current
    // skipHistory：這次是回退，不要把當前這首又推進歷史，否則會在兩首之間打轉
    play(prev.item, { ...q, index: prev.index }, { auto: true, skipHistory: true })
  }

  /** 點進度條跳轉（音源端點支援 Range，可直接 seek） */
  /**
   * 跳到指定秒數。UI 只負責算出「使用者要跳到哪」，命中率與座標換算是它的事 ——
   * 這裡不碰 DOM 事件，拖曳、點擊、以後接鎖屏的 seek 動作都能共用同一個入口。
   * 立刻同步 currentTime 是為了讓畫面不等 timeupdate 就跟上。
   */
  const seekTo = (seconds: number) => {
    if (!Number.isFinite(seconds)) return
    const target = Math.max(0, duration > 0 ? Math.min(seconds, duration) : seconds)
    player.seekTo(target)
    setCurrentTime(target)
    // 原生 MediaSession 的進度是靠播放速率外推的，跳轉要主動校正一次，
    // 鎖屏上的進度條才不會漂
    if (isNative() && playingItem) {
      syncNativeMedia({
        title: playingItem.title || '', artist: playingItem.artist || '',
        playing: isPlaying, positionSec: target,
        durationSec: Number.isFinite(duration) ? duration : 0,
      })
    }
  }

  const loadMore = async () => {
    const nextPage = searchPage + 1
    setSearchPage(nextPage)
    await search(nextPage, true)
  }

  /**
   * 載入推薦。一個分類一份榜單，推薦是音源的能力（逐一問已啟用的插件要），
   * 沒裝音源就沒有推薦 —— 這樣才與「播放器不認識來源」一致。
   *
   * 策略是 stale-while-revalidate：有快取就**立刻**顯示、完全不轉圈，同時在背景
   * 抓新的；沒快取才真的等。為什麼值得：榜單本身一天才變一次，而取一次的代價很高
   * （APK 沒有後端，粵語那份叱咤榜要由裝置直抓 2.4MB，手機網路上是好幾秒），
   * 之前每次開 app、每次切分類都在付這筆。現在切分類是瞬間的。
   */
  const loadRecommend = useCallback(async (
    category: RecommendCategory,
    opts: { force?: boolean } = {},
  ) => {
    const reqId = ++recommendReqIdRef.current
    const seed = readRecommendSeed(category)
    setRecommendCategory(category)
    localStorage.setItem(STORAGE_RECOMMEND_CAT, category)
    setRecommendUnsupported(false)

    // force 也照樣讀快取：快取存的是**池子**，刷新第一件事就是從它重洗出另一批，
    // 使用者按下去就看到新清單，不必等網路（背景照樣去抓新的池子）。
    const hit = readRecommendCache(category)
    // 太舊的快取不拿來墊檔（當作沒有），但它的存在本身不影響要不要重抓
    const cached = hit && hit.usable ? hit : null
    if (cached && opts.force) {
      // 刷新：就地換一批。池子夠大時每次挑出來的 80 首都不一樣
      setRecommendSongs(pickRecommendWindow(cached.songs, category, seed))
      setRecommendCaption(cached.caption || '')
      setRecommendLoading(false)
      // 不 return：順手在背景抓一份新池子，下次刷新的素材更新
    } else if (cached) {
      setRecommendSongs(pickRecommendWindow(cached.songs, category, seed))
      setRecommendCaption(cached.caption || '')
      setRecommendLoading(false)
      // 還在最小間隔內、沒跨日且啟用音源未變動 → 手上這份就是該顯示的，不必再打上游
      if (!cached.shouldRevalidate) return
      // 失敗就繼續用舊的，總比空白好
    } else {
      // 沒快取才清空並轉圈。切分類時若留著上一個分類的歌，
      // 使用者會看到錯的清單，點下去播的也是那一首
      setRecommendSongs([])
      setRecommendCaption('')
      setRecommendLoading(true)
    }

    try {
      await waitForPlugins()
      if (reqId !== recommendReqIdRef.current) return
      const enabled = pluginManager.getEnabledPlugins()
      if (enabled.length === 0) {
        if (!cached) setRecommendUnsupported(true)
        return
      }
      let songs: MusicItem[] = []
      let caption = ''
      let supported = false

      // 第 1 層：逐一呼叫已啟用插件的 getRecommend
      for (const plugin of enabled) {
        if (reqId !== recommendReqIdRef.current) return
        try {
          const res = await pluginManager.getRecommendForPlugin(
            plugin.name, category, RECOMMEND_POOL, seed,
          )
          if (res === null) continue  // 該插件不提供推薦
          supported = true
          songs = songs.concat(res.songs)
          // 第一個有給說明的音源說了算。多個音源同時提供推薦時硬要合併說明只會很亂
          if (!caption && res.caption) caption = res.caption
        } catch (e) {
          console.error(`[recommend] ${plugin.name} 失敗:`, e)
        }
      }
      songs = dedupeRecommendSongs(songs)

      // 第 2 層：優先使用已啟用音源自身的 search() 探索（確保每首歌皆有該新音源原生可播 ID，網頁與 APK 一致）
      if (songs.length === 0) {
        const queries = RECOMMEND_FALLBACK_QUERIES[category] || RECOMMEND_FALLBACK_QUERIES.hot
        const searchablePlugins = enabled.filter(p => typeof p.search === 'function')
        if (searchablePlugins.length > 0 && queries.length > 0) {
          const dayBucket = rotateBucketOf(Date.now())
          const maxQueries = Math.min(4, queries.length)
          const pickedQueries: string[] = []
          for (let i = 0; i < maxQueries; i++) {
            const q = queries[(dayBucket + seed + i) % queries.length]
            if (!pickedQueries.includes(q)) pickedQueries.push(q)
          }
          const searchBuckets: MusicItem[][] = []
          let nonEmptyBuckets = 0
          for (const q of pickedQueries) {
            for (const plugin of searchablePlugins) {
              if (reqId !== recommendReqIdRef.current) return
              try {
                const found = await pluginManager.searchForPlugin(plugin.name, q, 'music', 1)
                if (found.length > 0) {
                  searchBuckets.push(found)
                  nonEmptyBuckets++
                }
              } catch (e) {
                console.warn(`[recommend] 搜尋探索 "${q}" (${plugin.name}) 失敗:`, e)
              }
            }
            if (nonEmptyBuckets >= 2 && interleaveRecommendBuckets(searchBuckets).length >= 40) break
          }
          songs = interleaveRecommendBuckets(searchBuckets)
          if (songs.length > 0) {
            supported = true
            const catLabel = RECOMMEND_CATEGORIES.find(c => c.value === category)?.label || category
            caption = t('由當前音源依「{label}」關鍵字探索', { label: t(catLabel) })
          }
        }
      }

      // 第 3 層：最後保底 — 網頁版後端 /api/recommend（當音源既無 getRecommend 又搜尋無結果時兜底顯示榜單）
      if (songs.length === 0 && !isNative()) {
        if (reqId !== recommendReqIdRef.current) return
        try {
          const resp = await fetch(
            `/api/recommend?cat=${encodeURIComponent(category)}&limit=${RECOMMEND_POOL}&seed=${seed}`,
          )
          if (resp.ok) {
            const payload: any = await resp.json()
            const list: MusicItem[] = Array.isArray(payload) ? payload : (payload?.data || [])
            if (list.length > 0) {
              const targetPlatform = enabled[0].name
              songs = dedupeRecommendSongs(
                list.map(item => ({
                  ...item,
                  platform: targetPlatform,
                })),
              )
              if (!caption && typeof payload?.caption === 'string') caption = payload.caption
              supported = true
            }
          }
        } catch (e) {
          console.warn('[recommend] 後端備援失敗:', e)
        }
      }

      if (reqId !== recommendReqIdRef.current) return
      if (!supported) {
        supported = enabled.some(
          p => typeof (p as any).getRecommend === 'function' || typeof p.search === 'function',
        )
      }

      // 抓到東西才覆蓋畫面與快取。空結果不要蓋掉手上可用的舊清單。
      // 存進快取的是**整個池子**，畫面顯示的是從它挑出的那 80 首。
      if (songs.length > 0) {
        setRecommendSongs(pickRecommendWindow(songs, category, seed))
        setRecommendCaption(caption)
        writeRecommendCache(category, songs, caption)
      } else if (!cached) {
        setRecommendSongs(songs)
        setRecommendCaption(caption)
      }
      if (!cached || songs.length > 0) setRecommendUnsupported(!supported)
    } catch (e) {
      if (reqId !== recommendReqIdRef.current) return
      console.error('Load recommend failed:', e)
      // 有舊清單就留著，只在完全沒東西可顯示時才報錯給使用者
      if (!cached) {
        setRecommendSongs([])
        showNotification(t('載入推薦失敗: {msg}', { msg: e instanceof Error ? e.message : String(e) }), 'error')
      }
    } finally {
      if (reqId === recommendReqIdRef.current) {
        setRecommendLoading(false)
      }
    }
  }, [])

  // 切換分類。同一個分類已顯示著結果就不重打
  const switchRecommendCategory = (category: RecommendCategory) => {
    if (category === recommendCategory && recommendSongs.length > 0) return
    loadRecommend(category)
  }

  /**
   * 刷新 = 換一批歌，而且是**按下去就換**。
   *
   * 種子加一後，loadRecommend 會先從手上的池子重洗出另外 80 首（不打網路、
   * 不轉圈），再順手在背景抓新池子。這樣換批不依賴音源版本也不依賴網路 ——
   * 之前把換批交給音源（傳 seed 讓它換），舊音源直接忽略，使用者按了毫無反應。
   */
  const refreshRecommend = () => {
    bumpRecommendSeed(recommendCategory)
    return loadRecommend(recommendCategory, { force: true })
  }

  // 點擊項目：歌曲直接播放，專輯/歌單展開詳情
  /**
   * 收藏用的鍵。刻意與播放佇列的 queueKey 同一套（platform + id）——
   * 兩邊要是各用各的判斷，就會出現「收藏頁顯示已收藏、搜尋頁顯示沒收藏」。
   */
  const favoriteKeys = useMemo(
    () => new Set(favorites.map(f => `${f.platform || ''}::${f.id}`)),
    [favorites],
  )

  const isFavorite = (item: MusicItem) => favoriteKeys.has(`${item.platform || ''}::${item.id}`)

  const toggleFavorite = (item: MusicItem) => {
    const key = `${item.platform || ''}::${item.id}`
    setFavorites(prev => {
      const exists = prev.some(f => `${f.platform || ''}::${f.id}` === key)
      // 新收藏的放最後，維持「收藏的先後」就是播放順序
      const next = exists
        ? prev.filter(f => `${f.platform || ''}::${f.id}` !== key)
        : [...prev, item]
      try {
        localStorage.setItem(STORAGE_FAVORITES, JSON.stringify(next))
      } catch (e) {
        console.error('[favorites] 寫入失敗:', e)
      }
      showNotification(exists ? t('已取消收藏') : t('已收藏「{title}」', { title: item.title }), 'info')
      return next
    })
  }

  /**
   * 匯出收藏成 Markdown。
   *
   * 格式刻意做成人看得懂的清單，任何文字編輯器、筆記軟體、聊天視窗都能直接用 ——
   * 這是「越通用越好」的意思。檔尾另外藏一段 HTML 註解裡的精簡 JSON：Markdown
   * 算繪時看不到，但本站匯入時能直接還原（含 id 與子音源），不必逐首重新搜尋。
   * 兩者並存 = 給人看的通用格式 + 給程式看的精確還原，不必二選一。
   */
  const exportFavorites = async () => {
    if (favorites.length === 0) {
      showNotification(t('還沒有收藏可以匯出'), 'error')
      return
    }
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const when = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
    const lines = [
      `# WhyMusic ${t('收藏')}`,
      '',
      t('匯出時間：{when}', { when }),
      t('共 {n} 首', { n: favorites.length }),
      '',
      ...favorites.map((f, i) => `${i + 1}. ${f.title || t('未知曲目')} — ${f.artist || t('未知歌手')}`),
      '',
      '<!-- whymusic:favorites:v1',
      // 欄位縮成單字母：這段是給程式看的，沒必要佔滿檔案
      JSON.stringify(favorites.map(f => ({
        t: f.title, a: f.artist, b: f.album,
        p: f.platform, i: f.id, s: f.subSource,
        c: f.picId, l: f.lyricId, w: f.artwork, d: f.duration,
      }))),
      '-->',
      '',
    ]
    try {
      await exportTextFile(
        `whymusic-${t('收藏')}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.md`,
        lines.join('\n'),
      )
      showNotification(t('已匯出 {n} 首', { n: favorites.length }), 'success')
    } catch (e: any) {
      showNotification(t('匯出失敗：{msg}', { msg: e?.message || e }), 'error')
    }
  }

  /**
   * 匯入歌單到收藏。
   *
   * 兩條路：
   *   1) 檔尾有本站的 JSON 註解 → 直接還原，精確且不必連網
   *   2) 沒有 → 當成純文字清單逐行解析，再用音源搜尋把每首找回來。這條路才是
   *      重點：別人給你的一串「歌名 - 歌手」、從別的軟體匯出的清單都能吃進來。
   *
   * 搜尋是循序做的，不並發：上游按 IP 限流，一次噴幾十個請求容易被擋，而使用者
   * 寧可等幾秒也不要匯入一半失敗。
   */
  const importFavorites = async (text: string) => {
    const raw = String(text || '').trim()
    if (!raw) {
      showNotification(t('請先貼上歌單內容或選擇檔案'), 'error')
      return
    }

    const addAll = (items: MusicItem[]) => {
      let added = 0
      setFavorites(prev => {
        const seen = new Set(prev.map(f => `${f.platform || ''}::${f.id}`))
        const next = [...prev]
        for (const it of items) {
          const key = `${it.platform || ''}::${it.id}`
          if (seen.has(key)) continue
          seen.add(key)
          next.push(it)
          added++
        }
        try {
          localStorage.setItem(STORAGE_FAVORITES, JSON.stringify(next))
        } catch (e) {
          console.error('[favorites] 寫入失敗:', e)
        }
        return next
      })
      return added
    }

    // ── 路徑 1：本站匯出的檔案 ──
    const embedded = raw.match(/<!--\s*whymusic:favorites:v1\s*([\s\S]*?)-->/)
    if (embedded) {
      try {
        const parsed = JSON.parse(embedded[1].trim())
        const items: MusicItem[] = parsed.map((x: any) => ({
          id: String(x.i), title: x.t || '', artist: x.a || '', album: x.b || '',
          platform: x.p || FALLBACK_PLATFORM, subSource: x.s || '',
          picId: x.c || '', lyricId: x.l || '', artwork: x.w || '',
          duration: x.d || 0, type: 'music',
        }))
        const added = addAll(items)
        showNotification(
          added > 0 ? t('已匯入 {n} 首（檔案內含完整資料）', { n: added }) : t('這些曲目都已經在收藏裡'),
          'success',
        )
        return
      } catch (e) {
        console.error('[import] 內嵌資料解析失敗，改用文字解析:', e)
      }
    }

    // ── 路徑 2：純文字清單 ──
    const plugin = pluginManager.getEnabledPlugins()[0]
    if (!plugin) {
      showNotification(t('純文字歌單需要音源才能比對，請先安裝音源'), 'error')
      return
    }
    const sourceName = plugin.name

    const entries: { title: string; artist: string }[] = []
    for (const line of raw.split('\n')) {
      let s = line.trim()
      if (!s) continue
      if (s.startsWith('#')) continue                    // 標題
      if (s.startsWith('<!--') || s.startsWith('-->')) continue
      if (/^(匯出時間|导出时间|共\s*\d+\s*首)/.test(s)) continue
      s = s.replace(/^\s*(?:\d+\s*[.)、]|[-*+•])\s*/, '')  // 編號或項目符號
      if (!s) continue
      // 常見的分隔：破折號、連字號、tab、by
      const m = s.split(/\s+[—–]\s+|\s+-\s+|\t+|\s+by\s+/i)
      const title = (m[0] || '').trim()
      const artist = (m[1] || '').trim()
      if (title) entries.push({ title, artist })
      if (entries.length >= 200) break                   // 上限，別讓人貼一整本書進來
    }
    if (entries.length === 0) {
      showNotification(t('看不出這份內容裡有歌曲'), 'error')
      return
    }

    setImportBusy(true)
    setImportProgress(`0 / ${entries.length}`)
    const found: MusicItem[] = []
    const missing: string[] = []
    try {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]
        setImportProgress(`${i + 1} / ${entries.length}`)
        try {
          // 用 searchForPlugin 而不是自己呼叫插件：它會補上 platform，
          // 而收藏的判斷鍵就是 platform + id，少了它會變成 undefined::123
          const list = await pluginManager.searchForPlugin(
            sourceName, [e.title, e.artist].filter(Boolean).join(' '), 'music', 1,
          )
          const wantT = normalizeTitle(e.title)
          const wantA = normalizeTitle(e.artist)
          const hit = list.find(c => {
            const ct = normalizeTitle(c.title)
            if (!ct || (ct !== wantT && !ct.startsWith(wantT) && !wantT.startsWith(ct))) return false
            if (!wantA) return true
            const ca = normalizeTitle(c.artist)
            return !ca || ca.includes(wantA) || wantA.includes(ca)
          })
          if (hit) found.push(hit)
          else missing.push(e.artist ? `${e.title} — ${e.artist}` : e.title)
        } catch {
          missing.push(e.artist ? `${e.title} — ${e.artist}` : e.title)
        }
      }
      const added = addAll(found)
      // 明確講出找不到的那幾首。只說「匯入了 8 首」的話，使用者不知道少了什麼
      const tail = missing.length > 0
        ? t('，{n} 首找不到：{names}', { n: missing.length, names: missing.slice(0, 3).join('、') + (missing.length > 3 ? '…' : '') })
        : ''
      showNotification(t('已匯入 {n} 首', { n: added }) + tail, missing.length > 0 ? 'info' : 'success')
    } finally {
      setImportBusy(false)
      setImportProgress('')
    }
  }

  const handleItemClick = (item: MusicItem) => {
    if (item.type === 'album' || item.type === 'sheet') {
      // 專輯/歌單：顯示專輯詳情
      setAlbumDetail(item)
      // 如果後端已經返回 musicList，直接使用
      const tracks = item.musicList || []
      setAlbumTracks(tracks)
      if (tracks.length === 0) {
        // 需要從後端載入
        loadAlbumTracks(item)
      }
    } else {
      // 歌曲：連同它所在的清單一起傳入，播完才知道要接什麼。
      // 搜尋結果依序播（使用者看到的順序就是播放順序）；推薦頁隨機
      // （那是一份千首的榜單，依序播會永遠繞在前幾首）。
      // 收藏頁依序播 —— 那是使用者自己一首一首挑出來的清單，順序有意義，
      // 隨機跳會讓「我想從頭聽一遍我收藏的歌」變成做不到的事。
      const source = currentView === 'recommend'
        ? { list: recommendSongs, order: 'shuffle' as PlayOrder }
        : currentView === 'favorites'
          ? { list: favorites, order: 'sequential' as PlayOrder }
          : { list: results, order: 'sequential' as PlayOrder }
      const index = source.list.findIndex(s => s.id === item.id && s.platform === item.platform)
      play(item, {
        list: source.list,
        index: index >= 0 ? index : 0,
        order: source.order,
      })
    }
  }

  // 專輯曲目由音源提供（插件的 getAlbumInfo），app 不直接打後端
  const loadAlbumTracks = async (item: MusicItem) => {
    setAlbumLoading(true)
    try {
      const platform = item.platform || ''
      const plugin = pluginManager.getPlugin(platform)
      if (!plugin) {
        setErrorMessage(t('找不到音源「{platform}」，請到「設置」頁安裝', { platform: platform || '?' }))
        return
      }
      const tracks = await pluginManager.getAlbumInfoForPlugin(plugin.name, item)
      if (tracks === null) {
        setErrorMessage(t('音源「{name}」不支援專輯詳情', { name: plugin.name }))
        return
      }
      setAlbumTracks(tracks)
    } catch (e) {
      console.error('Load album tracks failed:', e)
      setErrorMessage(t('載入專輯失敗: {msg}', { msg: e instanceof Error ? e.message : String(e) }))
    } finally {
      setAlbumLoading(false)
    }
  }

  // 返回搜尋結果
  const goBackToSearch = () => {
    setAlbumDetail(null)
    setAlbumTracks([])
  }

  const handleSearchSubmit = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      setSearchPage(1)
      search(1)
    }
  }

  const formatTime = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
    const m = Math.floor(seconds / 60)
    const s = Math.floor(seconds % 60)
    return `${m}:${s.toString().padStart(2, '0')}`
  }

  const installPluginFromURL = async () => {
    const url = pluginUrl.trim()
    if (!url) {
      showNotification(t('請輸入音源網址'), 'error')
      return
    }
    try {
      setLoading(true)
      // 與官方插件走同一條路：經後端代抓 + 換快取鍵，避免瀏覽器直連不到
      // 插件託管站（Failed to fetch），也避免抓回 CDN 的過期副本
      const code = await fetchPluginCode(url, true)
      // 名稱優先用插件自己宣告的 platform，輸入框留空也能裝
      const registered = loadPluginCode(code, pluginName.trim() || undefined)
      savePluginCode(registered, code)
      setPluginToggles(prev => ({ ...prev, [registered]: true }))
      setPluginKey(k => k + 1)
      showNotification(t('插件「{name}」已安裝', { name: registered }), 'success')
      setPluginUrl('')
      setPluginName('')
      savePluginsToStorage()
    } catch (e: any) {
      // 原本只說「插件安裝失敗」，看不出是網路不通、URL 錯還是代碼有問題
      console.error('Install error:', e)
      showNotification(t('插件安裝失敗：{msg}', { msg: e?.message || e }), 'error')
    } finally {
      setLoading(false)
    }
  }


  const removePlugin = (name: string) => {
    pluginManager.removePlugin(name)
    setPluginToggles(prev => {
      const newToggles = { ...prev }
      delete newToggles[name]
      return newToggles
    })
    // 必須遞增 pluginKey：officialInstalled 是依它重算的，少了這行卡片會停在
    // 已安裝狀態（按鈕仍是「更新／已啟用／移除」、版號變成 v?），要重載才正確
    setPluginKey(k => k + 1)
    setPluginError(null)
    // 音源沒了，已載入的推薦清單也不再可播，連快取一起清掉讓它重新判定
    setRecommendSongs([])
    clearRecommendCache()
    setResults([])
    showNotification(t('插件「{name}」已移除', { name }), 'success')
    savePluginsToStorage()
  }

  const togglePlugin = (name: string) => {
    const newState = !pluginToggles[name]
    pluginManager.setPluginEnabled(name, newState)
    setPluginToggles(prev => ({ ...prev, [name]: newState }))
    savePluginsToStorage()
  }

  const savePluginCode = (name: string, code: string) => {
    try {
      const pluginCodes: Record<string, string> = JSON.parse(localStorage.getItem('musicfree-plugin-codes') || '{}')
      pluginCodes[name] = code
      localStorage.setItem('musicfree-plugin-codes', JSON.stringify(pluginCodes))
    } catch (e) {
      console.error('Failed to save plugin code:', e)
    }
  }

  const savePluginsToStorage = () => {
    try {
      const pluginCodes: Record<string, string> = JSON.parse(localStorage.getItem('musicfree-plugin-codes') || '{}')
      const pluginData = pluginManager.getPlugins().map(p => ({
        name: p.name,
        code: pluginCodes[p.name] || '',   // 直接存原始 code，不再 JSON 編碼
        enabled: pluginManager.isPluginEnabled(p.name)
      }))
      localStorage.setItem('musicfree-plugins', JSON.stringify(pluginData))
    } catch (e) {
      console.error('Failed to save plugins:', e)
    }
  }

  /**
   * 產生裝置配對碼：把目前裝的音源丟到後端暫存，回一組 8 碼字串。
   *
   * 同步的是「你選了哪些音源」，不是音源本身 —— 音源檔一直都在站上，每台裝置
   * 各自缺的只有那個選擇。刻意不做帳號：這個站沒有登入也不持有個人資料，
   * 配對碼只是一份 24 小時後自動消失的暫存。
   */
  const createSyncCode = async () => {
    const plugins = readCachedPlugins()
    if (plugins.length === 0) {
      showNotification(t('目前沒有已安裝的音源'), 'error')
      return
    }
    try {
      setSyncBusy(true)
      setSyncCode(null)
      const res = await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plugins }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
      setSyncCode(data.code)
      showNotification(t('同步碼已產生，24 小時內有效'), 'success')
    } catch (e: any) {
      showNotification(t('產生同步碼失敗：{msg}', { msg: e?.message || e }), 'error')
    } finally {
      setSyncBusy(false)
    }
  }

  /** 輸入配對碼，把另一台裝置的音源選擇套用到這一台 */
  const applySyncCode = async () => {
    const code = syncInput.trim()
    if (!code) {
      showNotification(t('請輸入同步碼'), 'error')
      return
    }
    try {
      setSyncBusy(true)
      const res = await fetch(`/api/sync?code=${encodeURIComponent(code)}`, { cache: 'no-store' })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
      const plugins: { name: string; code: string; enabled?: boolean }[] = data?.plugins || []
      if (plugins.length === 0) throw new Error(t('這組同步碼沒有任何音源'))

      let ok = 0
      for (const p of plugins) {
        try {
          // 走與手動安裝完全相同的路徑：載進沙箱 → 存快取 → 更新開關
          const registered = loadPluginCode(p.code, p.name)
          savePluginCode(registered, p.code)
          if (p.enabled === false) pluginManager.setPluginEnabled(registered, false)
          setPluginToggles(prev => ({ ...prev, [registered]: p.enabled !== false }))
          ok++
        } catch (e) {
          console.error(`[sync] ${p.name} 套用失敗:`, e)
        }
      }
      savePluginsToStorage()
      setPluginKey(k => k + 1)
      setSyncInput('')
      if (ok === 0) throw new Error(t('音源都套用失敗'))
      showNotification(
        ok === plugins.length ? t('已套用 {n} 個音源', { n: ok }) : t('套用了 {ok}/{total} 個音源', { ok, total: plugins.length }),
        'success',
      )
    } catch (e: any) {
      showNotification(t('套用同步碼失敗：{msg}', { msg: e?.message || e }), 'error')
    } finally {
      setSyncBusy(false)
    }
  }

  // 依賴 pluginKey 來觸發重渲染，確保插件按鈕狀態正確

  return {
    applySyncCode,
    createSyncCode,
    favorites,
    recentSongs,
    showcaseSongs,
    exportDownload,
    exportFavorites,
    importFavorites,
    importBusy,
    importProgress,
    importText,
    setImportText,
    isFavorite,
    toggleFavorite,
    syncAvailable,
    syncBusy,
    syncCode,
    syncInput,
    setSyncInput,
    albumDetail,
    albumLoading,
    albumTracks,
    currentTime,
    currentView,
    cyclePlayMode,
    downloads,
    downloadingKey,
    duration,
    errorMessage,
    formatTime,
    lyricLines,
    lyricLoading,
    lyricIndex,
    copyLyrics,
    goBackToSearch,
    handleDownload,
    handleItemClick,
    handleSearchSubmit,
    hasMore,
    installPluginFromURL,
    isPlaying,
    keyword,
    loadAlbumTracks,
    loadMore,
    loadRecommend,
    loading,
    loadingMore,
    lockedItem,
    notification,
    play,
    playNext,
    playPrev,
    playMode,
    quality,
    playingItem,
    pluginError,
    pluginKey,
    pluginName,
    pluginToggles,
    pluginUrl,
    recommendCaption,
    recommendCategory,
    refreshRecommend,
    recommendLoading,
    recommendSongs,
    recommendUnsupported,
    reloadingPlugin,
    removeDownload,
    removePlugin,
    results,
    savePluginCode,
    savePluginsToStorage,
    search,
    searchPage,
    searchType,
    seekTo,
    serverVersion,
    setAlbumDetail,
    setAlbumLoading,
    setAlbumTracks,
    setCurrentTime,
    setCurrentView,
    setDuration,
    setErrorMessage,
    setHasMore,
    setIsPlaying,
    setKeyword,
    setLoading,
    setLoadingMore,
    setLockedItem,
    setNotification,
    setPlayMode,
    setQuality,
    setPlayingItem,
    setPluginError,
    setPluginKey,
    setPluginName,
    setPluginToggles,
    setPluginUrl,
    setRecommendLoading,
    setRecommendCategory,
    setRecommendSongs,
    setRecommendUnsupported,
    setReloadingPlugin,
    setResults,
    setSearchPage,
    setSearchType,
    showNotification,
    switchRecommendCategory,
    togglePlay,
    togglePlugin,
  }
}

export type MusicApp = ReturnType<typeof useMusicApp>
