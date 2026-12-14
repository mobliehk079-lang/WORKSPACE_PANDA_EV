// FINANCE: daily finance report for the accounting team — charging sessions, bank payments and app top-ups of one day.
// Pushed every day 05:10 by the GKE job "panda-finance-report" (POST /api/finance-report/ingest), for yesterday.
// Holds customer names/phones/emails: the server only serves it to the finance department and managers.
import { api, esc, $, $$, icon, setTitle, emptyState, t, segmented, toast, addDays, today } from '../utils.js';

const n0 = (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 3 }));
const sum = (rows, k) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);

// Columns exactly as in the SQL the finance team used (same order and names → same CSV as before)
const TABS = {
  sessions: {
    label: 'Charging sessions', file: 'sessions', icon: 'zap',
    cols: ['session_id', 'started', 'ended', 'dur_min', 'station', 'charger', 'phone', 'name', 'email', 'kwh', 'energy_cost',
      'parking_fee', 'unplug_fee', 'overstay_fee', 'vat_pct', 'vat', 'total_amount', 'wallet_balance', 'status'],
    num: ['dur_min', 'kwh', 'energy_cost', 'parking_fee', 'unplug_fee', 'overstay_fee', 'vat_pct', 'vat', 'total_amount', 'wallet_balance'],
    stats: (r) => [[t('Sessions'), n0(r.length)], ['kWh', n0(Math.round(sum(r, 'kwh') * 1000) / 1000)], [t('Energy cost (LAK)'), n0(sum(r, 'energy_cost'))],
      ['VAT (LAK)', n0(sum(r, 'vat'))], [t('Total (LAK)'), n0(sum(r, 'total_amount'))]],
  },
  payments: {
    label: 'Bank payments', file: 'payment-bank', icon: 'wallet',
    cols: ['gateway_id', 'provider', 'lak', 'link_key', 'external_ref', 'bank_ref', 'bank_ticket', 'payer_name', 'payer_phone', 'time'],
    num: ['lak'],
    stats: (r) => {
      const by = {}; for (const x of r) by[x.provider] = (by[x.provider] || 0) + (Number(x.lak) || 0);
      return [[t('Payments'), n0(r.length)], [t('Total (LAK)'), n0(sum(r, 'lak'))], ...Object.entries(by).map(([p, v]) => [esc(p), n0(v)])];
    },
  },
  topups: {
    label: 'App top-ups', file: 'topup-app', icon: 'userPlus',
    cols: ['tx_id', 'phone', 'name', 'lak', 'balance_after', 'link_key', 'time'],
    num: ['lak', 'balance_after'],
    stats: (r) => [[t('Top-ups'), n0(r.length)], [t('Total (LAK)'), n0(sum(r, 'lak'))]],
  },
};

/** CSV that Excel opens with Lao text intact (UTF-8 BOM), one row per record */
function toCsv(cols, rows) {
  const cell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '﻿' + [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export async function renderFinance(page) {
  setTitle('FINANCE', t('Daily finance report · charging sessions, bank payments and app top-ups'));
  const st = { tab: 'sessions', day: null, days: [], report: null };
  page.innerHTML = `<div class="toolbar no-print">
      <div class="seg" id="fn-tab">${Object.entries(TABS).map(([k, v], i) => `<button class="${i ? '' : 'active'}" data-v="${k}">${icon(v.icon)}${t(v.label)}</button>`).join('')}</div>
      <div class="rp-week glass"><button class="btn btn-icon btn-ghost" id="fn-prev" aria-label="${t('Previous day')}">${icon('left')}</button>
        <select id="fn-day" class="fn-day" aria-label="${t('Day')}"></select>
        <button class="btn btn-icon btn-ghost" id="fn-next" aria-label="${t('Next day')}">${icon('right')}</button></div>
      <div class="spacer"></div><span class="muted br-upd" id="fn-upd"></span>
      <button class="btn" id="fn-csv">${icon('download')}<span class="hide-sm">CSV</span></button>
      <button class="btn" id="fn-csv3">${icon('download')}<span class="hide-sm">${t('CSV · all 3')}</span></button>
    </div>
    <div class="glass card fn-range no-print">${icon('calendar')}<b>${t('Export several days')}</b>
      <label>${t('From')} <input type="date" id="fn-from"></label><label>${t('To')} <input type="date" id="fn-to"></label>
      <button class="btn btn-sm" id="fn-range">${icon('download')}${t('CSV · all 3')}</button><span class="muted">${t('Up to 62 days')}</span></div>
    <div id="fn-body"><div class="stats">${'<div class="skeleton"></div>'.repeat(4)}</div></div>`;
  const body = $('#fn-body', page);
  const sel = $('#fn-day', page);

  function draw() {
    const r = st.report; const T = TABS[st.tab];
    if (!r) { body.innerHTML = `<div class="glass card">${emptyState(t('No finance report yet. It arrives every day at 05:10 for the day before.'), 'wallet')}</div>`; return; }
    const rows = r[st.tab] || [];
    $('#fn-upd', page).textContent = r.generated_at ? `${t('Updated')} ${new Date(r.generated_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}` : '';
    body.innerHTML = `<div class="fn-stats">${T.stats(rows).map(([k, v]) => `<div class="glass fn-stat"><small>${k}</small><b>${v}</b></div>`).join('')}</div>
      <div class="glass card mt"><div class="table-wrap fn-wrap">${rows.length ? `<table class="rank-table fn-table"><thead><tr>${T.cols.map((c) => `<th class="${T.num.includes(c) ? 'num' : ''}">${esc(c)}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((x) => `<tr>${T.cols.map((c) => `<td class="${T.num.includes(c) ? 'num' : ''}">${esc(T.num.includes(c) ? n0(x[c]) : x[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`
        : emptyState(t('No rows on this day'), T.icon)}</div></div>`;
  }

  async function load() {
    const d = await api(`/api/finance-report${st.day ? `?day=${st.day}` : ''}`);
    st.days = d.days.map((x) => x.day);
    st.report = d.report; st.day = d.report ? d.report.day : null;
    sel.innerHTML = d.days.map((x) => `<option value="${x.day}" ${x.day === st.day ? 'selected' : ''}>${x.day} · ${x.n_sessions}/${x.n_payments}/${x.n_topups}</option>`).join('') || '<option>—</option>';
    const i = st.days.indexOf(st.day);
    $('#fn-prev', page).disabled = i < 0 || i >= st.days.length - 1;
    $('#fn-next', page).disabled = i <= 0;
    if (st.day && !$('#fn-from', page).value) { $('#fn-from', page).value = st.day.slice(0, 8) + '01'; $('#fn-to', page).value = st.day; }
    draw();
  }

  segmented($('#fn-tab', page), (v) => { st.tab = v; draw(); });
  sel.addEventListener('change', () => { st.day = sel.value; load(); });
  $('#fn-prev', page).addEventListener('click', () => { const i = st.days.indexOf(st.day); if (i < st.days.length - 1) { st.day = st.days[i + 1]; load(); } });
  $('#fn-next', page).addEventListener('click', () => { const i = st.days.indexOf(st.day); if (i > 0) { st.day = st.days[i - 1]; load(); } });
  $('#fn-csv', page).addEventListener('click', () => {
    if (!st.report) return; const T = TABS[st.tab];
    download(`panda-${T.file}-${st.day}.csv`, toCsv(T.cols, st.report[st.tab] || []));
  });
  $('#fn-csv3', page).addEventListener('click', () => {
    if (!st.report) return;
    for (const [k, T] of Object.entries(TABS)) download(`panda-${T.file}-${st.day}.csv`, toCsv(T.cols, st.report[k] || []));
  });
  $('#fn-range', page).addEventListener('click', async () => {
    const from = $('#fn-from', page).value, to = $('#fn-to', page).value;
    if (!from || !to || from > to) return toast(t('Please choose a valid date range'), 'err');
    if (addDays(from, 61) < to) return toast(t('Up to 62 days'), 'err');
    const r = await api(`/api/finance-report/range?from=${from}&to=${to}`);
    if (!r.days.length) return toast(t('No rows on this day'), 'info');
    for (const [k, T] of Object.entries(TABS)) download(`panda-${T.file}-${from}_${to}.csv`, toCsv(T.cols, r[k] || []));
    const missing = [];
    for (let d = from; d <= to && d < today(); d = addDays(d, 1)) if (!r.days.includes(d)) missing.push(d);
    toast(`${t('Exported {n} days', { n: r.days.length })}${missing.length ? ` · ${t('missing')}: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? '…' : ''}` : ''}`, missing.length ? 'info' : 'ok');
  });
  await load();
}
