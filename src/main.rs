mod aes;
mod apply;
mod rules;
mod text;

use std::fs;
use std::path::Path;
use std::process::{exit, Command};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        usage();
        exit(2);
    }

    let code = match args[0].as_str() {
        "build" => cmd_build(&args[1..]),
        "dec" => cmd_dec(&args[1..]),
        "enc" => cmd_enc(&args[1..]),
        "decdir" => cmd_decdir(&args[1..]),
        "remode" => cmd_remode(&args[1..]),
        "encdir" => cmd_encdir(&args[1..]),
        "clamp" => cmd_clamp(&args[1..]),
        "apply" => cmd_apply(&args[1..]),
        "current" => cmd_current(),
        "--help" | "-h" | "help" => {
            usage();
            0
        }
        other => {
            eprintln!("eclipse: 未知命令 '{}'", other);
            usage();
            2
        }
    };
    exit(code);
}

fn usage() {
    eprintln!(
        "用法:\n  \
         eclipse build <官方温控目录> <输出目录>\n  \
         eclipse dec <in.conf> <out.txt> [-k keyfile]\n  \
         eclipse enc <in.txt> <out.conf> [-n] [-k keyfile]\n  \
         eclipse clamp <file> <c>=<lim> [...]   原地限制 SS-CPU 频率\n  \
         eclipse decdir <in_dir> <out_dir>                批量解密目录\n  \
         eclipse encdir <in_dir> <out_dir>                批量加密目录\n  \
         eclipse remode <in_dir> <out_dir> <mode>        按指定模式重新加工"
    );
}

/* ------------------------------------------------------------------ */
/* build                                                               */
/* ------------------------------------------------------------------ */

fn cmd_build(args: &[String]) -> i32 {
    if args.len() != 2 {
        usage();
        return 2;
    }
    match rules::build_modes(Path::new(&args[0]), Path::new(&args[1])) {
        Ok(n) => {
            eprintln!("eclipse: 已处理 {} 个配置文件", n);
            0
        }
        Err(e) => {
            eprintln!("eclipse: {}", e);
            1
        }
    }
}

/* ------------------------------------------------------------------ */
/* dec / enc                                                           */
/* ------------------------------------------------------------------ */

fn parse_flags(args: &[String]) -> (bool, Option<String>) {
    let mut force_new = false;
    let mut keyfile = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-n" => force_new = true,
            "-k" => {
                if i + 1 < args.len() {
                    keyfile = Some(args[i + 1].clone());
                    i += 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    (force_new, keyfile)
}

fn cmd_dec(args: &[String]) -> i32 {
    if args.len() < 2 {
        usage();
        return 2;
    }
    let (in_path, out_path) = (&args[0], &args[1]);
    let (_, keyfile) = parse_flags(&args[2..]);

    let bytes = match fs::read(in_path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("eclipse: 无法读取 {}: {}", in_path, e);
            return 1;
        }
    };

    match aes::decrypt_auto(&bytes) {
        Some((plain, key)) => {
            if let Err(e) = fs::write(out_path, &plain) {
                eprintln!("eclipse: 写入失败 {}: {}", out_path, e);
                return 1;
            }
            if let Some(kf) = keyfile {
                let _ = fs::write(kf, if key == 1 { "1" } else { "0" });
            }
            0
        }
        None => {
            eprintln!("eclipse: {} 解密失败（两把密钥都不匹配）", in_path);
            1
        }
    }
}

fn cmd_enc(args: &[String]) -> i32 {
    if args.len() < 2 {
        usage();
        return 2;
    }
    let (in_path, out_path) = (&args[0], &args[1]);
    let (force_new, keyfile) = parse_flags(&args[2..]);

    let key = if force_new {
        1
    } else if let Some(kf) = &keyfile {
        match fs::read_to_string(kf) {
            Ok(s) if s.trim() == "1" => 1,
            _ => 0,
        }
    } else {
        0
    };

    let plain = match fs::read(in_path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("eclipse: 无法读取 {}: {}", in_path, e);
            return 1;
        }
    };
    let enc = aes::encrypt(&plain, key);
    match fs::write(out_path, enc) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("eclipse: 写入失败 {}: {}", out_path, e);
            1
        }
    }
}

/* ------------------------------------------------------------------ */
/* clamp：把 SS-CPU<N> 段的 target 中超过上限的值降下来                */
/* ------------------------------------------------------------------ */

fn cmd_clamp(args: &[String]) -> i32 {
    if args.is_empty() {
        usage();
        return 2;
    }
    let path = &args[0];

    let mut lim = [-1i64; 16];
    let mut pairs = 0;
    for a in &args[1..] {
        let Some((c, v)) = a.split_once('=') else { continue };
        let (Ok(c), Ok(v)) = (c.parse::<usize>(), v.parse::<i64>()) else {
            continue;
        };
        if c < 16 && v > 0 {
            lim[c] = v;
            pairs += 1;
        }
    }
    if pairs == 0 {
        eprintln!("eclipse: clamp 需要 <簇号>=<上限>");
        return 2;
    }

    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("eclipse: 无法读取 {}: {}", path, e);
            return 1;
        }
    };
    let Some((plain, key)) = aes::decrypt_auto(&bytes) else {
        eprintln!("eclipse: {} 无法解密", path);
        return 1;
    };
    let text = String::from_utf8_lossy(&plain).into_owned();

    let mut out = String::with_capacity(text.len());
    let mut cur: Option<usize> = None;
    let mut changed = 0usize;

    for line in text.split_inclusive('\n') {
        let body = line.strip_suffix('\n').unwrap_or(line);
        let newline = if line.ends_with('\n') { "\n" } else { "" };

        if body.starts_with('[') {
            cur = rules::ss_cpu_no(body)
                .filter(|&n| n < 16 && lim[n as usize] > 0)
                .map(|n| n as usize);
            out.push_str(line);
        } else if let Some(c) = cur.filter(|_| {
            body.starts_with("target") && body[6..].starts_with([' ', '\t'])
        }) {
            out.push_str("target");
            let mut rest = &body[6..];
            while !rest.is_empty() {
                let sep_len = rest.find(|c: char| c != ' ' && c != '\t').unwrap_or(rest.len());
                out.push_str(&rest[..sep_len]);
                rest = &rest[sep_len..];
                if rest.is_empty() {
                    break;
                }
                let tok_len = rest
                    .find(|c: char| c == ' ' || c == '\t')
                    .unwrap_or(rest.len());
                let tok = &rest[..tok_len];
                rest = &rest[tok_len..];

                if tok.len() <= 9 && tok.bytes().all(|b| b.is_ascii_digit()) {
                    let v: i64 = tok.parse().unwrap_or(0);
                    if v > lim[c] {
                        out.push_str(&lim[c].to_string());
                        changed += 1;
                    } else {
                        out.push_str(tok);
                    }
                } else {
                    out.push_str(tok);
                }
            }
            out.push_str(newline);
        } else {
            out.push_str(line);
        }
    }

    if changed == 0 {
        return 0;
    }
    let enc = aes::encrypt(out.as_bytes(), key);
    match fs::write(path, enc) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("eclipse: 写入失败 {}: {}", path, e);
            1
        }
    }
}



/* ------------------------------------------------------------------ */
/* apply / current                                                     */
/* ------------------------------------------------------------------ */

/// 模块目录：优先取环境变量（测试用），否则取二进制所在目录。
/// 模块把 `eclipse` 放在根目录，因此父目录即模块目录。
fn moddir() -> Option<std::path::PathBuf> {
    if let Ok(v) = std::env::var("ECLIPSE_MODDIR") {
        return Some(std::path::PathBuf::from(v));
    }
    let exe = std::env::current_exe().ok()?;
    exe.parent().map(std::path::Path::to_path_buf)
}

fn device() -> String {
    Command::new("getprop")
        .arg("ro.product.device")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

fn cmd_apply(args: &[String]) -> i32 {
    if args.is_empty() {
        usage();
        return 2;
    }
    let Some(moddir) = moddir() else {
        eprintln!("eclipse: 需要环境变量 ECLIPSE_MODDIR 指向模块目录");
        return 2;
    };
    let exe = moddir.join("eclipse");
    match apply::apply(&moddir, &device(), &args[0], &exe) {
        Ok(()) => {
            eprintln!("eclipse: 已切换到 {}", apply::display(apply::normalize(&args[0])));
            0
        }
        Err(e) => {
            eprintln!("eclipse: {}", e);
            1
        }
    }
}

fn cmd_current() -> i32 {
    match apply::current_mode() {
        Some(m) => {
            println!("{}", m);
            0
        }
        None => {
            println!("none");
            1
        }
    }
}

/* ------------------------------------------------------------------ */
/* decdir / encdir                                                     */
/* ------------------------------------------------------------------ */

fn list_conf_files(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir)
        .map(|it| {
            it.flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.ends_with(".conf"))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

fn cmd_decdir(args: &[String]) -> i32 {
    if args.len() != 2 {
        usage();
        return 2;
    }
    let (src, dst) = (Path::new(&args[0]), Path::new(&args[1]));
    if !src.is_dir() {
        eprintln!("eclipse: 源目录不存在: {}", src.display());
        return 1;
    }
    if fs::create_dir_all(dst).is_err() {
        eprintln!("eclipse: 无法创建输出目录: {}", dst.display());
        return 1;
    }

    let names = list_conf_files(src);
    if names.is_empty() {
        eprintln!("eclipse: 源目录中没有 .conf 文件");
        return 1;
    }

    let (mut ok, mut fail) = (0usize, 0usize);
    for name in &names {
        let bytes = match fs::read(src.join(name)) {
            Ok(b) => b,
            Err(e) => {
                eprintln!("eclipse: 读取 {} 失败: {}", name, e);
                fail += 1;
                continue;
            }
        };
        match aes::decrypt_auto(&bytes) {
            Some((plain, key)) => {
                let out = dst.join(name);
                if fs::write(&out, &plain).is_ok() {
                    println!("{}\tkey={}", name, key);
                    ok += 1;
                } else {
                    eprintln!("eclipse: 写入 {} 失败", name);
                    fail += 1;
                }
            }
            None => {
                eprintln!("eclipse: {} 无法解密", name);
                fail += 1;
            }
        }
    }
    eprintln!("eclipse: 解密完成 {} 个, 失败 {} 个", ok, fail);
    if fail == 0 { 0 } else { 1 }
}

fn cmd_encdir(args: &[String]) -> i32 {
    if args.len() != 2 {
        usage();
        return 2;
    }
    let (src, dst) = (Path::new(&args[0]), Path::new(&args[1]));
    if !src.is_dir() {
        eprintln!("eclipse: 源目录不存在: {}", src.display());
        return 1;
    }
    if fs::create_dir_all(dst).is_err() {
        eprintln!("eclipse: 无法创建输出目录: {}", dst.display());
        return 1;
    }

    let names = list_conf_files(src);
    if names.is_empty() {
        eprintln!("eclipse: 源目录中没有 .conf 文件");
        return 1;
    }

    // 源目录可能是已加密的配置, 也可能是明文; 前者沿用原密钥, 后者用默认密钥
    let key = detect_dir_key(src).unwrap_or(0);

    let (mut ok, mut fail) = (0usize, 0usize);
    for name in &names {
        let plain = match fs::read(src.join(name)) {
            Ok(b) => b,
            Err(e) => {
                eprintln!("eclipse: 读取 {} 失败: {}", name, e);
                fail += 1;
                continue;
            }
        };
        let enc = aes::encrypt(&plain, key);
        if fs::write(dst.join(name), enc).is_ok() {
            println!("{}\tkey={}", name, key);
            ok += 1;
        } else {
            eprintln!("eclipse: 写入 {} 失败", name);
            fail += 1;
        }
    }
    eprintln!("eclipse: 加密完成 {} 个, 失败 {} 个", ok, fail);
    if fail == 0 { 0 } else { 1 }
}

fn detect_dir_key(dir: &Path) -> Option<usize> {
    for name in list_conf_files(dir).into_iter().take(8) {
        if let Ok(bytes) = fs::read(dir.join(name)) {
            if let Some((_, k)) = aes::decrypt_auto(&bytes) {
                return Some(k);
            }
        }
    }
    None
}

/* ------------------------------------------------------------------ */
/* remode: 把一组温控文件按指定模式重新加工                              */
/* ------------------------------------------------------------------ */

fn cmd_remode(args: &[String]) -> i32 {
    if args.len() != 3 {
        usage();
        return 2;
    }
    let (src, dst, mode) = (Path::new(&args[0]), Path::new(&args[1]), args[2].as_str());

    if !rules::MODES.contains(&mode) {
        eprintln!("eclipse: 未知模式 '{}' (可选 cool/pro/extreme/danger)", mode);
        return 1;
    }
    if !src.is_dir() {
        eprintln!("eclipse: 源目录不存在: {}", src.display());
        return 1;
    }

    let mut base: Vec<(String, String)> = Vec::new();
    for name in list_conf_files(src) {
        let bytes = match fs::read(src.join(&name)) {
            Ok(b) => b,
            Err(e) => {
                eprintln!("eclipse: 读取 {} 失败: {}", name, e);
                return 1;
            }
        };
        // 解不开的跳过 (与 build 行为一致, 如 thermal-chg-only.conf)
        if let Some((plain, _)) = aes::decrypt_auto(&bytes) {
            base.push((name, String::from_utf8_lossy(&plain).into_owned()));
        }
    }
    if base.is_empty() {
        eprintln!("eclipse: 源目录中没有可处理的配置");
        return 1;
    }

    if fs::create_dir_all(dst).is_err() {
        eprintln!("eclipse: 无法创建输出目录: {}", dst.display());
        return 1;
    }

    let normal = "thermal-normal.conf";
    let Some(idx) = base.iter().position(|(n, _)| n == normal) else {
        eprintln!("eclipse: 缺少 {}", normal);
        return 1;
    };
    let normal_lines = text::Lines::from_text(&base[idx].1);
    let Some(mb) = rules::load_monitor_bat(&normal_lines) else {
        eprintln!("eclipse: MONITOR-BAT 段缺失或不完整");
        return 1;
    };
    let mut normal_pre = normal_lines.clone();
    rules::policy_process(&mut normal_pre, normal, false);
    let sd = rules::load_ss_cpu(&normal_pre);

    let (mut ok, mut fail) = (0usize, 0usize);
    for (name, text) in &base {
        let mut work = text::Lines::from_text(text);
        rules::ccc_process(&mut work);
        rules::process_base(&mut work);

        match mode {
            "cool" => {
                rules::policy_process(&mut work, name, false);
                rules::chg_process(&mut work, name, false, &mb);
                if !rules::is_game_file(name) {
                    rules::boost_process(&mut work);
                }
                if name != normal && !rules::is_game_file(name) {
                    rules::ss_cpu_overwrite(&mut work, &sd);
                }
            }
            "pro" => {
                rules::policy_process(&mut work, name, false);
                rules::chg_process(&mut work, name, true, &mb);
                if name != normal && !rules::is_game_file(name) {
                    rules::ss_cpu_overwrite(&mut work, &sd);
                }
            }
            "extreme" => {
                rules::policy_process(&mut work, name, true);
                rules::chg_process(&mut work, name, true, &mb);
            }
            _ => rules::danger_process(&mut work),
        }

        // 与 decdir 一致: 输出明文, 便于查看和再编辑
        if fs::write(dst.join(name), work.to_text().as_bytes()).is_ok() {
            ok += 1;
        } else {
            eprintln!("eclipse: 写入 {} 失败", name);
            fail += 1;
        }
    }

    eprintln!("eclipse: 已按 {} 模式加工 {} 个文件, 失败 {} 个", mode, ok, fail);
    if fail == 0 { 0 } else { 1 }
}
