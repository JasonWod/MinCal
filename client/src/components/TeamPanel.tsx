import { X, Users, Info } from "lucide-react";
import { useEventStore } from "../stores/eventStore";
import { resolveColor, contrastText, IDENTITY_COLORS } from "../lib/identity";

/**
 * 团队身份色图例。
 *
 * “日程颜色跟 person 走”要真正成立，成员必须先看得到“谁 = 什么颜色”，
 * 否则色块只是无意义的色块。顶栏“团队”按钮之前没有 onClick，这里补上。
 */
export function TeamPanel({ onClose }: { onClose: () => void }) {
  const users = useEventStore((s) => s.users);
  const localUser = useEventStore((s) => s.localUser);
  const selfId = useEventStore((s) => s.selfId);
  const currentUser = useEventStore((s) => s.currentUser);

  // 自己排在最前，并标注“我”，避免在图例里认不出自己
  const others = users.filter((u) => String(u.id) !== String(selfId));
  const selfColor = resolveColor(localUser.color, IDENTITY_COLORS[0].hex);

  return (
    <div
      className="fixed inset-0 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.25)", backdropFilter: "blur(2px)" }}
      onClick={onClose}
    >
      <div
        className="w-[320px] max-h-[460px] rounded-2xl overflow-hidden flex flex-col"
        style={{
          background: "var(--glass-bg)",
          backdropFilter: "var(--glass-blur)",
          WebkitBackdropFilter: "var(--glass-blur)",
          boxShadow: "var(--shadow-popup)",
          border: "1px solid var(--border)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 pt-3 pb-2">
          <span className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            团队身份色
          </span>
          <button className="pressable" style={{ color: "var(--text-tertiary)" }} onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-4 space-y-1.5">
          <div className="text-[11px] mb-2 flex items-start gap-1.5" style={{ color: "var(--text-tertiary)" }}>
            <Info size={11} className="mt-0.5 shrink-0" />
            <span>日程的颜色代表“是谁的”。未连接服务器时只能看到自己的身份色。</span>
          </div>

          <div
            data-testid="team-self"
            className="flex items-center gap-2 px-2.5 py-2 rounded-lg"
            style={{ background: "var(--bg-tertiary)" }}
          >
            <span
              className="w-4 h-4 rounded-full shrink-0"
              style={{ background: selfColor, boxShadow: "0 0 0 1px var(--border)" }}
            />
            <span className="text-xs flex-1 truncate" style={{ color: "var(--text-primary)" }}>
              {localUser.display_name || "我"}
            </span>
            <span
              className="text-[10px] px-1.5 py-0.5 rounded-full"
              style={{ background: selfColor, color: contrastText(selfColor), fontWeight: 600 }}
            >
              我
            </span>
          </div>

          {others.map((u) => {
            const c = resolveColor(u.color, "#C9C7C2");
            return (
              <div
                key={u.id}
                data-testid="team-member"
                className="flex items-center gap-2 px-2.5 py-2 rounded-lg card-hover"
              >
                <span
                  className="w-4 h-4 rounded-full shrink-0"
                  style={{ background: c, boxShadow: "0 0 0 1px var(--border)" }}
                />
                <span className="text-xs flex-1 truncate" style={{ color: "var(--text-primary)" }}>
                  {u.display_name || u.username}
                </span>
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded-full"
                  style={{ background: c, color: contrastText(c), fontWeight: 600 }}
                >
                  {u.username}
                </span>
              </div>
            );
          })}

          {others.length === 0 && (
            <div
              className="text-xs px-2.5 py-2 rounded-lg"
              style={{ background: "var(--bg-tertiary)", color: "var(--text-tertiary)" }}
            >
              {currentUser
                ? "目录里暂时只有你自己，同事连接服务器后会出现在这里。"
                : "未连接同步服务器 — 单机模式下没有同事可见。"}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}