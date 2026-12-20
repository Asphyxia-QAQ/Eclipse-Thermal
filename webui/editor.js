function eclSplitMulti(raw) {
  const t = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!t) return null;
  const pre = t[1], core = t[2], post = t[3];
  if (!core) return null;

  let open = '', close = '', inner = core;
  const bm = core.match(/^\[([\s\S]*)\]$/);
  if (bm) { open = '['; inner = bm[1]; close = ']'; }

  const sepRe = open ? /(\s*,\s*)/ : /(\s+)/;
  const parts = inner.split(sepRe);
  if (parts.length < 3) return null;

  const items = [], seps = [];
  for (let i = 0; i < parts.length; i += 2) {
    const r = parts[i];
    if (!r.trim()) return null;
    items.push({ raw: r, val: r.trim(), edited: false });
  }
  for (let i = 1; i < parts.length; i += 2) seps.push(parts[i]);

  const defaultSep = open ? ', ' : (seps[0] || '\t');
  return { pre, open, items, seps, close, post, defaultSep };
}

function eclMakeMulti(val, open) {
  const items = val && val.trim()
    ? [{ raw: val.trim(), val: val.trim(), edited: false }]
    : [];
  const o = open || '';
  return {
    pre: '', open: o, items, seps: [], close: o ? ']' : '',
    post: '', defaultSep: o ? ', ' : '\t',
  };
}

function eclJoinMulti(m) {
  let s = m.pre + m.open;
  for (let i = 0; i < m.items.length; i++) {
    if (i) s += (m.seps[i - 1] !== undefined ? m.seps[i - 1] : m.defaultSep);
    s += m.items[i].edited ? m.items[i].val : m.items[i].raw;
  }
  return s + m.close + m.post;
}

function eclParse(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let body = text, trailing = false;
  if (body.endsWith(eol)) { body = body.slice(0, -eol.length); trailing = true; }

  const rawLines = body === '' ? [] : body.split(eol);
  const sections = [];
  let cur = null;

  for (const raw of rawLines) {
    const m = raw.match(/^\s*\[(.+?)\]\s*$/);
    if (m) {
      cur = { title: m[1], lines: [] };
      sections.push(cur);
      continue;
    }
    if (!cur) { cur = { title: null, lines: [] }; sections.push(cur); }

    const kv = raw.match(/^([A-Za-z0-9_\-]+)([\s=]+)([\s\S]*)$/);
    if (kv && raw.trim() !== '' && !raw.trim().startsWith('#')) {
      cur.lines.push({
        kind: 'kv', key: kv[1], sep: kv[2], value: kv[3],
        multi: eclSplitMulti(kv[3]),
      });
    } else {
      cur.lines.push({ kind: 'raw', raw: raw });
    }
  }
  return { sections, eol, trailing };
}

function eclSerialize(p) {
  const out = [];
  for (const s of p.sections) {
    if (s.title !== null) out.push('[' + s.title + ']');
    for (const l of s.lines) {
      if (l.kind === 'kv')
        out.push(l.key + l.sep + (l.multi ? eclJoinMulti(l.multi) : l.value));
      else
        out.push(l.raw);
    }
  }
  let text = out.join(p.eol);
  if (text === '') return '';
  if (p.trailing) text += p.eol;
  return text;
}


let eclDoc = null;
let eclDirty = false;

const NUM_KEYS = new RegExp('^(' + [
  'trig', 'clr', 'target', 'threshold', 'hysteresis', 'freq', 'polling',
  'weight', 'weight_sum', 'compensation', 'min', 'max', 'ks', 'ki', 'kc',
  'proportion', 'current', 'level', 'value',
  'max_target_tj', 'min_target_tj', 'steady_target_tj',
  'trip_tpcb', 'target_tpcb', 'atc_max_target_tj'
].join('|') + ')$');

function eclIsNum(key) { return NUM_KEYS.test(key); }

function eclWidthFor(val) {
  const n = Math.max(3, Math.min(val.length, 12));
  return `calc(${n}ch + 20px)`;
}

function eclRender() {
  const box = $('sections');
  box.innerHTML = '';
  if (!eclDoc) return;

  const frag = document.createDocumentFragment();   /* 一次性挂载, 减少布局抖动 */
  eclDoc.sections.forEach((sec) => {
    const card = document.createElement('div');
    card.className = 'sec';

    const head = document.createElement('div');
    head.className = 'sec-head';
    const kvCount = sec.lines.filter(l => l.kind === 'kv').length;
    head.innerHTML =
      `<span class="sec-name">${sec.title === null ? '(文件头)' : '[' + sec.title + ']'}</span>` +
      `<span class="sec-meta">${kvCount ? kvCount + ' 项' : ''}</span>` +
      `<span class="sec-arrow"></span>`;
    head.onclick = () => {
      if (eclPressFired) { eclPressFired = false; return; }
      card.classList.toggle('open');
    };
    eclBindPress(head, sec);

    const body = document.createElement('div');
    body.className = 'sec-body';

    sec.lines.forEach(l => {
      if (l.kind === 'raw') {
        if (!l.raw.trim()) return;
        const r = document.createElement('div');
        r.className = 'sec-raw';
        r.textContent = l.raw;
        body.appendChild(r);
        return;
      }

      const row = document.createElement('div');
      row.className = 'kv' + (l.multi ? ' kv-multi' : '');

      const lab = document.createElement('label');
      lab.className = 'kv-key';
      lab.textContent = l.key;
      row.appendChild(lab);

      const renderVals = () => {
        while (row.children.length > 1) row.removeChild(row.lastChild);

        if (l.multi) {
          const wrap = document.createElement('div');
          wrap.className = 'kv-vals';
          l.multi.items.forEach((it, idx) => {
            const cell = document.createElement('div');
            cell.className = 'kv-cell';

            const inp = document.createElement('input');
            inp.className = 'kv-num';
            inp.value = it.val;
            inp.spellcheck = false;
            inp.autocomplete = 'off';
            inp.autocapitalize = 'off';
            inp.style.width = eclWidthFor(it.val || '0');
            if (eclIsNum(l.key)) inp.inputMode = 'numeric';
            inp.oninput = () => {
              it.val = inp.value;
              it.edited = true;
              inp.style.width = eclWidthFor(inp.value || '0');
              eclMarkDirty();
            };
            cell.appendChild(inp);

            if (l.multi.items.length >= 2) {
              const del = document.createElement('button');
              del.type = 'button';
              del.className = 'kv-del';
              del.textContent = '×';
              del.onclick = () => {
                l.multi.items.splice(idx, 1);
                if (l.multi.seps.length >= l.multi.items.length)
                  l.multi.seps.length = Math.max(0, l.multi.items.length - 1);
                eclMarkDirty();
                renderVals();
              };
              cell.appendChild(del);
            }
            wrap.appendChild(cell);
          });

          const add = document.createElement('button');
          add.type = 'button';
          add.className = 'kv-add';
          add.textContent = '+';
          add.title = '添加档位';
          add.onclick = () => {
            l.multi.items.push({ raw: '', val: '', edited: true });
            l.multi.seps.push(l.multi.defaultSep);
            eclMarkDirty();
            renderVals();
          };
          wrap.appendChild(add);
          row.appendChild(wrap);

        } else {
          const inp = document.createElement('input');
          inp.className = 'kv-val';
          inp.value = l.value;
          inp.spellcheck = false;
          inp.autocomplete = 'off';
          inp.autocapitalize = 'off';
          if (eclIsNum(l.key)) inp.inputMode = 'numeric';
          inp.oninput = () => { l.value = inp.value; eclMarkDirty(); };
          row.appendChild(inp);

          const add = document.createElement('button');
          add.type = 'button';
          add.className = 'kv-add kv-add-single';
          add.textContent = '+';
          add.title = '添加档位 (变成多值)';
          add.onclick = () => {
            l.multi = eclMakeMulti(l.value);
            l.multi.items.push({ raw: '', val: '', edited: true });
            l.multi.seps.push(l.multi.defaultSep);
            eclMarkDirty();
            renderVals();
          };
          row.appendChild(add);
        }
      };

      renderVals();
      body.appendChild(row);
    });

    card.appendChild(head);
    card.appendChild(body);
    frag.appendChild(card);
  });

  box.appendChild(frag);
  $('sectionCount').textContent = eclDoc.sections.length + ' 个区域';
}


let eclPressTimer = null;
let eclPressFired = false;
let eclPressX = 0, eclPressY = 0;

function eclBindPress(head, sec) {
  if (sec.title === null) return;

  head.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    eclPressFired = false;
    eclPressX = e.clientX;
    eclPressY = e.clientY;
    clearTimeout(eclPressTimer);
    eclPressTimer = setTimeout(() => {
      eclPressTimer = null;
      eclPressFired = true;
      try { if (navigator.vibrate) navigator.vibrate(18); } catch (e) { }
      eclAskDelete(sec);
    }, 550);
  });

  const cancel = () => {
    clearTimeout(eclPressTimer);
    eclPressTimer = null;
  };

  head.addEventListener('pointermove', (e) => {
    if (eclPressTimer === null) return;
    if (Math.abs(e.clientX - eclPressX) > 8 || Math.abs(e.clientY - eclPressY) > 8)
      cancel();
  });
  head.addEventListener('pointerup', cancel);
  head.addEventListener('pointercancel', cancel);
  head.addEventListener('pointerleave', cancel);
  head.addEventListener('contextmenu', (e) => e.preventDefault());
}

async function eclAskDelete(sec) {
  if (!eclDoc) return;
  const label = '[' + sec.title + ']';
  const ok = await uiConfirm(
    `是否删除该区域「${label}」？\n\n删除后需保存才会写入文件。`, '是', '否');
  if (!ok) return;
  const i = eclDoc.sections.indexOf(sec);
  if (i < 0) return;
  eclDoc.sections.splice(i, 1);
  eclMarkDirty();
  eclRender();
  toast('已删除区域 ' + label);
}


const ECL_ADD_KEYS = ['algo_type', 'sensor', 'device', 'polling', 'trig', 'clr', 'target'];

function eclMakeSection(title, vals) {
  return {
    title,
    lines: ECL_ADD_KEYS.map((k, i) => ({
      kind: 'kv', key: k, sep: '\t', value: vals[i], multi: null,
    })),
  };
}

function eclSyncAdd() {
  const b = $('addSecBtn');
  if (b) b.style.display = eclDoc ? '' : 'none';
}

function eclOpenAdd() {
  if (!eclDoc) { toast('请先选择文件', true); return; }
  const err = $('addErr');
  if (err) err.textContent = '';
  ['addSecName', 'addAlgo', 'addSensor', 'addDevice', 'addPolling',
   'addTrig', 'addClr', 'addTarget'].forEach(id => {
    const el = $(id);
    if (el) el.value = '';
  });
  const box = $('addModal');
  if (box) box.classList.add('show');
  setTimeout(() => { const el = $('addSecName'); if (el) el.focus(); }, 60);
}

function eclCloseAdd() {
  const box = $('addModal');
  if (box) box.classList.remove('show');
}

function eclAddRegion() {
  if (!eclDoc) return;
  const v = (id) => {
    const el = $(id);
    return el ? el.value.trim() : '';
  };
  const fail = (msg) => {
    const el = $('addErr');
    if (el) el.textContent = msg;
  };

  const title = v('addSecName').replace(/^\[+|\]+$/g, '').trim();
  const vals = [
    v('addAlgo'), v('addSensor'), v('addDevice'), v('addPolling'),
    v('addTrig'), v('addClr'), v('addTarget'),
  ];

  if (!title) return fail('请填写区域名');
  if (/[\r\n\[\]]/.test(title)) return fail('区域名不能包含换行或方括号');
  if (eclDoc.sections.some(s => s.title === title)) return fail('该区域已存在');

  for (let i = 0; i < ECL_ADD_KEYS.length; i++) {
    if (!vals[i]) return fail('请填写 ' + ECL_ADD_KEYS[i]);
    if (/\s/.test(vals[i])) return fail(ECL_ADD_KEYS[i] + ' 不能包含空白');
  }
  if (!/^\d+$/.test(vals[3])) return fail('polling 需为数字');
  if (!/^\d+$/.test(vals[4])) return fail('trig 需为数字');
  if (!/^\d+$/.test(vals[5])) return fail('clr 需为数字');
  if (!/^-?\d+$/.test(vals[6])) return fail('target 需为数字');

  const last = eclDoc.sections[eclDoc.sections.length - 1];
  if (last) {
    const tail = last.lines[last.lines.length - 1];
    if (!(tail && tail.kind === 'raw' && tail.raw.trim() === ''))
      last.lines.push({ kind: 'raw', raw: '' });
  }

  eclDoc.sections.push(eclMakeSection(title, vals));
  eclMarkDirty();
  eclRender();
  eclCloseAdd();
  toast('已添加区域 [' + title + ']');

  const cards = document.querySelectorAll('#sections .sec');
  const card = cards[cards.length - 1];
  if (card) {
    card.classList.add('open');
    card.scrollIntoView({ block: 'center' });
  }
}

function eclMarkDirty() {
  eclDirty = true;
  $('saveHint').classList.add('show');
}


function eclLoad(text) {
  eclDoc = eclParse(text);
  eclDirty = false;
  $('saveHint').classList.remove('show');
  eclSyncAdd();
  eclRender();
}

function eclClear() {
  eclDoc = null;
  eclDirty = false;
  $('sections').innerHTML = '';
  $('sectionCount').textContent = '—';
  $('saveHint').classList.remove('show');
  eclSyncAdd();
}

function eclText() {
  return eclDoc ? eclSerialize(eclDoc) : '';
}

function eclExpandAll(open) {
  document.querySelectorAll('#sections .sec').forEach(c =>
    c.classList.toggle('open', !!open));
}