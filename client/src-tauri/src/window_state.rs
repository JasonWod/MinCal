// 窗口位置/尺寸持久化（US-002 D01）。
//
// 把主窗口的坐标与尺寸保存到 %APPDATA%\MinCal\window-state.json，
// 启动时恢复；恢复前用 clamp_position() 钳回显示器可见区域，
// 防止副屏断开/分辨率变化后窗口“消失”在屏幕外。
// 读写失败只记日志、不崩溃（配置丢失顶多回到默认位置）。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            x: 100,
            y: 100,
            width: 1100,
            height: 750,
        }
    }
}

/// 纯函数：把窗口坐标钳制到屏幕矩形内，保证窗口整体可见。
/// 屏幕参数为物理像素（左上角坐标 + 宽高），窗口同理。
/// 窗口比屏幕大时贴到屏幕原点（宁可露出标题栏，也不让窗口跑出屏幕）。
// 参数多但语义直白：窗口 rect + 屏幕 rect 共 8 个标量。
// 保持平铺签名（而非引入 Rect 结构体）可让调用方直接透传
// window.outer_position()/size() 与 monitor.position()/size()，无需拆包。
#[allow(clippy::too_many_arguments)]
pub fn clamp_position(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    screen_x: i32,
    screen_y: i32,
    screen_w: u32,
    screen_h: u32,
) -> (i32, i32) {
    let max_x = screen_x.saturating_add_unsigned(screen_w.saturating_sub(width));
    let max_y = screen_y.saturating_add_unsigned(screen_h.saturating_sub(height));
    (x.clamp(screen_x, max_x), y.clamp(screen_y, max_y))
}

impl WindowState {
    /// 状态文件保留原有的外框物理像素格式（含标题栏）。同时用于工作区矩形。
    pub fn fit(self, area: Self) -> Self {
        let width = self.width.min(area.width);
        let height = self.height.min(area.height);
        let (x, y) = clamp_position(
            self.x,
            self.y,
            width,
            height,
            area.x,
            area.y,
            area.width,
            area.height,
        );
        Self {
            x,
            y,
            width,
            height,
        }
    }

    /// 选择旧窗口与工作区交叠最多的显示器；无交叠时由调用方回退主屏。
    pub fn overlap(self, area: Self) -> u64 {
        let length = |a: i32, w: u32, b: i32, h: u32| {
            let end = (a as i64 + w as i64).min(b as i64 + h as i64);
            (end - a.max(b) as i64).max(0) as u64
        };
        length(self.x, self.width, area.x, area.width)
            * length(self.y, self.height, area.y, area.height)
    }

    /// set_size 接收客户区尺寸。用当前屏幕实测装饰尺寸扣除标题栏和边框。
    pub fn inner_size(self, frame: (u32, u32)) -> (u32, u32) {
        (
            self.width.saturating_sub(frame.0).max(1),
            self.height.saturating_sub(frame.1).max(1),
        )
    }
}

/// 只把设计尺寸和间距从逻辑像素换算一次。光标、工作区与结果均为物理像素。
pub fn tray_bounds(
    area: WindowState,
    scale: f64,
    logical_size: (f64, f64),
    click: Option<(i32, i32)>,
    dragged: Option<(i32, i32)>,
) -> WindowState {
    let px = |value: f64| (value * scale).round() as u32;
    let width = px(logical_size.0).min(area.width);
    let height = px(logical_size.1).min(area.height);
    if let Some((x, y)) = dragged {
        let saved = WindowState {
            x,
            y,
            width,
            height,
        };
        if saved.fit(area) == saved {
            return saved;
        }
    }
    let gap = px(12.0);
    let edge = |origin: i32, span: u32, size: u32, pointer: Option<i32>| {
        let limit = origin.saturating_add_unsigned(span);
        let p = pointer.unwrap_or(limit);
        if p <= origin {
            origin.saturating_add_unsigned(gap)
        } else {
            p.min(limit)
                .saturating_sub_unsigned(size.saturating_add(gap))
        }
    };
    WindowState {
        x: edge(area.x, area.width, width, click.map(|p| p.0)),
        y: edge(area.y, area.height, height, click.map(|p| p.1)),
        width,
        height,
    }
    .fit(area)
}

/// 配置文件路径：%APPDATA%\MinCal\window-state.json。
/// 拿不到 APPDATA（非 Windows / 环境变量缺失）返回 None，调用方跳过持久化。
pub fn state_path() -> Option<PathBuf> {
    let base = std::env::var("APPDATA").ok()?;
    Some(Path::new(&base).join("MinCal").join("window-state.json"))
}

/// 读取状态；文件不存在或内容损坏时返回 None（按默认位置处理）。
pub fn load_state(path: &Path) -> Option<WindowState> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 保存状态（原子写：先写 .tmp 再 rename，避免半截文件）。
pub fn save_state(path: &Path, state: &WindowState) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(state)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_window_prefers_largest_overlap_even_on_left_monitor() {
        let left = WindowState {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let primary = WindowState { x: 0, ..left };
        let saved = WindowState {
            x: -850,
            y: 150,
            width: 1100,
            height: 750,
        };
        assert_eq!(saved.overlap(left), 850 * 750);
        assert_eq!(saved.overlap(primary), 250 * 750);
        assert_eq!(saved.fit(left).x, -1100);
        assert_eq!(saved.fit(primary).x, 0);
        assert_eq!(saved.inner_size((16, 38)), (1084, 712));
    }

    #[test]
    fn tray_scales_once_and_stays_clear_of_the_taskbar() {
        let area = WindowState {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let tray = tray_bounds(area, 1.5, (360., 480.), Some((-10, 1068)), None);
        assert_eq!((tray.width, tray.height), (540, 720));
        assert_eq!((tray.x, tray.y), (-568, 302));
        let moved = tray_bounds(area, 1.5, (360., 480.), None, Some((-1400, 140)));
        assert_eq!((moved.x, moved.y), (-1400, 140));
    }

    #[test]
    fn stale_drag_position_is_discarded_on_a_smaller_screen() {
        let area = WindowState {
            x: 45,
            y: 30,
            width: 610,
            height: 720,
        };
        let tray = tray_bounds(area, 2., (360., 480.), Some((0, 0)), Some((-1400, 140)));
        assert_eq!(tray, area);
    }

    #[test]
    fn clamp_within_bounds_keeps_position() {
        // 屏幕 0,0 1920x1080，窗口 800x600 放在 (100,100) 应原样保留
        assert_eq!(
            clamp_position(100, 100, 800, 600, 0, 0, 1920, 1080),
            (100, 100)
        );
    }

    #[test]
    fn clamp_negative_position_goes_to_origin() {
        assert_eq!(clamp_position(-50, -20, 800, 600, 0, 0, 1920, 1080), (0, 0));
    }

    #[test]
    fn clamp_overflow_goes_to_far_edge() {
        // 副屏已断开，恢复坐标 3000 超出主屏 → 贴右/下边缘
        assert_eq!(
            clamp_position(3000, 2000, 800, 600, 0, 0, 1920, 1080),
            (1120, 480)
        );
    }

    #[test]
    fn clamp_offset_monitor_origin() {
        // 副屏在主屏右侧：x=1920..3840。恢复坐标超出新范围时钳回该屏内
        assert_eq!(
            clamp_position(2000, 50, 800, 600, 1920, 0, 1920, 1080),
            (2000, 50)
        );
        assert_eq!(
            clamp_position(5000, -10, 800, 600, 1920, 0, 1920, 1080),
            (3040, 0)
        );
    }

    #[test]
    fn clamp_window_larger_than_screen_pins_to_origin() {
        assert_eq!(
            clamp_position(500, 500, 2500, 1500, 0, 0, 1920, 1080),
            (0, 0)
        );
    }

    #[test]
    fn state_roundtrip_json() {
        let s = WindowState {
            x: 12,
            y: -34,
            width: 1024,
            height: 768,
        };
        let json = serde_json::to_string(&s).unwrap();
        let back: WindowState = serde_json::from_str(&json).unwrap();
        assert_eq!(back, s);
    }

    #[test]
    fn default_state_is_usable() {
        // 默认配置：主屏内可见的常规尺寸，任何屏幕都能容纳
        let d = WindowState::default();
        assert_eq!((d.x, d.y), (100, 100));
        assert_eq!((d.width, d.height), (1100, 750));
        // 默认值本身必须通过 clamp（保证首次启动/无配置文件时窗口可见）
        let (cx, cy) = clamp_position(d.x, d.y, d.width, d.height, 0, 0, 1920, 1080);
        assert_eq!((cx, cy), (100, 100));
    }

    #[test]
    fn load_corrupt_falls_back_to_default() {
        // 调用方的回退语义：load_state 得 None（文件缺失/损坏）时用 Default 兜底
        let dir = std::env::temp_dir().join("mincal-test-state-fallback");
        let _ = std::fs::create_dir_all(&dir);
        let bad = dir.join("bad.json");
        std::fs::write(&bad, "{{{broken").unwrap();
        let missing = dir.join("nope.json");
        assert_eq!(load_state(&bad).unwrap_or_default(), WindowState::default());
        assert_eq!(
            load_state(&missing).unwrap_or_default(),
            WindowState::default()
        );
        let _ = std::fs::remove_file(&bad);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn save_overwrites_previous_state() {
        // 二次保存覆盖旧状态；且临时文件不残留（rename 成功后 .tmp 不应存在）
        let dir = std::env::temp_dir().join("mincal-test-state-overwrite");
        let _ = std::fs::create_dir_all(&dir);
        let p = dir.join("state.json");
        save_state(
            &p,
            &WindowState {
                x: 1,
                y: 2,
                width: 3,
                height: 4,
            },
        )
        .unwrap();
        let later = WindowState {
            x: 9,
            y: 8,
            width: 7,
            height: 6,
        };
        save_state(&p, &later).unwrap();
        assert_eq!(load_state(&p), Some(later));
        assert!(!p.with_extension("json.tmp").exists());
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn load_missing_file_returns_none() {
        assert!(load_state(Path::new("Z:/no/such/dir/state.json")).is_none());
    }

    #[test]
    fn load_corrupt_file_returns_none() {
        let dir = std::env::temp_dir().join("mincal-test-state-none");
        let _ = std::fs::create_dir_all(&dir);
        let p = dir.join("bad.json");
        std::fs::write(&p, "{not json").unwrap();
        assert!(load_state(&p).is_none());
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn save_then_load_roundtrip() {
        let dir = std::env::temp_dir().join("mincal-test-state-roundtrip");
        let _ = std::fs::create_dir_all(&dir);
        let p = dir.join("state.json");
        let s = WindowState {
            x: 7,
            y: 8,
            width: 9,
            height: 10,
        };
        save_state(&p, &s).unwrap();
        assert_eq!(load_state(&p), Some(s));
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_dir(&dir);
    }
}
