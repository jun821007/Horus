import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recognizeDigitsCaptcha } from './captcha-ocr.js'
import { isCaptchaError } from './delivered.js'
import { parseHctResult, type ScrapeResult } from './hct-public.js'
import { sleep } from './http-session.js'

const SEARCH_URL = 'https://www.hct.com.tw/Search/SearchGoods_n.aspx'
const PORT = Number(process.env.HCT_CHROME_DEBUG_PORT || 9336)
const CHROME_EXE =
  process.env.HCT_CHROME_PATH?.trim() || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

type CdpResult = {
  result?: { value?: unknown }
  exceptionDetails?: { text?: string }
}

type CdpMessage = {
  id?: number
  method?: string
  params?: { message?: string }
  error?: { message?: string }
  result?: CdpResult
}

class CdpPage {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (value: CdpResult) => void; reject: (error: Error) => void }>()
  lastDialog = ''

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as CdpMessage
      if (msg.method === 'Page.javascriptDialogOpening') {
        this.lastDialog = msg.params?.message || '驗證碼錯誤'
        void this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
        return
      }
      const waiter = msg.id ? this.pending.get(msg.id) : undefined
      if (!waiter || !msg.id) return
      this.pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message || 'Chrome 指令失敗'))
      else waiter.resolve(msg.result ?? {})
    })
  }

  static async connect(wsUrl: string): Promise<CdpPage> {
    const ws = new WebSocket(wsUrl)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', () => reject(new Error('新竹 Chrome 連線失敗')), { once: true })
    })
    const page = new CdpPage(ws)
    await page.send('Runtime.enable')
    await page.send('Page.enable')
    return page
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<CdpResult> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`新竹 Chrome 逾時：${method}`))
      }, 30000)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  takeDialog(): string {
    const message = this.lastDialog
    this.lastDialog = ''
    return message
  }

  async evaluate<T>(expression: string): Promise<T> {
    const raw = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (raw.exceptionDetails) throw new Error(raw.exceptionDetails.text || '新竹頁面執行失敗')
    return raw.result?.value as T
  }

  close(): void {
    this.ws.close()
  }
}

function profileDir(): string {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(base, 'horus-home-tracking', 'chrome-hct')
}

async function debugReady(): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) })
    return res.ok
  } catch {
    return false
  }
}

type ChromeTab = {
  id?: string
  type?: string
  title?: string
  url?: string
  webSocketDebuggerUrl?: string
}

async function listTabs(): Promise<ChromeTab[]> {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(5000) })
  return (await res.json()) as ChromeTab[]
}

async function pageReady(): Promise<boolean> {
  try {
    const tabs = await listTabs()
    return tabs.some((tab) => tab.type === 'page' && /新竹物流/.test(tab.title || '') && /hct\.com\.tw/i.test(tab.url || ''))
  } catch {
    return false
  }
}

function launchChrome(): void {
  if (!fs.existsSync(CHROME_EXE)) throw new Error('找不到 Chrome，無法查新竹貨態')
  fs.mkdirSync(profileDir(), { recursive: true })
  const args = [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profileDir()}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--window-position=-32000,-32000',
    '--window-size=1100,800',
    '--start-minimized',
    SEARCH_URL,
  ]
  spawn(CHROME_EXE, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

async function runHiddenPs(command: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', command], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let out = ''
    child.stdout?.on('data', (chunk) => {
      out += String(chunk)
    })
    child.on('exit', () => resolve(out.trim()))
    child.on('error', () => resolve(''))
  })
}

let restoreForegroundHwnd = ''

async function captureForeground(): Promise<void> {
  restoreForegroundHwnd = await runHiddenPs(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class HctFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
[HctFg]::GetForegroundWindow().ToInt64()
`)
}

async function hideHctChrome(): Promise<void> {
  const restore = restoreForegroundHwnd && /^\d+$/.test(restoreForegroundHwnd) ? restoreForegroundHwnd : '0'
  const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class HctWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint procId);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int X, int Y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  public static void HidePids(int[] pids, long restoreHwnd) {
    EnumWindows((hWnd, lp) => {
      uint procId;
      GetWindowThreadProcessId(hWnd, out procId);
      if (Array.IndexOf(pids, (int)procId) >= 0) {
        int ex = GetWindowLong(hWnd, -20);
        SetWindowLong(hWnd, -20, (ex | 0x80) & ~0x40000);
        SetWindowPos(hWnd, IntPtr.Zero, -32000, -32000, 0, 0, 0x0015);
        ShowWindow(hWnd, 0);
      }
      return true;
    }, IntPtr.Zero);
    if (restoreHwnd != 0) SetForegroundWindow(new IntPtr(restoreHwnd));
  }
}
"@
$procIds = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine -match 'horus-home-tracking[\\\\/]chrome-hct(?!-)' } | ForEach-Object { [int]$_.ProcessId })
if ($procIds.Count -gt 0) { [HctWin]::HidePids($procIds, ${restore}) }
`
  await runHiddenPs(ps)
}

export async function shutdownHctChrome(): Promise<void> {
  await stopHungChrome()
}

async function stopHungChrome(): Promise<void> {
  const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine -match 'horus-home-tracking[\\\\/]chrome-hct(?!-)' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  await runHiddenPs(ps)
  await sleep(1000)
}

async function waitUntilPageReady(tries: number): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    await hideHctChrome()
    if (await pageReady()) return true
    await sleep(500)
  }
  return false
}

async function ensureChrome(): Promise<void> {
  if (await pageReady()) {
    await hideHctChrome()
    return
  }
  if (await debugReady()) {
    if (await waitUntilPageReady(10)) {
      await hideHctChrome()
      return
    }
    await stopHungChrome()
  }
  await captureForeground()
  launchChrome()
  if (await waitUntilPageReady(40)) {
    await hideHctChrome()
    restoreForegroundHwnd = ''
    return
  }
  restoreForegroundHwnd = ''
  throw new Error('新竹查詢失敗：Chrome 沒有開起來')
}

async function closeExtraPages(keepId: string | undefined): Promise<void> {
  const tabs = await listTabs()
  for (const tab of tabs) {
    if (tab.type !== 'page' || !tab.id || tab.id === keepId) continue
    try {
      await fetch(`http://127.0.0.1:${PORT}/json/close/${tab.id}`, { signal: AbortSignal.timeout(2000) })
    } catch {
      /* 關掉多餘分頁失敗就繼續用留下的那頁 */
    }
  }
}

async function openHctPage(): Promise<CdpPage> {
  await ensureChrome()
  const tabs = await listTabs()
  const resultPage = tabs.find((tab) => tab.type === 'page' && tab.webSocketDebuggerUrl && /SearchGoods\.aspx/i.test(tab.url || ''))
  const searchPage = tabs.find((tab) => tab.type === 'page' && tab.webSocketDebuggerUrl && /SearchGoods_n\.aspx/i.test(tab.url || ''))
  const fallback = tabs.find((tab) => tab.type === 'page' && tab.webSocketDebuggerUrl && /hct\.com\.tw/i.test(tab.url || ''))
  const target = resultPage ?? searchPage ?? fallback
  if (!target?.webSocketDebuggerUrl) throw new Error('新竹 Chrome 沒有可用分頁')
  await closeExtraPages(target.id)
  await hideHctChrome()
  return CdpPage.connect(target.webSocketDebuggerUrl)
}

async function waitForSearchForm(page: CdpPage): Promise<void> {
  page.takeDialog()
  const ready = await page.evaluate<boolean>("!!document.getElementById('ctl00_ContentFrame_txtpKey')")
  if (ready) return
  await page.send('Page.navigate', { url: SEARCH_URL })
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    const ok = await page.evaluate<boolean>(
      "!!document.getElementById('ctl00_ContentFrame_txtpKey') && !/Just a moment/i.test(document.title)",
    )
    if (ok) return
  }
  throw new Error('新竹查貨頁沒有打開')
}

async function readCaptcha(page: CdpPage): Promise<Buffer> {
  const b64 = await page.evaluate<string>(`(async () => {
    const img = document.querySelector('img[src*="BuildCaptchaN"], img.imgCode');
    if (!img) return '';
    const url = 'BuildCaptchaN.aspx?t=' + Date.now();
    const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    img.src = URL.createObjectURL(new Blob([buf]));
    return btoa(s);
  })()`)
  if (!b64) throw new Error('新竹驗證碼圖片異常')
  return Buffer.from(b64, 'base64')
}

async function submitSearch(page: CdpPage, trackingNumber: string, code: string): Promise<void> {
  await page.evaluate(`(() => {
    const key = document.getElementById('ctl00_ContentFrame_txtpKey');
    const chk = document.getElementById('ctl00_ContentFrame_txt_chk');
    const btn = document.getElementById('ctl00_ContentFrame_Button1');
    if (!key || !chk || !btn) throw new Error('新竹查貨欄位不見了');
    key.value = ${JSON.stringify(trackingNumber)};
    chk.value = ${JSON.stringify(code)};
    btn.click();
    return true;
  })()`)
}

async function waitForResult(
  page: CdpPage,
  trackingNumber: string,
): Promise<{ html: string; text: string; url: string; dialog: string }> {
  let html = ''
  let text = ''
  let url = ''
  for (let i = 0; i < 24; i++) {
    await sleep(400)
    const dialog = page.takeDialog()
    if (dialog) return { html, text, url, dialog }
    url = await page.evaluate<string>('location.href')
    text = await page.evaluate<string>('document.body ? document.body.innerText : ""')
    html = await page.evaluate<string>('document.documentElement ? document.documentElement.outerHTML : ""')
    if (isCaptchaError(text) || isCaptchaError(html) || /驗證碼錯誤/.test(page.lastDialog)) {
      return { html, text, url, dialog: page.takeDialog() || '驗證碼錯誤' }
    }
    if (text.includes(trackingNumber) && /作業時間|貨物狀態|順利送達|正常配交|配送|集貨|到著|轉運|請檢查您的查貨資料/.test(text)) {
      return { html, text, url, dialog: '' }
    }
    if (!/SearchGoods_n\.aspx/i.test(url) && text.length > 40) return { html, text, url, dialog: '' }
  }
  return { html, text, url, dialog: page.takeDialog() }
}

export async function queryHctViaChrome(trackingNumber: string, maxAttempts = 12): Promise<ScrapeResult> {
  let lastError = '新竹查詢失敗'
  let page: CdpPage | null = null
  try {
    page = await openHctPage()
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await waitForSearchForm(page)
        const captcha = await readCaptcha(page)
        let code = ''
        try {
          code = await recognizeDigitsCaptcha(captcha)
        } catch {
          lastError = '新竹驗證碼辨識失敗'
          await sleep(400)
          continue
        }

        await submitSearch(page, trackingNumber, code)
        const result = await waitForResult(page, trackingNumber)
        if (result.dialog || isCaptchaError(result.text) || isCaptchaError(result.html) || /驗證碼錯誤/.test(result.dialog)) {
          lastError = '新竹驗證碼錯誤'
          continue
        }
        const parsed = parseHctResult(result.html, trackingNumber)
        if (parsed) return parsed
        lastError = '新竹查詢未回結果'
      } catch (error) {
        lastError = error instanceof Error ? error.message : '新竹查詢失敗'
        page.close()
        page = await openHctPage()
      }
      if (attempt < maxAttempts) await sleep(400)
    }
  } catch (error) {
    lastError = error instanceof Error ? error.message : '新竹查詢失敗'
  } finally {
    page?.close()
  }
  return { delivered: false, statusText: lastError, events: [] }
}
