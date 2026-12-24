/** A dialog over the window; on a phone the longer ones (`page`) take the whole screen. */
import { useEffect, useId, type ReactNode } from "react";
import { Icon, IconButton, type IconName } from "./icons/Icon";
import { MOBILE } from "./platform";

interface Props {
  title: string;
  icon: IconName;
  tone?: "warning";
  /** One or two lines under the title. */
  about?: ReactNode;
  className?: string;
  role?: "dialog" | "alertdialog";
  /** On a phone: a page of its own, with the title in a bar at the top or above the text. */
  page?: "bar" | "title";
  /** Null: Esc does not close it. */
  onClose: (() => void) | null;
  children: ReactNode;
}

export function Dialog({ title, icon, tone, about, className = "", role = "dialog", page, onClose, children }: Props) {
  const aboutId = useId();
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const full = MOBILE && page !== undefined;
  const heading = <h2>{title}</h2>;
  return (
    <div className="overlay">
      <div
        className={["dialog", className, full ? "page" : ""].filter(Boolean).join(" ")}
        role={role}
        aria-modal="true"
        aria-label={title}
        aria-describedby={about ? aboutId : undefined}
      >
        {full && (onClose || page === "bar") ? (
          <header className={page === "bar" ? "up line" : "up"}>
            <IconButton icon="arrow" size={22} label="Quay lại" disabled={!onClose} onClick={() => onClose?.()} />
            {page === "bar" ? heading : null}
          </header>
        ) : null}
        {full && page === "bar" ? null : (
          <>
            <span className={tone ? `tile ${tone}` : "tile"}>
              <Icon name={icon} size={20} />
            </span>
            {heading}
          </>
        )}
        {about ? (
          <p className="about" id={aboutId}>
            {about}
          </p>
        ) : null}
        {children}
      </div>
    </div>
  );
}
