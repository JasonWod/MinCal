import { useEffect, useState } from "react";
import { Moon, Sun, Monitor } from "lucide-react";
import { getAppearance, observeAppearance, setAppearance, type Appearance } from "../lib/workspace";

export function AppearancePanel() {
  const [appearance, setCurrent] = useState(getAppearance);
  useEffect(() => observeAppearance(setCurrent), []);
  const update = (change: Partial<Appearance>) => {
    setAppearance(change);
    setCurrent(prev => ({ ...prev, ...change }));
  };
  return (
    <section className="appearance-panel">
      <div className="appearance-preview" aria-hidden="true">
        <div className="preview-surface">
          <span>09:30</span><span>产品评审</span><small>会议室 B</small>
        </div>
      </div>
      <h3>主题</h3>
      <div className="option-strip" role="group" aria-label="主题选择">
        {([["default", "跟随系统", Monitor], ["light", "浅色", Sun], ["dark", "深色", Moon]] as const)
          .map(([theme, title, Icon]) => (
            <button key={theme} aria-pressed={theme === appearance.theme} onClick={() => update({ theme })}>
              <Icon size={14} aria-hidden />{title}
            </button>
          ))}
      </div>
      <h3>材质</h3>
      <div className="option-strip" role="group" aria-label="材质选择">
        {([["auto", "自动"], ["glass", "液态玻璃"], ["solid", "实色"]] as const)
          .map(([material, title]) => (
            <button key={material} aria-pressed={material === appearance.material} onClick={() => update({ material })}>
              {title}
            </button>
          ))}
      </div>
      <label className="flex items-center gap-2 mt-4">
        <input type="checkbox" checked={appearance.reduceMotion}
          onChange={e => update({ reduceMotion: e.target.checked })} />减少动态效果
      </label>
      <p className="mt-2 text-text-2">外观立即应用于本机两个窗口。自动模式会跟随系统的透明度偏好。</p>
    </section>
  );
}
