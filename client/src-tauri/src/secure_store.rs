// 敏感凭据的安全存储（v0.2.0 任务 1）。
//
// 把 JWT token 等凭据从 localStorage（WebView2 明文可读）迁移到
// %APPDATA%\MinCal\credentials.json。Windows 下该目录默认继承当前用户 ACL，
// 其他用户/服务账户不可读；文件权限由 NTFS 继承保证，无需额外加密库。
//
// 前端通过 invoke("secure_store", { op, payload }) 访问，op 取值：
//   "load"  -> 返回全部键值（缺文件时返回空对象）
//   "save"  -> 合并写入 payload 中的键（原子写：先写临时文件再 rename）
//   "clear" -> 删除凭据文件

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;

use tauri::Manager;

fn credentials_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("credentials.json"))
}

fn read_file(path: &PathBuf) -> HashMap<String, String> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => HashMap::new(),
    }
}

/// 原子写：先写 .tmp 再 rename，避免写一半崩溃导致凭据文件损坏。
fn write_atomic(path: &PathBuf, data: &HashMap<String, String>) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(data)?;
    let tmp = path.with_extension("json.tmp");
    let mut f = fs::File::create(&tmp)?;
    f.write_all(json.as_bytes())?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path)?;
    Ok(())
}

#[tauri::command]
fn secure_store(
    app: tauri::AppHandle,
    op: String,
    payload: Option<HashMap<String, String>>,
) -> Result<HashMap<String, String>, String> {
    let path = credentials_path(&app).ok_or("无法定位应用配置目录")?;
    match op.as_str() {
        "load" => Ok(read_file(&path)),
        "save" => {
            let mut data = read_file(&path);
            if let Some(entries) = payload {
                for (k, v) in entries {
                    data.insert(k, v);
                }
            }
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            write_atomic(&path, &data).map_err(|e| format!("写入凭据文件失败: {}", e))?;
            Ok(data)
        }
        "clear" => match fs::remove_file(&path) {
            Ok(()) => Ok(HashMap::new()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(e) => Err(format!("删除凭据文件失败: {}", e)),
        },
        other => Err(format!("未知的 secure_store 操作: {}", other)),
    }
}

pub fn register(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.invoke_handler(tauri::generate_handler![secure_store])
}
