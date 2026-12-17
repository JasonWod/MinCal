import { ColorSwatch } from "./ColorSwatch";
import { useRef, useState } from "react";
import { useEventStore } from "../stores/eventStore";
import { ConflictDialog } from "./ConflictDialog";
import { useDialog } from "../hooks/useDialog";
import * as api from "../lib/api";
import { getDeviceLabel, setDeviceLabel, getTheme, setTheme, getWorkspaceId, type ThemeChoice } from "../lib/workspace";
import { probeServer, describeAuthError, type ProbeReport } from "../lib/diagnostics";
import { Globe, Clock, Palette, X, Unplug, Cable, MonitorSmartphone, Zap } from "lucide-react";

const COLORS = ["#4F46E5", "#10B981", "#F59E0B", "#8B5CF6", "#EF4444", "#EC4899"];

// A self-contained settings panel. Rendered as a centered overlay by its host
// (full window / tray popup). Two groups:
//   1. Local identity — always available, saved to localStorage (no server).
//   2. Server sync — OPTIONAL. Blank server = pure standalone mode.
export function Settings({ onClose }: { onClose: () => void }) {
  const { localUser, currentUser, syncEnabled, syncStatus, syncError, pendingCount, conflicts, setLocalPrefs, setUser } = useEventStore();
  const [showConflicts, setShowConflicts] = useState(false);

  // Local identity fields
  const [displayName, setDisplayName] = useState(localUser.display_name);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [color, setColor] = useState(localUser.color);

  // Optional server / sync fields
  const [server, setServer] = useState(api.getServer());
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [section, setSection] = useState<"profile" | "sync" | "workspace">("profile");
  // US-007：工作区身份（本机偏好，不进同步队列）
  const [deviceName, setDeviceName] = useState(getDeviceLabel());
  const [theme, setThemeChoice] = useState<ThemeChoice>(getTheme());
  const [isRegister, setIsRegister] = useState(true);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // 连接测试：结果与日志。改地址即作废，避免拿旧结论误导当前输入。
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeReport | null>(null);
  const [showProbeLogs, setShowProbeLogs] = useState(false);

  const [message, setMessage] = useState("");
  const [discardRequested, setDiscardRequested] = useState(false);
  const [disconnectRequested, setDisconnectRequested] = useState(false);
  const savedPrefs = useRef(JSON.stringify([displayName, color]));
  const savedConnection = useRef(JSON.stringify([server, username, password]));
  const requestClose = () => {
    if (loading) return;
    if (discardRequested) { setDiscardRequested(false); return; }
    if (JSON.stringify([displayName, color]) !== savedPrefs.current || JSON.stringify([server, username, password]) !== savedConnection.current) { setDiscardRequested(true); return; }
    onClose();
  };
  const dialogRef = useDialog(requestClose);
  const savePrefs = () => {
    try {
      setLocalPrefs({ display_name: displayName.trim() || "本地用户", timezone, color });
      savedPrefs.current = JSON.stringify([displayName.trim() || "本地用户", color]);
      setDisplayName(displayName.trim() || "本地用户");
      setMessage("个人信息已保存");
    } catch { setError("保存失败，请检查设备存储空间"); }
  };

  const handleConnect = async () => {
    if (!server.trim()) {
      setError("请填写服务器地址，或留空使用单机模式");
      return;
    }
    setLoading(true);
    setError("");
    try { const url = new URL(server.trim()); if (!["http:", "https:"].includes(url.protocol)) throw new Error(); }
    catch { setError("请输入以 http:// 或 https:// 开头的服务器地址"); setLoading(false); return; }
    if (!username.trim() || !password) { setError("请填写用户名和密码"); setLoading(false); return; }
    const previousServer = api.getServer();
    api.setServer(server.trim());
    try {
      if (isRegister) {
        await api.auth.register({
          username,
          password,
          display_name: displayName || username,
        });
        setIsRegister(false);
      }
      const tokens = await api.auth.login({ username, password });
      api.setToken(tokens.access_token);
      const user = await api.auth.me();
      setUser(user); // flips syncEnabled -> true
      await useEventStore.getState().syncNow();
      savedConnection.current = JSON.stringify([server, username, password]);
    } catch (err: any) {
      api.clearToken();
      api.setServer(previousServer);
      setError(describeAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  /** 只探测连通性，不动令牌、不改同步状态，可随时安全重复点击。 */
  const handleTestConnection = async () => {
    setProbing(true);
    setError("");
    setProbe(null);
    const report = await probeServer(server, 8000);
    setProbe(report);
    // 失败时默认摊开日志，成功时收起不打扰
    setShowProbeLogs(!report.ok);
    setProbing(false);
  };

  const handleDisconnect = () => {
    if (pendingCount && !disconnectRequested) { setDisconnectRequested(true); return; }
    setDisconnectRequested(false);
    useEventStore.getState().disconnect();
    setUsername("");
    setPassword("");
    setError("");
    savedConnection.current = JSON.stringify([server, "", ""]);
  };

  const connected = !!currentUser;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "var(--scrim)" }}
      onClick={requestClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        tabIndex={-1}
        className="w-[360px] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] rounded-2xl overflow-hidden flex flex-col"
        style={{
          background: "var(--bg-secondary)",
          boxShadow: "var(--shadow-popup)",
          border: "1px solid var(--border)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between px-4 pt-3 pb-2">
          <span className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            设置
          </span>
          <button aria-label="关闭设置" className="pressable" style={{ color: "var(--text-tertiary)" }} onClick={requestClose}>
            <X size={14} />
          </button>
        </div>

        {discardRequested && <div role="alert" className="text-xs p-3">
          放弃未保存的设置？
          <button className="ml-2 underline" onClick={() => setDiscardRequested(false)}>继续编辑</button>
          <button className="ml-2 text-[color:var(--danger)]" onClick={onClose}>放弃修改</button>
        </div>}
        <div className="shrink-0 px-4 pb-3 flex gap-2" role="group" aria-label="设置分类">
          <button className="flex-1 rounded-lg py-2 text-xs" aria-pressed={section === "profile"} style={{ background: section === "profile" ? "var(--accent-soft)" : "var(--bg-tertiary)" }} onClick={() => setSection("profile")}>个人信息</button>
          <button className="flex-1 rounded-lg py-2 text-xs" aria-pressed={section === "sync"} style={{ background: section === "sync" ? "var(--accent-soft)" : "var(--bg-tertiary)" }} onClick={() => setSection("sync")}>同步设置</button>
          <button className="flex-1 rounded-lg py-2 text-xs" aria-pressed={section === "workspace"} style={{ background: section === "workspace" ? "var(--accent-soft)" : "var(--bg-tertiary)" }} onClick={() => setSection("workspace")}>工作区</button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-4">
          {/* 1. Local identity */}
          <div hidden={section !== "profile"}>
            <div className="text-xs font-medium mb-2" style={{ color: "var(--text-secondary)" }}>
              我的信息
            </div>
            <label className="text-xs text-text-2 mb-1 block">显示名称</label>
            <input
              type="text"
              aria-label="显示名称"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="w-full px-3 py-2 rounded-lg text-xs border outline-none mb-2"
              style={{ background: "var(--bg-tertiary)", borderColor: "var(--border)", color: "var(--text-primary)" }}
            />
            <label className="text-xs text-text-2 mb-1 flex items-center gap-1">
              <Clock size={12} /> 时区
            </label>
            <p className="text-xs mb-2" style={{ color: "var(--text-secondary)" }}>
              跟随设备：{timezone}。修改系统时区后重新打开应用。
            </p>
            <label className="text-xs text-text-2 mb-1 flex items-center gap-1">
              <Palette size={12} /> 我的颜色
            </label>
            <div className="flex gap-2 mb-2">
              {COLORS.map((c) => (
                <ColorSwatch
                  key={c}
                  color={c}
                  label={`个人颜色 ${c}`}
                  selected={color === c}
                  onClick={() => setColor(c)}
                />
              ))}
            </div>
            <button
              className="w-full py-2 rounded-lg text-xs font-medium text-white pressable"
              style={{ background: "var(--accent)" }}
              onClick={savePrefs}
            >
              保存信息
            </button>
            {message && <p role="status" className="text-xs mt-2">{message}</p>}
          </div>


          {/* 2. Optional server sync */}
          <div hidden={section !== "sync"}>
            <div className="flex items-center gap-1.5 mb-1">
              <Globe size={12} style={{ color: "var(--text-secondary)" }} />
              <span className="text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                同步（可选）
              </span>
            </div>

            <div
              className="text-xs px-2.5 py-1.5 rounded-lg mb-2"
              style={{
                background: "var(--bg-tertiary)",
                color: connected && syncStatus === "synced" ? "var(--success)" : "var(--text-tertiary)",
              }}
            >
              {connected
                ? `${currentUser!.display_name} · ${syncStatus === "synced" ? "已同步" : syncStatus === "syncing" ? "同步中" : syncStatus === "conflict" ? "有冲突" : "同步异常"} @ ${api.getServer()}`
                : syncEnabled ? "同步未连接，请检查网络或重新登录" : "单机模式 — 日程仅保存在此设备，无需联网"}
            </div>

            <label className="text-xs text-text-2 mb-1 block">服务器地址</label>
            <input
              type="text"
              disabled={connected || loading}
              aria-label="服务器地址"
              value={server}
              onChange={(e) => {
                setServer(e.target.value);
                setProbe(null);
                setShowProbeLogs(false);
              }}
              className="w-full px-3 py-2 rounded-lg text-xs border outline-none mb-2"
              style={{ background: "var(--bg-tertiary)", borderColor: "var(--border)", color: "var(--text-primary)" }}
              placeholder="留空 = 单机模式，如 http://10.0.0.5:28091"
            />

            {!connected && (
              <div className="flex gap-1.5 mb-2">
                <button
                  className="flex-1 py-1.5 rounded-lg text-xs pressable"
                  style={{
                    border: "1px solid var(--border)",
                    color: "var(--text-secondary)",
                    opacity: probing ? 0.7 : 1,
                  }}
                  disabled={probing || loading}
                  aria-label="测试服务器连接"
                  onClick={() => void handleTestConnection()}
                >
                  <Zap size={12} className="inline mr-1" />
                  {probing ? "测试中…" : "测试连接"}
                </button>
                {probe && (
                  <button
                    className="px-2.5 py-1.5 rounded-lg text-xs pressable"
                    style={{ color: "var(--text-tertiary)" }}
                    aria-label={showProbeLogs ? "收起测试日志" : "查看测试日志"}
                    onClick={() => setShowProbeLogs((v) => !v)}
                  >
                    {showProbeLogs ? "收起日志" : "查看日志"}
                  </button>
                )}
              </div>
            )}

            {probe && (
              <div
                role="status"
                aria-live="polite"
                className="text-xs rounded-lg mb-2 px-2.5 py-2"
                style={{
                  background: probe.ok ? "var(--success-soft)" : "var(--danger-soft)",
                }}
              >
                <div className="flex items-center gap-1.5 mb-1">
                  <span
                    className="font-semibold"
                    style={{ color: probe.ok ? "var(--success)" : "var(--danger)" }}
                  >
                    {probe.ok ? "连接正常" : "连接失败"}
                  </span>
                  <span style={{ color: "var(--text-tertiary)" }} className="truncate">
                    {probe.server}
                  </span>
                </div>

                {/* 中文原因：一句话讲清楚哪儿不对 */}
                <p style={{ color: probe.ok ? "var(--success)" : "var(--danger)" }}>
                  {probe.reason}
                </p>

                {/* 逐项检查，定位卡在哪一层 */}
                <ul className="mt-1.5 space-y-0.5">
                  {probe.steps.map((s, i) => (
                    <li key={i} style={{ color: "var(--text-secondary)" }}>
                      <span style={{ color: s.ok ? "var(--success)" : "var(--danger)" }}>
                        {s.ok ? "✓" : "✕"}
                      </span>{" "}
                      {s.name}：{s.detail}
                    </li>
                  ))}
                </ul>

                {showProbeLogs && (
                  <pre
                    className="mt-2 text-[10px] leading-relaxed overflow-auto max-h-36 whitespace-pre-wrap p-2 rounded"
                    style={{
                      background: "var(--bg-primary)",
                      color: "var(--text-tertiary)",
                      border: "1px solid var(--border)",
                    }}
                  >
                    {probe.logs.join("\n")}
                  </pre>
                )}
              </div>
            )}
            <input
              type="text"
              disabled={connected || loading}
              aria-label="用户名"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full px-3 py-2 rounded-lg text-xs border outline-none mb-2"
              style={{ background: "var(--bg-tertiary)", borderColor: "var(--border)", color: "var(--text-primary)" }}
              placeholder="用户名"
            />
            <input
              type="password"
              disabled={connected || loading}
              aria-label="密码"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-3 py-2 rounded-lg text-xs border outline-none mb-2"
              style={{ background: "var(--bg-tertiary)", borderColor: "var(--border)", color: "var(--text-primary)" }}
              placeholder="密码"
            />

            {syncStatus === "conflict" && <p role="alert" className="text-xs text-[color:var(--warning)] mb-2">
              有 {conflicts.length} 个日程与服务器版本冲突
              <button className="ml-2 underline" onClick={() => setShowConflicts(true)}>查看冲突</button>
            </p>}
            {syncError && <p role="alert" className="text-xs text-[color:var(--danger)] mb-2">{syncError}（{pendingCount} 项待上传）</p>}
            {error && (
              <div className="text-xs px-2.5 py-1.5 rounded-lg mb-2" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>
                {error}
              </div>
            )}

            {connected ? (
              <div>
              <button className="w-full py-2 text-xs pressable" disabled={syncStatus === "syncing" || syncStatus === "conflict"} onClick={() => void useEventStore.getState().syncNow()}>
                {syncStatus === "conflict" ? "先解决冲突再同步" : "重试同步"}
              </button>
              <button
                className="w-full py-2 rounded-lg text-xs pressable mb-1"
                style={{ color: "var(--danger)", border: "1px solid var(--border)" }}
                onClick={handleDisconnect}
              >
                <Unplug size={12} className="inline mr-1" /> {disconnectRequested ? "确认断开同步" : "断开同步"}
              </button>
              {disconnectRequested && <p role="alert" className="text-xs">还有修改未上传，断开后保留本机数据与待上传记录。
                <button className="ml-2 underline" onClick={() => setDisconnectRequested(false)}>取消断开</button>
              </p>}
              </div>
            ) : (
              <>
                <button
                  className="w-full py-2 rounded-lg text-xs font-medium text-white pressable mb-1"
                  style={{ background: "var(--accent)", opacity: loading ? 0.7 : 1 }}
                  disabled={loading}
                  onClick={handleConnect}
                >
                  <Cable size={12} className="inline mr-1" />
                  {loading ? "连接中…" : isRegister ? "注册并连接" : "登录并连接"}
                </button>
                <button
                  className="w-full py-1.5 text-xs pressable"
                  style={{ color: "var(--text-tertiary)" }}
                  onClick={() => setIsRegister(!isRegister)}
                >
                  {isRegister ? "已有账号？切换登录" : "新用户？切换注册"}
                </button>
              </>
            )}
          </div>

          {/* 3. Workspace identity (US-007) — 本机偏好，不进同步队列 */}
          <div hidden={section !== "workspace"}>
            <div className="flex items-center gap-1.5 mb-1">
              <MonitorSmartphone size={12} style={{ color: "var(--text-secondary)" }} />
              <span className="text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                工作区与设备
              </span>
            </div>

            <label className="text-xs text-text-2 mb-1 block">主题</label>
            <div className="flex gap-2 mb-3" role="group" aria-label="主题选择">
              {([["default", "默认"], ["light", "浅色"], ["dark", "深色"]] as [ThemeChoice, string][]).map(([value, label]) => (
                <button
                  key={value}
                  className="flex-1 rounded-lg py-1.5 text-xs"
                  aria-pressed={theme === value}
                  style={{ background: theme === value ? "var(--accent-soft)" : "var(--bg-tertiary)", color: theme === value ? "var(--accent)" : "var(--text-primary)" }}
                  onClick={() => { setThemeChoice(value); setTheme(value); }}
                >
                  {label}
                </button>
              ))}
            </div>

            <label className="text-xs text-text-2 mb-1 block">设备名称</label>
            <div className="flex gap-2 mb-2">
              <input
                type="text"
                aria-label="设备名称"
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                className="flex-1 min-w-0 px-3 py-2 rounded-lg text-xs border outline-none"
                style={{ background: "var(--bg-tertiary)", borderColor: "var(--border)", color: "var(--text-primary)" }}
              />
              <button
                className="shrink-0 px-3 py-2 rounded-lg text-xs font-medium pressable"
                style={{ background: "var(--accent)", color: "white" }}
                onClick={() => { setDeviceName(setDeviceLabel(deviceName)); setMessage("设备名称已保存"); }}
              >
                保存
              </button>
            </div>
            {message && <p role="status" className="text-xs mb-2">{message}</p>}
            <p className="text-xs mb-3 break-all" style={{ color: "var(--text-tertiary)" }}>
              工作区 ID：{getWorkspaceId()}
            </p>

            {/* 同步状态占位区：数据来自 eventStore，后续 mission 接真实状态 */}
            <div className="text-xs px-2.5 py-2 rounded-lg" style={{ background: "var(--bg-tertiary)", color: "var(--text-secondary)" }}>
              同步状态：{currentUser ? (syncStatus === "synced" ? "已同步" : syncStatus === "syncing" ? "同步中" : syncStatus === "conflict" ? "有冲突" : "未连接") : "单机模式"} · 待上传 {pendingCount} 项
            </div>
          </div>
        </div>
      </div>
      {showConflicts && conflicts.length > 0 && (
        <ConflictDialog onClose={() => setShowConflicts(false)} />
      )}
    </div>
  );
}
