// REPORT: weekly business report for the Saturday meeting — revenue, customers and chargers to fix per station.
// Two views: Weekly (Sat→Fri) and Monthly (calendar month, current month = month to date).
// The numbers are pushed every day 05:00 by the GKE job "panda-weekly-report" (POST /api/biz-report/ingest).
import { api, esc, $, icon, setTitle, runCountUps, emptyState, t, segmented } from '../utils.js';
import { donut, barChart } from '../charts.js';

const COLORS = ['#3b82f6', '#a855f7', '#f472b6', '#fb923c', '#a3e635', '#22d3ee', '#94a3b8'];
const ORDER = ['PHONSAY', 'DONGNASOK', 'BUENGTHATLUANG', 'KM7', 'HONGKAIKEO', 'MEKONG'];
const colorOf = (st) => { const i = ORDER.indexOf(st); return COLORS[(i < 0 ? ORDER.length + st.length : i) % COLORS.length]; };
const G = {
  violet: 'linear-gradient(135deg,#a78bfa,#7c3aed)', blue: 'linear-gradient(135deg,#60a5fa,#2563eb)', green: 'linear-gradient(135deg,#6ee7b7,#059669)',
  pink: 'linear-gradient(135deg,#f9a8d4,#db2777)', amber: 'linear-gradient(135deg,#fde68a,#d97706)', red: 'linear-gradient(135deg,#fca5a5,#dc2626)',
};
const n0 = (v) => Number(v || 0).toLocaleString('en-US');
const m1 = (v) => Math.round((v || 0) / 1e5) / 10; // LAK → million, 1 decimal
const pct = (a, b) => (b ? Math.round(((a || 0) - b) / b * 1000) / 10 : null);
const chg = (v, unit = '%', goodUp = true) => {
  if (v == null) return '<span class="muted">—</span>';
  const good = v === 0 ? null : (v > 0) === goodUp;
  return `<span class="br-chg ${good === null ? '' : good ? 'up' : 'down'}">${v > 0 ? '▲' : v < 0 ? '▼' : ''} ${v > 0 ? '+' : ''}${v}${unit}</span>`;
};
const dShort = (s) => { const [y, m, d] = s.split('-'); return `${d}/${m}`; };

function summarize(r) {
  const W = r.tabs.weekly_station || [], N = r.tabs.weekly_network || [], C = r.tabs.chargers || [];
  const weeks = [...new Set(W.map((x) => x.week_start))].sort();
  const cur = weeks[weeks.length - 1], prev = weeks[weeks.length - 2];
  const sum = (wk, k) => W.filter((x) => x.week_start === wk).reduce((s, x) => s + (Number(x[k]) || 0), 0);
  const zero = (wk) => { const s = sum(wk, 'sessions'); return s ? Math.round((1 - sum(wk, 'charged') / s) * 1000) / 10 : null; };
  const nc = (wk) => Number((N.find((x) => x.week_start === wk) || {}).customers || 0);
  const stations = [...new Set(W.map((x) => x.station))];
  const rows = stations.map((st) => {
    const c = W.find((x) => x.week_start === cur && x.station === st) || {};
    const p = W.find((x) => x.week_start === prev && x.station === st) || {};
    const ch = C.filter((x) => x.station === st);
    return {
      station: st, revenue: Number(c.revenue_lak || 0), revenuePrev: Number(p.revenue_lak || 0), revenueChg: pct(c.revenue_lak, p.revenue_lak),
      customers: Number(c.customers || 0), customersChg: pct(c.customers, p.customers), newCustomers: Number(c.new_customers || 0),
      kwh: Math.round(c.kwh || 0), charged: Number(c.charged || 0), zero: c.zero_kwh_pct == null || c.zero_kwh_pct === '' ? null : Number(c.zero_kwh_pct),
      perCustomer: c.customers ? Math.round(c.revenue_lak / c.customers) : 0, perSession: c.charged ? Math.round(c.kwh / c.charged * 10) / 10 : 0,
      fix: ch.filter((x) => x.priority == 1 || x.priority == 2).length,
    };
  }).sort((a, b) => b.revenue - a.revenue);
  const totalRev = rows.reduce((s, x) => s + x.revenue, 0);
  rows.forEach((x) => { x.share = totalRev ? Math.round(x.revenue / totalRev * 1000) / 10 : 0; });
  const z1 = zero(cur), z0 = zero(prev);
  return {
    W, C, weeks, cur, prev, rows, daily: r.tabs.daily || [],
    t: {
      revenue: sum(cur, 'revenue_lak'), revenueChg: pct(sum(cur, 'revenue_lak'), sum(prev, 'revenue_lak')), revenuePrev: sum(prev, 'revenue_lak'),
      customers: nc(cur), customersChg: pct(nc(cur), nc(prev)), newCustomers: sum(cur, 'new_customers'), newChg: pct(sum(cur, 'new_customers'), sum(prev, 'new_customers')),
      kwh: Math.round(sum(cur, 'kwh')), kwhChg: pct(sum(cur, 'kwh'), sum(prev, 'kwh')), charged: sum(cur, 'charged'), chargedChg: pct(sum(cur, 'charged'), sum(prev, 'charged')),
      zero: z1, zeroChg: z1 != null && z0 != null ? Math.round((z1 - z0) * 10) / 10 : null,
      fix: C.filter((x) => x.priority == 1 || x.priority == 2).length, watch: C.filter((x) => x.priority == 3).length,
    },
  };
}

const stat = (label, valueHtml, ic, grad, sub, bad = false) => `<div class="glass stat lift ${bad ? 'bad' : ''}" style="--ic:${grad}">
  <div class="k"><span class="ic">${icon(ic)}</span><span>${label}</span></div><div class="v">${valueHtml}</div><div class="d">${sub}</div></div>`;
const count = (v, dec = 0, suffix = '') => `<span data-count="${v}" data-dec="${dec}" data-suffix="${suffix}">0${suffix}</span>`;

const PRIO = { 1: ['overloaded', 'Urgent'], 2: ['balanced', 'Fix'], 3: ['away', 'Watch'] };

const daysIn = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(y, m, 0).getDate(); };
const mLabel = (ym) => { const [y, m] = ym.split('-'); return `${m}/${y}`; };
const mShort = (ym) => { const [y, m] = ym.split('-'); return `${m}/${y.slice(2)}`; };
const num = (v) => Number(v || 0);

/** Monthly figures for one calendar month from the latest report. A month still running is compared with the same days of last month. */
function summarizeMonth(r, month) {
  const M = r.tabs.monthly_station || [], N = r.tabs.monthly_network || [], D = r.tabs.daily_month || [];
  const months = [...new Set(M.map((x) => x.month))].sort();
  const cur = month && months.includes(month) ? month : months[months.length - 1];
  const prev = months[months.indexOf(cur) - 1];
  const thr = r.data_through || '';
  const dim = daysIn(cur);
  const partial = thr.slice(0, 7) === cur && Number(thr.slice(8)) < dim;
  const covered = partial ? Number(thr.slice(8)) : dim;
  const prevDays = (k, st) => D.filter((x) => x.date.slice(0, 7) === prev && Number(x.date.slice(8)) <= covered && (!st || x.station === st)).reduce((a, x) => a + num(x[k]), 0);
  const prevFull = (k, st) => M.filter((x) => x.month === prev && (!st || x.station === st)).reduce((a, x) => a + num(x[k]), 0);
  // same days last month needs daily rows of last month; they cover only last month and this month
  const canSameDays = partial && prev && D.some((x) => x.date.slice(0, 7) === prev);
  const pv = (k, st) => (!prev ? 0 : partial ? (canSameDays ? prevDays(k, st) : 0) : prevFull(k, st));
  const cmpOk = !!prev && (!partial || canSameDays);
  const sum = (k, st) => M.filter((x) => x.month === cur && (!st || x.station === st)).reduce((a, x) => a + num(x[k]), 0);
  const stations = [...new Set(M.filter((x) => x.month === cur).map((x) => x.station))];
  const rows = stations.map((st) => {
    const c = M.find((x) => x.month === cur && x.station === st) || {};
    const p = M.find((x) => x.month === prev && x.station === st) || {};
    const revPrev = pv('revenue_lak', st);
    return {
      station: st, revenue: num(c.revenue_lak), revenuePrev: revPrev, revenueChg: cmpOk ? pct(c.revenue_lak, revPrev) : null,
      customers: num(c.customers), customersChg: !partial && prev ? pct(c.customers, p.customers) : null, newCustomers: num(c.new_customers),
      kwh: Math.round(num(c.kwh)), charged: num(c.charged), perDay: Math.round(num(c.revenue_lak) / covered),
      zero: c.zero_kwh_pct == null || c.zero_kwh_pct === '' ? null : Number(c.zero_kwh_pct),
      perCustomer: c.customers ? Math.round(c.revenue_lak / c.customers) : 0, perSession: c.charged ? Math.round(c.kwh / c.charged * 10) / 10 : 0,
    };
  }).sort((a, b) => b.revenue - a.revenue);
  const totalRev = rows.reduce((a, x) => a + x.revenue, 0);
  rows.forEach((x) => { x.share = totalRev ? Math.round(x.revenue / totalRev * 1000) / 10 : 0; });
  const nw = (m, k) => num((N.find((x) => x.month === m) || {})[k]);
  const zero = (ses, ch) => (ses ? Math.round((1 - ch / ses) * 1000) / 10 : null);
  const z1 = zero(sum('sessions'), sum('charged'));
  const z0 = cmpOk ? zero(pv('sessions'), pv('charged')) : null;
  return {
    M, D, months, cur, prev, partial, covered, dim, thr, rows,
    t: {
      revenue: totalRev, revenuePrev: pv('revenue_lak'), revenueChg: cmpOk ? pct(totalRev, pv('revenue_lak')) : null,
      perDay: totalRev / covered, projection: partial ? totalRev / covered * dim : null,
      customers: nw(cur, 'customers'), customersChg: !partial && prev ? pct(nw(cur, 'customers'), nw(prev, 'customers')) : null,
      newCustomers: nw(cur, 'new_customers'), newChg: !partial && prev ? pct(nw(cur, 'new_customers'), nw(prev, 'new_customers')) : null,
      kwh: Math.round(sum('kwh')), kwhChg: cmpOk ? pct(sum('kwh'), pv('kwh')) : null,
      charged: sum('charged'), chargedChg: cmpOk ? pct(sum('charged'), pv('charged')) : null,
      zero: z1, zeroChg: z1 != null && z0 != null ? Math.round((z1 - z0) * 10) / 10 : null,
    },
  };
}

export async function renderBizReport(page) {
  setTitle('REPORT', t('Revenue, customers and chargers to fix · for the Saturday meeting'));
  const st = { mode: 'week', week: null, weeks: [], month: null, months: [] };
  page.innerHTML = `<div class="toolbar no-print">
      <div class="seg" id="br-mode"><button class="active" data-v="week">${icon('calendar')}${t('Weekly')}</button><button data-v="month">${icon('chart')}${t('Monthly')}</button></div>
      <div class="rp-week glass"><button class="btn btn-icon btn-ghost" id="br-prev" aria-label="${t('Previous week')}">${icon('left')}</button>
        <b id="br-range">…</b><button class="btn btn-icon btn-ghost" id="br-next" aria-label="${t('Next week')}">${icon('right')}</button></div>
      <div class="spacer"></div><span class="muted br-upd" id="br-upd"></span>
      <button class="btn" id="br-print">${icon('printer')}<span class="hide-sm">${t('PDF / Print')}</span></button>
    </div><div id="br-body"><div class="stats">${'<div class="skeleton"></div>'.repeat(6)}</div></div>`;
  const body = $('#br-body', page);

  async function load() {
    if (st.mode === 'month') return loadMonth();
    const d = await api(`/api/biz-report${st.week ? `?week=${st.week}` : ''}`);
    st.weeks = d.weeks.map((w) => w.week_start);
    if (!d.report) {
      $('#br-range', page).textContent = '—';
      body.innerHTML = `<div class="glass card">${emptyState(t('No report yet. The first one arrives on Saturday at 05:00.'), 'chart')}</div>`;
      return;
    }
    const r = d.report, s = summarize(r);
    st.week = r.week_start;
    const i = st.weeks.indexOf(st.week);
    $('#br-prev', page).disabled = i < 0 || i >= st.weeks.length - 1;
    $('#br-next', page).disabled = i <= 0;
    const end = (s.W.find((x) => x.week_start === s.cur) || {}).week_end || '';
    $('#br-range', page).textContent = `${dShort(s.cur)} – ${end ? dShort(end) : ''} ${s.cur.slice(0, 4)}`;
    $('#br-upd', page).textContent = r.generated_at ? `${t('Updated')} ${new Date(r.generated_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}` : '';
    const T = s.t;
    const top = s.rows[0];
    body.innerHTML = `
      <div class="glass card br-take">${icon('trend')}<span>${t('This week revenue {a} million LAK ({b} vs last week), {c} customers ({d}), {e} new customers. Top station: {f}. {g} chargers need fixing.', {
        a: `<b>${m1(T.revenue).toFixed(1)}</b>`, b: chg(T.revenueChg), c: `<b>${n0(T.customers)}</b>`, d: chg(T.customersChg), e: `<b>${n0(T.newCustomers)}</b>`,
        f: `<b>${esc(top ? top.station : '—')}</b>`, g: `<b>${T.fix}</b>` })}</span></div>
      <div class="stats stagger">
        ${stat(t('Revenue (million LAK)'), count(m1(T.revenue), 1), 'wallet', G.violet, `${chg(T.revenueChg)} · ${t('last week')} ${m1(T.revenuePrev).toFixed(1)}`)}
        ${stat(t('Customers'), count(T.customers), 'users', G.blue, `${chg(T.customersChg)} ${t('vs last week')}`)}
        ${stat(t('New customers'), count(T.newCustomers), 'userPlus', G.green, `${chg(T.newChg)} ${t('vs last week')}`)}
        ${stat(t('Energy (kWh)'), count(T.kwh), 'zap', G.amber, `${chg(T.kwhChg)} ${t('vs last week')}`)}
        ${stat(t('Charging sessions'), count(T.charged), 'checkCircle', G.pink, `${chg(T.chargedChg)} ${t('vs last week')}`)}
        ${stat(t('Failed starts (0 kWh)'), count(T.zero || 0, 1, '%'), 'alert', G.red, `${chg(T.zeroChg, ' pp', false)} · ${t('{n} chargers to fix', { n: T.fix })}`, T.fix > 0)}
      </div>
      <div class="grid g-21 stagger">
        <div class="glass card lift"><h3 class="card-title">${icon('chart')} ${t('Weekly revenue by station')}<span class="sub">${t('Last 12 weeks · million LAK')}</span></h3><div id="br-wk"></div><div class="legend br-legend" id="br-wk-l"></div></div>
        <div class="glass card lift"><h3 class="card-title">${icon('wallet')} ${t('Revenue by station')}<span class="sub">${t('This week · million LAK')}</span></h3><div id="br-dn-rev"></div></div>
      </div>
      <div class="grid g-21 mt stagger">
        <div class="glass card lift"><h3 class="card-title">${icon('calendar')} ${t('Daily revenue by station')}<span class="sub">${t('Last 14 days · million LAK')}</span></h3><div id="br-day"></div><div class="legend br-legend" id="br-day-l"></div></div>
        <div class="glass card lift"><h3 class="card-title">${icon('users')} ${t('Customers by station')}<span class="sub">${t('This week')}</span></h3><div id="br-dn-cust"></div></div>
      </div>
      <div class="grid g-21 mt stagger">
        <div class="glass card lift"><h3 class="card-title">${icon('zap')} ${t('Charging sessions per week')}<span class="sub">${t('Charged vs failed (0 kWh)')}</span></h3><div id="br-ses"></div>
          <div class="legend br-legend"><span><i style="--c:#3b82f6"></i>${t('Charged')}</span><span><i style="--c:#f472b6"></i>${t('Failed (0 kWh)')}</span></div></div>
        <div class="glass card lift"><h3 class="card-title">${icon('monitor')} ${t('Charger health')}<span class="sub">${t('This week')}</span></h3><div id="br-dn-health"></div></div>
      </div>
      <div class="glass card lift mt"><h3 class="card-title" style="color:var(--bad)">${icon('alert')} ${t('Chargers to fix')}<span class="sub">${t('Most urgent first')}</span></h3>
        <p class="muted br-note">${t('1 Urgent = offline or no sessions all week · 2 Fix = failed starts ≥30% or revenue down >50% · 3 Watch = failed starts 15–30%')}</p>
        <div class="table-wrap">${fixTable(s.C)}</div></div>
      <div class="glass card lift mt"><h3 class="card-title">${icon('layers')} ${t('Station detail')}<span class="sub">${t('This week vs last week')}</span></h3>
        <div class="table-wrap">${stationTable(s.rows)}</div></div>`;
    counts();
    draw(s);
  }

  function counts() {
    runCountUps(body);
    // final value with thousand separators once the count-up ends
    setTimeout(() => body.querySelectorAll('[data-count]').forEach((el) => {
      const d = Number(el.dataset.dec || 0);
      el.textContent = Number(el.dataset.count).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) + (el.dataset.suffix || '');
    }), 1250);
  }

  // ---------- Monthly ----------
  async function loadMonth() {
    const d = await api('/api/biz-report');
    const r = d.report;
    if (!r || !(r.tabs.monthly_station || []).length) {
      $('#br-range', page).textContent = '—';
      $('#br-prev', page).disabled = $('#br-next', page).disabled = true;
      body.innerHTML = `<div class="glass card">${emptyState(t('No monthly data yet. It arrives with the next daily update at 05:00.'), 'chart')}</div>`;
      return;
    }
    const s = summarizeMonth(r, st.month);
    st.months = s.months; st.month = s.cur;
    const i = st.months.indexOf(st.month);
    $('#br-prev', page).disabled = i <= 0;
    $('#br-next', page).disabled = i >= st.months.length - 1;
    $('#br-range', page).textContent = mLabel(s.cur);
    $('#br-upd', page).textContent = r.generated_at ? `${t('Updated')} ${new Date(r.generated_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}` : '';
    const T = s.t, top = s.rows[0];
    const vs = s.partial ? t('vs same days last month') : t('vs last month');
    const cmpLabel = s.partial ? t('Same days last month') : t('Last month');
    const take = s.partial
      ? t('Month to date ({d} of {n} days): revenue {a} million LAK ({b} vs same days last month), {c} customers, {e} new customers. Top station: {f}. About {g} million a day → about {h} million for the month.', {
        d: s.covered, n: s.dim, a: `<b>${m1(T.revenue).toFixed(1)}</b>`, b: chg(T.revenueChg), c: `<b>${n0(T.customers)}</b>`, e: `<b>${n0(T.newCustomers)}</b>`,
        f: `<b>${esc(top ? top.station : '—')}</b>`, g: `<b>${m1(T.perDay).toFixed(1)}</b>`, h: `<b>${m1(T.projection).toFixed(1)}</b>` })
      : t('Month {m}: revenue {a} million LAK ({b} vs last month), {c} customers ({d}), {e} new customers. Top station: {f}. About {g} million a day.', {
        m: `<b>${mLabel(s.cur)}</b>`, a: `<b>${m1(T.revenue).toFixed(1)}</b>`, b: chg(T.revenueChg), c: `<b>${n0(T.customers)}</b>`, d: chg(T.customersChg), e: `<b>${n0(T.newCustomers)}</b>`,
        f: `<b>${esc(top ? top.station : '—')}</b>`, g: `<b>${m1(T.perDay).toFixed(1)}</b>` });
    const mtd = `<span class="muted">${t('month to date')}</span>`;
    body.innerHTML = `
      <div class="glass card br-take">${icon('trend')}<span>${take}</span></div>
      <div class="stats stagger">
        ${stat(t('Revenue (million LAK)'), count(m1(T.revenue), 1), 'wallet', G.violet, `${chg(T.revenueChg)} · ${cmpLabel.toLowerCase()} ${m1(T.revenuePrev).toFixed(1)}`)}
        ${stat(t('Customers'), count(T.customers), 'users', G.blue, s.partial ? mtd : `${chg(T.customersChg)} ${vs}`)}
        ${stat(t('New customers'), count(T.newCustomers), 'userPlus', G.green, s.partial ? mtd : `${chg(T.newChg)} ${vs}`)}
        ${stat(t('Energy (kWh)'), count(T.kwh), 'zap', G.amber, `${chg(T.kwhChg)} ${vs}`)}
        ${stat(t('Charging sessions'), count(T.charged), 'checkCircle', G.pink, `${chg(T.chargedChg)} ${vs}`)}
        ${stat(t('Failed starts (0 kWh)'), count(T.zero || 0, 1, '%'), 'alert', G.red, `${chg(T.zeroChg, ' pp', false)} ${vs}`)}
      </div>
      <div class="grid g-21 stagger">
        <div class="glass card lift"><h3 class="card-title">${icon('chart')} ${t('Monthly revenue by station')}<span class="sub">${t('Last 13 months · million LAK')}</span></h3><div id="br-mo"></div><div class="legend br-legend" id="br-mo-l"></div></div>
        <div class="glass card lift"><h3 class="card-title">${icon('wallet')} ${t('Revenue by station')}<span class="sub">${mLabel(s.cur)} · ${t('million LAK')}</span></h3><div id="br-mdn-rev"></div></div>
      </div>
      <div class="grid g-21 mt stagger">
        <div class="glass card lift"><h3 class="card-title">${icon('calendar')} ${t('Daily revenue by station')}<span class="sub">${mLabel(s.cur)} · ${t('million LAK')}</span></h3><div id="br-mday"></div><div class="legend br-legend" id="br-mday-l"></div></div>
        <div class="glass card lift"><h3 class="card-title">${icon('users')} ${t('Customers by station')}<span class="sub">${mLabel(s.cur)}</span></h3><div id="br-mdn-cust"></div></div>
      </div>
      <div class="grid g-21 mt stagger">
        <div class="glass card lift"><h3 class="card-title">${icon('zap')} ${t('Charging sessions per month')}<span class="sub">${t('Charged vs failed (0 kWh)')}</span></h3><div id="br-mses"></div>
          <div class="legend br-legend"><span><i style="--c:#3b82f6"></i>${t('Charged')}</span><span><i style="--c:#f472b6"></i>${t('Failed (0 kWh)')}</span></div></div>
        <div class="glass card lift"><h3 class="card-title">${icon('zap')} ${t('Energy by station')}<span class="sub">${mLabel(s.cur)} · kWh</span></h3><div id="br-mdn-kwh"></div></div>
      </div>
      <div class="glass card lift mt"><h3 class="card-title">${icon('layers')} ${t('Station detail')}<span class="sub">${mLabel(s.cur)} ${vs}</span></h3>
        ${s.partial ? `<p class="muted br-note">${t('This month is not finished: revenue, kWh and sessions are compared with days 1–{d} of last month.', { d: s.covered })}</p>` : ''}
        <div class="table-wrap">${monthTable(s.rows, cmpLabel)}</div></div>`;
    counts();
    drawMonth(s);
  }

  function drawMonth(s) {
    const xs = s.months;
    const sts = [...new Set(s.M.map((x) => x.station))].sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a));
    barChart($('#br-mo', body), { labels: xs.map(mShort), series: sts.map((st) => ({ name: st, color: colorOf(st), values: xs.map((m) => m1((s.M.find((x) => x.month === m && x.station === st) || {}).revenue_lak)) })), unit: ' M', height: 270 });
    $('#br-mo-l', body).innerHTML = [...sts].reverse().map((st) => `<span><i style="--c:${colorOf(st)}"></i>${esc(st)}</span>`).join('');
    const live = s.rows.filter((x) => x.revenue > 0);
    donut($('#br-mdn-rev', body), live.map((x) => ({ label: `${x.station} · ${x.share}%`, value: m1(x.revenue), color: colorOf(x.station) })), { centerLabel: t('million LAK') });
    const D = s.D.filter((x) => x.date.slice(0, 7) === s.cur);
    const days = [...new Set(D.map((x) => x.date))].sort();
    const dst = [...new Set(D.map((x) => x.station))].sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a));
    if (days.length) {
      barChart($('#br-mday', body), { labels: days.map(dShort), series: dst.map((st) => ({ name: st, color: colorOf(st), values: days.map((d) => m1((D.find((x) => x.date === d && x.station === st) || {}).revenue_lak)) })), unit: ' M', height: 270 });
      $('#br-mday-l', body).innerHTML = [...dst].reverse().map((st) => `<span><i style="--c:${colorOf(st)}"></i>${esc(st)}</span>`).join('');
    } else $('#br-mday', body).innerHTML = emptyState(t('Daily figures are kept for this month and last month only'), 'calendar');
    donut($('#br-mdn-cust', body), s.rows.filter((x) => x.customers > 0).map((x) => ({ label: `${x.station} · ${t('new')} ${x.newCustomers}`, value: x.customers, color: colorOf(x.station) })), { centerLabel: t('customers') });
    barChart($('#br-mses', body), { labels: xs.map(mShort), series: [
      { name: t('Charged'), color: '#3b82f6', values: xs.map((m) => s.M.filter((x) => x.month === m).reduce((a, x) => a + num(x.charged), 0)) },
      { name: t('Failed (0 kWh)'), color: '#f472b6', values: xs.map((m) => s.M.filter((x) => x.month === m).reduce((a, x) => a + num(x.sessions) - num(x.charged), 0)) },
    ], height: 270 });
    donut($('#br-mdn-kwh', body), s.rows.filter((x) => x.kwh > 0).map((x) => ({ label: x.station, value: x.kwh, color: colorOf(x.station) })), { centerLabel: 'kWh' });
  }

  function monthTable(rows, cmpLabel) {
    return `<table class="rank-table br-table"><thead><tr><th>${t('Station')}</th><th class="num">${t('Revenue (LAK)')}</th><th class="num">${esc(cmpLabel)}</th><th class="num">±%</th><th class="num">${t('Share')}</th><th class="num">${t('LAK / day')}</th>
      <th class="num">${t('Customers')}</th><th class="num">±%</th><th class="num">${t('New')}</th><th class="num">${t('LAK / customer')}</th><th class="num">kWh</th><th class="num">${t('Charged')}</th><th class="num">${t('kWh / session')}</th><th class="num">0 kWh %</th></tr></thead><tbody>
      ${rows.map((x) => `<tr><td><span class="br-dot" style="--c:${colorOf(x.station)}"></span><b>${esc(x.station)}</b></td>
        <td class="num">${n0(x.revenue)}</td><td class="num muted">${n0(x.revenuePrev)}</td><td class="num">${chg(x.revenueChg)}</td><td class="num">${x.share}%</td><td class="num">${n0(x.perDay)}</td>
        <td class="num">${n0(x.customers)}</td><td class="num">${chg(x.customersChg)}</td><td class="num">${n0(x.newCustomers)}</td><td class="num">${n0(x.perCustomer)}</td>
        <td class="num">${n0(x.kwh)}</td><td class="num">${n0(x.charged)}</td><td class="num">${x.perSession}</td>
        <td class="num" style="${x.zero >= 20 ? 'color:var(--bad);font-weight:600' : ''}">${x.zero == null ? '—' : x.zero.toFixed(1)}</td></tr>`).join('')}</tbody></table>`;
  }

  function draw(s) {
    const xs = s.weeks;
    const byRev = s.rows.map((x) => x.station).filter((x) => s.W.some((w) => w.station === x && w.revenue_lak > 0)).reverse();
    barChart($('#br-wk', body), { labels: xs.map(dShort), series: byRev.map((st) => ({ name: st, color: colorOf(st), values: xs.map((w) => m1((s.W.find((x) => x.week_start === w && x.station === st) || {}).revenue_lak)) })), unit: ' M', height: 270 });
    $('#br-wk-l', body).innerHTML = [...byRev].reverse().map((st) => `<span><i style="--c:${colorOf(st)}"></i>${esc(st)}</span>`).join('');
    const live = s.rows.filter((x) => x.revenue > 0);
    donut($('#br-dn-rev', body), live.map((x) => ({ label: `${x.station} · ${x.share}%`, value: m1(x.revenue), color: colorOf(x.station) })), { centerLabel: t('million LAK') });
    const daily = s.daily;
    const days = [...new Set(daily.map((x) => x.date))].sort();
    const dst = [...new Set(daily.map((x) => x.station))].sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a));
    barChart($('#br-day', body), { labels: days.map(dShort), series: dst.map((st) => ({ name: st, color: colorOf(st), values: days.map((d) => m1((daily.find((x) => x.date === d && x.station === st) || {}).revenue_lak)) })), unit: ' M', height: 270 });
    $('#br-day-l', body).innerHTML = [...dst].reverse().map((st) => `<span><i style="--c:${colorOf(st)}"></i>${esc(st)}</span>`).join('');
    donut($('#br-dn-cust', body), s.rows.filter((x) => x.customers > 0).map((x) => ({ label: `${x.station} · ${t('new')} ${x.newCustomers}`, value: x.customers, color: colorOf(x.station) })), { centerLabel: t('customers') });
    barChart($('#br-ses', body), { labels: xs.map(dShort), series: [
      { name: t('Charged'), color: '#3b82f6', values: xs.map((w) => s.W.filter((x) => x.week_start === w).reduce((a, x) => a + Number(x.charged || 0), 0)) },
      { name: t('Failed (0 kWh)'), color: '#f472b6', values: xs.map((w) => s.W.filter((x) => x.week_start === w).reduce((a, x) => a + Number(x.sessions || 0) - Number(x.charged || 0), 0)) },
    ], height: 270 });
    const C = s.C;
    donut($('#br-dn-health', body), [
      { label: t('Working'), value: C.filter((x) => x.priority === '' || x.priority == null).length, color: '#10b981' },
      { label: t('Watch'), value: C.filter((x) => x.priority == 3).length, color: '#f59e0b' },
      { label: t('Fix'), value: C.filter((x) => x.priority == 2).length, color: '#fb923c' },
      { label: t('Urgent (offline / no sessions)'), value: C.filter((x) => x.priority == 1).length, color: '#ef4444' },
      { label: t('Not opened yet'), value: C.filter((x) => x.priority == 4).length, color: '#94a3b8' },
    ], { centerLabel: t('chargers') });
  }

  function fixTable(C) {
    const rows = C.filter((x) => x.priority >= 1 && x.priority <= 3).sort((a, b) => a.priority - b.priority || String(a.charger).localeCompare(b.charger, undefined, { numeric: true }));
    if (!rows.length) return emptyState(t('No chargers to fix this week 🎉'), 'checkCircle');
    return `<table class="rank-table br-table"><thead><tr><th>${t('Level')}</th><th>${t('Charger')}</th><th>${t('Status')}</th><th class="num">${t('Sessions')}</th><th class="num">0 kWh %</th><th class="num">${t('Revenue (LAK)')}</th><th class="num">${t('Last week')}</th><th>${t('Last charge')}</th><th>${t('Issue')}</th></tr></thead><tbody>
      ${rows.map((x) => { const p = PRIO[x.priority]; const z = x.zero_kwh_pct === '' || x.zero_kwh_pct == null ? null : Number(x.zero_kwh_pct); return `<tr>
        <td><span class="load-tag ${p[0]}">${x.priority} · ${t(p[1])}</span></td>
        <td><span class="br-dot" style="--c:${colorOf(x.station)}"></span><b>${esc(String(x.charger).replace(/^PANDA-/, ''))}</b></td>
        <td><span class="load-tag ${x.status === 'ONLINE' ? 'free' : 'overloaded'}">${esc(x.status || '—')}</span></td>
        <td class="num">${n0(x.sessions)}</td>
        <td class="num">${z == null ? '—' : `${z.toFixed(1)}<span class="br-bar"><i style="width:${Math.min(100, z)}%;background:${z >= 30 ? 'var(--bad)' : 'var(--warn)'}"></i></span>`}</td>
        <td class="num">${n0(x.revenue_lak)}</td><td class="num muted">${n0(x.prev_revenue_lak)}</td>
        <td class="muted">${esc(x.last_charged || '—')}</td><td class="br-issue">${esc(x.issues || '')}</td></tr>`; }).join('')}</tbody></table>
      ${C.some((x) => x.priority == 4) ? `<p class="muted br-note">+ ${C.filter((x) => x.priority == 4).length} ${t('chargers with no sessions for 60+ days (likely not opened yet)')}: ${C.filter((x) => x.priority == 4).map((x) => esc(String(x.charger).replace(/^PANDA-/, ''))).join(', ')}</p>` : ''}`;
  }

  function stationTable(rows) {
    return `<table class="rank-table br-table"><thead><tr><th>${t('Station')}</th><th class="num">${t('Revenue (LAK)')}</th><th class="num">${t('Last week')}</th><th class="num">±%</th><th class="num">${t('Share')}</th>
      <th class="num">${t('Customers')}</th><th class="num">±%</th><th class="num">${t('New')}</th><th class="num">${t('LAK / customer')}</th><th class="num">kWh</th><th class="num">${t('Charged')}</th><th class="num">${t('kWh / session')}</th><th class="num">0 kWh %</th><th class="num">${t('To fix')}</th></tr></thead><tbody>
      ${rows.map((x) => `<tr><td><span class="br-dot" style="--c:${colorOf(x.station)}"></span><b>${esc(x.station)}</b></td>
        <td class="num">${n0(x.revenue)}</td><td class="num muted">${n0(x.revenuePrev)}</td><td class="num">${chg(x.revenueChg)}</td><td class="num">${x.share}%</td>
        <td class="num">${n0(x.customers)}</td><td class="num">${chg(x.customersChg)}</td><td class="num">${n0(x.newCustomers)}</td><td class="num">${n0(x.perCustomer)}</td>
        <td class="num">${n0(x.kwh)}</td><td class="num">${n0(x.charged)}</td><td class="num">${x.perSession}</td>
        <td class="num" style="${x.zero >= 20 ? 'color:var(--bad);font-weight:600' : ''}">${x.zero == null ? '—' : x.zero.toFixed(1)}</td>
        <td class="num" style="${x.fix ? 'color:var(--bad);font-weight:600' : ''}">${x.fix}</td></tr>`).join('')}</tbody></table>`;
  }

  const reload = () => load().catch((e) => { body.innerHTML = `<div class="glass card empty">${icon('alert')}${esc(e.message)}</div>`; });
  $('#br-prev', page).onclick = () => {
    if (st.mode === 'month') { const i = st.months.indexOf(st.month); if (i > 0) { st.month = st.months[i - 1]; reload(); } return; }
    const i = st.weeks.indexOf(st.week); if (i >= 0 && i < st.weeks.length - 1) { st.week = st.weeks[i + 1]; reload(); }
  };
  $('#br-next', page).onclick = () => {
    if (st.mode === 'month') { const i = st.months.indexOf(st.month); if (i >= 0 && i < st.months.length - 1) { st.month = st.months[i + 1]; reload(); } return; }
    const i = st.weeks.indexOf(st.week); if (i > 0) { st.week = st.weeks[i - 1]; reload(); }
  };
  segmented($('#br-mode', page), (v) => { st.mode = v; setTitle('REPORT', v === 'month' ? t('Revenue, customers and energy per month') : t('Revenue, customers and chargers to fix · for the Saturday meeting')); reload(); });
  $('#br-print', page).onclick = () => window.print();
  await reload();
  const onTheme = () => reload();
  window.addEventListener('tw:theme', onTheme);
  return () => window.removeEventListener('tw:theme', onTheme);
}
