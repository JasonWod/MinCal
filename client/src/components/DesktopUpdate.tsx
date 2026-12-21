import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { Download } from "lucide-react";
import { version as current } from "../../package.json";
import { syncExecutor } from "../sync/syncExecutor";

const AUTO = "mincal_auto_update";
const EDITING = "mincal-editing";
const desktop = () => "__TAURI_INTERNALS__" in window && /Windows/i.test(navigator.userAgent);
type Stage = "idle" | "checking" | "latest" | "available" | "downloading" | "ready" | "installing" | "failed";
const useUpdate = create<{ stage: Stage; version: string; message: string; hidden: boolean }>(() => ({
  stage: "idle", version: "", message: "", hidden: false,
}));
const set = useUpdate.setState;
const busy = (stage: Stage) => ["checking", "downloading", "installing"].includes(stage);
const explain = (reason: unknown) => typeof reason === "string" ? reason : "操作失败，请稍后重试";

async function check(manual = false) {
  const { stage } = useUpdate.getState();
  if (busy(stage)) return;
  if (stage === "ready" || (!manual && stage === "available")) {
    if (manual) set({hidden:false});
    return;
  }
  set({stage:"checking", message:"正在检查更新…", hidden:!manual});
  try {
    const version = await invoke<string | null>("check_update");
    set(version ? {stage:"available", version, message:"发现新版本 " + version, hidden:false}
      : {stage:"latest", message:"当前已是最新版本"});
  } catch (err) {
    set({stage:"failed", message:explain(err), hidden:true});
  }
}

async function download() {
  const { version, stage } = useUpdate.getState();
  if (stage !== "available") return;
  set({stage:"downloading", message:"正在下载并验证签名…"});
  try {
    await invoke("download_update", {version});
    set({stage:"ready", message:version + " 已验证，安装时将退出 MinCal。"});
  } catch (err) {
    set({stage:"failed", message:explain(err), hidden:false});
  }
}

// WebView2 releases shared locks when the dialog closes or the window exits.
export function useDraftLock() {
  useEffect(() => {
    if (!desktop() || !navigator.locks?.request) return;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    void navigator.locks.request(EDITING, {mode:"shared"}, () => held);
    return release;
  }, []);
}

async function install() {
  const { version, stage } = useUpdate.getState();
  if (stage !== "ready") return;
  if (!navigator.locks?.request) {
    set({message:"无法检查其他窗口，请关闭 MinCal 后从发布页手动安装。"});
    return;
  }
  set({stage:"installing", message:"正在启动安装程序…"});
  try {
    await navigator.locks.request(EDITING, {ifAvailable:true}, async lock => {
      if (!lock) {
        set({stage:"ready", message:"请先保存并关闭两个窗口中的表单。"});
        return;
      }
      await syncExecutor.drain();
      await invoke("install_update", {version});
    });
  } catch (err) {
    set({stage:"failed", message:explain(err)});
  }
}

export function UpdateNotice({ automatic = false }: { automatic?: boolean }) {
  const {stage, message, hidden} = useUpdate();
  useEffect(() => {
    if (!automatic || !desktop()) return;
    const periodic = () => { if (localStorage.getItem(AUTO) !== "off") void check(); };
    const timer = window.setTimeout(periodic, 5000);
    const interval = window.setInterval(periodic, 24 * 3600 * 1000);
    return () => { clearTimeout(timer); clearInterval(interval); };
  }, [automatic]);
  if (!desktop() || hidden || ["idle","checking","latest"].includes(stage)) return null;
  return <div className="update-notice" role="status">
    <Download size={15} aria-hidden />
    <span>{message}</span>
    {stage === "available" && <button onClick={download}>下载</button>}
    {stage === "ready" && <button onClick={install}>退出并安装</button>}
    {stage === "failed" && <button onClick={() => void check(true)}>重新检查</button>}
    {!busy(stage) && <button onClick={() => set({hidden:true})}>稍后</button>}
  </div>;
}

export function UpdateSettings() {
  const {stage, message} = useUpdate();
  const [auto, setAuto] = useState(localStorage.getItem(AUTO) !== "off");
  useEffect(() => {
    const refresh = () => setAuto(localStorage.getItem(AUTO) !== "off");
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, []);
  return <section className="text-xs mt-4">
    <div className="flex justify-between items-center">
      <strong>MinCal {current}</strong>
      {desktop() && <button className="today-action" disabled={busy(stage)}
        onClick={() => void check(true)}>{stage === "ready" ? "显示安装提示" : "检查更新"}</button>}
    </div>
    {desktop() && <>
      <label className="flex gap-2 items-center mt-2">
        <input type="checkbox" checked={auto} onChange={e => {
          localStorage.setItem(AUTO, e.target.checked ? "on" : "off");
          setAuto(e.target.checked);
          if (e.target.checked) void check();
        }} />启动时及每天自动检查更新
      </label>
      <p className="text-text-2 mt-2" role="status">{message || "通过 GitHub 检查，安装前需确认。"}
        {["available","ready"].includes(stage) && " 关闭设置后可继续更新。"}</p>
    </>}
  </section>;
}
