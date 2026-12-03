// Planning boards — a shared whiteboard for planning together: rectangles, circles, triangles, diamonds,
// sticky notes, text, lines/arrows and free drawing. Changes are saved to the server as small "ops"
// (put an item / delete an item) and arrive live for everyone who has the board open ('tw:board' events).
import {
  S, api, esc, $, $$, h, icon, toast, toastErr, setTitle, openModal, confirmDialog, emptyState, timeAgo, avatar, dept, deptShort, deptName, t,
} from '../utils.js';

// ---------------------------------------------------------------- look
const INK = ['ink', '#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899', '#64748b'];
const FILL = ['none', '#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899', '#64748b'];
const NOTE = ['#fef08a', '#fbcfe8', '#bbf7d0', '#bfdbfe', '#fed7aa', '#e9d5ff'];
const WIDTH = [2, 4, 8];
const SIZES = [[14, 'S'], [20, 'M'], [28, 'L'], [44, 'XL']];
const BOX = ['rect', 'ellipse', 'triangle', 'diamond', 'note', 'text'];
const LINES = ['line', 'arrow', 'pen'];
const SHAPES = ['rect', 'ellipse', 'triangle', 'diamond'];
const NOTE_INK = '#1f2937';

const TOOLS = [
  ['select', 'pointer', 'Select', 'V'], ['pan', 'hand', 'Move the board', 'H'], null,
  ['rect', 'square', 'Rectangle', 'R'], ['ellipse', 'circle', 'Circle', 'O'], ['triangle', 'triangle', 'Triangle', 'G'], ['diamond', 'diamond', 'Diamond', 'D'], null,
  ['note', 'sticky', 'Sticky note', 'N'], ['text', 'type', 'Text', 'T'], ['pen', 'pen', 'Pen', 'P'], ['line', 'line', 'Line', 'L'], ['arrow', 'arrow', 'Arrow', 'A'], ['eraser', 'eraser', 'Eraser', 'E'],
];

const col = (c) => (c === 'ink' ? 'var(--ink)' : c);
const r2 = (n) => Math.round(n * 100) / 100;
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : null);

function bbox(it) {
  if (LINES.includes(it.kind)) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (let i = 0; i < it.pts.length; i += 2) {
      x1 = Math.min(x1, it.pts[i]); x2 = Math.max(x2, it.pts[i]);
      y1 = Math.min(y1, it.pts[i + 1]); y2 = Math.max(y2, it.pts[i + 1]);
    }
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }
  return { x: it.x, y: it.y, w: it.w, h: it.h };
}
const unionBox = (list) => {
  if (!list.length) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const it of list) { const b = bbox(it); x1 = Math.min(x1, b.x); y1 = Math.min(y1, b.y); x2 = Math.max(x2, b.x + b.w); y2 = Math.max(y2, b.y + b.h); }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
};

function penPath(p) {
  if (p.length === 2 || (p.length === 4 && p[0] === p[2] && p[1] === p[3])) return `M${p[0]} ${p[1]}l0.01 0`;
  let d = `M${p[0]} ${p[1]}`;
  for (let i = 2; i < p.length - 2; i += 2) {
    const mx = (p[i] + p[i + 2]) / 2, my = (p[i + 1] + p[i + 3]) / 2;
    d += `Q${p[i]} ${p[i + 1]} ${r2(mx)} ${r2(my)}`;
  }
  return d + `L${p[p.length - 2]} ${p[p.length - 1]}`;
}
function arrowHead(it) {
  const [x1, y1, x2, y2] = it.pts;
  const a = Math.atan2(y2 - y1, x2 - x1), L = 10 + it.sw * 2.6;
  const p = (da) => `${r2(x2 - L * Math.cos(a + da))},${r2(y2 - L * Math.sin(a + da))}`;
  return `<polygon points="${x2},${y2} ${p(0.42)} ${p(-0.42)}" style="fill:${col(it.stroke)};stroke:${col(it.stroke)};stroke-width:${it.sw};stroke-linejoin:round"/>`;
}

/** SVG for one item (world coordinates) */
function itemSvg(it, preview = false) {
  const { x, y, w, h: hh } = it;
  const stroke = it.stroke === 'none' ? 'stroke:none' : `stroke:${col(it.stroke)};stroke-width:${it.sw};stroke-linejoin:round`;
  const fill = it.fill === 'none' ? 'fill:none' : `fill:${it.fill};fill-opacity:.22`;
  const pe = preview ? '' : ' pointer-events="all"';
  let s = '';
  switch (it.kind) {
    case 'rect': s = `<rect x="${x}" y="${y}" width="${w}" height="${hh}" rx="${r2(Math.min(10, w / 4, hh / 4))}" style="${fill};${stroke}"${pe}/>`; break;
    case 'ellipse': s = `<ellipse cx="${r2(x + w / 2)}" cy="${r2(y + hh / 2)}" rx="${r2(w / 2)}" ry="${r2(hh / 2)}" style="${fill};${stroke}"${pe}/>`; break;
    case 'triangle': s = `<polygon points="${r2(x + w / 2)},${y} ${r2(x + w)},${r2(y + hh)} ${x},${r2(y + hh)}" style="${fill};${stroke}"${pe}/>`; break;
    case 'diamond': s = `<polygon points="${r2(x + w / 2)},${y} ${r2(x + w)},${r2(y + hh / 2)} ${r2(x + w / 2)},${r2(y + hh)} ${x},${r2(y + hh / 2)}" style="${fill};${stroke}"${pe}/>`; break;
    case 'note': s = `<rect x="${x}" y="${y}" width="${w}" height="${hh}" rx="6" class="bd-note" style="fill:${it.fill === 'none' ? NOTE[0] : it.fill}"${pe}/>`; break;
    case 'text': s = preview ? '' : `<rect x="${x}" y="${y}" width="${w}" height="${hh}" style="fill:transparent;stroke:none"${pe}/>`; break;
    case 'line': case 'arrow': {
      const [x1, y1, x2, y2] = it.pts;
      s = `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" style="${stroke};stroke-linecap:round"/>${it.kind === 'arrow' ? arrowHead(it) : ''}`;
      if (!preview) s += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="bd-hit" style="stroke-width:${it.sw + 14}"/>`;
      break;
    }
    case 'pen': {
      const d = penPath(it.pts);
      s = `<path d="${d}" style="fill:none;stroke:${col(it.stroke)};stroke-width:${it.sw};stroke-linecap:round;stroke-linejoin:round"/>`;
      if (!preview) s += `<path d="${d}" class="bd-hit" style="stroke-width:${it.sw + 14}"/>`;
      break;
    }
  }
  if (BOX.includes(it.kind) && it.text) {
    const tc = it.kind === 'note' ? NOTE_INK : col(it.stroke === 'none' ? 'ink' : it.stroke);
    const pad = it.kind === 'triangle' ? `padding:${r2(hh * 0.38)}px ${r2(w * 0.2)}px 6px` : it.kind === 'diamond' ? `padding:${r2(hh * 0.2)}px ${r2(w * 0.2)}px` : '';
    s += `<foreignObject x="${x}" y="${y}" width="${Math.max(w, 1)}" height="${Math.max(hh, 1)}" pointer-events="none" class="bd-fo"><div xmlns="http://www.w3.org/1999/xhtml" class="bd-txt k-${it.kind}" style="font-size:${it.fs}px;color:${tc};${it.bold ? 'font-weight:700;' : ''}${pad}">${esc(it.text)}</div></foreignObject>`;
  }
  return s;
}

const scopeLabel = (b) => (b.dept_code ? deptShort(dept(b.dept_code)) : t('Whole company'));
const scopeChip = (b) => {
  const d = b.dept_code ? dept(b.dept_code) : null;
  return `<span class="chip">${d ? `<span class="dot" style="background:${d.color}"></span>` : icon('globe')}${esc(scopeLabel(b))}</span>`;
};

export async function renderBoards(page, id) {
  return id ? renderEditor(page, Number(id)) : renderList(page);
}

// ======================================================================
// List of boards
// ======================================================================
async function renderList(page) {
  setTitle(t('Planning boards'), t('Plan the work together'));
  page.innerHTML = `<div class="toolbar">
      <div class="search"><span>${icon('search')}</span><input class="input" id="bl-q" type="search" placeholder="${t('Search board…')}"></div>
      <div class="spacer"></div>
      <button class="btn btn-primary" id="bl-new">${icon('plus')} ${t('New board')}</button>
    </div>
    <div class="bd-grid" id="bl-grid"><div class="skeleton" style="min-height:220px"></div><div class="skeleton" style="min-height:220px"></div><div class="skeleton" style="min-height:220px"></div></div>`;
  let boards = [];
  let q = '';
  const draw = () => {
    const list = boards.filter((b) => !q || `${b.title} ${scopeLabel(b)}`.toLowerCase().includes(q));
    $('#bl-grid', page).innerHTML = list.length ? list.map(cardHtml).join('') : `<div class="glass card bd-empty">${emptyState(boards.length ? t('No boards match your search') : t('No boards yet. Make the first one to plan your work together'), 'board')}
      ${boards.length ? '' : `<button class="btn btn-primary" data-new>${icon('plus')} ${t('New board')}</button>`}</div>`;
  };
  const load = async () => { boards = await api('/api/boards'); draw(); };

  $('#bl-q', page).addEventListener('input', (e) => { q = e.target.value.trim().toLowerCase(); draw(); });
  $('#bl-new', page).addEventListener('click', () => newBoard());
  page.addEventListener('click', async (e) => {
    if (e.target.closest('[data-new]')) return newBoard();
    const menuBtn = e.target.closest('[data-menu]');
    if (menuBtn) {
      e.stopPropagation();
      const wrap = menuBtn.parentElement;
      const ex = $('.menu', wrap); if (ex) return ex.remove();
      $$('.bd-card .menu', page).forEach((m) => m.remove());
      const b = boards.find((x) => x.id === Number(menuBtn.dataset.menu));
      const m = h(`<div class="menu glass"><button data-a="rename">${icon('edit')}${t('Rename')}</button>${b.can_delete ? `<button data-a="del" class="btn-danger">${icon('trash')}${t('Delete board')}</button>` : ''}</div>`);
      wrap.appendChild(m);
      m.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const a = ev.target.closest('[data-a]')?.dataset.a; if (!a) return;
        m.remove();
        if (a === 'rename') { const nt = await askTitle(b.title); if (nt) { try { await api(`/api/boards/${b.id}`, { method: 'PATCH', body: { title: nt } }); await load(); } catch (err) { toastErr(err); } } }
        if (a === 'del' && await confirmDialog(t('Delete board'), t('Delete "{name}" and everything on it? This cannot be undone.', { name: b.title }), { ok: t('Delete'), danger: true })) {
          try { await api(`/api/boards/${b.id}`, { method: 'DELETE' }); toast(t('Board deleted'), 'ok'); await load(); } catch (err) { toastErr(err); }
        }
      });
      setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }));
      return;
    }
    const card = e.target.closest('[data-board]');
    if (card) location.hash = `#/boards/${card.dataset.board}`;
  });
  page.addEventListener('keydown', (e) => { const c = e.target.closest('[data-board]'); if (c && (e.key === 'Enter' || e.key === ' ') && e.target === c) { e.preventDefault(); location.hash = `#/boards/${c.dataset.board}`; } });

  await load();
  const timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 30000);
  return () => clearInterval(timer);
}

function cardHtml(b) {
  const box = unionBox(b.preview);
  const pad = 30;
  const vb = box ? `${box.x - pad} ${box.y - pad} ${Math.max(box.w + pad * 2, 200)} ${Math.max(box.h + pad * 2, 120)}` : '0 0 400 240';
  const prev = b.preview.length ? `<svg class="bd-prev-svg" viewBox="${vb}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">${b.preview.map((it) => itemSvg(it, true)).join('')}</svg>` : `<div class="bd-prev-empty">${icon('board')}</div>`;
  return `<div class="glass card bd-card lift" data-board="${b.id}" tabindex="0" role="link" aria-label="${esc(b.title)}">
    <div class="bd-prev">${prev}${b.viewers.length ? `<div class="bd-live"><span class="live-dot"></span>${t('{n} here now', { n: b.viewers.length })}</div>` : ''}</div>
    <div class="bd-card-body">
      <div class="bd-card-top"><b class="bd-card-title">${esc(b.title)}</b>
        <div class="rel"><button class="btn btn-icon btn-ghost btn-sm" data-menu="${b.id}" aria-label="${t('More')}">${icon('menu')}</button></div></div>
      <div class="bd-card-meta">${scopeChip(b)}<span class="muted">${t('{n} items', { n: b.items })}</span></div>
      <small class="muted">${t('Edited {when} by {name}', { when: timeAgo(b.updated_at), name: esc(b.updated_by_name || b.creator_name || '—') })}</small>
    </div></div>`;
}

function askTitle(current) {
  return new Promise((resolve) => {
    let done = false;
    const m = openModal(`<div class="modal-head"><h2>${icon('edit')} ${t('Rename')}</h2><button class="btn btn-icon btn-ghost" data-close aria-label="${t('Close')}">${icon('x')}</button></div>
      <form><div class="field"><label for="bt-name">${t('Board name')}</label><input class="input" id="bt-name" name="title" required maxlength="120" value="${esc(current)}"></div>
      <div class="modal-foot"><button type="button" class="btn" data-close>${t('Cancel')}</button><button class="btn btn-primary">${t('Save')}</button></div></form>`, { onClose: () => !done && resolve(null) });
    $('form', m.el).addEventListener('submit', (e) => { e.preventDefault(); done = true; resolve(e.target.title.value.trim()); m.close(); });
  });
}

// ---------------------------------------------------------------- templates
const TEMPLATES = [
  ['blank', 'Blank board', 'board'],
  ['kanban', 'To do / Doing / Done', 'kanban'],
  ['week', 'Weekly plan (Mon–Fri)', 'calendar'],
  ['brainstorm', 'Brainstorm', 'sticky'],
];
function templateItems(key) {
  let z = 0;
  const box = (kind, x, y, w, hh, extra = {}) => ({ id: newId() + z, kind, x, y, w, h: hh, stroke: 'ink', fill: 'none', sw: 2, fs: 20, text: '', z: ++z, ...extra });
  if (key === 'kanban') {
    const cols = [['To do', '#eab308'], ['Doing', '#3b82f6'], ['Done', '#22c55e']];
    return cols.flatMap(([name, c], i) => [
      box('rect', i * 340, 0, 320, 620, { stroke: c, fill: c, sw: 2 }),
      box('text', i * 340 + 16, 12, 288, 44, { text: t(name), fs: 26, bold: true, stroke: c }),
      box('note', i * 340 + 30, 80, 260, 120, { fill: NOTE[i % NOTE.length], fs: 18 }),
    ]);
  }
  if (key === 'week') {
    const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
    return [
      box('text', 0, -70, 900, 50, { text: t('Plan for this week'), fs: 32, bold: true }),
      ...days.flatMap((d, i) => [
        box('rect', i * 250, 0, 236, 560, { stroke: '#8b5cf6', fill: i % 2 ? 'none' : '#8b5cf6', sw: 2 }),
        box('text', i * 250 + 14, 10, 208, 40, { text: t(d), fs: 22, bold: true, stroke: '#8b5cf6' }),
      ]),
    ];
  }
  if (key === 'brainstorm') {
    const around = [[-330, -200], [330, -200], [-330, 200], [330, 200], [0, -280], [0, 280]];
    return [
      box('ellipse', -150, -80, 300, 160, { stroke: '#8b5cf6', fill: '#8b5cf6', sw: 3, text: t('Main topic'), fs: 26, bold: true }),
      ...around.flatMap(([dx, dy], i) => {
        const nx = dx - 90, ny = dy - 70;
        const k = Math.hypot(dx, dy);
        return [
          { id: newId() + 'l' + i, kind: 'line', x: 0, y: 0, w: 0, h: 0, pts: [r2(dx * 150 / k), r2(dy * 80 / k), r2(dx * 0.62), r2(dy * 0.62)], stroke: '#64748b', fill: 'none', sw: 2, fs: 20, text: '', z: ++z },
          box('note', nx, ny, 180, 140, { fill: NOTE[i % NOTE.length], fs: 18 }),
        ];
      }),
    ];
  }
  return [];
}

function newBoard() {
  const opts = [`<option value="all">${t('Whole company')}</option>`, ...S.depts.filter((d) => d.visible).map((d) => `<option value="${d.code}" ${d.code === S.me.dept_code ? 'selected' : ''}>${esc(deptName(d))}</option>`)];
  const m = openModal(`<div class="modal-head"><h2>${icon('board')} ${t('New board')}</h2><button class="btn btn-icon btn-ghost" data-close aria-label="${t('Close')}">${icon('x')}</button></div>
    <form id="nb-form">
      <div class="field"><label for="nb-title">${t('Board name')} *</label><input class="input" id="nb-title" name="title" required maxlength="120" placeholder="${t('e.g. Plan for the new station')}"></div>
      <div class="field"><label for="nb-dept">${t('Who can see and edit it')}</label><select class="input" id="nb-dept" name="dept">${opts.join('')}</select></div>
      <div class="field"><span class="label">${t('Start from')}</span><div class="bd-tpls">${TEMPLATES.map(([k, label, ic], i) => `<label class="bd-tpl"><input type="radio" name="tpl" value="${k}" ${i ? '' : 'checked'}><span>${icon(ic)}${t(label)}</span></label>`).join('')}</div></div>
      <div class="error-text" id="nb-err"></div>
      <div class="modal-foot"><button type="button" class="btn" data-close>${t('Cancel')}</button><button class="btn btn-primary">${icon('plus')} ${t('Create board')}</button></div>
    </form>`);
  const f = $('#nb-form', m.el);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('.btn-primary', f); btn.disabled = true;
    try {
      const b = await api('/api/boards', { method: 'POST', body: { title: f.title.value, dept: f.dept.value } });
      const items = templateItems(f.tpl.value);
      if (items.length) await api(`/api/boards/${b.id}/ops`, { method: 'POST', body: { ops: items.map((item) => ({ op: 'put', item })) } });
      m.close();
      location.hash = `#/boards/${b.id}`;
    } catch (err) { $('#nb-err', m.el).textContent = err.message; btn.disabled = false; }
  });
}

// ======================================================================
// Board editor
// ======================================================================
async function renderEditor(page, boardId) {
  const data = await api(`/api/boards/${boardId}`);
  let board = data.board;
  setTitle(board.title, t('Planning boards'));
  const cid = newId(); // this tab

  page.innerHTML = `<div class="bd-wrap glass" id="bd-wrap">
    <div class="bd-top">
      <a class="btn btn-icon btn-ghost" href="#/boards" aria-label="${t('All boards')}" title="${t('All boards')}">${icon('left')}</a>
      <button class="bd-title" id="bd-title" title="${t('Rename')}">${esc(board.title)}</button>
      <span class="hide-sm">${scopeChip(board)}</span>
      <span class="bd-saved muted" id="bd-saved"></span>
      <div class="spacer"></div>
      <div class="avatars bd-viewers" id="bd-viewers"></div>
      <button class="btn btn-icon btn-ghost" id="bd-undo" title="${t('Undo')} (Ctrl+Z)" aria-label="${t('Undo')}">${icon('undo')}</button>
      <button class="btn btn-icon btn-ghost" id="bd-redo" title="${t('Redo')} (Ctrl+Y)" aria-label="${t('Redo')}">${icon('redo')}</button>
      <div class="bd-zoom"><button class="btn btn-icon btn-ghost" data-zoom="-1" aria-label="${t('Zoom out')}">${icon('minus')}</button><button class="bd-zl" id="bd-zl" title="${t('Fit everything on screen')}">100%</button><button class="btn btn-icon btn-ghost" data-zoom="1" aria-label="${t('Zoom in')}">${icon('plus')}</button></div>
      <button class="btn btn-icon btn-ghost hide-sm" id="bd-full" title="${t('Full screen')}" aria-label="${t('Full screen')}">${icon('maximize')}</button>
    </div>
    <div class="bd-stage" id="bd-stage">
      <svg class="bd-svg" id="bd-svg" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <pattern id="bd-grid" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1.1" class="bd-dot"/></pattern>
          <filter id="bd-shadow" x="-10%" y="-10%" width="130%" height="140%"><feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#000" flood-opacity=".18"/></filter>
        </defs>
        <rect width="100%" height="100%" fill="url(#bd-grid)" id="bd-gridrect"/>
        <g id="bd-world"><g id="bd-items"></g><g id="bd-draft"></g><g id="bd-sel"></g></g>
        <rect id="bd-marquee" class="bd-marquee" style="display:none"/>
      </svg>
      <div class="bd-tools glass" id="bd-tools" role="toolbar" aria-label="${t('Tools')}">${TOOLS.map((tl) => (tl ? `<button class="bd-tool" data-tool="${tl[0]}" title="${t(tl[2])} (${tl[3]})" aria-label="${t(tl[2])}">${icon(tl[1])}</button>` : '<i class="bd-sep"></i>')).join('')}</div>
      <div class="bd-panel glass" id="bd-panel" hidden></div>
      <div class="bd-hint muted" id="bd-hint"></div>
    </div>
  </div>`;

  const wrap = $('#bd-wrap', page), stage = $('#bd-stage', page), svg = $('#bd-svg', page);
  const world = $('#bd-world', svg), layer = $('#bd-items', svg), draft = $('#bd-draft', svg), selLayer = $('#bd-sel', svg), marquee = $('#bd-marquee', svg);
  const panel = $('#bd-panel', page);

  const items = new Map(data.items.map((it) => [it.id, it]));
  const sel = new Set();
  const view = { x: 0, y: 0, k: 1 };
  let tool = 'select';
  const cur = { stroke: 'ink', fill: 'none', sw: 4, fs: 20, note: NOTE[0], bold: false };
  const undoStack = [], redoStack = [];
  let act = null;
  let editing = null;
  let spaceDown = false;
  let clipboard = [];
  const pointers = new Map();

  // ---------------------------------------------------------------- view
  const applyView = () => {
    world.setAttribute('transform', `translate(${r2(view.x)} ${r2(view.y)}) scale(${view.k})`);
    const g = 24 * view.k;
    const pat = $('#bd-grid', svg);
    pat.setAttribute('width', g); pat.setAttribute('height', g);
    pat.setAttribute('x', r2(view.x % g)); pat.setAttribute('y', r2(view.y % g));
    $('circle', pat).setAttribute('r', Math.max(0.6, Math.min(1.4, view.k * 1.1)));
    $('#bd-zl', page).textContent = `${Math.round(view.k * 100)}%`;
    drawSel();
    if (editing) placeEditor();
  };
  const toWorld = (e) => { const r = svg.getBoundingClientRect(); return { x: (e.clientX - r.left - view.x) / view.k, y: (e.clientY - r.top - view.y) / view.k }; };
  function zoomAt(k, sx, sy) {
    k = Math.max(0.1, Math.min(4, k));
    view.x = sx - ((sx - view.x) / view.k) * k;
    view.y = sy - ((sy - view.y) / view.k) * k;
    view.k = k;
    applyView();
  }
  const zoomCenter = (k) => { const r = svg.getBoundingClientRect(); zoomAt(k, r.width / 2, r.height / 2); };
  function fit() {
    const r = svg.getBoundingClientRect();
    const b = unionBox([...items.values()]);
    if (!b) { view.k = 1; view.x = r.width / 2; view.y = r.height / 2; return applyView(); }
    const pad = Math.min(60, r.width * 0.05);
    const k = Math.max(0.1, Math.min(1, (r.width - pad * 2) / Math.max(b.w, 1), (r.height - pad * 2) / Math.max(b.h, 1)));
    view.k = k;
    view.x = r.width / 2 - (b.x + b.w / 2) * k;
    view.y = r.height / 2 - (b.y + b.h / 2) * k;
    applyView();
  }

  // ---------------------------------------------------------------- drawing
  const sorted = () => [...items.values()].sort((a, b) => a.z - b.z);
  const itemEl = (id) => layer.querySelector(`[data-id="${CSS.escape(id)}"]`);
  function renderAll() {
    layer.innerHTML = sorted().map((it) => `<g data-id="${esc(it.id)}" class="bd-item${editing?.id === it.id ? ' editing' : ''}">${itemSvg(it)}</g>`).join('');
    drawSel();
  }
  function renderOne(id) {
    const it = items.get(id), el = itemEl(id);
    if (!it || !el) return renderAll();
    el.innerHTML = itemSvg(it);
  }
  const maxZ = () => Math.max(0, ...[...items.values()].map((i) => i.z));
  const minZ = () => Math.min(0, ...[...items.values()].map((i) => i.z));

  function drawSel() {
    const list = [...sel].map((id) => items.get(id)).filter(Boolean);
    const k = view.k, hs = 9 / k, sw = 1.5 / k;
    let out = '';
    for (const it of list) {
      if (LINES.includes(it.kind) && it.kind !== 'pen') continue;
      const b = bbox(it), p = 4 / k;
      out += `<rect x="${b.x - p}" y="${b.y - p}" width="${b.w + p * 2}" height="${b.h + p * 2}" class="bd-selbox" style="stroke-width:${sw};stroke-dasharray:${5 / k} ${4 / k}"/>`;
    }
    if (list.length === 1) {
      const it = list[0];
      const handle = (name, x, y) => `<rect data-h="${name}" x="${x - hs / 2}" y="${y - hs / 2}" width="${hs}" height="${hs}" rx="${2 / k}" class="bd-handle h-${name}" style="stroke-width:${sw}"/>`;
      if (it.kind === 'line' || it.kind === 'arrow') {
        out += `<line x1="${it.pts[0]}" y1="${it.pts[1]}" x2="${it.pts[2]}" y2="${it.pts[3]}" class="bd-selbox" style="stroke-width:${sw};stroke-dasharray:${5 / k} ${4 / k}"/>`;
        out += handle('p0', it.pts[0], it.pts[1]) + handle('p1', it.pts[2], it.pts[3]);
      } else {
        const b = bbox(it);
        const HP = { nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5] };
        for (const [name, [fx, fy]] of Object.entries(HP)) out += handle(name, b.x + b.w * fx, b.y + b.h * fy);
      }
    } else if (list.length > 1) {
      const b = unionBox(list), p = 10 / k;
      out += `<rect x="${b.x - p}" y="${b.y - p}" width="${b.w + p * 2}" height="${b.h + p * 2}" class="bd-selbox group" style="stroke-width:${sw}"/>`;
    }
    selLayer.innerHTML = out;
    drawPanel();
  }

  // ---------------------------------------------------------------- saving / history
  let pending = [], sending = false, liveTimer = null;
  const saved = $('#bd-saved', page);
  async function flush() {
    if (sending || !pending.length) return;
    sending = true;
    const ops = pending; pending = [];
    saved.textContent = t('Saving…');
    try {
      await api(`/api/boards/${boardId}/ops`, { method: 'POST', body: { ops, cid } });
      saved.textContent = pending.length ? t('Saving…') : t('Saved');
    } catch (err) {
      toastErr(err);
      saved.textContent = '';
      reload();
    } finally { sending = false; if (pending.length) flush(); }
  }
  function send(changes) {
    for (const [id, it] of changes) {
      pending = pending.filter((o) => (o.op === 'put' ? o.item.id : o.id) !== id);
      pending.push(it ? { op: 'put', item: clone(it) } : { op: 'del', id });
    }
    flush();
  }
  /** Changes = Map(id → item or null). Applies them, records undo and saves. */
  function commit(before, after) {
    for (const [id, it] of after) { if (it) items.set(id, it); else { items.delete(id); sel.delete(id); } }
    undoStack.push({ before, after: new Map([...after].map(([id, it]) => [id, clone(it)])) });
    if (undoStack.length > 200) undoStack.shift();
    redoStack.length = 0;
    renderAll();
    send(after);
    drawHistory();
  }
  function applyMap(m) {
    for (const [id, it] of m) { if (it) items.set(id, clone(it)); else { items.delete(id); sel.delete(id); } }
    renderAll();
    send(m);
  }
  const undo = () => { const s = undoStack.pop(); if (!s) return; applyMap(s.before); redoStack.push(s); drawHistory(); };
  const redo = () => { const s = redoStack.pop(); if (!s) return; applyMap(s.after); undoStack.push(s); drawHistory(); };
  const drawHistory = () => { $('#bd-undo', page).disabled = !undoStack.length; $('#bd-redo', page).disabled = !redoStack.length; };
  /** While dragging: share the moving items every ~150 ms so others see them move */
  function sendLive(ids) {
    if (liveTimer) return;
    liveTimer = setTimeout(() => { liveTimer = null; if (act) send(new Map(ids.filter((id) => items.has(id)).map((id) => [id, items.get(id)]))); }, 150);
  }
  async function reload() {
    try {
      const d = await api(`/api/boards/${boardId}`);
      items.clear(); d.items.forEach((it) => items.set(it.id, it));
      for (const id of [...sel]) if (!items.has(id)) sel.delete(id);
      renderAll(); drawViewers(d.viewers);
    } catch (err) { if (err.status === 404 || err.status === 403) { toastErr(err); location.hash = '#/boards'; } }
  }
  const before = (ids) => new Map(ids.map((id) => [id, clone(items.get(id))]));
  const asMap = (list) => new Map(list.map((it) => [it.id, it]));

  // ---------------------------------------------------------------- tools
  const HINTS = {
    select: 'Click to select, drag to move. Double-click to write. Drag on empty space to select several',
    pan: 'Drag to move around the board. Scroll or pinch to zoom',
    rect: 'Drag to draw. Hold Shift for a square', ellipse: 'Drag to draw. Hold Shift for a circle', triangle: 'Drag to draw', diamond: 'Drag to draw',
    note: 'Click to add a sticky note', text: 'Click where you want to write', pen: 'Draw freely with the mouse, finger or pen',
    line: 'Drag to draw a line', arrow: 'Drag to draw an arrow', eraser: 'Drag over drawings to erase them',
  };
  function setTool(tl) {
    tool = tl;
    $$('[data-tool]', page).forEach((b) => b.classList.toggle('active', b.dataset.tool === tl));
    stage.dataset.tool = tl;
    if (tl !== 'select') { sel.clear(); drawSel(); } else drawPanel();
    $('#bd-hint', page).textContent = t(HINTS[tl]);
  }
  $('#bd-tools', page).addEventListener('click', (e) => { const b = e.target.closest('[data-tool]'); if (b) setTool(b.dataset.tool); });

  // ---------------------------------------------------------------- style panel
  function panelKinds() {
    if (sel.size) return [...new Set([...sel].map((id) => items.get(id)?.kind).filter(Boolean))];
    return ['select', 'pan', 'eraser'].includes(tool) ? [] : [tool];
  }
  function drawPanel() {
    if (act) return; // redrawn when the drag ends
    const kinds = panelKinds();
    panel.hidden = !kinds.length;
    if (!kinds.length) return;
    const first = sel.size ? items.get([...sel][0]) : null;
    const v = first ? { stroke: first.stroke, fill: first.fill, sw: first.sw, fs: first.fs, bold: !!first.bold, note: first.fill } : cur;
    const has = (list) => kinds.some((k) => list.includes(k));
    const onlyNotes = kinds.every((k) => k === 'note');
    let out = '';
    if (!onlyNotes) out += `<div class="bd-row" title="${t('Colour')}">${INK.map((c) => `<button class="bd-sw ${v.stroke === c ? 'on' : ''}" data-set="stroke" data-v="${c}" style="--c:${col(c)}" aria-label="${t('Colour')}"></button>`).join('')}</div>`;
    if (has(SHAPES)) out += `<div class="bd-row" title="${t('Fill')}">${FILL.map((c) => `<button class="bd-sw fill ${v.fill === c ? 'on' : ''} ${c === 'none' ? 'none' : ''}" data-set="fill" data-v="${c}" style="--c:${c === 'none' ? 'transparent' : c}" aria-label="${c === 'none' ? t('No fill') : t('Fill')}"></button>`).join('')}</div>`;
    if (has(['note'])) out += `<div class="bd-row" title="${t('Note colour')}">${NOTE.map((c) => `<button class="bd-sw note ${(first ? v.note : cur.note) === c ? 'on' : ''}" data-set="note" data-v="${c}" style="--c:${c}" aria-label="${t('Note colour')}"></button>`).join('')}</div>`;
    if (has([...SHAPES, ...LINES])) out += `<div class="bd-row seg-mini" title="${t('Line width')}">${WIDTH.map((w) => `<button class="${v.sw === w ? 'on' : ''}" data-set="sw" data-v="${w}" aria-label="${t('Line width')} ${w}"><i style="height:${w}px"></i></button>`).join('')}</div>`;
    if (has(BOX)) out += `<div class="bd-row seg-mini" title="${t('Text size')}">${SIZES.map(([s, l]) => `<button class="${v.fs === s ? 'on' : ''}" data-set="fs" data-v="${s}">${l}</button>`).join('')}<button class="${v.bold ? 'on' : ''}" data-set="bold" data-v="${v.bold ? '' : '1'}" aria-label="${t('Bold')}">${icon('bold')}</button></div>`;
    if (sel.size) {
      out += `<div class="bd-row acts">
        ${sel.size === 1 && BOX.includes(first.kind) ? `<button data-do="edit" title="${t('Write text')}">${icon('type')}</button>` : ''}
        <button data-do="dup" title="${t('Duplicate')} (Ctrl+D)">${icon('copy')}</button>
        <button data-do="front" title="${t('Bring to front')}">${icon('toFront')}</button>
        <button data-do="back" title="${t('Send to back')}">${icon('toBack')}</button>
        <button data-do="del" class="danger" title="${t('Delete')} (Del)">${icon('trash')}</button></div>`;
    }
    panel.innerHTML = out;
  }
  panel.addEventListener('pointerdown', (e) => e.stopPropagation());
  panel.addEventListener('click', (e) => {
    const s = e.target.closest('[data-set]');
    if (s) {
      const key = s.dataset.set;
      const val = key === 'sw' || key === 'fs' ? Number(s.dataset.v) : key === 'bold' ? !!s.dataset.v : s.dataset.v;
      if (key === 'note') cur.note = val; else cur[key] = val;
      if (sel.size) {
        const ids = [...sel];
        const b = before(ids);
        const after = new Map(ids.map((id) => {
          const it = clone(items.get(id));
          if (key === 'note') { if (it.kind === 'note') it.fill = val; }
          else if (key === 'fill') { if (SHAPES.includes(it.kind)) it.fill = val; }
          else if (key === 'stroke') { if (it.kind !== 'note') it.stroke = val; }
          else if (key === 'bold') { if (val) it.bold = true; else delete it.bold; }
          else it[key] = val;
          return [id, it];
        }));
        commit(b, after);
      } else drawPanel();
      return;
    }
    const d = e.target.closest('[data-do]')?.dataset.do;
    if (d === 'edit') startEdit([...sel][0]);
    if (d === 'dup') duplicate();
    if (d === 'front' || d === 'back') reorder(d);
    if (d === 'del') removeSel();
  });

  function removeSel() {
    if (!sel.size) return;
    const ids = [...sel];
    const b = before(ids);
    sel.clear();
    commit(b, new Map(ids.map((id) => [id, null])));
  }
  function reorder(where) {
    const list = [...sel].map((id) => items.get(id)).sort((a, b) => a.z - b.z);
    const b = before(list.map((i) => i.id));
    const base = where === 'front' ? maxZ() + 1 : minZ() - list.length - 1;
    commit(b, new Map(list.map((it, i) => [it.id, { ...clone(it), z: base + i }])));
  }
  function pasteItems(list, offset) {
    if (!list.length) return;
    let z = maxZ();
    const fresh = list.sort((a, b) => a.z - b.z).map((it) => {
      const c = clone(it);
      c.id = newId() + Math.random().toString(36).slice(2, 4);
      c.z = ++z;
      if (c.pts) c.pts = c.pts.map((n) => r2(n + offset)); else { c.x += offset; c.y += offset; }
      return c;
    });
    sel.clear();
    fresh.forEach((c) => sel.add(c.id));
    commit(new Map(fresh.map((c) => [c.id, null])), asMap(fresh));
  }
  const duplicate = () => pasteItems([...sel].map((id) => items.get(id)), 24);

  // ---------------------------------------------------------------- text editing
  let editorEl = null;
  /** isNew: a text box that is not saved yet — it is only kept if something is written in it */
  function startEdit(id, isNew = false) {
    const it = items.get(id);
    if (!it || !BOX.includes(it.kind)) return;
    finishEdit();
    editing = { id, start: isNew ? null : clone(it) };
    const tc = it.kind === 'note' ? NOTE_INK : col(it.stroke === 'none' ? 'ink' : it.stroke);
    editorEl = h(`<div class="bd-editor k-${it.kind}"><div class="bd-txt k-${it.kind}" style="font-size:${it.fs}px;color:${tc};${it.bold ? 'font-weight:700;' : ''}"><div class="bd-ce" contenteditable="plaintext-only" spellcheck="false"></div></div></div>`);
    const ce = $('.bd-ce', editorEl);
    ce.textContent = it.text || '';
    if (ce.contentEditable !== 'plaintext-only') ce.contentEditable = 'true';
    stage.appendChild(editorEl);
    placeEditor();
    itemEl(id)?.classList.add('editing');
    ce.focus();
    const range = document.createRange(); range.selectNodeContents(ce); range.collapse(false);
    const s = getSelection(); s.removeAllRanges(); s.addRange(range);
    ce.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); finishEdit(); }
    });
    ce.addEventListener('paste', (e) => { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text/plain')); });
    ce.addEventListener('blur', () => setTimeout(() => { if (editing?.id === id && document.activeElement !== ce) finishEdit(); }, 0));
    drawPanel();
  }
  function placeEditor() {
    const it = items.get(editing.id);
    if (!it) return finishEdit(true);
    Object.assign(editorEl.style, { left: `${it.x * view.k + view.x}px`, top: `${it.y * view.k + view.y}px`, width: `${it.w}px`, minHeight: `${it.h}px`, height: it.kind === 'text' ? 'auto' : `${it.h}px`, transform: `scale(${view.k})` });
    const inner = $('.bd-txt', editorEl);
    if (it.kind === 'triangle') inner.style.padding = `${r2(it.h * 0.38)}px ${r2(it.w * 0.2)}px 6px`;
    if (it.kind === 'diamond') inner.style.padding = `${r2(it.h * 0.2)}px ${r2(it.w * 0.2)}px`;
  }
  function finishEdit(dropped = false) {
    if (!editing) return;
    const { id, start } = editing;
    const ce = $('.bd-ce', editorEl);
    const text = ce.innerText.replace(/\n$/, '').slice(0, 5000);
    const textH = editorEl.offsetHeight;
    editorEl.remove(); editorEl = null; editing = null;
    const it = items.get(id);
    if (dropped || !it) return renderAll();
    if (it.kind === 'text' && !text.trim()) {
      sel.delete(id);
      if (!start) { items.delete(id); return renderAll(); }
      return commit(new Map([[id, start]]), new Map([[id, null]]));
    }
    const after = { ...clone(it), text };
    if (it.kind === 'text') after.h = r2(Math.max(it.fs * 1.6, textH));
    if (start && after.text === start.text && after.h === start.h) return renderAll();
    commit(new Map([[id, start]]), new Map([[id, after]]));
  }

  // ---------------------------------------------------------------- pointer
  const hitId = (target) => target.closest?.('[data-id]')?.dataset.id || null;
  function pan(e) { const p = pointers.get(e.pointerId); view.x += e.clientX - p.x; view.y += e.clientY - p.y; applyView(); }

  svg.addEventListener('pointerdown', (e) => {
    if (editing) finishEdit();
    if (e.button === 2) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    svg.setPointerCapture(e.pointerId);
    if (pointers.size === 2) {
      // second finger: zoom/pan with two fingers (drop whatever the first finger started)
      if (act?.type === 'move' || act?.type === 'resize') { for (const [id, it] of act.orig) items.set(id, it); renderAll(); }
      draft.innerHTML = ''; marquee.style.display = 'none';
      const [a, b] = [...pointers.values()];
      act = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, k: view.k };
      return;
    }
    if (pointers.size > 2) return;
    const w = toWorld(e);
    const id = hitId(e.target);
    const handle = e.target.dataset?.h;
    if (e.button === 1 || spaceDown || tool === 'pan' || (e.pointerType === 'touch' && tool === 'select' && !id && !handle)) { act = { type: 'pan' }; stage.classList.add('panning'); return; }

    if (tool === 'select') {
      if (handle && sel.size === 1) {
        const sid = [...sel][0];
        act = { type: 'resize', id: sid, h: handle, w0: w, orig: before([sid]) };
        return;
      }
      if (id) {
        if (e.shiftKey) { if (sel.has(id)) { sel.delete(id); drawSel(); return; } sel.add(id); }
        else if (!sel.has(id)) { sel.clear(); sel.add(id); }
        drawSel();
        act = { type: 'move', w0: w, orig: before([...sel]), moved: false };
        return;
      }
      if (!e.shiftKey) sel.clear();
      act = { type: 'marquee', w0: w, base: new Set(sel) };
      drawSel();
      return;
    }
    if (tool === 'eraser') { act = { type: 'erase', ids: new Set() }; eraseAt(e); return; }
    if (tool === 'pen') {
      act = { type: 'pen', pts: [r2(w.x), r2(w.y)] };
      draft.innerHTML = `<path class="bd-draftpen" style="fill:none;stroke:${col(cur.stroke)};stroke-width:${cur.sw};stroke-linecap:round;stroke-linejoin:round"/>`;
      $('path', draft).setAttribute('d', penPath(act.pts));
      return;
    }
    const base = { id: newId(), kind: tool, stroke: cur.stroke, fill: 'none', sw: cur.sw, fs: cur.fs, text: '', z: maxZ() + 1 };
    if (cur.bold) base.bold = true;
    if (tool === 'line' || tool === 'arrow') { act = { type: 'create', it: { ...base, x: 0, y: 0, w: 0, h: 0, pts: [r2(w.x), r2(w.y), r2(w.x), r2(w.y)] }, w0: w }; }
    else {
      if (SHAPES.includes(tool)) base.fill = cur.fill;
      if (tool === 'note') { base.fill = cur.note; base.stroke = 'none'; }
      if (tool === 'text' && cur.stroke === 'none') base.stroke = 'ink';
      act = { type: 'create', it: { ...base, x: r2(w.x), y: r2(w.y), w: 0, h: 0 }, w0: w };
    }
    draft.innerHTML = itemSvg(act.it, true);
  });

  svg.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    if (act?.type === 'pinch') {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      const r = svg.getBoundingClientRect();
      view.x += cx - act.cx; view.y += cy - act.cy;
      act.cx = cx; act.cy = cy;
      zoomAt(act.k * (d / act.d), cx - r.left, cy - r.top);
      return;
    }
    if (act?.type === 'pan') { pan(e); pointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); return; }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!act) return;
    const w = toWorld(e);
    const dx = w.x - act.w0?.x, dy = w.y - act.w0?.y;
    switch (act.type) {
      case 'move': {
        if (!act.moved && Math.hypot(dx, dy) * view.k < 3) return;
        act.moved = true;
        for (const [id, o] of act.orig) {
          const it = clone(o);
          if (it.pts) it.pts = o.pts.map((n, i) => r2(n + (i % 2 ? dy : dx))); else { it.x = r2(o.x + dx); it.y = r2(o.y + dy); }
          items.set(id, it);
          renderOne(id);
        }
        drawSel();
        sendLive([...act.orig.keys()]);
        break;
      }
      case 'resize': {
        const o = act.orig.get(act.id), it = clone(o);
        if (act.h === 'p0' || act.h === 'p1') {
          const i = act.h === 'p0' ? 0 : 2;
          let nx = w.x, ny = w.y;
          if (e.shiftKey) { // snap to 45°
            const ox = it.pts[2 - i], oy = it.pts[3 - i];
            const ang = Math.round(Math.atan2(ny - oy, nx - ox) / (Math.PI / 4)) * (Math.PI / 4), len = Math.hypot(nx - ox, ny - oy);
            nx = ox + len * Math.cos(ang); ny = oy + len * Math.sin(ang);
          }
          it.pts[i] = r2(nx); it.pts[i + 1] = r2(ny);
        } else {
          const b = bbox(o);
          let x1 = b.x, y1 = b.y, x2 = b.x + b.w, y2 = b.y + b.h;
          if (act.h.includes('w')) x1 = Math.min(w.x, x2 - 4);
          if (act.h.includes('e')) x2 = Math.max(w.x, x1 + 4);
          if (act.h.includes('n')) y1 = Math.min(w.y, y2 - 4);
          if (act.h.includes('s')) y2 = Math.max(w.y, y1 + 4);
          if (e.shiftKey && act.h.length === 2 && b.w && b.h) { // keep the shape
            const s = Math.max((x2 - x1) / b.w, (y2 - y1) / b.h);
            if (act.h.includes('w')) x1 = x2 - b.w * s; else x2 = x1 + b.w * s;
            if (act.h.includes('n')) y1 = y2 - b.h * s; else y2 = y1 + b.h * s;
          }
          if (it.kind === 'pen') {
            const sx = b.w ? (x2 - x1) / b.w : 1, sy = b.h ? (y2 - y1) / b.h : 1;
            it.pts = o.pts.map((n, i) => (i % 2 ? r2(y1 + (n - b.y) * sy) : r2(x1 + (n - b.x) * sx)));
          } else Object.assign(it, { x: r2(x1), y: r2(y1), w: r2(x2 - x1), h: r2(y2 - y1) });
        }
        items.set(act.id, it);
        renderOne(act.id);
        drawSel();
        sendLive([act.id]);
        break;
      }
      case 'marquee': {
        const x = Math.min(act.w0.x, w.x), y = Math.min(act.w0.y, w.y), mw = Math.abs(dx), mh = Math.abs(dy);
        marquee.style.display = '';
        marquee.setAttribute('x', x * view.k + view.x); marquee.setAttribute('y', y * view.k + view.y);
        marquee.setAttribute('width', mw * view.k); marquee.setAttribute('height', mh * view.k);
        sel.clear(); act.base.forEach((id) => sel.add(id));
        for (const it of items.values()) {
          const b = bbox(it);
          if (b.x < x + mw && b.x + b.w > x && b.y < y + mh && b.y + b.h > y) sel.add(it.id);
        }
        drawSel();
        break;
      }
      case 'create': {
        const it = act.it;
        if (it.pts) {
          let nx = w.x, ny = w.y;
          if (e.shiftKey) {
            const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4), len = Math.hypot(dx, dy);
            nx = act.w0.x + len * Math.cos(ang); ny = act.w0.y + len * Math.sin(ang);
          }
          it.pts[2] = r2(nx); it.pts[3] = r2(ny);
        } else {
          let ww = Math.abs(dx), hh = Math.abs(dy);
          if (e.shiftKey || it.kind === 'note') ww = hh = Math.max(ww, hh);
          it.x = r2(dx < 0 ? act.w0.x - ww : act.w0.x); it.y = r2(dy < 0 ? act.w0.y - hh : act.w0.y);
          it.w = r2(ww); it.h = r2(hh);
        }
        draft.innerHTML = itemSvg(it, true);
        break;
      }
      case 'pen': {
        const p = act.pts, lx = p[p.length - 2], ly = p[p.length - 1];
        if (Math.hypot(w.x - lx, w.y - ly) * view.k < 2) return;
        if (p.length >= 6000) return;
        p.push(r2(w.x), r2(w.y));
        $('path', draft).setAttribute('d', penPath(p));
        break;
      }
      case 'erase': eraseAt(e); break;
    }
  });

  function eraseAt(e) {
    for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
      const id = el.closest?.('#bd-items [data-id]')?.dataset.id;
      if (id && !act.ids.has(id)) { act.ids.add(id); itemEl(id)?.classList.add('erasing'); }
    }
  }

  function endPointer(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (act?.type === 'pinch') { if (!pointers.size) act = null; return; }
    if (pointers.size) return;
    const a = act; act = null;
    stage.classList.remove('panning');
    if (!a) return;
    clearTimeout(liveTimer); liveTimer = null;
    switch (a.type) {
      case 'move':
        if (a.moved) commit(a.orig, new Map([...a.orig.keys()].map((id) => [id, items.get(id)])));
        else if (!e.shiftKey && sel.size > 1) { const id = hitId(e.target); if (id) { sel.clear(); sel.add(id); drawSel(); } }
        else drawPanel();
        break;
      case 'resize': commit(a.orig, new Map([[a.id, items.get(a.id)]])); break;
      case 'marquee': marquee.style.display = 'none'; drawPanel(); break;
      case 'create': {
        draft.innerHTML = '';
        const it = a.it;
        if (it.pts) {
          if (Math.hypot(it.pts[2] - it.pts[0], it.pts[3] - it.pts[1]) * view.k < 6) { it.pts[2] = r2(it.pts[0] + 160); it.pts[3] = it.pts[1]; }
        } else if (it.w * view.k < 8 && it.h * view.k < 8) {
          const [dw, dh] = it.kind === 'note' ? [200, 200] : it.kind === 'text' ? [260, it.fs * 1.6] : [180, 120];
          it.w = dw; it.h = dh;
          if (it.kind !== 'text') { it.x = r2(a.w0.x - dw / 2); it.y = r2(a.w0.y - dh / 2); }
        } else if (it.kind === 'text') it.h = Math.max(it.h, it.fs * 1.6);
        setTool('select');
        sel.clear(); sel.add(it.id);
        if (it.kind === 'text') { items.set(it.id, it); renderAll(); startEdit(it.id, true); break; }
        commit(new Map([[it.id, null]]), new Map([[it.id, it]]));
        if (it.kind === 'note') startEdit(it.id);
        break;
      }
      case 'pen': {
        draft.innerHTML = '';
        const pts = a.pts.length === 2 ? [...a.pts, a.pts[0], a.pts[1]] : a.pts;
        const it = { id: newId(), kind: 'pen', x: 0, y: 0, w: 0, h: 0, pts, stroke: cur.stroke === 'none' ? 'ink' : cur.stroke, fill: 'none', sw: cur.sw, fs: cur.fs, text: '', z: maxZ() + 1 };
        commit(new Map([[it.id, null]]), new Map([[it.id, it]]));
        break;
      }
      case 'erase':
        if (a.ids.size) commit(before([...a.ids]), new Map([...a.ids].map((id) => [id, null])));
        break;
    }
  }
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);
  svg.addEventListener('contextmenu', (e) => e.preventDefault());

  svg.addEventListener('dblclick', (e) => {
    if (tool !== 'select') return;
    const id = hitId(e.target);
    if (id) { sel.clear(); sel.add(id); drawSel(); return startEdit(id); }
    const w = toWorld(e);
    const it = { id: newId(), kind: 'text', x: r2(w.x), y: r2(w.y - cur.fs * 0.8), w: 260, h: r2(cur.fs * 1.6), stroke: cur.stroke === 'none' ? 'ink' : cur.stroke, fill: 'none', sw: cur.sw, fs: cur.fs, text: '', z: maxZ() + 1 };
    items.set(it.id, it);
    sel.clear(); sel.add(it.id); renderAll();
    startEdit(it.id, true);
  });

  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = svg.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey || (e.deltaMode === 1) || (!e.deltaX && Math.abs(e.deltaY) >= 50 && Number.isInteger(e.deltaY))) {
      zoomAt(view.k * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : e.ctrlKey ? 0.01 : 0.0018)), e.clientX - r.left, e.clientY - r.top);
    } else { view.x -= e.deltaX; view.y -= e.deltaY; applyView(); }
  }, { passive: false });

  // ---------------------------------------------------------------- keyboard
  const typing = () => { const a = document.activeElement; return a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)); };
  const KEYS = Object.fromEntries(TOOLS.filter(Boolean).map((tl) => [tl[3].toLowerCase(), tl[0]]));
  function onKey(e) {
    if (typing() || $('.overlay')) return;
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (e.key === ' ' && !spaceDown) { spaceDown = true; stage.classList.add('space'); e.preventDefault(); return; }
    if (mod && k === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
    if (mod && k === 'y') { e.preventDefault(); return redo(); }
    if (mod && k === 'a') { e.preventDefault(); setTool('select'); items.forEach((_, id) => sel.add(id)); return drawSel(); }
    if (mod && k === 'd') { e.preventDefault(); return duplicate(); }
    if (mod && k === 'c') { if (sel.size) clipboard = [...sel].map((id) => clone(items.get(id))); return; }
    if (mod && k === 'v') { if (clipboard.length) { e.preventDefault(); pasteItems(clipboard.map(clone), 32); clipboard = clipboard.map((c) => { const n = clone(c); if (n.pts) n.pts = n.pts.map((v) => v + 32); else { n.x += 32; n.y += 32; } return n; }); } return; }
    if (mod) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); return removeSel(); }
    if (e.key === 'Escape') { sel.clear(); drawSel(); return setTool('select'); }
    if (e.key === 'Enter' && sel.size === 1) { e.preventDefault(); return startEdit([...sel][0]); }
    if (e.key.startsWith('Arrow') && sel.size) {
      e.preventDefault();
      const step = e.shiftKey ? 20 : 2, dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0, dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      const ids = [...sel];
      return commit(before(ids), new Map(ids.map((id) => { const it = clone(items.get(id)); if (it.pts) it.pts = it.pts.map((n, i) => r2(n + (i % 2 ? dy : dx))); else { it.x += dx; it.y += dy; } return [id, it]; })));
    }
    if (e.key === '+' || e.key === '=') return zoomCenter(view.k * 1.2);
    if (e.key === '-') return zoomCenter(view.k / 1.2);
    if (e.key === '0') return fit();
    if (KEYS[k]) setTool(KEYS[k]);
  }
  const onKeyUp = (e) => { if (e.key === ' ') { spaceDown = false; stage.classList.remove('space'); } };
  document.addEventListener('keydown', onKey);
  document.addEventListener('keyup', onKeyUp);

  // ---------------------------------------------------------------- top bar
  $('#bd-undo', page).addEventListener('click', undo);
  $('#bd-redo', page).addEventListener('click', redo);
  $$('[data-zoom]', page).forEach((b) => b.addEventListener('click', () => zoomCenter(view.k * (b.dataset.zoom === '1' ? 1.25 : 0.8))));
  $('#bd-zl', page).addEventListener('click', fit);
  $('#bd-full', page).addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen(); else wrap.requestFullscreen?.().catch(() => {}); });
  const onFs = () => setTimeout(applyView, 50);
  document.addEventListener('fullscreenchange', onFs);
  $('#bd-title', page).addEventListener('click', async () => {
    const nt = await askTitle(board.title);
    if (!nt || nt === board.title) return;
    try { board = await api(`/api/boards/${boardId}`, { method: 'PATCH', body: { title: nt } }); $('#bd-title', page).textContent = board.title; setTitle(board.title, t('Planning boards')); }
    catch (err) { toastErr(err); }
  });

  // ---------------------------------------------------------------- who is here + live changes
  function drawViewers(list) {
    const others = (list || []).filter((u) => u.id !== S.me.id);
    $('#bd-viewers', page).innerHTML = others.slice(0, 6).map((u) => avatar(u, 'sm')).join('') + (others.length > 6 ? `<span class="avatar sm">+${others.length - 6}</span>` : '');
    $('#bd-viewers', page).title = others.length ? t('Also here: {names}', { names: others.map((u) => u.name).join(', ') }) : '';
  }
  drawViewers(data.viewers);
  const beat = setInterval(() => { api(`/api/boards/${boardId}/here`, { method: 'POST', body: {} }).then((r) => drawViewers(r.viewers)).catch(() => {}); }, 15000);

  function onLive(e) {
    const d = e.detail;
    if (!d || d.board !== boardId) return;
    if (d.deleted) { toast(t('This board was deleted'), 'info'); location.hash = '#/boards'; return; }
    if (d.title) { board.title = d.title; $('#bd-title', page).textContent = d.title; setTitle(d.title, t('Planning boards')); }
    if (d.viewers) drawViewers(d.viewers);
    if (d.ops && d.cid !== cid) {
      const busy = new Set(act?.orig ? act.orig.keys() : []);
      for (const o of d.ops) {
        const id = o.op === 'put' ? o.item.id : o.id;
        if (busy.has(id)) continue;
        if (o.op === 'put') items.set(id, o.item); else { items.delete(id); sel.delete(id); }
      }
      renderAll();
    }
  }
  window.addEventListener('tw:board', onLive);
  // The live stream reconnects by itself after a network drop; catch up on anything missed meanwhile
  const onVis = () => { if (!document.hidden && !act && !editing && !pending.length) reload(); };
  document.addEventListener('visibilitychange', onVis);
  const onResize = () => applyView();
  window.addEventListener('resize', onResize);

  // ---------------------------------------------------------------- start
  renderAll();
  setTool('select');
  drawHistory();
  requestAnimationFrame(fit);

  return () => {
    finishEdit();
    flush();
    clearInterval(beat);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('keyup', onKeyUp);
    document.removeEventListener('fullscreenchange', onFs);
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('tw:board', onLive);
    window.removeEventListener('resize', onResize);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    api(`/api/boards/${boardId}/here`, { method: 'POST', body: { leave: true } }).catch(() => {});
  };
}
