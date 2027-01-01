/**
 * 家裡 Windows 主機背景查物流（新竹改由隱藏的專用 Chrome 查，避開查貨頁的 Cloudflare 驗證）。
 *
 * 流程：單號分類工具後端 /api/inbox/tracking-queue → 本機爬蟲 queryCarrierStatus
 *       → 單號分類工具後端 /api/inbox/tracking-report → 主控台存狀態、到貨提醒與推播。
 *
 * 用法：npx tsx scripts/home-tracking-worker.ts [--dry-run]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../src/config.js'
import { queryCarrierStatus } from '../src/lib/tracking-provider.js'
import { shutdownHctChrome } from '../src/lib/tracking/hct-chrome.js'
import { sleep } from '../src/lib/tracking/http-session.js'
import { isTrackingFailureText } from '../src/lib/tracking/failure.js'

const DRY_RUN = process.argv.includes('--dry-run')
const BATCH_SIZE = 25
const QUEUE_LIMIT = 100
const GLOBAL_TIMEOUT_MS = 10 * 60 * 1000
const LOG_MAX_BYTES = 1024 * 1024
const HTTP_TIMEOUT_MS = 30_000

const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
const workDir = path.join(localAppData, 'horus-home-tracking')
const logFile = path.join(workDir, 'worker.log')
const lockFile = path.join(workDir, 'worker.lock')

type ReportItem = {
  tracking_number: string
  ok: boolean
  delivered: boolean
  status_text: string
}

fs.mkdirSync(workDir, { recursive: true })

function trimLog(): void {
  try {
    const st = fs.statSync(logFile)
    if (st.size <= LOG_MAX_BYTES) return
    const buf = fs.readFileSync(logFile)
    const half = buf.subarray(buf.length - Math.floor(LOG_MAX_BYTES / 2))
    // 從下一個換行開始，避免截到半行（或半個 UTF-8 字元）
    const nl = half.indexOf(0x0a)
    fs.writeFileSync(logFile, nl >= 0 ? half.subarray(nl + 1) : half)
  } catch {
    /* log 還不存在 */
  }
}

function log(msg: string): void {
  const line = `${new Date().toISOString()} ${msg}`
  console.log(line)
  try {
    fs.appendFileSync(logFile, line + '\n', 'utf8')
  } catch {
    /* ignore */
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function acquireLock(): boolean {
  try {
    const old = Number(fs.readFileSync(lockFile, 'utf8').trim())
    if (Number.isFinite(old) && old > 0 && old !== process.pid && pidAlive(old)) return false
  } catch {
    /* 沒有 lock 檔 */
  }
  fs.writeFileSync(lockFile, String(process.pid), 'utf8')
  return true
}

function releaseLock(): void {
  try {
    const cur = Number(fs.readFileSync(lockFile, 'utf8').trim())
    if (cur === process.pid) fs.unlinkSync(lockFile)
  } catch {
    /* ignore */
  }
}

function loadSecret(): string {
  const env = process.env.INBOX_SECRET?.trim()
  if (env) return env
  try {
    const file = path.join(localAppData, 'order-number-taobao-sync', 'config.json')
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const v = (JSON.parse(raw) as { inboxSecret?: unknown }).inboxSecret
    if (typeof v === 'string' && v.trim()) return v.trim()
  } catch {
    /* ignore */
  }
  return ''
}

async function api<T>(url: string, secret: string, init?: RequestInit): Promise<{ status: number; body: T | null }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.headers as Record<string, string> | undefined),
      Authorization: `Bearer ${secret}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  let body: T | null = null
  try {
    body = (await res.json()) as T
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, body }
}

async function main(): Promise<number> {
  trimLog()
  if (!acquireLock()) {
    log('另一個實例正在執行，結束')
    return 0
  }

  const timer = setTimeout(() => {
    log('整體逾時 10 分鐘，強制結束')
    releaseLock()
    process.exit(2)
    // 逾時強制結束，不等待
  }, GLOBAL_TIMEOUT_MS)
  timer.unref()

  try {
    const backend = (process.env.ORDER_TOOL_BACKEND_URL?.trim() || 'https://order-number-production.up.railway.app').replace(/\/+$/, '')
    const secret = loadSecret()
    if (!secret) {
      log('找不到 INBOX_SECRET（環境變數或 order-number-taobao-sync\\config.json），結束')
      return 1
    }

    log(`開始${DRY_RUN ? '（dry-run）' : ''}`)
    const q = await api<{ ok?: boolean; items?: { tracking_number?: unknown; carrier?: unknown }[]; error?: string }>(
      `${backend}/api/inbox/tracking-queue?limit=${QUEUE_LIMIT}`,
      secret,
    )
    if (q.status !== 200 || !q.body?.ok || !Array.isArray(q.body.items)) {
      log(`取得待查清單失敗 HTTP ${q.status} ${q.body?.error ?? ''}`)
      return 1
    }
    const items = q.body.items.filter(
      (i): i is { tracking_number: string; carrier: string } =>
        typeof i.tracking_number === 'string' && typeof i.carrier === 'string',
    )
    if (!items.length) {
      log('待查清單為空，結束')
      return 0
    }

    let checked = 0
    let delivered = 0
    let failed = 0
    let pending: ReportItem[] = []

    const flush = async (): Promise<void> => {
      if (!pending.length) return
      const batch = pending
      pending = []
      if (DRY_RUN) return
      try {
        const r = await api<Record<string, unknown>>(`${backend}/api/inbox/tracking-report`, secret, {
          method: 'POST',
          body: JSON.stringify({ results: batch }),
        })
        log(`回報 ${batch.length} 筆 → HTTP ${r.status} ${JSON.stringify(r.body ?? {})}`)
      } catch (e) {
        log(`回報失敗：${e instanceof Error ? e.message : String(e)}`)
      }
    }

    for (const it of items) {
      checked += 1
      let entry: ReportItem
      try {
        const r = await queryCarrierStatus(it.carrier, it.tracking_number)
        const bad = !r.delivered && isTrackingFailureText(r.statusText)
        entry = {
          tracking_number: it.tracking_number,
          ok: !bad,
          delivered: !bad && r.delivered,
          status_text: r.statusText,
        }
      } catch (e) {
        entry = {
          tracking_number: it.tracking_number,
          ok: false,
          delivered: false,
          status_text: `查詢失敗 ${e instanceof Error ? e.message : String(e)}`,
        }
      }
      if (!entry.ok) failed += 1
      if (entry.delivered) delivered += 1
      if (DRY_RUN) {
        log(`[dry-run] ${it.carrier} ${it.tracking_number} ok=${entry.ok} delivered=${entry.delivered} ${entry.status_text}`)
      }
      pending.push(entry)
      if (pending.length >= BATCH_SIZE) await flush()
      await sleep(config.trackingQueryDelayMs)
    }
    await flush()

    log(`完成${DRY_RUN ? '（dry-run，未回報）' : ''}：查了 ${checked} 筆，到貨 ${delivered} 筆，失敗 ${failed} 筆`)
    return 0
  } catch (e) {
    log(`未預期錯誤：${e instanceof Error ? e.message : String(e)}`)
    return 1
  } finally {
    clearTimeout(timer)
    if (process.platform === 'win32') {
      try {
        await shutdownHctChrome()
      } catch {
        /* 關掉背景 Chrome 失敗不影響這次查詢結果 */
      }
    }
    releaseLock()
  }
}

const code = await main()
process.exitCode = code
// Windows 上 fetch 連線剛關閉就 process.exit 會觸發 libuv assertion，稍等再結束
await sleep(500)
process.exit(code)
