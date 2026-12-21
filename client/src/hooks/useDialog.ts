import { useEffect, useRef } from "react";
import { contextMenuIsOpen } from "../stores/menuStore";
import { useDraftLock } from "../components/DesktopUpdate";

const dialogs: HTMLDivElement[] = [];

export function useDialog(onClose: () => void) {
  useDraftLock();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const root = ref.current;
    if (!root) return;
    dialogs.push(root);
    const focusable = () => Array.from(root?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'
    ) ?? []).filter((el) => !el.closest("[hidden]"));
    if (!root?.contains(document.activeElement)) (focusable()[0] ?? root)?.focus();
    const key = (e: KeyboardEvent) => {
      if (dialogs[dialogs.length - 1] !== root || contextMenuIsOpen() || e.defaultPrevented) return;
      // C05：输入法组合期间的按键（如中文候选确认）不触发弹窗快捷键。
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") { e.preventDefault(); closeRef.current(); }
      if (e.key === "Tab") {
        const items = focusable();
        const first = items[0], last = items[items.length - 1];
        if (!first) { e.preventDefault(); root?.focus(); }
        else if (e.shiftKey && (document.activeElement === first || !root?.contains(document.activeElement))) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !root?.contains(document.activeElement))) {
          e.preventDefault(); first.focus();
        }
      }
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      const index = dialogs.indexOf(root);
      const top = index === dialogs.length - 1;
      if (index >= 0) dialogs.splice(index, 1);
      if (top && previous?.isConnected) previous.focus();
    };
  }, []);
  return ref;
}
