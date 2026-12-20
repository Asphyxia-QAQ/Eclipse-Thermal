const SH_UNLOCK = 'chattr -i /data/vendor/thermal "$C" "$C"/* 2>/dev/null';
const SH_PREP   = `mkdir -p ${TMP}
chmod 755 ${EC} 2>/dev/null`;

const MODES = [
  { id: 'cool',    name: '夏日限定', desc: '保守控温，温度优先',        tag: 'cool' },
  { id: 'pro',     name: '深度定制', desc: '均衡，性能与温度兼顾',      tag: 'pro' },
  { id: 'extreme', name: '极致性能', desc: '激进，大幅放开限频',        tag: 'extreme' },
  { id: 'danger',  name: '丧心病狂', desc: '仅保留传感器内容，谨慎使用',  tag: 'danger', warn: true },
];

const OFFICIAL = { id: 'official', name: '恢复官方', desc: '清空定制配置，使用系统原始温控', tag: '官方' };

let device  = '';
let curMode = '';
let curEdited = false;   /* 配置与模块备份有差异 */
let selMode = '';
let curFile = '';
let editLoaded = false;   /* 编辑页文件列表是否已加载 (避免每次切 Tab 重读) */


function exec(cmd, timeout = 20000) {
  return new Promise((resolve) => {
    const id = 'cb_' + Math.random().toString(36).slice(2);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return; done = true;
      delete window[id];
      resolve({ errno: -1, stdout: '', stderr: '命令超时' });
    }, timeout);
    window[id] = (errno, stdout, stderr) => {
      if (done) return; done = true;
      clearTimeout(timer);
      delete window[id];
      resolve({ errno, stdout: stdout || '', stderr: stderr || '' });
    };
    try {
      ksu.exec(cmd, '{}', id);
    } catch (e) {
      if (done) return; done = true;
      clearTimeout(timer);
      delete window[id];
      resolve({ errno: -2, stdout: '', stderr: 'ksu.exec 不可用：请在 KernelSU 管理器中打开本页面' });
    }
  });
}

async function sh(cmd, timeout) {
  const r = await exec(cmd, timeout);
  if (r.errno !== 0 && !r.stdout.trim())
    throw new Error((r.stderr || ('exit ' + r.errno)).trim());
  return r.stdout;
}


function toB64(str) {
  const b = new TextEncoder().encode(str);
  let s = '';
  for (let i = 0; i < b.length; i += 8192)
    s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return btoa(s);
}

function fromB64(b64) {
  const bin = atob(b64.trim());
  const b = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(b);
}

let modalResolve = null;
let modalGuardUntil = 0;
function uiConfirm(msg, okText, cancelText) {
  return new Promise(resolve => {
    modalResolve = resolve;
    modalGuardUntil = Date.now() + 400;   /* 长按抬手时避免误触遮罩关闭 */
    $('modalMsg').textContent = msg;
    const okBtn = $('modalOk');
    const cancelBtn = $('modalCancel');
    if (okBtn) okBtn.textContent = okText || '确定';
    if (cancelBtn) cancelBtn.textContent = cancelText || '取消';
    $('modal').classList.add('show');
  });
}
function modalClose(ok) {
  $('modal').classList.remove('show');
  if (modalResolve) { modalResolve(!!ok); modalResolve = null; }
}
document.addEventListener('click', e => {
  if (!e.target) return;
  if (e.target.id === 'modal') {
    if (Date.now() >= modalGuardUntil) modalClose(false);
    return;
  }
  if (e.target.id === 'addModal') eclCloseAdd();
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if ($('addModal') && $('addModal').classList.contains('show')) { eclCloseAdd(); return; }
  if ($('modal').classList.contains('show')) modalClose(false);
});

let toastTimer = null;
function toast(msg, isErr) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
}

function $(id) { return document.getElementById(id); }

let headerScrolled = false;
window.addEventListener('scroll', () => {
  const on = window.scrollY > 6;
  if (on === headerScrolled) return;
  headerScrolled = on;
  const h = document.getElementById('header');
  if (h) h.classList.toggle('scrolled', on);
}, { passive: true });
function allModes() { return MODES.concat([OFFICIAL]); }
function modeOf(id) { return allModes().find(x => x.id === id); }
function isCustomMode() { return MODES.some(x => x.id === curMode); }
function nameOf(id) { const m = modeOf(id); return m ? m.name : id; }


function setupKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;

  const root = document.documentElement;
  const apply = () => {
    const overlap = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    root.style.setProperty('--kb', overlap > 60 ? Math.round(overlap) + 'px' : '0px');
  };

  const scrollEditorIntoView = () => {
    const ae = document.activeElement;
    if (!ae || !ae.classList) return;
    if (!ae.classList.contains('kv-val') &&
        !ae.classList.contains('kv-num') &&
        !ae.classList.contains('form-in') &&
        !ae.classList.contains('freq-in')) return;
    setTimeout(() => {
      ae.scrollIntoView({ block: 'center' });
    }, 80);
  };

  vv.addEventListener('resize', () => { apply(); scrollEditorIntoView(); });
  vv.addEventListener('scroll', apply);
  window.addEventListener('orientationchange', () => setTimeout(apply, 200));
  apply();
}



const scrollPos = {};

function switchTab(name) {
  const cur = document.querySelector('.view.active');
  if (cur && cur.id === 'view-edit' && name !== 'edit' &&
      typeof eclDirty !== 'undefined' && eclDirty) {
    uiConfirm('编辑器有未保存的修改，离开将丢失。\n\n确认离开？').then(ok => {
      if (!ok) return;
      if (typeof eclClear === 'function') eclClear();
      else eclDirty = false;
      editLoaded = false;
      switchTab(name);
    });
    return;
  }

  const curTab = cur ? cur.id.slice(5) : null;
  if (curTab === name) return;
  if (curTab) scrollPos[curTab] = window.scrollY;

  const idx = ['mode', 'perf', 'edit', 'adv'].indexOf(name);
  const pill = document.getElementById('dockPill');
  if (pill && idx >= 0) pill.style.transform = `translateX(${idx * 100}%)`;

  document.querySelectorAll('.dock-item').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === name));

  document.querySelectorAll('.view').forEach(v =>
    v.classList.toggle('active', v.id === 'view-' + name));


  window.scrollTo(0, scrollPos[name] || 0);

  if (name === 'edit' && !editLoaded) loadFileList(false);
}


async function init() {
  try {
    device = (await sh('getprop ro.product.device')).trim() || 'unknown';
  } catch (e) {
    device = 'unknown';
  }
  $('device').textContent = device;
  setupKeyboard();
  await Promise.all([
    loadMode().catch(() => { curMode = 'none'; renderCur(); renderLists(); }),
    lockLoad().catch(() => { lockState = false; lockRender(); }),
  ]);
}

async function detectModeByContent() {
  const cmd = `
C=${CONFIG}; M=${MOD_ROOT}/${device}
n=$(ls "$C"/*.conf 2>/dev/null | wc -l)
if [ "$n" -eq 0 ]; then echo "MODE:official"; else
ini=$(cat "$C/files.ini" 2>/dev/null | tr -d ' \\t\\r\\n')
case "$ini" in
  cool|pro|extreme|danger)
    # 与模块备份比对: 有差异或数量不同 => 已编辑
    d=0; cnt=0
    [ -d "$M/$ini" ] || d=1
    for f in "$M/$ini"/*.conf; do
      cnt=$((cnt+1)); nm=\${f##*/}
      if [ ! -f "$C/$nm" ]; then d=1; break; fi
      cmp -s "$f" "$C/$nm" || { d=1; break; }
    done
    [ "$cnt" = "$n" ] || d=1
    if [ "$d" = "0" ]; then echo "MODE:$ini"; else echo "MODE:$ini+"; fi
  ;;
  official) echo "MODE:official" ;;
  *) echo "MODE:none" ;;
esac
fi`;
  try {
    const out = await sh(cmd, 30000);
    const line = out.split('\n').map(s => s.trim()).filter(Boolean).pop() || '';
    if (!line.startsWith('MODE:')) return { mode: 'none', edited: false };
    const v = line.slice(5);
    return v.endsWith('+')
      ? { mode: v.slice(0, -1), edited: true }
      : { mode: v, edited: false };
  } catch (e) {
    return { mode: 'none', edited: false };
  }
}

async function loadMode() {
  const r = await detectModeByContent();
  curMode = r.mode;
  curEdited = r.edited;
  selMode = (curMode === 'none') ? '' : curMode;
  renderCur();
  renderLists();
  freqSyncPanel();
}

function renderCur() {
  const m = modeOf(curMode);
  const dot = $('curDot');

  if (!m) {
    $('curName').textContent = '无法识别当前模式';
    $('curId').textContent = '';
    $('curId').style.display = 'none';
    $('curDesc').textContent = 'files.ini 缺失或无效，请从下方选择一个模式重新应用';
    dot.classList.add('warn');
    dot.style.setProperty('--mc', 'var(--warn)');
    return;
  }

  const official = m.id === 'official';
  $('curName').textContent = curEdited ? `${m.name}（已编辑）` : m.name;
  $('curId').textContent = official ? '' : m.id;
  $('curId').style.display = official ? 'none' : '';
  $('curDesc').textContent = m.desc;
  dot.classList.remove('warn');
  dot.style.setProperty('--mc', official ? 'var(--muted)' : 'var(--accent)');
}

let listEls = null;   /* 模式列表只构建一次, 之后只更新 class/文字 */

function buildListEls() {
  if (listEls) return listEls;
  listEls = {};

  const mk = (m, official) => {
    const d = document.createElement('div');
    d.innerHTML =
      `<span class="radio"></span>` +
      `<div class="item-main">` +
      `<div class="item-name"></div>` +
      (m.desc ? `<div class="item-desc"></div>` : '') +
      `</div>` +
      `<span class="item-tag"></span>`;
    d.querySelector('.item-name').textContent = m.name;
    if (m.desc) d.querySelector('.item-desc').textContent = m.desc;
    const tag = d.querySelector('.item-tag');
    d.onclick = () => {
      if (selMode === m.id) return;
      selMode = m.id;
      renderLists();
    };
    listEls[m.id] = { el: d, tag, official };
    return d;
  };

  const ml = $('modeList');
  ml.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const m of MODES) frag.appendChild(mk(m, false));
  ml.appendChild(frag);

  const ol = $('officialList');
  ol.innerHTML = '';
  ol.appendChild(mk(OFFICIAL, true));

  return listEls;
}

function renderLists() {
  const els = buildListEls();
  const known = !!modeOf(curMode);
  for (const m of allModes()) {
    const rec = els[m.id];
    if (!rec) continue;
    const on = m.id === selMode;
    const isCur = known && m.id === curMode;
    rec.el.className = 'item' + (on ? ' sel' : '') +
      (isCur ? ' cur' : '') + (rec.official ? ' official' : '');
    rec.tag.textContent = isCur ? '当前' : m.tag;
  }

  const btn = $('applyMode');
  if (!selMode) {
    btn.disabled = true;
    btn.textContent = '请选择模式';
  } else if (selMode === curMode && !curEdited) {   /* 已是当前且未被编辑 */
    btn.disabled = true;
    btn.textContent = '已是当前模式';
  } else if (selMode === curMode) {
    btn.disabled = false;
    btn.textContent = `重新应用「${nameOf(selMode)}」`;
  } else {
    btn.disabled = false;
    btn.textContent = `应用「${nameOf(selMode)}」`;
  }
}

async function applyMode() {
  if (!selMode || (selMode === curMode && !curEdited)) return;

  const m = modeOf(selMode);
  let confirmMsg = '';
  if (selMode === 'official')
    confirmMsg = '「恢复官方」会清空 /data/vendor/thermal/config/ 下的所有定制配置，\n温控将回退到系统原始策略。\n\n确认恢复？';
  else if (m && m.warn)
    confirmMsg = `「${m.name}」会删除大部分限频策略，仅保留传感器内容。\n确认切换？`;
  else if (selMode === curMode && curEdited)
    confirmMsg = `「${m.name}」将重新从模块恢复配置，\n当前对配置文件的修改会被覆盖。\n\n确认重新应用？`;
  if (confirmMsg && !await uiConfirm(confirmMsg)) return;

  const btn = $('applyMode');
  btn.disabled = true;
  btn.textContent = '应用中…';
  try {
    const cmd = buildApplyCmd();
    const r = await sh(cmd, 40000);
    const line = r.split('\n').map(s => s.trim()).filter(Boolean).pop() || '';
    if (!line.startsWith('OK:'))
      throw new Error(line.replace(/^ERR:/, '') || '切换失败');

    const applied = line.slice(3);
    if (applied !== selMode)
      throw new Error(`模式未生效 (当前 ${applied || '未知'})`);
    curMode = applied;
    curEdited = false;
    selMode = curMode;
    renderCur();
    renderLists();
    freqSyncPanel();
    toast(curMode === 'official' ? '已恢复官方温控' : `已切换到「${nameOf(curMode)}」`);
    await loadFileList(false);
  } catch (e) {
    toast(e.message, true);
    renderLists();
  }
}

function buildApplyCmd() {
  const head = `
M=${MOD_ROOT}; C=${CONFIG}; MODE=${selMode}
D=$M/${device}/$MODE
${SH_UNLOCK}`;

  if (selMode === 'official') {
    return `${head}
if "$M/eclipse" apply official >/dev/null 2>&1; then
echo "OK:$(cat $C/files.ini 2>/dev/null | tr -d ' \\t\\r\\n')"
else
echo "ERR:应用失败"
fi`;
  }

  return `${head}
if [ ! -d "$D" ]; then echo "ERR:模块内缺少模式目录"; else
if [ ! -f "$D/thermal-normal.conf" ]; then echo "ERR:模块内模式不完整"; else
if "$M/eclipse" apply "$MODE" >/dev/null 2>&1; then
echo "OK:$(cat $C/files.ini 2>/dev/null | tr -d ' \\t\\r\\n')"
else
echo "ERR:应用失败"
fi
fi
fi`;
}


let lockState = false;   /* 当前是否上锁 */

async function lockLoad() {
  try {
    const out = await sh(`
M=${MOD_ROOT}; C=${CONFIG}
pref=$(cat "$M/thermal_lock" 2>/dev/null | tr -d ' \\t\\r\\n')
if [ "$pref" = "1" ] || [ "$pref" = "0" ]; then
  LOCKED=$pref
else
  # 首次运行: 从实际属性迁移旧版本的锁定状态
  F=""
  for f in "$C"/*.conf; do
    [ -f "$f" ] && F="$f" && break
  done
  if [ -n "$F" ] && lsattr "$F" 2>/dev/null | awk '{print $1}' | grep -q i; then
    LOCKED=1
  else
    LOCKED=0
  fi
  echo "$LOCKED" > "$M/thermal_lock" 2>/dev/null
fi
echo "PREF:$LOCKED"`, 15000);
    const m = out.match(/PREF:(\d)/);
    lockState = !!m && m[1] === '1';
  } catch (e) {
    lockState = false;
  }
  lockRender();
}

function lockRender() {
  const it = $('lockItem');
  if (!it) return;
  it.classList.toggle('on', lockState);
  $('lockDesc').textContent = lockState
    ? '已上锁 · 防止系统覆盖配置（修改前会自动解锁）'
    : '未上锁 · 修改更方便，但系统可能覆盖配置';
}

async function lockToggle() {
  const next = !lockState;
  const msg = next
    ? '启用后会用 chattr +i 锁定 /data/vendor/thermal/config/ 下的文件，\n防止系统或其它应用改动温控配置。\n\n确认上锁？'
    : '关闭后将解除文件锁定，系统可能覆盖当前温控配置。\n\n确认解锁？';
  if (!await uiConfirm(msg)) return;

  try {
    const out = await sh(`
M=${MOD_ROOT}; C=${CONFIG}
mkdir -p "$M"
if [ "${next ? 1 : 0}" = "1" ]; then
  echo 1 > "$M/thermal_lock"
  ${SH_UNLOCK}
  chattr +i "$C"/* 2>/dev/null
  echo "DONE:1"
else
  echo 0 > "$M/thermal_lock"
  ${SH_UNLOCK}
  echo "DONE:0"
fi`, 30000);
    if (!out.includes('DONE:')) throw new Error('操作失败');
    lockState = next;
    lockRender();
    toast(next ? '已上锁' : '已解锁');
  } catch (e) {
    toast('操作失败: ' + e.message, true);
  }
}


function editReadDir() {
  const s = $('editSrcSel');
  const modOK = isCustomMode();
  return (s && s.value === 'module' && modOK) ? `${MOD_ROOT}/${device}/${curMode}` : CONFIG;
}
function editSrcChanged() { loadFileList(false); }

function editScene() {
  const s = $('editSceneSel');
  return (s && FREQ_SCENES[s.value]) ? s.value : 'daily';
}
function editSceneChanged() { loadFileList(false); }

function setNote(text) {
  const n = $('fileNote');
  n.textContent = text || '';
  n.classList.toggle('show', !!text);
}

async function loadFileList(force) {
  editLoaded = true;
  const dir = editReadDir();
  const isMod = $('editSrcSel') && $('editSrcSel').value === 'module';
  const scene = editScene();
  const keep = force ? $('fileSel').value : '';
  let files = [];
  try {
    const out = await sh(`ls -1 "${dir}"/*.conf 2>/dev/null`);
    files = out.split('\n').map(s => s.trim()).filter(Boolean)
               .map(p => p.slice(p.lastIndexOf('/') + 1))
               .filter(n => scene === 'all' || freqSceneOf(n) === scene);
  } catch (e) { }

  const sel = $('fileSel');
  sel.innerHTML = '';
  if (!files.length) {
    const o = document.createElement('option');
    o.textContent = isMod
      ? (curMode === 'official' ? '（官方模式无模块配置）'
         : curMode === 'none' ? '（无法识别当前模式，请先在切换模式页应用）'
         : '（模块目录无文件，请先切换一次模式）')
      : '（系统目录无文件，可能已恢复官方）';
    o.value = '';
    sel.appendChild(o);
    await loadContent();
    return;
  }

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
  if (keep && files.includes(keep)) sel.value = keep;

  await loadContent();
}

async function loadContent() {
  const file = $('fileSel').value;
  setNote('');

  if (!file) {
    curFile = '';
    eclClear();
    return;
  }
  curFile = file;

  const cmd = `
${SH_PREP}
rm -f ${TMP}/key
F="${editReadDir()}/${file}"
if [ ! -f "$F" ]; then echo "MISS"; else
if ${EC} dec "$F" ${TMP}/plain.txt -k ${TMP}/key >/dev/null 2>&1; then
echo "OK"
base64 ${TMP}/plain.txt | tr -d '\\n'
else
echo "PLACE"
base64 "$F" | tr -d '\\n'
fi
fi`;

  try {
    const out = await sh(cmd);
    const nl = out.indexOf('\n');
    const tag = (nl < 0 ? out : out.slice(0, nl)).trim();
    const b64 = (nl < 0 ? '' : out.slice(nl + 1)).replace(/\s/g, '');

    if (tag === 'MISS') throw new Error('文件不存在');

    if (tag === 'OK') {
      eclLoad(fromB64(b64));
      return;
    }
    eclLoad('');
    setNote('该文件为占位符（未启用），内容为空 —— 可直接添加区域并保存以填充。');
  } catch (e) {
    eclClear();
    toast('读取失败: ' + e.message, true);
  }
}

async function saveTo(btn) {
  const file = $('fileSel').value;
  if (!file) { toast('请先选择文件', true); return; }
  if (!/^[A-Za-z0-9._-]+\.conf$/.test(file)) { toast('文件名格式无效', true); return; }
  if (!eclDoc) { toast('没有可保存的内容', true); return; }

  const where = $('editScopeSel') ? $('editScopeSel').value : 'sys';
  const doSys = where !== 'mod';
  const doMod = where !== 'sys';
  const modOK = isCustomMode();
  let modSkipped = false;

  if (doMod && !modOK) {
    if (!doSys) {
      toast(curMode === 'official' ? '官方模式下无模块配置可写'
                                   : '无法识别当前模式，请先应用一个模式', true);
      return;
    }
    modSkipped = true;
  }

  const text = eclText();
  const b64 = toB64(text);

  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const sysBlock = `
F="${CONFIG}/${file}"
chattr -i "$F" /data/vendor/thermal /data/vendor/thermal/config 2>/dev/null
cp -fT ${TMP}/out.enc "$F" || exit 1
chmod 0771 "$F" 2>/dev/null
chown root:system "$F" 2>/dev/null
restorecon -DFR "${CONFIG}" 2>/dev/null
# 按用户偏好决定是否重新上锁
[ "$(cat ${MOD_ROOT}/thermal_lock 2>/dev/null | tr -d ' \\t\\r\\n')" = "1" ] && chattr +i "$F" 2>/dev/null
echo "-> 系统"`;

    const modBlock = `
D="${MOD_ROOT}/${device}/${curMode}"
mkdir -p "$D" 2>/dev/null
chattr -i "$D/${file}" 2>/dev/null
cp -fT ${TMP}/out.enc "$D/${file}" || exit 1
chmod 0644 "$D/${file}" 2>/dev/null
chown root:system "$D/${file}" 2>/dev/null
echo "-> 模块备份"`;

    const steps = [];
    if (doSys) steps.push(sysBlock);
    if (doMod && modOK) steps.push(modBlock);

    const cmd = `
${SH_PREP}
echo '${b64}' | base64 -d > ${TMP}/in.txt 2>/dev/null
if ${EC} enc ${TMP}/in.txt ${TMP}/out.enc -k ${TMP}/key >/dev/null 2>&1; then
${steps.join('\n')}
echo "DONE"
else
echo "ENCERR"
fi`;

    const r = await sh(cmd, 30000);
    if (!r.includes('DONE')) {
      const l = r.split('\n').map(s => s.trim()).filter(Boolean).pop() || '';
      throw new Error(l === 'ENCERR' ? '加密失败' : (l || '未知错误'));
    }

    eclDirty = false;
    $('saveHint').classList.remove('show');

    const parts = [];
    if (doSys) parts.push('系统');
    if (doMod && modOK) parts.push('模块备份');
    const skipNote = modSkipped
      ? (curMode === 'official' ? '（官方模式，已跳过模块）' : '（未识别模式，已跳过模块）')
      : '';
    toast(`已保存到 ${parts.join(' + ')}${skipNote}`);

    if (doSys && $('editSrcSel') && $('editSrcSel').value === 'module') {
      $('editSrcSel').value = 'config';
      await loadFileList(true);
    } else if (doSys) {
      await loadContent();
    } else if (doMod && modOK && $('editSrcSel') && $('editSrcSel').value === 'module') {
      await loadContent();
    }
  } catch (e) {
    toast('保存失败: ' + e.message, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '保存'; }
  }
}


document.addEventListener('DOMContentLoaded', () => {
  init().catch(e => toast('初始化失败: ' + e.message, true));
});

let advSel = { src: 'sys', op: 'dec' };

function advPickSrc(v) {
  advSel.src = v;
  document.querySelectorAll('.adv-src').forEach(el =>
    el.classList.toggle('sel', el.dataset.src === v));
  const g = document.getElementById('advExtGroup');
  if (g) g.style.display = v === 'ext' ? '' : 'none';
  advSync();
}

function advPickOp(v) {
  advSel.op = v;
  document.querySelectorAll('.adv-op').forEach(el =>
    el.classList.toggle('sel', el.dataset.op === v));

  advSync();
}

function advSync() {
  const show = advSel.src === 'ext' && advSel.op === 'dec';
  const grp = document.getElementById('advRemodeGroup');
  if (grp) grp.style.display = show ? '' : 'none';

  const btn = document.getElementById('advRun');
  if (btn) btn.textContent = advSel.op === 'enc' ? '开始加密' : '开始解密';
}

function advInit() {
  advPickSrc('sys');
  advPickOp('dec');
}

async function advRun(btn) {
  const { src, op } = advSel;
  const out = ($('advOutDir').value || '').trim();
  const extDir = ($('advExtDir').value || '').trim();

  if (!out) { toast('请填写输出目录', true); return; }
  if (!out.startsWith('/')) { toast('输出目录必须是绝对路径', true); return; }

  let inDir;
  if (src === 'sys') inDir = CONFIG;
  else if (src === 'mod') inDir = `${MOD_ROOT}/${device}/${curMode}`;
  else {
    if (!extDir) { toast('请填写外部目录', true); return; }
    if (!extDir.startsWith('/')) { toast('目录必须是绝对路径', true); return; }
    inDir = extDir;
  }

  if (src === 'mod' && !isCustomMode()) {
    toast(curMode === 'official' ? '官方模式下无模块模板可用' : '无法识别当前模式', true);
    return;
  }

  const grp = $('advLogGroup'), log = $('advLog');
  grp.style.display = '';
  log.textContent = '处理中…';
  if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }

  const ec = `"${MOD_ROOT}/eclipse"`;
  let cmd;

  if (op === 'dec') {
    if (src === 'mod') {
      cmd = `
SRC="${MOD_ROOT}/${device}"; DST="${out}"
mkdir -p "$DST" 2>/dev/null
for m in cool pro extreme danger; do
  [ -d "$SRC/$m" ] || continue
  mkdir -p "$DST/$m"
  ${ec} decdir "$SRC/$m" "$DST/$m" 2>&1
done
`;
    } else {
    const mode = ($('advRemodeMode').value || 'official');
    const all = mode === 'all';

    cmd = `
SRC="${inDir}"; DST="${out}"
mkdir -p "$DST" 2>/dev/null
`;
    if (mode === 'official') {
      cmd += `
${ec} decdir "$SRC" "$DST" 2>&1
`;
    } else {
      cmd += `
${ec} decdir "$SRC" "$DST" 2>&1
`;
      if (all) {
        cmd += `
for m in cool pro extreme danger; do
  ${ec} remode "$SRC" "$DST/$m" "$m" 2>&1
done
`;
      } else {
        cmd += `
${ec} remode "$SRC" "$DST/${mode}" "${mode}" 2>&1
`;
      }
    }
    }
  } else {
    cmd = `
SRC="${inDir}"; DST="${out}"
mkdir -p "$DST" 2>/dev/null
${ec} encdir "$SRC" "$DST" 2>&1
`;
  }

  cmd += `echo "EXIT:$?"`;

  try {
    const r = await sh(cmd, 180000);
    const lines = r.split('\n').map(x => x.trim()).filter(Boolean);
    const exitLine = lines.pop() || '';
    const ok = exitLine.startsWith('EXIT:0');
    advRenderLog(lines, ok);
    if (ok) {
      toast(op === 'dec' ? '已完成' : '已加密到 ' + out);
    } else {
      toast('处理过程中有文件失败', true);
    }
  } catch (e) {
    advRenderLog(['执行失败: ' + e.message], false);
    toast('执行失败', true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = op === 'enc' ? '开始加密' : '开始解密'; }
  }
}

function advRenderLog(lines, ok) {
  const summary = document.getElementById('advSummary');
  const log = $('advLog');
  if (!log) return;

  const fileLines = lines.filter(l => /\.conf/.test(l));
  const otherLines = lines.filter(l => !/\.conf/.test(l) && l);

  if (summary) {
    summary.innerHTML = '';
    const dot = document.createElement('span');
    dot.className = 'adv-dot ' + (ok ? 'ok' : 'err');
    const txt = document.createElement('span');
    txt.textContent = ok
      ? `已完成 ${fileLines.length} 个文件`
      : `处理完成, 但有失败项`;
    summary.appendChild(dot);
    summary.appendChild(txt);
  }

  log.innerHTML = '';
  fileLines.forEach((line, i) => {
    const div = document.createElement('div');
    div.className = 'adv-line' + (/失败|无法解密/.test(line) ? ' err' : '');
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = String(i + 1).padStart(2, '0');
    const t = document.createElement('span');
    t.textContent = line;
    div.appendChild(n);
    div.appendChild(t);
    log.appendChild(div);
  });

  otherLines.forEach(line => {
    const div = document.createElement('div');
    div.className = 'adv-line err';
    div.textContent = line;
    log.appendChild(div);
  });
}

document.addEventListener('DOMContentLoaded', advInit);
