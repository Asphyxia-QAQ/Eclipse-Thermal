use crate::aes;
use crate::text::*;
use std::fs;
use std::path::Path;

const MAX_NUMS: usize = 64;
const MAX_SS_CPU: usize = 16;

/// 整段删除的关键字。
const DEL_KW: &[&str] = &[
    "TEMP_STATE", "FLASH", "BCL", "BACKLIGHT", "PARALLEL-TO-SERIAL", "WIFI-LIMIT",
    "5GTO4G", "MODEM-LEVEL", "TORCH-LIMIT", "VOICE-LIMIT", "BCL-AWARE", "SPECIAL-CPU-LIMIT",
    "HBM-BACKLIGHT", "PA-LIMIT", "PA_LTE", "SIC-BAT", "HDR", "AUDIO-LEVEL", "CONNSYS_LIMIT",
    "CLOUD-GAME", "X7", "REVCHG-BCL",
];

/// 不改温度阈值的段（`BOOST_LIMIT` 除外）。
const EXC_KW: &[&str] = &[
    "GPU", "CPU", "APU", "LMH", "MONITOR-BAT", "SENSOR", "TTJ", "WIRELESS", "FORMULA",
    "SPECIAL_CPU_LIMIT", "TEMP_AWARE", "CPUSET", "SP", "WEIGHT", "IPA", "NPU",
    "xr_thermal_throttle", "pause_mode", "hotplug_mode", "TZMODE",
];

/// 文件名含这些词视为游戏场景。
const GAME_KW: &[&str] = &["game", "nolimits", "xingtie", "yuanshen", "highfps", "extreme"];

/// 文件名含这些词视为跑分场景（且不是游戏）。
const PERF_KW: &[&str] = &["per", "hp"];

/// 频率类段。
const FREQ_SEC_KW: &[&str] = &[
    "CPU", "GPU", "APU", "NPU", "SP", "IPA-LOWER-LEVEL-LIMIT", "IPA-UPPER-LEVEL-LIMIT",
];

fn kw_match(kws: &[&str], text: &str) -> bool {
    kws.iter().any(|k| has_ci(text, k))
}

fn fname_has(fname: &str, kws: &[&str]) -> bool {
    let lower = fname.to_ascii_lowercase();
    kw_match(kws, &lower)
}

pub fn is_game_file(fname: &str) -> bool {
    fname_has(fname, GAME_KW)
}

pub fn is_perf_nongame(fname: &str) -> bool {
    fname_has(fname, PERF_KW) && !fname_has(fname, GAME_KW)
}

/// 按 `[section]` 切分, 对每段调用 `on_section`。
/// 返回 `Some(lines)` 替换该段, `None` 表示整段删除。
fn map_sections<F>(la: &Lines, mut on_section: F) -> Lines
where
    F: FnMut(&str, &[String]) -> Option<Vec<String>>,
{
    let mut out = Lines::new();
    let mut i = 0;
    while i < la.d.len() {
        if let Some(sec) = section_name(&la.d[i]) {
            let start = i;
            let mut end = i + 1;
            while end < la.d.len() && section_name(&la.d[end]).is_none() {
                end += 1;
            }
            let body = &la.d[start..end];
            if let Some(replacement) = on_section(sec, body) {
                out.d.extend(replacement);
            }
            i = end;
            continue;
        }
        out.d.push(la.d[i].clone());
        i += 1;
    }
    out
}

/// 段内 `trig`/`clr`/`target` 行的键名；其他行返回 None。
fn kv_key(line: &str) -> Option<&'static str> {
    let s = body_of(line);
    if s.starts_with("trig") {
        Some("trig")
    } else if s.starts_with("clr") {
        Some("clr")
    } else if s.starts_with("target") {
        Some("target")
    } else {
        None
    }
}

/// 把段内 trig/clr/target 行改写成 `key\tvalue`, 其余行原样保留。
fn rewrite_kv<F>(body: &[String], value_of: F) -> Vec<String>
where
    F: Fn(&str) -> String,
{
    body.iter()
        .map(|line| match kv_key(line) {
            Some(k) => format!("{}{}\t{}\n", indent_of(line), k, value_of(k)),
            None => line.clone(),
        })
        .collect()
}

fn indent_of(line: &str) -> &str {
    let ind = get_indent(line).min(250);
    &line[..ind]
}

fn body_of(line: &str) -> &str {
    skip_ws(line)
}

/// 最低触发温度（单位 0.001℃）低于此值的档位才保留
const CCC_KEEP_MAX_TRIG: i32 = 30000;

/// `MONITOR-CCC` 的特殊处理：
/// 只要有一档 trig < 30℃，就保留该段并只留最低的那一档；
/// 否则整段删除。
pub fn ccc_process(la: &mut Lines) {
    *la = map_sections(la, |sec, body| {
        if !has_ci(sec, "CCC") {
            return Some(body.to_vec());
        }

        let Some(trig) = body.iter().find(|l| body_of(l).starts_with("trig")) else {
            return Some(body.to_vec());
        };
        let nums = extract_numbers(trig, MAX_NUMS);
        let Some(min) = nums.iter().copied().min() else {
            return Some(body.to_vec());
        };
        if min >= CCC_KEEP_MAX_TRIG {
            return None;
        }
        let idx = nums.iter().position(|&v| v == min).unwrap_or(0);

        Some(
            body.iter()
                .map(|line| {
                    let s = body_of(line);
                    if !(s.starts_with("trig") || s.starts_with("clr") || s.starts_with("target")) {
                        return line.clone();
                    }
                    let key_len = s.find([' ', '\t']).unwrap_or(s.len());
                    let key = &s[..key_len];
                    let val = s[key_len..]
                        .split_whitespace()
                        .nth(idx)
                        .or_else(|| s[key_len..].split_whitespace().next())
                        .unwrap_or("");
                    format!("{}{}\t{}\n", indent_of(line), key, val)
                })
                .collect(),
        )
    });
}

/* ------------------------------------------------------------------ */
/* 基础加工：删无用段，把非频率类监控段的阈值改成 60℃ 起              */
/* ------------------------------------------------------------------ */

pub fn process_base(la: &mut Lines) {
    let mut out = Lines::new();
    let mut in_proc = false;
    let total = la.d.len();
    let mut i = 0;

    while i < total {
        if let Some(sec) = section_name(&la.d[i]) {
            let sec = sec.to_string();
            in_proc = false;

            if kw_match(DEL_KW, &sec) {
                i += 1;
                while i < total && !is_sec_header(&la.d[i]) {
                    i += 1;
                }
                continue;
            }
            // BOOST_LIMIT 不能被 CPU/IPA 等排除词误伤：它要参与 60℃ 规则
            // MONITOR-CCC 已单独处理，保持原值不动
            if has_ci(&sec, "CCC") {
                in_proc = false;
            } else if !kw_match(EXC_KW, &sec) || has_ci(&sec, "BOOST_LIMIT") {
                in_proc = true;
            }
            out.d.push(la.d[i].clone());
            i += 1;
            continue;
        }

        if in_proc && skip_ws(&la.d[i]).starts_with("trig") {
            let nums = extract_numbers(&la.d[i], MAX_NUMS);
            let cnt = nums.len();
            let mut valid = cnt > 0;
            for &v in &nums {
                if v <= 5000 || v >= 60000 {
                    valid = false;
                }
            }

            let mut clr_idx: Option<usize> = None;
            let mut j = i + 1;
            while j < total && j < i + 10 {
                if is_sec_header(&la.d[j]) {
                    break;
                }
                if skip_ws(&la.d[j]).starts_with("clr") {
                    clr_idx = Some(j);
                    break;
                }
                j += 1;
            }

            if valid {
                let tv: Vec<i32> = (0..cnt).map(|k| 60000 + k as i32 * 1000).collect();
                out.d.push(fmt_vals("trig", &tv) + "\n");
            } else {
                out.d.push(la.d[i].clone());
            }

            let body_end = clr_idx.unwrap_or(i + 1);
            for k in i + 1..body_end {
                out.d.push(la.d[k].clone());
            }

            if let Some(ci) = clr_idx {
                if valid {
                    let cv: Vec<i32> = (0..cnt).map(|k| 57000 + k as i32 * 1000).collect();
                    out.d.push(fmt_vals("clr", &cv) + "\n");
                } else {
                    out.d.push(la.d[ci].clone());
                }
                i = ci + 1;
            } else {
                i += 1;
            }
            continue;
        }

        out.d.push(la.d[i].clone());
        i += 1;
    }

    *la = out;
}

/* ------------------------------------------------------------------ */
/* 频率段：压缩成单档；游戏文件把温度改为 60/57℃；extreme 整段删除    */
/* ------------------------------------------------------------------ */

pub fn policy_process(la: &mut Lines, fname: &str, ultimate: bool) {
    let is_game = is_game_file(fname);
    let mut out = Lines::new();
    let mut in_sec = false;
    let mut in_sp = false;
    let total = la.d.len();
    let mut i = 0;

    while i < total {
        if let Some(sec) = section_name(&la.d[i]) {
            let sec = sec.to_string();
            in_sec = false;
            if kw_match(FREQ_SEC_KW, &sec) {
                if ultimate {
                    i += 1;
                    while i < total && !is_sec_header(&la.d[i]) {
                        i += 1;
                    }
                    continue;
                }
                in_sec = true;
                in_sp = has_ci(&sec, "SP");
            }
            out.d.push(la.d[i].clone());
            i += 1;
            continue;
        }

        if in_sec {
            let s = skip_ws(&la.d[i]);
            let is_trig = s.starts_with("trig");
            let is_clr = s.starts_with("clr");
            let is_tgt = s.starts_with("target");
            if is_trig || is_clr || is_tgt {
                if is_game && !in_sp && is_trig {
                    out.d.push("trig\t60000\n".to_string());
                } else if is_game && !in_sp && is_clr {
                    out.d.push("clr\t57000\n".to_string());
                } else {
                    out.d.push(keep_first_value(&la.d[i]));
                }
            } else {
                out.d.push(la.d[i].clone());
            }
            i += 1;
            continue;
        }

        out.d.push(la.d[i].clone());
        i += 1;
    }

    *la = out;
}

/* ------------------------------------------------------------------ */
/* 充电策略                                                            */
/* ------------------------------------------------------------------ */

#[derive(Clone, Copy)]
pub struct ChgProfile {
    pub trig: [i32; 9],
    pub clr: [i32; 9],
    pub target: [i32; 9],
}

const fn prof(t: [i32; 9], c: [i32; 9], g: [i32; 9]) -> ChgProfile {
    ChgProfile { trig: t, clr: c, target: g }
}

/// 0=非游戏普通 1=非游戏快速 2=游戏普通 3=游戏快速
const CHG_PROFILES: [ChgProfile; 4] = [
    prof(
        [37000, 40000, 41000, 42000, 43000, 44000, 45000, 46000, 47000],
        [35000, 39000, 40000, 41000, 42000, 43000, 44000, 45000, 46000],
        [201, 302, 403, 503, 604, 804, 1006, 1208, 1410],
    ),
    prof(
        [37000, 40000, 41000, 42000, 43000, 44000, 45000, 46000, 47000],
        [35000, 39000, 40000, 41000, 42000, 43000, 44000, 45000, 46000],
        [100, 201, 301, 402, 502, 703, 805, 1006, 1208],
    ),
    prof(
        [15000, 40000, 41000, 42000, 43000, 44000, 45000, 46000, 47000],
        [10000, 39000, 40000, 41000, 42000, 43000, 44000, 45000, 46000],
        [202, 404, 505, 606, 707, 808, 1010, 1212, 1414],
    ),
    prof(
        [15000, 40000, 41000, 42000, 43000, 44000, 45000, 46000, 47000],
        [10000, 39000, 40000, 41000, 42000, 43000, 44000, 45000, 46000],
        [202, 404, 505, 606, 707, 808, 1010, 1212, 1414],
    ),
];

const WL_TRIG: [i32; 8] = [37000, 40000, 41000, 42000, 43000, 44000, 45000, 46000];
const WL_CLR: [i32; 8] = [35000, 39000, 40000, 41000, 42000, 43000, 44000, 45000];
const WL_TARGET: [i32; 8] = [201, 302, 403, 503, 604, 804, 1006, 1208];

fn chg_profile(game: bool, fast: bool) -> &'static ChgProfile {
    &CHG_PROFILES[(if game { 2 } else { 0 }) + (if fast { 1 } else { 0 })]
}

/// 从 `thermal-normal.conf` 取出的 `MONITOR-BAT` 四个字段。
pub struct MonitorBat {
    pub algo_type: String,
    pub sensor: String,
    pub device: String,
    pub polling: String,
}

fn split_kv(line: &str) -> Option<(&str, &str)> {
    let s = skip_ws(line);
    let kend = s.find([' ', '\t']).unwrap_or(s.len());
    let key = &s[..kend];
    let val = strip_trailing(skip_ws(&s[kend..]));
    Some((key, val))
}

pub fn load_monitor_bat(la: &Lines) -> Option<MonitorBat> {
    let mut mb = MonitorBat {
        algo_type: String::new(),
        sensor: String::new(),
        device: String::new(),
        polling: String::new(),
    };
    let mut inside = false;

    for line in &la.d {
        if let Some(sec) = section_name(line) {
            if inside {
                break;
            }
            if has_ci(sec, "MONITOR-BAT") || has_ci(sec, "ECLIPSE-CHARGE-BAT") {
                inside = true;
            }
            continue;
        }
        if !inside {
            continue;
        }
        if let Some((k, v)) = split_kv(line) {
            match k {
                "algo_type" => mb.algo_type = v.to_string(),
                "sensor" => mb.sensor = v.to_string(),
                "device" => mb.device = v.to_string(),
                "polling" => mb.polling = v.to_string(),
                _ => {}
            }
        }
    }

    let loaded = !mb.algo_type.is_empty()
        && !mb.sensor.is_empty()
        && !mb.device.is_empty()
        && !mb.polling.is_empty();
    loaded.then_some(mb)
}

fn append_charge_bat(out: &mut Lines, fname: &str, fast: bool, mb: &MonitorBat) {
    let p = chg_profile(is_game_file(fname), fast);
    out.d.push("[ECLIPSE-CHARGE-BAT]\n".to_string());
    out.d.push(format!("algo_type\t{}\n", mb.algo_type));
    out.d.push(format!("sensor\t{}\n", mb.sensor));
    out.d.push(format!("device\t{}\n", mb.device));
    out.d.push(format!("polling\t{}\n", mb.polling));
    out.d.push(fmt_vals("trig", &p.trig) + "\n");
    out.d.push(fmt_vals("clr", &p.clr) + "\n");
    out.d.push(fmt_vals("target", &p.target) + "\n");
}

/// 删除原有 `MONITOR-BAT` / `ECLIPSE-CHARGE-BAT`，无线充与 SS-FAST 段改写或删除，
/// 非跑分文件末尾追加自定义充电策略。
pub fn chg_process(la: &mut Lines, fname: &str, fast: bool, mb: &MonitorBat) {
    let png = is_perf_nongame(fname);
    *la = map_sections(la, |sec, body| {
        if has_ci(sec, "MONITOR-BAT") || has_ci(sec, "ECLIPSE-CHARGE-BAT") {
            return None;
        }
        if !(has_ci(sec, "WIRELESS") || has_ci(sec, "SS-FAST")) {
            return Some(body.to_vec());
        }
        if png {
            return None;
        }
        Some(rewrite_kv(body, |k| {
            let vals: &[i32] = match k {
                "trig" => &WL_TRIG,
                "clr" => &WL_CLR,
                _ => &WL_TARGET,
            };
            vals.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\t")
        }))
    });

    if !png {
        ensure_trailing_blank(la);
        append_charge_bat(la, fname, fast, mb);
    }
}

/* ------------------------------------------------------------------ */
/* cool：限制 CPU boost 触发温度                                       */
/* ------------------------------------------------------------------ */

pub fn boost_process(la: &mut Lines) {
    *la = map_sections(la, |sec, body| {
        if !has_ci(sec, "BOOST_LIMIT") {
            return Some(body.to_vec());
        }
        Some(
            body.iter()
                .map(|line| match kv_key(line) {
                    Some("trig") => format!("{}trig\t15000\n", indent_of(line)),
                    Some("clr") => format!("{}clr\t10000\n", indent_of(line)),
                    _ => line.clone(),
                })
                .collect(),
        )
    });
}

/* ------------------------------------------------------------------ */
/* cool / pro：用 thermal-normal.conf 的 SS-CPU 档位覆写其它文件      */
/* ------------------------------------------------------------------ */

#[derive(Clone)]
pub struct SsCpuEntry {
    pub key: String,
    pub trig: String,
    pub clr: String,
    pub target: String,
}

#[derive(Default)]
pub struct SsCpuData {
    pub e: Vec<SsCpuEntry>,
}

/// 段名里的 `SS-CPU<N>` → N（缺数字视为 0）。
pub fn ss_cpu_no(sec: &str) -> Option<i32> {
    let p = find_ci(sec, "ss-cpu")?;
    let digits: String = sec[p + 6..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    Some(digits.parse().unwrap_or(0))
}

fn find_ss_cpu<'a>(sd: &'a SsCpuData, sec: &str) -> Option<&'a SsCpuEntry> {
    let no = ss_cpu_no(sec)?;
    let key = format!("SS-CPU{}", no);
    sd.e.iter().find(|e| e.key == key)
}

fn save_ss_entry(sd: &mut SsCpuData, sec: &str, t: &str, c: &str, v: &str) {
    if sd.e.len() >= MAX_SS_CPU {
        return;
    }
    let Some(no) = ss_cpu_no(sec) else { return };
    sd.e.push(SsCpuEntry {
        key: format!("SS-CPU{}", no),
        trig: t.to_string(),
        clr: c.to_string(),
        target: v.to_string(),
    });
}

pub fn load_ss_cpu(la: &Lines) -> SsCpuData {
    let mut sd = SsCpuData::default();
    let (mut csec, mut ct, mut cc, mut cv) =
        (String::new(), String::new(), String::new(), String::new());

    let flush = |sd: &mut SsCpuData, csec: &str, ct: &str, cc: &str, cv: &str| {
        if !csec.is_empty() && !ct.is_empty() && !cc.is_empty() && !cv.is_empty() {
            save_ss_entry(sd, csec, ct, cc, cv);
        }
    };

    for line in &la.d {
        if let Some(sec) = section_name(line) {
            flush(&mut sd, &csec, &ct, &cc, &cv);
            csec = sec.to_string();
            ct.clear();
            cc.clear();
            cv.clear();
            continue;
        }
        if csec.is_empty() {
            continue;
        }
        if let Some((k, v)) = split_kv(line) {
            match k {
                "trig" => ct = v.to_string(),
                "clr" => cc = v.to_string(),
                "target" => cv = v.to_string(),
                _ => {}
            }
        }
    }
    flush(&mut sd, &csec, &ct, &cc, &cv);
    sd
}

pub fn ss_cpu_overwrite(la: &mut Lines, sd: &SsCpuData) {
    *la = map_sections(la, |sec, body| {
        let Some(e) = find_ss_cpu(sd, sec) else {
            return Some(body.to_vec());
        };
        Some(rewrite_kv(body, |k| match k {
            "trig" => e.trig.clone(),
            "clr" => e.clr.clone(),
            _ => e.target.clone(),
        }))
    });
}

/* ------------------------------------------------------------------ */
/* danger：只保留 BAT_SOC 到最后一个 VIRTUAL-SENSOR 段                */
/* ------------------------------------------------------------------ */

pub fn danger_process(la: &mut Lines) {
    let Some(start) = la.d.iter().position(|l| {
        section_name(l).is_some_and(|s| has_ci(s, "BAT_SOC"))
    }) else {
        la.d.clear();
        return;
    };

    let last_vs = la.d[start + 1..]
        .iter()
        .rposition(|l| section_name(l).is_some_and(|s| has_ci(s, "VIRTUAL-SENSOR")))
        .map(|p| start + 1 + p);

    let end = match last_vs {
        None => la.d.len() - 1,
        Some(lv) => {
            let mut e = lv + 1;
            while e < la.d.len() && !is_sec_header(&la.d[e]) {
                e += 1;
            }
            e - 1
        }
    };
    la.d = la.d[start..=end].to_vec();
}

/* ------------------------------------------------------------------ */
/* 整体流程                                                            */
/* ------------------------------------------------------------------ */

/// 抽查最多 8 个文件，统计用该密钥能解出配置文本的数量。
fn key_score(files: &[std::path::PathBuf], key_idx: usize) -> usize {
    files
        .iter()
        .filter_map(|p| fs::read(p).ok())
        .filter(|b| aes::decrypt(b, key_idx).is_some_and(|p| aes::is_conf_text(&p)))
        .count()
}

fn detect_key(dir: &Path) -> Option<usize> {
    let mut files: Vec<_> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .is_some_and(|n| is_thermal_conf(&n.to_string_lossy()))
        })
        .take(8)
        .collect();
    files.sort();
    let old = key_score(&files, 0);
    let new = key_score(&files, 1);
    if old == 0 && new == 0 {
        return None;
    }
    Some(if new > old { 1 } else { 0 })
}

pub const MODES: [&str; 4] = ["cool", "pro", "extreme", "danger"];

/// 官方目录 → `<out>/<mode>/*.conf`（已加密）+ `files.ini`。返回处理的文件数。
pub fn build_modes(in_dir: &Path, out_dir: &Path) -> Result<usize, String> {
    const NORMAL: &str = "thermal-normal.conf";
    if !in_dir.join(NORMAL).exists() {
        return Err(format!("{}/{} 不存在", in_dir.display(), NORMAL));
    }
    let key = detect_key(in_dir).ok_or("无法识别加密密钥")?;

    // 解密全部配置（解不开的跳过，与 v6.3 一致）
    let mut base: Vec<(String, Lines)> = Vec::new();
    for entry in fs::read_dir(in_dir).map_err(|e| e.to_string())?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_thermal_conf(&name) || name == "thermal-region-map.conf" {
            continue;
        }
        let bytes = fs::read(entry.path()).map_err(|e| e.to_string())?;
        if let Some(plain) = aes::decrypt(&bytes, key) {
            let text = String::from_utf8_lossy(&plain);
            let mut lines = Lines::from_text(&text);
            ccc_process(&mut lines);
            process_base(&mut lines);
            base.push((name, lines));
        }
    }
    if base.is_empty() {
        return Err("解密后没有得到任何配置文件".into());
    }

    let idx = base
        .iter()
        .position(|(n, _)| n == NORMAL)
        .ok_or("thermal-normal.conf 解密失败")?;

    let mb = load_monitor_bat(&base[idx].1).ok_or("MONITOR-BAT 段缺失或不完整")?;
    let mut normal_pre = base[idx].1.clone();
    policy_process(&mut normal_pre, NORMAL, false);
    let sd = load_ss_cpu(&normal_pre);

    for mode in MODES {
        let dir = out_dir.join(mode);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

        for (name, lines) in &base {
            let mut work = if name == NORMAL {
                normal_pre.clone()
            } else {
                lines.clone()
            };
            match mode {
                "cool" => {
                    policy_process(&mut work, name, false);
                    chg_process(&mut work, name, false, &mb);
                    if !is_game_file(name) {
                        boost_process(&mut work);
                    }
                    if name != NORMAL && !is_game_file(name) {
                        ss_cpu_overwrite(&mut work, &sd);
                    }
                }
                "pro" => {
                    policy_process(&mut work, name, false);
                    chg_process(&mut work, name, true, &mb);
                    if name != NORMAL && !is_game_file(name) {
                        ss_cpu_overwrite(&mut work, &sd);
                    }
                }
                "extreme" => {
                    policy_process(&mut work, name, true);
                    chg_process(&mut work, name, true, &mb);
                }
                _ => danger_process(&mut work),
            }

            let enc = aes::encrypt(work.to_text().as_bytes(), key);
            fs::write(dir.join(name), enc).map_err(|e| e.to_string())?;
        }

        fs::write(dir.join("files.ini"), format!("{}\n", mode)).map_err(|e| e.to_string())?;
    }

    Ok(base.len())
}
