/** The design's line icons (Figma, page 00), used as downloaded, in the colour of the text beside them. */
import type { ButtonHTMLAttributes } from "react";
import "./icons.css";

export type IconName =
  | "arrow" | "check" | "chevron" | "clock" | "close" | "cloud" | "download" | "float" | "info" | "link" | "lock" | "login"
  | "monitor" | "note" | "open" | "phone" | "pin" | "plus" | "restore" | "search" | "settings" | "shield" | "trash";

export function Icon({ name, size }: { name: IconName; size: number }) {
  return <span className={`icon i-${name}`} style={{ width: size, height: size }} aria-hidden="true" />;
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: IconName;
  size?: number;
  /** Read out in place of the icon, and shown on hover unless `title` says more. */
  label: string;
}

export function IconButton({ icon, size = 18, label, title = label, className = "", ...rest }: IconButtonProps) {
  return (
    <button type="button" className={`icon-button ${className}`} aria-label={label} title={title} {...rest}>
      <Icon name={icon} size={size} />
    </button>
  );
}
