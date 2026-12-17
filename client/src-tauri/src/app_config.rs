// 应用配置持久化（US-011）。
//
// %APPDATA%\MinCal\config.json 保存桌面端自身配置（workspace_id、device_label、
// theme 以及 window_state 快照）。写入采用临时文件 + rename 原子替换，
// rename 失败最多重试 3 次（递增延迟）；JSON 损坏时回退默认值，
// 并把损坏文件改名备份为 config.json.bak.<ts>。
//
// 分工：窗口位置仍由 window_state.rs 独立管理（window-state.json），
// 本模块只在 config.json 里保留一份 WindowState 快照，避免破坏 US-002 逻辑。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::window_state::WindowState;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppConfig {
    pub workspace_id: String,
    pub device_label: String,
    pub window_state: WindowState,
    pub theme: String,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            workspace_id: String::new(),
            device_label: "Device".to_string(),
            window_state: WindowState::default(),
            theme: "system".to_string(),
        }
    }
}

fn log(msg: &str) {
    crate::log(&format!("app_config: {}", msg));
}

/// 配置文件路径：%APPDATA%\MinCal\config.json（与 window-state.json 同目录不同名）。
/// 拿不到 APPDATA（非 Windows / 环境变量缺失）返回 None。
pub fn config_path() -> Option<PathBuf> {
    let base = std::env::var("APPDATA").ok()?;
    Some(Path::new(&base).join("MinCal").join("config.json"))
}

/// 读取配置；文件不存在或解析失败时返回默认值。
/// 解析失败（文件确实存在但 JSON 损坏）时，把损坏文件改名备份为
/// config.json.bak.<unix_ts>，再返回默认配置。
pub fn load_config(path: &Path) -> AppConfig {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(_) => return AppConfig::default(), // 文件不存在：正常首次启动
    };
    match serde_json::from_str::<AppConfig>(&text) {
        Ok(cfg) => cfg,
        Err(e) => {
            log(&format!("配置解析失败({})，回退默认值并备份损坏文件", e));
            backup_corrupt(path);
            AppConfig::default()
        }
    }
}

/// 把损坏的配置文件改名为 config.json.bak.<ts>，保留现场供排查。
fn backup_corrupt(path: &Path) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let bak = path.with_extension(format!("json.bak.{}", ts));
    if let Err(e) = std::fs::rename(path, &bak) {
        log(&format!("备份损坏文件失败: {}", e));
    } else {
        log(&format!(
            "损坏文件已备份为 {}",
            bak.file_name().unwrap_or_default().to_string_lossy()
        ));
    }
}

/// 保存配置（原子写）：先写 config.json.tmp，再 rename 覆盖。
/// rename 失败（如杀软/索引服务短暂占用文件）时最多重试 3 次，
/// 每次延迟递增（50ms/100ms/150ms），并记录日志。
pub fn save_config(path: &Path, config: &AppConfig) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(config)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;

    let mut last_err = None;
    for attempt in 1..=3 {
        match std::fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                log(&format!("rename 失败（第 {}/3 次尝试）: {}", attempt, e));
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(50 * attempt as u64));
            }
        }
    }
    Err(last_err
        .unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "rename 重试耗尽")))
}

/// 读-改-写：加载配置（损坏则回退+备份），应用变更函数，原子保存后返回新配置。
fn update_config(path: &Path, f: impl FnOnce(&mut AppConfig)) -> Result<AppConfig, String> {
    let mut cfg = load_config(path);
    f(&mut cfg);
    save_config(path, &cfg).map_err(|e| format!("保存配置失败: {}", e))?;
    Ok(cfg)
}

#[tauri::command]
fn get_config() -> Result<AppConfig, String> {
    let path = config_path().ok_or("无法定位配置目录（APPDATA 缺失）")?;
    Ok(load_config(&path))
}

#[tauri::command]
fn update_device_label(label: String) -> Result<AppConfig, String> {
    let path = config_path().ok_or("无法定位配置目录（APPDATA 缺失）")?;
    update_config(&path, |cfg| cfg.device_label = label)
}

#[tauri::command]
fn update_theme(theme: String) -> Result<AppConfig, String> {
    if !matches!(theme.as_str(), "light" | "dark" | "system") {
        return Err(format!(
            "非法 theme 值: {}（可选 light/dark/system）",
            theme
        ));
    }
    let path = config_path().ok_or("无法定位配置目录（APPDATA 缺失）")?;
    update_config(&path, |cfg| cfg.theme = theme)
}

pub fn register(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.invoke_handler(tauri::generate_handler![
        get_config,
        update_device_label,
        update_theme
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每个测试用独立 temp 子目录，避免相互干扰。
    fn tmp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mincal-test-cfg-{}", name));
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn default_config_values() {
        let d = AppConfig::default();
        assert_eq!(d.workspace_id, "");
        assert_eq!(d.device_label, "Device");
        assert_eq!(d.theme, "system");
        assert_eq!(d.window_state, WindowState::default());
    }

    #[test]
    fn missing_file_returns_default() {
        let dir = tmp_dir("missing");
        let cfg = load_config(&dir.join("nope.json"));
        assert_eq!(cfg, AppConfig::default());
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn save_then_load_roundtrip() {
        let dir = tmp_dir("roundtrip");
        let p = dir.join("config.json");
        let cfg = AppConfig {
            workspace_id: "ws-42".to_string(),
            device_label: "办公室".to_string(),
            window_state: WindowState {
                x: 30,
                y: 40,
                width: 800,
                height: 600,
            },
            theme: "dark".to_string(),
        };
        save_config(&p, &cfg).unwrap();
        assert_eq!(load_config(&p), cfg);
        // 临时文件不残留
        assert!(!p.with_extension("json.tmp").exists());
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn save_overwrites_previous() {
        let dir = tmp_dir("overwrite");
        let p = dir.join("config.json");
        save_config(
            &p,
            &AppConfig {
                workspace_id: "a".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        save_config(
            &p,
            &AppConfig {
                workspace_id: "b".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(load_config(&p).workspace_id, "b");
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn corrupt_file_falls_back_and_backs_up() {
        let dir = tmp_dir("corrupt");
        let p = dir.join("config.json");
        std::fs::write(&p, "{broken json!!!").unwrap();
        let cfg = load_config(&p);
        assert_eq!(cfg, AppConfig::default());
        // 原文件被改名备份，config.json 本身消失
        assert!(!p.exists());
        let mut backups = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
            .collect::<Vec<_>>();
        assert_eq!(backups.len(), 1);
        let name = backups.pop().unwrap();
        assert!(name.starts_with("config.json.bak."));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn field_update_persists() {
        let dir = tmp_dir("update");
        let p = dir.join("config.json");
        let mut cfg = AppConfig::default();
        cfg.workspace_id = "ws-7".to_string();
        save_config(&p, &cfg).unwrap();
        // 模拟 update_device_label / update_theme 的读-改-写路径
        let updated = update_config(&p, |c| {
            c.device_label = "客厅".to_string();
            c.theme = "light".to_string();
        })
        .unwrap();
        assert_eq!(updated.device_label, "客厅");
        assert_eq!(updated.theme, "light");
        assert_eq!(updated.workspace_id, "ws-7");
        // 重新加载确认已落盘
        assert_eq!(load_config(&p), updated);
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_dir(&dir);
    }
}
