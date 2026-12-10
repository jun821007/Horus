import { normalizeTrackingNumber, resolveCarrier, type Carrier } from '../lib/carrier.js'
import { getSupabase } from '../lib/supabase.js'
import { queryCarrierStatus } from '../lib/tracking-provider.js'
import { isTrackingFailureText } from '../lib/tracking/failure.js'
import { notifyArrival } from './reminders.js'

const ARRIVED_RETENTION_DAYS = 7

export async function markArrived(
  sb: ReturnType<typeof getSupabase>,
  trackingNumber: string,
  carrier: Carrier,
  contentSummary: string,
  statusText: string,
): Promise<boolean> {
  const now = new Date().toISOString()
  await sb
    .from('shipping_tracks')
    .update({
      status: '已到貨',
      last_check_date: now,
      arrived_at: now,
      status_text: statusText,
    })
    .eq('tracking_number', trackingNumber)
  await notifyArrival(carrier, trackingNumber, contentSummary)
  return true
}

export async function syncShippingTrackFromOrderTool(input: {
  tracking_number: string
  content_summary: string
  shipping_method?: string | null
  source_meta?: Record<string, unknown>
  query_carrier?: boolean
}): Promise<{ tracking_number: string; carrier: Carrier; arrived: boolean }> {
  const carrier = resolveCarrier(input.tracking_number, input.shipping_method)
  const tn = normalizeTrackingNumber(input.tracking_number, carrier)
  if (!tn) throw new Error('invalid tracking number')
  const sb = getSupabase()

  const { data: existing } = await sb
    .from('shipping_tracks')
    .select('status, content_summary')
    .eq('tracking_number', tn)
    .maybeSingle()

  let status = existing?.status === '已到貨' ? '已到貨' : '運輸中'
  let arrived = false
  let statusText: string | null = null
  let queryOk = false
  const contentSummary = input.content_summary || existing?.content_summary || ''
  const shouldQueryCarrier = input.query_carrier !== false && status !== '已到貨'

  if (shouldQueryCarrier) {
    const result = await queryCarrierStatus(carrier, tn)
    // 失敗類訊息（403／驗證碼失敗等）不寫入，避免洗掉已有的好貨態
    queryOk = result.delivered || !isTrackingFailureText(result.statusText)
    if (queryOk) statusText = result.statusText
    if (result.delivered) {
      status = '已到貨'
      arrived = true
    }
  }

  const row: Record<string, unknown> = {
    tracking_number: tn,
    carrier,
    content_summary: contentSummary,
    status,
    raw_input: input.source_meta ? JSON.stringify(input.source_meta) : null,
  }
  if (shouldQueryCarrier && queryOk) {
    row.last_check_date = new Date().toISOString()
    if (statusText) row.status_text = statusText
    if (arrived) row.arrived_at = new Date().toISOString()
  }

  const { error } = await sb.from('shipping_tracks').upsert(row, { onConflict: 'tracking_number' })
  if (error) throw error

  if (arrived && existing?.status !== '已到貨') {
    await notifyArrival(carrier, tn, contentSummary)
  }

  return { tracking_number: tn, carrier, arrived }
}

export async function runDailyTrackingCron(): Promise<{ checked: number; arrived: number; failed: number }> {
  const sb = getSupabase()
  const { data: rows, error } = await sb.from('shipping_tracks').select('*').eq('status', '運輸中')
  if (error) throw error

  let arrived = 0
  let failed = 0
  for (const row of rows ?? []) {
    const result = await queryCarrierStatus(row.carrier, row.tracking_number)
    // 失敗類訊息不覆寫既有貨態（家裡主機回報的結果不被洗掉），只計入 failed
    if (!result.delivered && isTrackingFailureText(result.statusText)) {
      failed += 1
      continue
    }
    const now = new Date().toISOString()
    await sb
      .from('shipping_tracks')
      .update({ last_check_date: now, status_text: result.statusText })
      .eq('tracking_number', row.tracking_number)

    if (!result.delivered) continue
    const did = await markArrived(
      sb,
      row.tracking_number,
      row.carrier as Carrier,
      row.content_summary,
      result.statusText,
    )
    if (did) arrived += 1
  }

  return { checked: rows?.length ?? 0, arrived, failed }
}

/** 家裡主機要查的清單：運輸中，last_check_date 由舊到新（null 最先） */
export async function listTrackingQueue(
  limit = 100,
): Promise<{ tracking_number: string; carrier: string }[]> {
  const n = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 100))
  const sb = getSupabase()
  const { data, error } = await sb
    .from('shipping_tracks')
    .select('tracking_number, carrier')
    .eq('status', '運輸中')
    .order('last_check_date', { ascending: true, nullsFirst: true })
    .limit(n)
  if (error) throw error
  return (data ?? []).map((r) => ({
    tracking_number: String(r.tracking_number),
    carrier: String(r.carrier ?? ''),
  }))
}

export type TrackingReportResult = {
  updated: number
  arrived: number
  failed: number
  skipped: number
}

const MAX_REPORT_RESULTS = 200

/** 套用家裡主機回報的查詢結果 */
export async function applyTrackingReport(results: unknown[]): Promise<TrackingReportResult> {
  const out: TrackingReportResult = { updated: 0, arrived: 0, failed: 0, skipped: 0 }
  const sb = getSupabase()

  for (const raw of results.slice(0, MAX_REPORT_RESULTS)) {
    if (!raw || typeof raw !== 'object') {
      out.skipped += 1
      continue
    }
    const r = raw as Record<string, unknown>
    if (
      typeof r.tracking_number !== 'string' ||
      typeof r.ok !== 'boolean' ||
      (r.delivered !== undefined && typeof r.delivered !== 'boolean') ||
      (r.status_text !== undefined && r.status_text !== null && typeof r.status_text !== 'string')
    ) {
      out.skipped += 1
      continue
    }
    const tn = normalizeTrackingNumber(r.tracking_number)
    if (!tn) {
      out.skipped += 1
      continue
    }

    try {
      const { data: row, error } = await sb
        .from('shipping_tracks')
        .select('tracking_number, carrier, content_summary, status')
        .eq('tracking_number', tn)
        .maybeSingle()
      if (error) throw error
      if (!row || row.status !== '運輸中') {
        out.skipped += 1
        continue
      }

      if (!r.ok) {
        out.failed += 1
        continue
      }

      const statusText = typeof r.status_text === 'string' ? r.status_text.trim() : ''
      if (r.delivered === true) {
        const did = await markArrived(
          sb,
          tn,
          row.carrier as Carrier,
          row.content_summary ?? '',
          statusText || '已到貨',
        )
        if (did) out.arrived += 1
        out.updated += 1
        continue
      }

      const patch: Record<string, unknown> = { last_check_date: new Date().toISOString() }
      if (statusText) patch.status_text = statusText
      const { error: upErr } = await sb.from('shipping_tracks').update(patch).eq('tracking_number', tn)
      if (upErr) throw upErr
      out.updated += 1
    } catch (e) {
      console.warn('[tracking-report]', tn, e)
      out.failed += 1
    }
  }

  out.skipped += Math.max(0, results.length - MAX_REPORT_RESULTS)
  return out
}

export async function runCleanupDeliveredTracks(): Promise<{ deleted: number }> {
  const sb = getSupabase()
  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - ARRIVED_RETENTION_DAYS)
  const { data, error } = await sb
    .from('shipping_tracks')
    .delete()
    .eq('status', '已到貨')
    .lt('arrived_at', cutoff.toISOString())
    .select('tracking_number')
  if (error) throw error
  return { deleted: data?.length ?? 0 }
}
