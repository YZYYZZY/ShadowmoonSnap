//! 本地拼接/分割模块的文件读写辅助：
//! - 批量读取本地图片字节（base64 返回前端交给 <img> 解码，避开插件 fs scope 限制）
//! - 将分割/导出后的多张 PNG 写入用户选定文件夹（防路径穿越、自动避让同名文件不覆盖）

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
pub struct SavePngItem {
    pub name: String,
    pub png_b64: String,
}

/// 清洗文件名：只保留文件名部分、去掉 `..` 与控制字符，强制 `.png` 结尾。
pub fn sanitize_png_name(raw: &str) -> String {
    let base = raw.replace('\\', "/");
    let last = base.rsplit('/').next().unwrap_or("").trim();
    let clean: String = last
        .chars()
        .filter(|c| *c != '\0' && !c.is_control() && *c != ':' && *c != '*' && *c != '?' && *c != '"' && *c != '<' && *c != '>' && *c != '|')
        .collect();
    let mut stem = clean.clone();
    if stem.to_lowercase().ends_with(".png") {
        stem.truncate(stem.len() - 4);
    }
    let stem_clean: String = stem.trim_end_matches(['.', ' ']).trim_start_matches('.').chars().take(80).collect();
    let final_stem = if stem_clean.trim().is_empty() { "part".to_string() } else { stem_clean };
    format!("{final_stem}.png")
}

/// 计算一个不会覆盖已有文件的目标路径（重名时追加 -2、-3…）。
pub fn unique_path(dir: &Path, clean_name: &str) -> PathBuf {
    let first = dir.join(clean_name);
    if !first.exists() {
        return first;
    }
    let stem = clean_name.strip_suffix(".png").unwrap_or(clean_name);
    for i in 2..=10_000u32 {
        let cand = dir.join(format!("{stem}-{i}.png"));
        if !cand.exists() {
            return cand;
        }
    }
    // 理论上到不了这里，兜底带随机数
    dir.join(format!("{stem}-{}.png", std::process::id()))
}

#[tauri::command]
pub fn read_image_files(paths: Vec<String>) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    if paths.len() > 30 {
        return Err("一次最多添加 30 张图片".into());
    }
    let mut out = Vec::with_capacity(paths.len());
    for p in &paths {
        let meta = std::fs::metadata(p).map_err(|e| format!("读取文件失败（{p}）：{e}"))?;
        if !meta.is_file() {
            return Err(format!("不是文件：{p}"));
        }
        if meta.len() > 80 * 1024 * 1024 {
            return Err(format!("图片过大（超过 80MB）：{p}"));
        }
        let bytes = std::fs::read(p).map_err(|e| format!("读取文件失败（{p}）：{e}"))?;
        out.push(STANDARD.encode(bytes));
    }
    Ok(out)
}

#[tauri::command]
pub fn save_images_to_dir(dir: String, items: Vec<SavePngItem>) -> Result<Vec<String>, String> {
    if dir.trim().is_empty() {
        return Err("目标文件夹路径为空".into());
    }
    if items.is_empty() || items.len() > 100 {
        return Err("导出张数需为 1~100 张".into());
    }
    let dir_p = PathBuf::from(dir.trim());
    std::fs::create_dir_all(&dir_p).map_err(|e| format!("创建目标文件夹失败：{e}"))?;
    let mut written = Vec::with_capacity(items.len());
    for item in items {
        let clean = sanitize_png_name(&item.name);
        let target = unique_path(&dir_p, &clean);
        let bytes = STANDARD.decode(item.png_b64.as_bytes()).map_err(|e| format!("PNG 数据解码失败：{e}"))?;
        std::fs::write(&target, &bytes).map_err(|e| format!("写入文件失败（{}）：{e}", target.display()))?;
        written.push(target.to_string_lossy().to_string());
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_blocks_traversal_and_forces_png() {
        assert_eq!(sanitize_png_name("../evil.png"), "evil.png");
        assert_eq!(sanitize_png_name("a/b/c.png"), "c.png");
        assert_eq!(sanitize_png_name("C:\\Users\\test\\part"), "part.png");
        assert_eq!(sanitize_png_name("..."), "part.png");
        assert_eq!(sanitize_png_name(""), "part.png");
        assert_eq!(sanitize_png_name(" 图 01 .PNG "), "图 01.png");
        let cleaned = sanitize_png_name("con<in>:*.png");
        assert!(!cleaned.contains('<') && !cleaned.contains(':') && !cleaned.contains('*'));
        assert!(cleaned.ends_with(".png"));
    }

    #[test]
    fn unique_path_never_overwrites_existing() {
        let dir = std::env::temp_dir().join(format!("sm-fileio-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p1 = unique_path(&dir, "part-01.png");
        std::fs::write(&p1, b"first").unwrap();
        let p2 = unique_path(&dir, "part-01.png");
        assert_ne!(p1, p2);
        assert!(p2.to_string_lossy().contains("part-01-2.png"));
        // 原文件内容未被覆盖
        assert_eq!(std::fs::read(&p1).unwrap(), b"first");
    }
}
