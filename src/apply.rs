use crate::rules::MODES;
use crate::text::is_thermal_conf;
use std::fs;
use std::path::Path;
use std::process::Command;

/// 系统温控目录；可用环境变量 `ECLIPSE_THERMAL` 覆盖（仅用于测试）。
pub fn thermal_dir() -> String {
    std::env::var("ECLIPSE_THERMAL").unwrap_or_else(|_| "/data/vendor/thermal".to_string())
}

pub fn config_dir() -> String {
    format!("{}/config", thermal_dir())
}

pub fn display(mode: &str) -> &'static str {
    match mode {
        "cool" => "夏日限定",
        "pro" => "深度定制",
        "extreme" => "极致性能",
        "danger" => "丧心病狂",
        _ => "官方温控",
    }
}

/// 校验模式名；非法值回退到 `cool`。
pub fn normalize(mode: &str) -> &str {
    match mode {
        "official" => "official",
        m if MODES.contains(&m) => m,
        _ => "cool",
    }
}

fn run(cmd: &str) -> bool {
    Command::new("sh").arg("-c").arg(cmd).status().map(|s| s.success()).unwrap_or(false)
}

fn unlock() {
    let _ = run(&format!("chattr -i {} {} {}/* 2>/dev/null", thermal_dir(), config_dir(), config_dir()));
}

fn lock_if_pref(moddir: &Path) {
    let pref = fs::read_to_string(moddir.join("thermal_lock"))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if pref == "1" {
        let _ = run(&format!("chattr +i {}/* 2>/dev/null", config_dir()));
    }
}

fn restart_thermald() {
    let _ = run("setprop ctl.restart mi_thermald");
    for _ in 0..10 {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if run("pidof mi_thermald >/dev/null") {
            return;
        }
    }
    let _ = run("setprop ctl.start mi_thermald");
}

fn list_confs(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir)
        .map(|it| {
            it.flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| is_thermal_conf(n))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

fn replay_freq_limits(moddir: &Path, bin: &Path) {
    let Ok(text) = fs::read_to_string(moddir.join("freq_limits.conf")) else {
        return;
    };
    let mut args: Vec<String> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let digits: String = line.chars().take_while(char::is_ascii_digit).collect();
        if !digits.is_empty() && line[digits.len()..].starts_with('=') {
            args.push(line.to_string());
        }
    }
    if args.is_empty() {
        return;
    }
    let cfg = config_dir();
    for f in list_confs(Path::new(&cfg)) {
        let _ = Command::new(bin)
            .arg("clamp")
            .arg(Path::new(&cfg).join(&f))
            .args(&args)
            .status();
    }
}

pub fn apply(moddir: &Path, device: &str, mode: &str, bin: &Path) -> Result<(), String> {
    let mode = normalize(mode);
    let cfg = config_dir();
    let config = Path::new(&cfg);

    let src = moddir.join(device).join(mode);
    let names = if mode == "official" {
        Vec::new()
    } else {
        if !src.is_dir() {
            return Err(format!("模块内缺少模式目录 {}", src.display()));
        }
        if !src.join("thermal-normal.conf").exists() {
            return Err(format!("模板不完整: {}/thermal-normal.conf 不存在", src.display()));
        }
        let names = list_confs(&src);
        if names.is_empty() {
            return Err(format!("模板目录为空: {}", src.display()));
        }
        names
    };

    // 模板全部读入内存后再动现有配置: 读失败时保持原状
    let mut payloads: Vec<(String, Vec<u8>)> = Vec::with_capacity(names.len());
    for name in &names {
        let data = fs::read(src.join(name))
            .map_err(|e| format!("读取模板 {} 失败: {}", name, e))?;
        payloads.push((name.clone(), data));
    }

    unlock();

    if let Ok(entries) = fs::read_dir(config) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
    }

    for (name, data) in &payloads {
        fs::write(config.join(name), data)
            .map_err(|e| format!("写入 {} 失败: {}", name, e))?;
    }
    if mode != "official" {
        replay_freq_limits(moddir, bin);
    }

    fs::write(config.join("files.ini"), format!("{}\n", mode))
        .map_err(|e| format!("写入 files.ini 失败: {}", e))?;

    let _ = run(&format!("chmod -R 0771 {}", thermal_dir()));
    let _ = run(&format!("chown -R root:system {}", config_dir()));
    let _ = run(&format!("restorecon -DFR {} >/dev/null 2>&1", thermal_dir()));

    lock_if_pref(moddir);
    restart_thermald();

    let prop = moddir.join("module.prop");
    if let Ok(text) = fs::read_to_string(&prop) {
        let tag = format!("[当前温控模式：{}]", display(mode));
        let new = text
            .lines()
            .map(|l| {
                if !l.starts_with("description=") {
                    return l.to_string();
                }
                let body = l["description=".len()..].trim();
                let model = body
                    .split("[当前温控模式：")
                    .next()
                    .unwrap_or("")
                    .trim();
                if model.is_empty() {
                    format!("description={}", tag)
                } else {
                    format!("description={} {}", model, tag)
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        let new = if text.ends_with('\n') { format!("{}\n", new) } else { new };
        let _ = fs::write(&prop, new);
    }

    Ok(())
}

pub fn current_mode() -> Option<String> {
    fs::read_to_string(Path::new(&config_dir()).join("files.ini"))
        .ok()
        .map(|s| s.trim().to_string())
}



