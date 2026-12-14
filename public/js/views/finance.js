// FINANCE: daily finance report for the accounting team — charging sessions, bank payments and app top-ups of one day.
// Pushed every day 05:10 by the GKE job "panda-finance-report" (POST /api/finance-report/ingest), for yesterday.
// Holds customer names/phones/emails: the server only serves it to the finance department and managers.
import { api, esc, $, icon, setTitle, emptyState, t, segmented, toast, addDays, today } from '../utils.js';
import { workbook } from '../xlsx.js';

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

// Excel column types (text keeps phone numbers and ids as typed; sum → TOTAL row)
const TYPES = {
  started: 'datetime', ended: 'datetime', time: 'datetime', dur_min: 'int', kwh: 'kwh', vat_pct: 'pct',
  energy_cost: 'money', parking_fee: 'money', unplug_fee: 'money', overstay_fee: 'money', vat: 'money', total_amount: 'money',
  wallet_balance: 'money', lak: 'money', balance_after: 'money',
};
const SUM = new Set(['kwh', 'energy_cost', 'parking_fee', 'unplug_fee', 'overstay_fee', 'vat', 'total_amount', 'lak']);
const WIDTH = { session_id: 11, station: 16, charger: 24, phone: 14, payer_phone: 14, name: 24, payer_name: 24, email: 26, gateway_id: 38, tx_id: 38, link_key: 38, external_ref: 26, bank_ref: 22, bank_ticket: 22, status: 12, provider: 10 };
const colsOf = (T) => T.cols.map((k) => ({ key: k, title: k, type: TYPES[k] || 'text', sum: SUM.has(k), width: WIDTH[k] }));
const num = (v) => Number(v) || 0;

/** One .xlsx: summary per day, by station, bank by provider, then the 3 detail tables (same columns as the SQL) */
function financeWorkbook(data, from, to) {
  const days = [...new Set([...data.sessions.map((r) => (r.started || '').slice(0, 10)), ...data.payments.map((r) => (r.time || '').slice(0, 10)), ...data.topups.map((r) => (r.time || '').slice(0, 10)), ...(data.days || [])])].filter(Boolean).sort();
  const perDay = days.map((d) => {
    const s = data.sessions.filter((r) => (r.started || '').startsWith(d)), p = data.payments.filter((r) => (r.time || '').startsWith(d)), u = data.topups.filter((r) => (r.time || '').startsWith(d));
    const sm = (rows, k) => rows.reduce((a, r) => a + num(r[k]), 0);
    return { day: d, sessions: s.length, kwh: Math.round(sm(s, 'kwh') * 1000) / 1000, energy_cost: sm(s, 'energy_cost'), parking_fee: sm(s, 'parking_fee'), unplug_fee: sm(s, 'unplug_fee'),
      overstay_fee: sm(s, 'overstay_fee'), vat: sm(s, 'vat'), total_amount: sm(s, 'total_amount'), bank_n: p.length, bank_lak: sm(p, 'lak'), topup_n: u.length, topup_lak: sm(u, 'lak'),
      diff: sm(u, 'lak') - sm(p, 'lak') };
  });
  const by = (rows, key, f) => { const m = new Map(); for (const r of rows) { const k = r[key] || '—'; m.set(k, f(m.get(k), r)); } return [...m.entries()]; };
  const stations = by(data.sessions, 'station', (a = { sessions: 0, kwh: 0, energy_cost: 0, parking_fee: 0, unplug_fee: 0, overstay_fee: 0, vat: 0, total_amount: 0 }, r) => {
    a.sessions++; for (const k of ['kwh', 'energy_cost', 'parking_fee', 'unplug_fee', 'overstay_fee', 'vat', 'total_amount']) a[k] += num(r[k]); return a; })
    .map(([station, a]) => ({ station, ...a, kwh: Math.round(a.kwh * 1000) / 1000 })).sort((a, b) => b.total_amount - a.total_amount);
  const pivot = days.map((d) => {
    const row = { day: d, all: 0 };
    for (const x of stations) row[x.station] = 0;
    for (const r of data.sessions) if ((r.started || '').startsWith(d)) { const k = r.station || '—'; row[k] = (row[k] || 0) + num(r.total_amount); row.all += num(r.total_amount); }
    return row;
  });
  const providers = by(data.payments, 'provider', (a = { n: 0, lak: 0 }, r) => { a.n++; a.lak += num(r.lak); return a; }).map(([provider, a]) => ({ provider, ...a }));
  const period = from === to ? from : `${from} → ${to}`;
  const pre = (title) => [[[`Panda EV — ${title}`, 7]], [['ໄລຍະ / Period', 8], period], [['ສ້າງເມື່ອ / Generated', 8], new Date().toLocaleString('en-GB')],
    [['ວັນ = ເວລາລາວ (Asia/Vientiane). ການສາກ: COMPLETED, kWh < 100. ທະນາຄານ: COMPLETED, ບໍ່ແມ່ນ TEST, ≥ 50,000. ເຕີມເງິນ: TOPUP COMPLETED.', 12]]];
  const m = (key, title, type = 'money', sum = true) => ({ key, title, type, sum });
  return workbook([
    { name: 'ສະຫຼຸບລາຍວັນ (Summary)', pre: pre('Finance summary per day'), total: true, rows: perDay, cols: [
      { key: 'day', title: 'ວັນທີ / Day', type: 'text', width: 12 }, m('sessions', 'ການສາກ / Sessions', 'int'), m('kwh', 'kWh', 'kwh'),
      m('energy_cost', 'ຄ່າໄຟ / Energy'), m('parking_fee', 'ຄ່າຈອດ / Parking'), m('unplug_fee', 'ຄ່າຖອດສາຍ / Unplug'), m('overstay_fee', 'ຄ່າຈອດເກີນ / Overstay'),
      m('vat', 'VAT'), m('total_amount', 'ລວມການສາກ / Charging total'), m('bank_n', 'ທະນາຄານ (ລາຍການ) / Bank count', 'int'), m('bank_lak', 'ທະນາຄານ (ກີບ) / Bank LAK'),
      m('topup_n', 'ເຕີມເງິນ (ລາຍການ) / Top-up count', 'int'), m('topup_lak', 'ເຕີມເງິນ (ກີບ) / Top-up LAK'), m('diff', 'ເຕີມເງິນ − ທະນາຄານ / Difference') ] },
    { name: 'ແຍກສະຖານີ (By station)', pre: pre('Charging by station'), total: true, rows: stations, cols: [
      { key: 'station', title: 'ສະຖານີ / Station', type: 'text', width: 20 }, m('sessions', 'ການສາກ / Sessions', 'int'), m('kwh', 'kWh', 'kwh'), m('energy_cost', 'ຄ່າໄຟ / Energy'),
      m('parking_fee', 'ຄ່າຈອດ / Parking'), m('unplug_fee', 'ຄ່າຖອດສາຍ / Unplug'), m('overstay_fee', 'ຄ່າຈອດເກີນ / Overstay'), m('vat', 'VAT'), m('total_amount', 'ລວມ / Total') ] },
    { name: 'ທະນາຄານແຍກປະເພດ (By bank)', pre: pre('Bank payments by provider'), total: true, rows: providers, cols: [
      { key: 'provider', title: 'ທະນາຄານ / Provider', type: 'text', width: 18 }, m('n', 'ລາຍການ / Count', 'int'), m('lak', 'ກີບ / LAK') ] },
    { name: 'ລາຍວັນແຍກສະຖານີ (Day×Station)', pre: pre('Charging total (LAK) per day and station'), total: true, rows: pivot, cols: [
      { key: 'day', title: 'ວັນທີ / Day', type: 'text', width: 12 }, ...stations.map((x) => m(x.station, x.station)), m('all', 'ລວມ / Total') ] },
    ...stations.map((x) => ({ name: `ສາກ ${x.station}`, total: true, totalLabel: `TOTAL ${x.station}`,
      pre: [[[`Panda EV — ${x.station}`, 7]], [['ໄລຍະ / Period', 8], period], [['ການສາກ / Sessions', 8], [x.sessions, null, 'int']], [['ລວມ / Total LAK', 8], [x.total_amount, null, 'money']]],
      rows: data.sessions.filter((r) => (r.station || '—') === x.station), cols: colsOf(TABS.sessions) })),
    { name: 'ການສາກ ທຸກສະຖານີ (All)', total: true, rows: data.sessions, cols: colsOf(TABS.sessions) },
    { name: 'ທະນາຄານ (Payment Bank)', total: true, rows: data.payments, cols: colsOf(TABS.payments) },
    { name: 'ເຕີມເງິນ (Topup App)', total: true, rows: data.topups, cols: colsOf(TABS.topups) },
  ]);
}
function saveBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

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
  const st = { tab: 'sessions', day: null, days: [], report: null, station: '' };
  page.innerHTML = `<div class="toolbar no-print">
      <div class="seg" id="fn-tab">${Object.entries(TABS).map(([k, v], i) => `<button class="${i ? '' : 'active'}" data-v="${k}">${icon(v.icon)}${t(v.label)}</button>`).join('')}</div>
      <div class="rp-week glass"><button class="btn btn-icon btn-ghost" id="fn-prev" aria-label="${t('Previous day')}">${icon('left')}</button>
        <select id="fn-day" class="fn-day" aria-label="${t('Day')}"></select>
        <button class="btn btn-icon btn-ghost" id="fn-next" aria-label="${t('Next day')}">${icon('right')}</button></div>
      <div class="spacer"></div><span class="muted br-upd" id="fn-upd"></span>
      <button class="btn btn-primary" id="fn-xlsx">${icon('download')}<span class="hide-sm">Excel</span></button>
      <button class="btn" id="fn-csv">${icon('download')}<span class="hide-sm">CSV</span></button>
    </div>
    <div class="glass card fn-range no-print">${icon('calendar')}<b>${t('Export several days')}</b>
      <label>${t('From')} <input type="date" id="fn-from"></label><label>${t('To')} <input type="date" id="fn-to"></label>
      <button class="btn btn-sm btn-primary" id="fn-range">${icon('download')}Excel</button><button class="btn btn-sm" id="fn-range-csv">${icon('download')}${t('CSV · all 3')}</button><span class="muted">${t('Up to 62 days')}</span></div>
    <div id="fn-body"><div class="stats">${'<div class="skeleton"></div>'.repeat(4)}</div></div>`;
  const body = $('#fn-body', page);
  const sel = $('#fn-day', page);

  function draw() {
    const r = st.report; const T = TABS[st.tab];
    if (!r) { body.innerHTML = `<div class="glass card">${emptyState(t('No finance report yet. It arrives every day at 05:10 for the day before.'), 'wallet')}</div>`; return; }
    const all = r[st.tab] || [];
    const stations = st.tab === 'sessions' ? [...new Set(all.map((x) => x.station || '—'))].sort() : [];
    if (st.station && !stations.includes(st.station)) st.station = '';
    const rows = st.station ? all.filter((x) => (x.station || '—') === st.station) : all;
    const chips = stations.length ? `<div class="fn-chips">${['', ...stations].map((x) => {
      const n = x ? all.filter((y) => (y.station || '—') === x).length : all.length;
      return `<button class="chip ${x === st.station ? 'active' : ''}" data-st="${esc(x)}">${x ? esc(x) : t('All stations')} <small>${n}</small></button>`; }).join('')}</div>` : '';
    $('#fn-upd', page).textContent = r.generated_at ? `${t('Updated')} ${new Date(r.generated_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}` : '';
    body.innerHTML = `${chips}<div class="fn-stats">${T.stats(rows).map(([k, v]) => `<div class="glass fn-stat"><small>${k}</small><b>${v}</b></div>`).join('')}</div>
      <div class="glass card mt"><div class="table-wrap fn-wrap">${rows.length ? `<table class="rank-table fn-table"><thead><tr>${T.cols.map((c) => `<th class="${T.num.includes(c) ? 'num' : ''}">${esc(c)}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((x) => `<tr>${T.cols.map((c) => `<td class="${T.num.includes(c) ? 'num' : ''}">${esc(T.num.includes(c) ? n0(x[c]) : x[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`
        : emptyState(t('No rows on this day'), T.icon)}</div></div>`;
    body.querySelectorAll('.fn-chips .chip').forEach((b) => b.addEventListener('click', () => { st.station = b.dataset.st; draw(); }));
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
    const rows = (st.report[st.tab] || []).filter((x) => st.tab !== 'sessions' || !st.station || (x.station || '—') === st.station);
    download(`panda-${T.file}-${st.day}${st.tab === 'sessions' && st.station ? '-' + st.station : ''}.csv`, toCsv(T.cols, rows));
  });
  $('#fn-xlsx', page).addEventListener('click', () => {
    if (!st.report) return;
    saveBlob(`panda-finance-${st.day}.xlsx`, financeWorkbook({ ...st.report, days: [st.day] }, st.day, st.day));
  });
  const range = async (kind) => {
    const from = $('#fn-from', page).value, to = $('#fn-to', page).value;
    if (!from || !to || from > to) return toast(t('Please choose a valid date range'), 'err');
    if (addDays(from, 61) < to) return toast(t('Up to 62 days'), 'err');
    const r = await api(`/api/finance-report/range?from=${from}&to=${to}`);
    if (!r.days.length) return toast(t('No rows on this day'), 'info');
    if (kind === 'xlsx') saveBlob(`panda-finance-${from}_${to}.xlsx`, financeWorkbook(r, from, to));
    else for (const [k, T] of Object.entries(TABS)) download(`panda-${T.file}-${from}_${to}.csv`, toCsv(T.cols, r[k] || []));
    const missing = [];
    for (let d = from; d <= to && d < today(); d = addDays(d, 1)) if (!r.days.includes(d)) missing.push(d);
    toast(`${t('Exported {n} days', { n: r.days.length })}${missing.length ? ` · ${t('missing')}: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? '…' : ''}` : ''}`, missing.length ? 'info' : 'ok');
  };
  $('#fn-range', page).addEventListener('click', () => range('xlsx'));
  $('#fn-range-csv', page).addEventListener('click', () => range('csv'));
  await load();
}
