/** An empty pane or window that says why: a tile with an icon, a title, and what to do. */
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons/Icon";

export function Status({ icon, title, danger, children }: { icon: IconName; title: string; danger?: boolean; children?: ReactNode }) {
  return (
    <div className="center">
      <span className={danger ? "tile danger" : "tile"}>
        <Icon name={icon} size={26} />
      </span>
      <h2>{title}</h2>
      {children}
    </div>
  );
}
