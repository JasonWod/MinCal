// Only the configured GitHub release channel may supply an installer.
// Keep verified bytes in memory between download and explicit confirmation.
#[cfg(windows)]
use tauri_plugin_updater::{Update, UpdaterExt};

#[cfg(windows)]
#[derive(Default)]
pub struct Ready(std::sync::Mutex<Option<(Update, Vec<u8>)>>);

#[cfg(windows)]
fn approved_asset(url: &str, version: &str) -> bool {
    let prefix = format!("https://github.com/JasonWod/MinCal/releases/download/v{version}/");
    url.strip_prefix(&prefix).is_some_and(|file| {
        file.ends_with(".exe")
            && file
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    })
}

#[cfg(windows)]
async fn available(app: &tauri::AppHandle, timeout: u64) -> Result<Option<Update>, String> {
    let updater = app
        .updater_builder()
        .timeout(std::time::Duration::from_secs(timeout))
        .build()
        .map_err(|_| "更新配置不可用")?;
    let update = updater
        .check()
        .await
        .map_err(|_| "无法获取更新，请检查网络或稍后重试")?;
    if let Some(item) = &update {
        if !approved_asset(item.download_url.as_str(), &item.version) {
            return Err("更新包来源或版本不匹配".into());
        }
    }
    Ok(update)
}

#[tauri::command]
pub async fn check_update(app: tauri::AppHandle) -> Result<Option<String>, String> {
    #[cfg(windows)]
    return Ok(available(&app, 15).await?.map(|item| item.version));
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("当前平台不支持自动更新".into())
    }
}

#[tauri::command]
pub async fn download_update(app: tauri::AppHandle, version: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri::Manager;
        let item = available(&app, 180)
            .await?
            .filter(|item| item.version == version)
            .ok_or("更新已变化，请重新检查")?;
        // The plugin verifies the signature and signed version before returning.
        let bytes = item
            .download(|_, _| {}, || {})
            .await
            .map_err(|_| "下载或签名校验失败，未安装更新")?;
        *app.state::<Ready>().0.lock().map_err(|_| "更新状态异常")? = Some((item, bytes));
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, version);
        Err("当前平台不支持自动更新".into())
    }
}

#[tauri::command]
pub fn install_update(app: tauri::AppHandle, version: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri::Manager;
        let state = app.state::<Ready>();
        let mut ready = state.0.lock().map_err(|_| "更新状态异常")?;
        let (item, bytes) = ready
            .as_ref()
            .filter(|(item, _)| item.version == version)
            .ok_or("请重新下载更新包")?;
        item.install(bytes).map_err(|_| "无法启动安装程序")?;
        *ready = None;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, version);
        Err("当前平台不支持自动更新".into())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::approved_asset;

    #[test]
    fn only_the_selected_release_can_provide_the_installer() {
        let url = "https://github.com/JasonWod/MinCal/releases/download/v0.4.1/MinCal_0.4.1_x64-setup.exe";
        assert!(approved_asset(url, "0.4.1"));
        assert!(!approved_asset(url, "0.4.2"));
        assert!(!approved_asset(&url.replace("MinCal/", "Other/"), "0.4.1"));
        assert!(!approved_asset(&url.replace("https:", "http:"), "0.4.1"));
        assert!(!approved_asset(
            &url.replace("setup.exe", "setup.zip"),
            "0.4.1"
        ));
    }
}
