const FREQ_MODES = ['cool', 'pro'];
function freqSupported() { return FREQ_MODES.includes(curMode); }

/* 场景规则 (与 shell 端过滤保持一致)
 * 日用 = 排除其余; 游戏 / 跑分 = 正向匹配 */
const FREQ_SCENES = {
  all:   { name: '所有' },
  daily: { name: '日用', neg: ['game', 'xingtie', 'yuanshen', 'highfps', 'extreme', 'nolimits'] },
  game:  { name: '游戏', pos: ['game', 'xingtie', 'yuanshen', 'highfps', 'extreme'] },
  bench: { name: '跑分', pos: ['nolimits'] },
};

function freqScene() {
  const s = $('freqSceneSel');
  return (s && FREQ_SCENES[s.value]) ? s.value : 'daily';
}

function freqSceneOf(name) {
  const n = String(name).toLowerCase();
  for (const k of FREQ_SCENES.bench.pos) if (n.includes(k)) return 'bench';
  for (const k of FREQ_SCENES.game.pos) if (n.includes(k)) return 'game';
  return 'daily';
}

function freqSceneFilter(scene) {
  const r = FREQ_SCENES[scene] || FREQ_SCENES.daily;
  if (r.neg)
    return `\n  n=\${f##*/}\n  case "$n" in\n    ${r.neg.map(k => '*' + k + '*').join('|')}) continue ;;\n  esac`;
  if (r.pos)
    return `\n  n=\${f##*/}\n  case "$n" in\n    ${r.pos.map(k => '*' + k + '*').join('|')}) ;;\n    *) continue ;;\n  esac`;
  return '';
}

let freqLists = null;     /* 可用频率 (载入一次) */
const FREQ_FALLBACK = ['cpu0', 'cpu4', 'cpu7'];   /* 探测失败兜底 (1+3+4 常见布局) */
let freqCores = null;                             /* { 'cpu0': [0,1,2,3], ... } 簇→核列表 */
let freqClusters = null;                          /* 簇列表 (按频率升序: 小→大) */
const freqCs = () => freqClusters || FREQ_FALLBACK;

function clustNameOf(c) {
  const cs = freqCs();
  const i = cs.indexOf(c), n = cs.length;
  if (n === 1) return '核心';
  if (n === 2) return i === 0 ? '小核' : '大核';
  if (n === 3) return ['小核', '中核', '大核'][i];
  return i === 0 ? '小核' : (i === n - 1 ? '大核' : `中核${i}`);
}
function devNameOf(d) {
  return d.startsWith('cpu') ? clustNameOf(d)
       : d === 'gpu' ? 'GPU' : 'Boost 限制';
}
function freqDevs() {
  return [...freqCs(), 'gpu', 'boost'];
}

async function freqDetectClusters() {
  const cs = [];
  try {
    const out = await sh(`
for d in /sys/devices/system/cpu/cpufreq/policy*; do
  n=$(cat "$d/related_cpus" 2>/dev/null | awk '{print $1}')
  [ -n "$n" ] || n=\${d##*policy}    # 回退: policyN 的 N 即簇首核
  f=$(cat "$d/cpuinfo_max_freq" 2>/dev/null)
  a=$(cat "$d/affected_cpus" 2>/dev/null | tr ' ' ',')
  [ -n "$n" ] && echo "CLUSTER:$n:$f:$a"
done`, 10000);
    out.split('\n').forEach(l => {
      const t = l.trim();
      if (!t.startsWith('CLUSTER:')) return;
      const parts = t.slice(8).split(':');
      const num = parseInt(parts[0], 10);
      const freq = parseInt(parts[1], 10) || 0;
      const cores = (parts[2] || '').split(',').map(x => parseInt(x, 10)).filter(x => !isNaN(x));
      if (!isNaN(num)) cs.push({ cpu: 'cpu' + num, freq, cores });
    });
  } catch (e) { /* 探测失败用兜底 */ }
  if (cs.length) {
    const allFreq = cs.every(x => x.freq > 0);
    cs.sort((a, b) => allFreq ? (a.freq - b.freq)
                              : (parseInt(a.cpu.slice(3), 10) - parseInt(b.cpu.slice(3), 10)));
    freqClusters = cs.map(x => x.cpu);
    freqCores = {};
    cs.forEach(x => { freqCores[x.cpu] = x.cores; });
  } else {
    freqClusters = FREQ_FALLBACK;
    freqCores = null;
  }
}
let freqTiers = null;   /* { cpu0: [ {trig,clr,target} ], ... } */
let cccSel = null;      /* 锁核: null=未改动, 否则 Set(核号) */

function freqNewTier() { return { trig: '15000', clr: '10000', target: '' }; }

function freqTiersInit() {
  if (freqTiers) return;
  freqTiers = {};
  for (const c of freqDevs()) freqTiers[c] = [freqNewTier()];
}

function freqSyncPanel() {
  const p = $('freqPanel');
  const fp = $('freqFilePanel');
  const sw = $('freqSaveWrap');
  const empty = $('freqEmpty');
  const cp = $('cccPanel');
  if (!p || !empty) return;
  const ok = freqSupported();
  p.style.display = ok ? '' : 'none';
  if (cp) cp.style.display = ok ? '' : 'none';
  if (fp) fp.style.display = ok ? '' : 'none';
  if (sw) sw.style.display = ok ? '' : 'none';
  empty.style.display = ok ? 'none' : '';
  if (!ok) return;
  freqSyncPanelRun();
}

async function freqSyncPanelRun() {
  if (!freqClusters) await freqDetectClusters();
  cccRender();
  const want = freqDevs().slice().sort().join(',');
  if (!freqTiers || Object.keys(freqTiers).sort().join(',') !== want)
    freqResetTiers();
  freqTiersInit();
  freqLoadTargets();
  if (!freqLists) freqInit();
  else freqRenderTiers();
}

async function freqLoadTargets() {
  const sel = $('freqFileSel');
  if (!sel) return;
  const keep = sel.value;
  const scene = freqScene();
  let files = [];
  try {
    const out = await sh(`ls -1 ${CONFIG}/*.conf 2>/dev/null`);
    files = out.split('\n').map(s => s.trim()).filter(Boolean)
               .map(p => p.slice(p.lastIndexOf('/') + 1))
               .filter(n => scene === 'all' || freqSceneOf(n) === scene);
  } catch (e) { /* 目录为空 */ }

  sel.innerHTML = '';
  const mark = files.length ? `${files.length} 个` : '';
  const all = document.createElement('option');
  all.value = '';
  all.textContent = files.length ? `所有（${mark}）` : '（无文件）';
  sel.appendChild(all);

  files.sort((a, b) => {
    if (a === 'thermal-normal.conf') return -1;
    if (b === 'thermal-normal.conf') return 1;
    return a.localeCompare(b);
  });
  for (const f of files) {
    const o = document.createElement('option');
    o.value = f;
    o.textContent = f;
    sel.appendChild(o);
  }
  sel.value = (keep && files.includes(keep)) ? keep : '';
}

function freqResetTiers() {
  freqTiers = {};
  for (const c of freqDevs()) freqTiers[c] = [freqNewTier()];
}

function freqSceneChanged() {
  freqResetTiers();          /* 切换场景: 档位恢复默认 */
  cccSel = null;             /* 锁核同步重置 */
  cccRender();
  cccResetInputs();
  if (!freqLists) freqInit();  /* 频率表未载入则先加载 */
  else freqRenderTiers();      /* 否则直接重绘 */
  freqLoadTargets();           /* 刷新文件列表 */
}

function cccResetInputs() {
  const t = $('cccTrig'), c = $('cccClr');
  if (t) t.value = '15000';
  if (c) c.value = '10000';
}

function freqLabel(khz) {
  const v = parseInt(khz, 10);
  return Math.round(v / 1000) + ' MHz';
}

/* GPU 频率: MTK 为 kHz (~1612000), 高通为 Hz (~683000000)
 * 输出统一 MHz */
function gpuFreqLabel(v) {
  const n = parseInt(v, 10);
  return Math.round(n > 10000000 ? n / 1000000 : n / 1000) + ' MHz';
}

function gpuIdxLabel(idx) {
  const list = (freqLists && freqLists.gpu) || [];
  const e = list.find(x => String(x.idx) === String(idx));
  return e ? gpuFreqLabel(e.freq) : ('#' + idx);
}

function freqToggle() {
  const b = $('freqBody');
  const collapsed = b.classList.toggle('collapsed');
  $('freqArrow').style.transform = collapsed ? '' : 'rotate(180deg)';
}

function cccToggle() {
  const b = $('cccBody');
  const collapsed = b.classList.toggle('collapsed');
  $('cccArrow').style.transform = collapsed ? '' : 'rotate(180deg)';
}

function cccRender() {
  const host = $('cccBlocks');
  if (!host) return;
  host.innerHTML = '';
  let rows = 0;
  const cs = freqCs();
  cs.forEach((c, i) => {
    const cores = (freqCores && freqCores[c]) || null;
    if (!cores || !cores.length) return;
    rows++;
    const row = document.createElement('div');
    row.className = 'ccc-clu';
    const name = document.createElement('span');
    name.className = 'ccc-clu-name';
    name.textContent = clustNameOf(c);
    row.appendChild(name);
    const chips = document.createElement('div');
    chips.className = 'ccc-chips';
    cores.forEach(n => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip' + (cccSel && cccSel.has(n) ? ' on' : '');
      btn.textContent = String(n);
      btn.onclick = () => {
        if (!cccSel) cccSel = new Set();
        cccSel.has(n) ? cccSel.delete(n) : cccSel.add(n);
        cccRender();
      };
      chips.appendChild(btn);
    });
    row.appendChild(chips);
    host.appendChild(row);
  });
  if (!rows) {
    const hint = document.createElement('p');
    hint.className = 'ccc-tip';
    hint.textContent = '无法读取核心列表，暂不可用';
    host.appendChild(hint);
  }
}

function cccCollect() {
  if (!cccSel || !cccSel.size) return null;
  const trig = ($('cccTrig') && $('cccTrig').value || '').trim();
  const clr = ($('cccClr') && $('cccClr').value || '').trim();
  if (!/^\d+$/.test(trig)) throw new Error('锁核：触发温度需为数字');
  if (!/^\d+$/.test(clr)) throw new Error('锁核：结束温度需为数字');
  return { cores: [...cccSel].sort((a, b) => a - b), trig, clr };
}

function cccArg(ccc) {
  if (!ccc || !ccc.cores.length) return '';
  const dev = ccc.cores.map(n => 'hotplug_cpu' + n).join('+');
  const tgt = ccc.cores.map(() => '1').join('+');
  return ` -v hd="${dev}" -v ht="${ccc.trig}" -v hc="${ccc.clr}" -v hg="${tgt}"`;
}

async function freqInit() {
  try {
    const cs = freqCs().map(d => d.slice(3)).join(' ');
    const out = await sh(`
for c in ${cs}; do
  echo "CPU$c=$(cat /sys/devices/system/cpu/cpu$c/cpufreq/scaling_available_frequencies 2>/dev/null)"
done
# GPU 频率表: MTK 优先, 高通备选
if [ -f /proc/gpufreqv2/stack_working_opp_table ]; then
  echo "GPU_SRC=mtk"
  awk '/freq:/ { n++; match($0, /freq: *[0-9]+/); f=substr($0, RSTART+5, RLENGTH-5); gsub(/ /,"",f); print "GPU_ITEM=" (n-1) ":" f }' /proc/gpufreqv2/stack_working_opp_table
elif [ -f /sys/class/kgsl/kgsl-3d0/devfreq/available_frequencies ]; then
  echo "GPU_SRC=qcom"
  n=0
  for f in $(cat /sys/class/kgsl/kgsl-3d0/devfreq/available_frequencies); do
    echo "GPU_ITEM=$n:$f"
    n=$((n+1))
  done
fi`, 15000);
    freqLists = {};
    const gpu = [];
    out.split('\n').forEach(l => {
      const m = l.match(/^CPU(\d+)=(.*)$/);
      if (m) { freqLists['cpu' + m[1]] = m[2].trim().split(/\s+/).filter(Boolean).reverse(); return; }
      const g = l.match(/^GPU_ITEM=(\d+):(\d+)/);
      if (g) gpu.push({ idx: parseInt(g[1], 10), freq: g[2] });
    });
    if (gpu.length) freqLists.gpu = gpu;   /* 保持索引序 (0=最高) */
    freqRenderTiers();
  } catch (e) {
    freqLists = {};          /* 失败也渲染结构, 仍可用「默认限制」 */
    freqRenderTiers();
    freqInfo('频率列表读取失败: ' + e.message, true);
  }
}

function freqInfo(msg, isErr) {
  const n = $('freqInfo');
  n.textContent = msg || '';
  n.style.color = isErr ? 'var(--red)' : '';
  n.classList.toggle('show', !!msg);
}

function freqRenderTiers() {
  if (!freqTiers) return;
  renderFreqBlocks();
  for (const dev of freqDevs()) {
    const box = $('tiers-' + dev);
    if (!box) continue;
    if (!freqTiers[dev]) freqTiers[dev] = [freqNewTier()];
    box.innerHTML = '';
    const frag = document.createDocumentFragment();
    freqTiers[dev].forEach((t, idx) => {
      const row = document.createElement('div');
      row.className = 'freq-tier';

      const mkNum = (val, set) => {
        const inp = document.createElement('input');
        inp.className = 'freq-in';
        inp.inputMode = 'numeric';
        inp.spellcheck = false;
        inp.autocomplete = 'off';
        inp.value = val;
        inp.oninput = () => set(inp.value.trim());
        return inp;
      };
      row.appendChild(mkNum(t.trig, v => { t.trig = v; }));
      row.appendChild(mkNum(t.clr, v => { t.clr = v; }));

      const sel = document.createElement('select');
      sel.className = 'sel freq-sel';
      const none = document.createElement('option');
      none.value = '';
      none.textContent = '默认限制';
      sel.appendChild(none);
      const list = dev === 'boost' ? ['0', '1'] : ((freqLists && freqLists[dev]) || []);
      for (const f of list) {
        const o = document.createElement('option');
        if (dev === 'gpu') {
          o.value = String(f.idx);
          o.textContent = gpuFreqLabel(f.freq);
        } else if (dev === 'boost') {
          o.value = String(f);
          o.textContent = f === '0' ? '不限制' : '启用限制';
        } else {
          o.value = f;
          o.textContent = freqLabel(f);
        }
        sel.appendChild(o);
      }
      sel.value = t.target;
      const syncSel = () => sel.classList.toggle('placeholder', !sel.value);
      sel.onchange = () => {
        t.target = sel.value;
        syncSel();
        sel.blur();          /* 选完释放焦点, 避免残留蓝边 */
      };
      syncSel();
      row.appendChild(sel);

      if (freqTiers[dev].length >= 2) {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'freq-del';
        del.textContent = '×';
        del.onclick = () => { freqTiers[dev].splice(idx, 1); freqRenderTiers(); };
        row.appendChild(del);
      }
      frag.appendChild(row);
    });
    box.appendChild(frag);
  }
}

function renderFreqBlocks() {
  const host = $('freqBlocks');
  if (!host) return;
  const ids = freqDevs().map(d => 'tiers-' + d).join(',');
  if (host.dataset.built === ids) return;   /* 结构未变则不重建 */
  host.dataset.built = ids;
  host.innerHTML = '';
  for (const dev of freqDevs()) {
    const wrap = document.createElement('div');
    wrap.className = 'freq-tiers';
    wrap.innerHTML =
      `<div class="tier-label">` +
      `<span>${devNameOf(dev)} <span class="freq-id">${dev}</span></span>` +
      `<button class="tier-add" data-add="${dev}">+ 档位</button>` +
      `</div>` +
      `<div id="tiers-${dev}" class="tier-rows"></div>`;
    wrap.querySelector('[data-add]').onclick = () => freqAddTier(dev);
    host.appendChild(wrap);
  }
}

function freqAddTier(dev) {
  if (!freqTiers) freqTiersInit();
  if (!freqTiers[dev]) freqTiers[dev] = [freqNewTier()];
  freqTiers[dev].push(freqNewTier());
  freqRenderTiers();
}

function freqCollect() {
  const out = {};
  for (const dev of freqDevs()) {
    const ts = freqTiers[dev] || [];
    const active = ts.length > 1 || (ts.length === 1 && ts[0].target !== '');
    if (!active) { out[dev] = null; continue; }
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      const nm = devNameOf(dev);
      if (!/^\d+$/.test(String(t.trig).trim()))
        throw new Error(`${nm} 第 ${i + 1} 档：触发温度需为数字`);
      if (!/^\d+$/.test(String(t.clr).trim()))
        throw new Error(`${nm} 第 ${i + 1} 档：结束温度需为数字`);
      if (!t.target)
        throw new Error(`${nm} 第 ${i + 1} 档：请选择限制频率`);
      if (!/^\d+$/.test(String(t.target).trim()))
        throw new Error(`${nm} 第 ${i + 1} 档：限制值格式无效`);
    }
    out[dev] = {
      trig: ts.map(t => String(t.trig).trim()).join('\t'),
      clr: ts.map(t => String(t.clr).trim()).join('\t'),
      target: ts.map(t => String(t.target).trim()).join('\t'),
    };
  }
  return out;
}

async function freqApply(btn) {
  if (!freqSupported()) { toast('当前模式不支持频率限制', true); return; }
  let conf, ccc;
  try { conf = freqCollect(); ccc = cccCollect(); } catch (e) { toast(e.message, true); return; }
  if (!Object.keys(conf).some(d => conf[d]) && !ccc) { toast('请至少选择一项限制', true); return; }

  const scene = freqScene();
  const file = $('freqFileSel').value;      /* 空 = 该场景全部文件 */
  const where = $('freqScopeSel') ? $('freqScopeSel').value : 'sys';   /* sys / mod / both */
  if (where === 'mod' && !isCustomMode()) {
    toast(curMode === 'official' ? '官方模式下无模块配置可写'
                                 : '无法识别当前模式，请先应用一个模式', true);
    return;
  }

  const warn = (file && typeof eclDirty !== 'undefined' && eclDirty && file === curFile)
    ? '\n\n⚠ 编辑器有未保存修改，继续将重新载入' : '';

  const lines = [];
  if (ccc) {
    const nm = ccc.cores.map(n => 'cpu' + n).join(' + ');
    lines.push(`  锁核：${nm}（trig ${ccc.trig} / clr ${ccc.clr}）`);
  }
  for (const dev of freqDevs()) {
    const c = conf[dev];
    if (!c && (dev === 'gpu' || dev === 'boost')) continue;   /* 未设置时不显示 */
    const fmt = dev === 'gpu' ? gpuIdxLabel
              : dev === 'boost' ? (x => x === '0' ? '不限制' : '启用') : freqLabel;
    lines.push(`  ${devNameOf(dev)}：` + (c
      ? c.target.split('\t').map(fmt).join(' → ')
      : '默认限制（不改动）'));
  }

  const scopeName = FREQ_SCENES[scene].name;
  const target = file ? `文件 ${file}` : `全部${scopeName}场景`;
  const whereName = where === 'both' ? '系统 + 模块' : where === 'mod' ? '模块备份' : '系统';

  if (!await uiConfirm(
    `将写入${target}（${whereName}）:\n\n${lines.join('\n')}${warn}\n\n确认保存？`)) return;

  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const info = await freqWrite(conf, { scene, file, where, ccc });
    toast(info);
  } catch (e) {
    toast('保存失败: ' + e.message, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '保存'; }
  }
}

function awkVarLines(conf, ccc) {
  const v = (d, k) => (conf[d] && conf[d][k]) || '';
  const cs = freqDevs().filter(d => d.startsWith('cpu'));
  const out = [];
  cs.forEach((c, i) => {
    const n = c.slice(3);
    const pre = i === 0 ? '' : '        ';
    out.push(pre + `-v t${n}="${v(c, 'trig')}" -v c${n}="${v(c, 'clr')}" -v g${n}="${v(c, 'target')}" \\`);
  });
  out.push(`        -v tg="${v('gpu', 'trig')}" -v cg="${v('gpu', 'clr')}" -v gg="${v('gpu', 'target')}" \\`);
  out.push(`        -v tb="${v('boost', 'trig')}" -v cb="${v('boost', 'clr')}" -v gb="${v('boost', 'target')}"${cccArg(ccc)} '`);
  return out.join('\n');
}

function awkMatchLines() {
  const cs = freqDevs().filter(d => d.startsWith('cpu'));
  return cs.map((c, i) => {
    const n = c.slice(3);
    const kw = i === 0 ? 'if' : 'else if';
    return `        ${kw} (sec ~ /SS-CPU${n}\\]/ && t${n} != "") { act = 1; TR = t${n}; CL = c${n}; TG = g${n} }`;
  }).join('\n');
}

/* 重写 SS-CPU 段
 * lock: 系统目录按偏好上锁; 模块永不上锁
 * file: 指定单个文件; 留空则按 scene 处理目录内文件 */
function freqApplyCmd(dir, conf, tag, lock, file, scene, ccc) {
  const targets = file ? `"${dir}/${file}"` : `"${dir}"/*.conf`;
  const filter = file ? '' : freqSceneFilter(scene || 'daily');

  const wants = [];
  for (const d of freqDevs()) {
    if (!conf[d]) continue;
    if (d.startsWith('cpu')) wants.push('SS-CPU' + d.slice(3));
    else if (d === 'gpu') wants.push('MONITOR-GPU');
    else if (d === 'boost') wants.push('BOOST_LIMIT');
  }
  if (ccc && ccc.cores.length) wants.push('MONITOR-CCC');
  const hitPat = wants.join('|');

  return `
changed=0; hit=0
for f in ${targets}; do
  [ -f "$f" ] || continue${filter}
  if ${EC} dec "$f" ${TMP}/f.txt >/dev/null 2>&1; then
    [ -n "${hitPat}" ] && grep -qE '${hitPat}' ${TMP}/f.txt && hit=$((hit+1))
    awk ${awkVarLines(conf, ccc)}
      /^\\[/ { flush(); sec = $0; buf[++n] = $0; next }
      { buf[++n] = $0 }
      END { flush(); if (hd != "" && !ccc_seen) { print ""; print "[MONITOR-CCC]"; print "algo_type\tmonitor"; print "sensor  battery"; print "device\t" hd; print "polling\t10000"; print "trig\t" ht; print "clr\t" hc; print "target\t" hg } }
      function flush(   i, k, act, seenT, seenC, seenG, TR, CL, TG, isccc, seenD) {
        if (n == 0) return
        act = 0; TR = ""; CL = ""; TG = ""
        isccc = (sec ~ /MONITOR-CCC\\]/) ? 1 : 0
        if (isccc && hd != "") {
          ccc_seen = 1
          seenD = 0
          for (i = 1; i <= n; i++) { k = buf[i]; sub(/[ \\t=].*$/, "", k); if (k == "device") seenD = 1 }
          for (i = 1; i <= n; i++) {
            k = buf[i]; sub(/[ \\t=].*$/, "", k)
            if (k == "device") { print "device\\t" hd; continue }
            if (k == "trig") { print "trig\\t" ht; continue }
            if (k == "clr") { print "clr\\t" hc; continue }
            if (k == "target") { print "target\\t" hg; continue }
            print buf[i]
            if (k == "sensor" && !seenD) { print "device\\t" hd }
          }
          if (!seenD) {
            # 兜底 (无 sensor 行的异常情况)
          }
          n = 0; return
        }
${awkMatchLines()}
        else if (sec ~ /MONITOR-GPU\\]/ && tg != "") { act = 1; TR = tg; CL = cg; TG = gg }
        else if (sec ~ /BOOST_LIMIT\\]/ && tb != "") { act = 1; TR = tb; CL = cb; TG = gb }
        if (!act) { for (i = 1; i <= n; i++) print buf[i]; n = 0; return }
        seenT = seenC = seenG = 0
        for (i = 1; i <= n; i++) {
          k = buf[i]; sub(/[ \\t=].*$/, "", k)
          if (k == "trig") seenT = 1
          else if (k == "clr") seenC = 1
          else if (k == "target") seenG = 1
        }
        for (i = 1; i <= n; i++) {
          k = buf[i]; sub(/[ \\t=].*$/, "", k)
          if (k == "trig") { print "trig\\t" TR; continue }
          if (k == "clr") { print "clr\\t" CL; continue }
          if (k == "target") {
            if (!seenT) print "trig\\t" TR
            if (!seenC) print "clr\\t" CL
            print "target\\t" TG
            continue
          }
          print buf[i]
        }
        if (!seenG) {
          if (!seenT) print "trig\\t" TR
          if (!seenC) print "clr\\t" CL
          print "target\\t" TG
        }
        n = 0
      }
    ' ${TMP}/f.txt > ${TMP}/f2.txt
    if ! cmp -s ${TMP}/f.txt ${TMP}/f2.txt; then
      if ${EC} enc ${TMP}/f2.txt ${TMP}/f2.enc -k ${TMP}/fkey >/dev/null 2>&1; then
        chattr -i "$f" 2>/dev/null
        cp -fT ${TMP}/f2.enc "$f" || { echo "CPFAIL"; exit 1; }
        chmod 0771 "$f" 2>/dev/null
        chown root:system "$f" 2>/dev/null
        ${lock ? `[ "$(cat ${MOD_ROOT}/thermal_lock 2>/dev/null | tr -d ' \\t\\r\\n')" = "1" ] && chattr +i "$f" 2>/dev/null` : ':'}
        changed=$((changed+1))
      fi
    fi
  fi
done
echo "${tag}:$changed"
echo "HIT:${tag}:$hit"`;
}

/* 写回: opts = { scene, file, where, ccc }
 * file 空 = 该场景全部文件; where = sys / mod / both */
async function freqWrite(conf, opts) {
  const dev = device;
  const scene = opts.scene || 'daily';
  const file = opts.file || '';
  const where = opts.where || 'sys';
  const ccc = opts.ccc || null;
  if (file && !/^[A-Za-z0-9._-]+\.conf$/.test(file))
    throw new Error('文件名格式无效');

  const doSys = where !== 'mod';
  const doMod = where !== 'sys';
  const modOK = isCustomMode();
  if (doMod && !modOK && !doSys)
    throw new Error(curMode === 'official' ? '官方模式下无模块配置可写' : '无法识别当前模式');
  const writeMod = doMod && modOK;   /* 系统+模块 在官方/未识别模式下降级为只写系统 */

  const probeBase = writeMod ? `${MOD_ROOT}/${dev}/${curMode}` : CONFIG;
  const probeFile = file || 'thermal-normal.conf';
  const keyCmd = `rm -f ${TMP}/fkey
if [ -f "${probeBase}/${probeFile}" ]; then
  ${EC} dec "${probeBase}/${probeFile}" ${TMP}/probe.txt -k ${TMP}/fkey >/dev/null 2>&1
elif [ -f "${CONFIG}/thermal-normal.conf" ]; then
  ${EC} dec "${CONFIG}/thermal-normal.conf" ${TMP}/probe.txt -k ${TMP}/fkey >/dev/null 2>&1
fi`;

  const sysBlock = doSys ? `
chattr -i /data/vendor/thermal "${CONFIG}" "${CONFIG}"/* 2>/dev/null
${freqApplyCmd(CONFIG, conf, 'SYS', true, file, scene, ccc)}
restorecon -DFR "${CONFIG}" 2>/dev/null
[ "$(cat ${MOD_ROOT}/thermal_lock 2>/dev/null | tr -d '[:space:]')" = "1" ] && chattr +i "${CONFIG}"/* 2>/dev/null` : '\necho "SYS:skip"';

  const modBlock = writeMod ? `
${freqApplyCmd(MOD_ROOT + '/' + dev + '/' + curMode, conf, 'MOD', false, file, scene, ccc)}` : '\necho "MOD:skip"';

  const cmd = `
EC=${EC}; TMP=${TMP}; CONFIG=${CONFIG}
mkdir -p ${TMP}; chmod 755 ${EC} 2>/dev/null

# 密钥沿用
${keyCmd}
[ -f ${TMP}/fkey ] || echo 0 > ${TMP}/fkey
${sysBlock}
${modBlock}
${doSys ? 'setprop ctl.restart mi_thermald' : ':'}
echo DONE`;

  const r = await sh(cmd, 60000);
  if (!r.includes('DONE')) throw new Error('执行失败');
  const sys = (r.match(/SYS:(\d+)/) || [])[1];
  const mod = (r.match(/MOD:(\d+)/) || [])[1];
  const hitSys = parseInt((r.match(/HIT:SYS:(\d+)/) || [])[1] || 0, 10);
  const hitMod = parseInt((r.match(/HIT:MOD:(\d+)/) || [])[1] || 0, 10);

  const parts = [];
  if (doSys) parts.push(`系统 ${sys || 0}`);
  if (writeMod) parts.push(`模块 ${mod || 0}`);
  const total = (doSys ? parseInt(sys || 0, 10) : 0) +
                (writeMod ? parseInt(mod || 0, 10) : 0);
  if (total === 0) {
    const hit = (doSys ? hitSys : 0) + (writeMod ? hitMod : 0);
    return hit > 0
      ? '无需修改（已是目标值）'
      : '文件中没有对应的限制段，未做修改';
  }

  const skip = (doMod && !modOK)
    ? (curMode === 'official' ? '（官方模式，跳过模块）' : '（未识别模式，跳过模块）')
    : '';
  return `已保存: ${parts.join(' + ')} 个文件${skip}`;
}

/* 写回单个文件; lock: 系统文件按偏好上锁, 模块文件不上锁 */