import crypto from 'node:crypto'
import { Router, type Request } from 'express'
import { config } from '../config.js'
import { normalizeTrackingNumber } from '../lib/carrier.js'
import { formatError } from '../lib/errors.js'
import { getSupabase } from '../lib/supabase.js'

/** 給單號分類工具後端讀取的唯讀接口（不走登入 cookie，改用共用密鑰） */
export const integrationRouter = Router()

const MAX_TRACKING = 300

function bearerMatches(req: Request, secret: string): boolean {
  const header = String(req.headers.authorization ?? '')
  const m = /^Bearer\s+(.+)$/i.exec(header)
  if (!m) return false
  const a = crypto.createHash('sha256').update(m[1].trim()).digest()
  const b = crypto.createHash('sha256').update(secret).digest()
  return crypto.timingSafeEqual(a, b)
}

integrationRouter.get('/tracking-status', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = config.orderToolHorusReadSecret
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'NOT_CONFIGURED' })
  }
  if (!bearerMatches(req, secret)) {
    return res.status(401).json({ ok: false, error: 'UNAUTHORIZED' })
  }

  try {
    const sb = getSupabase()
    const raw = typeof req.query.tracking === 'string' ? req.query.tracking : ''
    const wanted = [
      ...new Set(
        raw
          .split(',')
          .map((s) => normalizeTrackingNumber(s))
          .filter(Boolean),
      ),
    ].slice(0, MAX_TRACKING)

    let query = sb
      .from('shipping_tracks')
      .select('tracking_number, carrier, status, status_text, last_check_date, arrived_at')
    if (raw.trim()) {
      if (!wanted.length) return res.json({ ok: true, count: 0, items: [] })
      query = query.in('tracking_number', wanted)
    }
    const { data, error } = await query
    if (error) return res.status(500).json({ ok: false, error: error.message })

    const items = (data ?? []).map((r) => ({
      tracking_number: r.tracking_number,
      carrier: r.carrier ?? null,
      status: r.status ?? null,
      status_text: r.status_text ?? null,
      last_check_date: r.last_check_date ?? null,
      arrived_at: r.arrived_at ?? null,
    }))
    res.json({ ok: true, count: items.length, items })
  } catch (e) {
    res.status(500).json({ ok: false, error: formatError(e) })
  }
})
