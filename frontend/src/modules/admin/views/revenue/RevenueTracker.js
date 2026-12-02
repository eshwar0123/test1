import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { useTheme } from '../../layout/ThemeContext'
// Same invoice the organisation downloads from its own Balance page.
import { printInvoice } from '../../../organization/views/payment/invoicePrint'
import './RevenueTracker.css'

/* Revenue Tracker — income from every organization that has the Payment
 * (billing) page. Data: GET /admin/revenue (backend/admin/revenue.py).
 *   received = payments recorded by the organization in the period
 *   billed   = everything charged for reports completed in the period, counted
 *              per modality. Includes reports from before the organisation
 *              started billing (its opening dues), on their real dates.
 *   balance  = the organization's wallet balance right now
 */

// Same relative API address the other admin pages use (VITE_API_BASE_URL = /api in production).
const API =
  (typeof import.meta !== 'undefined' && import.meta.env &&
    (import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_BASE)) || ''

const authHeaders = () => {
  let tok = null
  try {
    const a = JSON.parse(localStorage.getItem('auth') || 'null')
    tok = a?.token || a?.access_token
  } catch { /* not logged in */ }
  return tok ? { Authorization: `Bearer ${tok}` } : {}
}

const PRESETS = [
  { key: 'day', label: 'Today' },
  { key: 'week', label: 'This week' },
  { key: 'month', label: 'This month' },
  { key: 'year', label: 'This year' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom' },
]

const iso = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

// Calendar periods up to today: week starts on Monday.
const presetRange = (key) => {
  const now = new Date()
  const today = iso(now)
  if (key === 'day') return { start: today, end: today }
  if (key === 'week') {
    const d = new Date(now)
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
    return { start: iso(d), end: today }
  }
  if (key === 'month') return { start: iso(new Date(now.getFullYear(), now.getMonth(), 1)), end: today }
  if (key === 'year') return { start: iso(new Date(now.getFullYear(), 0, 1)), end: today }
  return { start: '', end: '' }
}

const inr = (n, digits = 2) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency', currency: 'INR', minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).format(Number(n) || 0)

const inrCompact = (n) =>
  '₹' + new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 }).format(Number(n) || 0)

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// "2026-11-30" → "30 Nov", "2026-11" → "Nov 2026"
const bucketLabel = (b, long = false) => {
  const [y, m, d] = String(b).split('-')
  const mon = MONTHS[Number(m) - 1] || m
  if (!d) return `${mon} ${y}`
  return long ? `${Number(d)} ${mon} ${y}` : `${Number(d)} ${mon}`
}

const fmtDateTime = (s) => {
  const d = new Date(s) // "YYYY-MM-DDTHH:mm:ss" IST wall-clock, shown as written
  return Number.isNaN(d.getTime())
    ? s
    : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })
}

function ChartTip({ active, payload }) {
  if (!active || !payload?.length) return null
  const p = payload[0].payload
  return (
    <div className="rev-tip">
      <div className="rev-tip-title">{bucketLabel(p.bucket, true)}</div>
      <div className="rev-tip-value">{inr(p.received)}</div>
      <div className="rev-tip-title">received · {inr(p.billed)} billed</div>
    </div>
  )
}

// "44 X-ray · 0 MRI · 0 CT"
const modalityText = (m) =>
  `${m?.xray || 0} X-ray · ${m?.mri || 0} MRI · ${m?.ct || 0} CT${m?.other ? ` · ${m.other} other` : ''}`

function Balance({ row }) {
  if (!row.activated) return <span style={{ color: 'var(--rev-text-2)' }}>—</span>
  if (row.balance < 0) return <span className="rev-due">Due {inr(-row.balance)}</span>
  if (row.balance > 0) return <span className="rev-credit">Credit {inr(row.balance)}</span>
  return <span>{inr(0)}</span>
}

export default function RevenueTracker() {
  const { isDark } = useTheme()
  const [preset, setPreset] = useState('month')
  const [custom, setCustom] = useState(() => presetRange('month'))
  const [orgId, setOrgId] = useState('')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [invoiceBusy, setInvoiceBusy] = useState(null) // payment_id being fetched
  const [invoiceError, setInvoiceError] = useState('')

  // Opens the invoice in a new tab with the print dialog ("Save as PDF" downloads it).
  const downloadInvoice = async (t) => {
    // Open the window synchronously so popup blockers allow it.
    const win = window.open('', '_blank')
    if (!win) { setInvoiceError('Allow pop-ups for this site to download the invoice.'); return }
    setInvoiceBusy(t.payment_id)
    setInvoiceError('')
    try {
      const res = await fetch(`${API}/admin/revenue/payments/${t.payment_id}/invoice`, { headers: authHeaders() })
      if (!res.ok) throw new Error(String(res.status))
      const d = await res.json()
      printInvoice(win, d.invoice)
    } catch {
      win.close()
      setInvoiceError(`Could not load invoice ${t.invoice_number} from the server.`)
    } finally {
      setInvoiceBusy(null)
    }
  }

  const range = useMemo(
    () => (preset === 'custom' ? custom : presetRange(preset)),
    [preset, custom],
  )
  const customIncomplete = preset === 'custom' && (!range.start || !range.end)
  const customInvalid = preset === 'custom' && range.start && range.end && range.start > range.end

  const load = useCallback(async () => {
    if (customIncomplete || customInvalid) return
    const qs = new URLSearchParams()
    if (range.start) qs.set('start', range.start)
    if (range.end) qs.set('end', range.end)
    if (orgId) qs.set('org_id', orgId)
    setLoading(true)
    try {
      const res = await fetch(`${API}/admin/revenue?${qs.toString()}`, { headers: authHeaders() })
      if (!res.ok) throw new Error(String(res.status))
      setData(await res.json())
      setError('')
    } catch {
      setError('Could not load revenue from the server.')
    } finally {
      setLoading(false)
    }
  }, [range.start, range.end, orgId, customIncomplete, customInvalid])

  useEffect(() => { load() }, [load])

  const orgs = data?.organizations || []
  const totals = data?.totals || {}
  const series = data?.series || []
  const txns = data?.transactions || []
  const selectedOrg = orgs.find((o) => o.org_id === orgId)
  const scopeLabel = selectedOrg ? selectedOrg.org_name : 'All organisations'
  const periodLabel = PRESETS.find((p) => p.key === preset)?.label || ''
  const hasIncome = series.some((s) => s.received > 0)

  const sum = (k) => orgs.reduce((a, o) => a + (Number(o[k]) || 0), 0)
  const xInterval = series.length > 16 ? Math.ceil(series.length / 12) - 1 : 0

  return (
    <div className="rev-root" data-dark={isDark ? 'true' : 'false'}>
      <div className="rev-head">
        <div>
          <h2 className="rev-title">Revenue Tracker</h2>
          <p className="rev-sub">Income from organisations that have the Payment (billing) page.</p>
        </div>
      </div>

      <div className="rev-filters">
        <div className="rev-presets" role="group" aria-label="Period">
          {PRESETS.map((p) => (
            <button
              key={p.key}
              type="button"
              className={`rev-chip${preset === p.key ? ' active' : ''}`}
              aria-pressed={preset === p.key}
              onClick={() => {
                // Opening Custom starts from the period currently on screen.
                if (p.key === 'custom' && preset !== 'custom' && range.start) setCustom(range)
                setPreset(p.key)
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
        {preset === 'custom' && (
          <div className="rev-custom">
            <input
              type="date" className="rev-input" aria-label="From date"
              value={custom.start} max={custom.end || undefined}
              onChange={(e) => setCustom((c) => ({ ...c, start: e.target.value }))}
            />
            to
            <input
              type="date" className="rev-input" aria-label="To date"
              value={custom.end} min={custom.start || undefined}
              onChange={(e) => setCustom((c) => ({ ...c, end: e.target.value }))}
            />
          </div>
        )}
        <div className="rev-spacer" />
        <select
          className="rev-input rev-org-select"
          aria-label="Organisation"
          value={orgId}
          onChange={(e) => setOrgId(e.target.value)}
        >
          <option value="">All organisations</option>
          {orgs.map((o) => (
            <option key={o.org_id} value={o.org_id}>{o.org_name}</option>
          ))}
        </select>
      </div>

      {customInvalid && <div className="rev-error">The start date must be on or before the end date.</div>}
      {customIncomplete && !customInvalid && <div className="rev-empty">Pick a start and end date.</div>}
      {error && (
        <div className="rev-error">
          {error} <button type="button" className="rev-linkbtn" onClick={load}>Try again</button>
        </div>
      )}

      {!data && loading && <div className="rev-empty">Loading…</div>}

      {data && (
        <div style={{ opacity: loading ? 0.6 : 1, transition: 'opacity .15s' }}>
          <div className="rev-tiles">
            <div className="rev-card rev-tile-hero">
              <div className="rev-tile-label">Income received</div>
              <div className="rev-tile-value">{inr(totals.received)}</div>
              <div className="rev-tile-note">
                {scopeLabel} · {periodLabel} · {totals.payments || 0} payment{totals.payments === 1 ? '' : 's'}
              </div>
            </div>
            <div className="rev-card">
              <div className="rev-tile-label">Billed</div>
              <div className="rev-tile-value">{inr(totals.billed)}</div>
              <div className="rev-tile-note">{modalityText(totals.modalities)} reports in this period</div>
            </div>
            <div className="rev-card">
              <div className="rev-tile-label">Outstanding dues</div>
              <div className="rev-tile-value">{inr(totals.outstanding)}</div>
              <div className="rev-tile-note">Owed right now, across all dates</div>
            </div>
            <div className="rev-card">
              <div className="rev-tile-label">Organisations</div>
              <div className="rev-tile-value">{totals.organizations || 0}</div>
              <div className="rev-tile-note">{selectedOrg ? 'Selected' : 'With billing enabled'}</div>
            </div>
          </div>

          <div className="rev-card">
            <h3 className="rev-card-title">Income received per {data.group === 'month' ? 'month' : 'day'}</h3>
            <p className="rev-card-sub">{scopeLabel} · {periodLabel}</p>
            {hasIncome ? (
              <div className="rev-chart">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={series} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                    <CartesianGrid vertical={false} stroke="var(--rev-grid)" />
                    <XAxis
                      dataKey="bucket"
                      tickFormatter={(b) => bucketLabel(b)}
                      interval={xInterval}
                      tick={{ fill: 'var(--rev-text-2)', fontSize: 12 }}
                      axisLine={{ stroke: 'var(--rev-axis)' }}
                      tickLine={false}
                    />
                    <YAxis
                      tickFormatter={inrCompact}
                      tick={{ fill: 'var(--rev-text-2)', fontSize: 12 }}
                      axisLine={false}
                      tickLine={false}
                      width={64}
                      allowDecimals={false}
                    />
                    <Tooltip content={<ChartTip />} cursor={{ fill: 'var(--rev-hover)' }} />
                    <Bar
                      dataKey="received"
                      name="Income received"
                      fill="var(--rev-series)"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={28}
                      isAnimationActive={false}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <div className="rev-empty">No payments were received in this period.</div>
            )}
          </div>

          <div className="rev-card">
            <h3 className="rev-card-title">Revenue by organisation</h3>
            <p className="rev-card-sub">
              {periodLabel} · click a row to track that organisation
              {orgId && (
                <> · <button type="button" className="rev-linkbtn" onClick={() => setOrgId('')}>Show all organisations</button></>
              )}
            </p>
            {orgs.length === 0 ? (
              <div className="rev-empty">No organisation has billing enabled yet.</div>
            ) : (
              <div className="rev-table-wrap">
                <table className="rev-table">
                  <thead>
                    <tr>
                      <th>Organisation</th>
                      <th className="num">Payments</th>
                      <th className="num">Income received</th>
                      <th className="num">Reports billed</th>
                      <th className="num">Billed</th>
                      <th className="num">Balance now</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orgs.map((o) => (
                      <tr
                        key={o.org_id}
                        className={`rev-orgrow${o.org_id === orgId ? ' selected' : ''}`}
                        tabIndex={0}
                        aria-selected={o.org_id === orgId}
                        onClick={() => setOrgId(o.org_id === orgId ? '' : o.org_id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setOrgId(o.org_id === orgId ? '' : o.org_id)
                          }
                        }}
                      >
                        <td>
                          <span className="rev-org-name">{o.org_name}</span>
                          {!o.activated && <span className="rev-tag" title="This organisation has not opened its Payment page yet">Not started</span>}
                          <div className="rev-org-id">{o.org_id}</div>
                        </td>
                        <td className="num">{o.payments}</td>
                        <td className="num">{inr(o.received)}</td>
                        <td className="num">
                          {o.cases}
                          <div className="rev-org-id">{modalityText(o.modalities)}</div>
                        </td>
                        <td className="num">{inr(o.billed)}</td>
                        <td className="num"><Balance row={o} /></td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td>Total · {orgs.length} organisation{orgs.length === 1 ? '' : 's'}</td>
                      <td className="num">{sum('payments')}</td>
                      <td className="num">{inr(sum('received'))}</td>
                      <td className="num">{sum('cases')}</td>
                      <td className="num">{inr(sum('billed'))}</td>
                      <td className="num" />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </div>

          <div className="rev-card">
            <h3 className="rev-card-title">Payments received</h3>
            <p className="rev-card-sub">
              {scopeLabel} · {periodLabel}
              {data.transactions_total > txns.length && ` · showing the latest ${txns.length} of ${data.transactions_total}`}
            </p>
            {invoiceError && <div className="rev-error">{invoiceError}</div>}
            {txns.length === 0 ? (
              <div className="rev-empty">No payments in this period.</div>
            ) : (
              <div className="rev-table-wrap">
                <table className="rev-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Organisation</th>
                      <th>Invoice</th>
                      <th>Transaction ref</th>
                      <th className="num">Amount</th>
                      <th style={{ textAlign: 'center' }}>Download</th>
                    </tr>
                  </thead>
                  <tbody>
                    {txns.map((t) => (
                      <tr key={t.payment_id}>
                        <td style={{ whiteSpace: 'nowrap' }}>{fmtDateTime(t.paid_at)}</td>
                        <td>{t.org_name}</td>
                        <td className="rev-mono">{t.invoice_number}</td>
                        <td className="rev-mono">{t.transaction_id}</td>
                        <td className="num">{inr(t.amount)}</td>
                        <td style={{ textAlign: 'center' }}>
                          <button
                            type="button"
                            className="rev-iconbtn"
                            title={`Download invoice ${t.invoice_number}`}
                            aria-label={`Download invoice ${t.invoice_number}`}
                            disabled={invoiceBusy === t.payment_id}
                            onClick={() => downloadInvoice(t)}
                          >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                              <polyline points="7 10 12 15 17 10" />
                              <line x1="12" y1="15" x2="12" y2="3" />
                            </svg>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
