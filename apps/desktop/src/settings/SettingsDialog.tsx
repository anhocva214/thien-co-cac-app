/** "Cài đặt" on Windows: the account, the look, starting with Windows, exporting, and quitting for good. */
import { Dialog } from "../Dialog";
import { Icon, type IconName } from "../icons/Icon";

export type ThemeName = "system" | "light" | "dark";
const THEMES: [ThemeName, string][] = [["system", "Theo Windows"], ["light", "Sáng"], ["dark", "Tối"]];

interface Props {
  signedIn: boolean;
  /** Null until Windows has said. */
  autostart: boolean | null;
  /** Null until the app has said. */
  theme: ThemeName | null;
  onTheme: (theme: ThemeName) => void;
  onAccount: () => void;
  onAutostart: (on: boolean) => void;
  onExport: () => void;
  onQuit: () => void;
  onClose: () => void;
}

export function SettingsDialog({ signedIn, autostart, theme, onTheme, onAccount, onAutostart, onExport, onQuit, onClose }: Props) {
  const row = (icon: IconName, title: string, about: string, onClick: () => void, className = "row", autoFocus = false) => (
    <button type="button" className={className} autoFocus={autoFocus} onClick={onClick}>
      <span className="tile">
        <Icon name={icon} size={18} />
      </span>
      <span className="title">{title}</span>
      <span className="note">{about}</span>
      <Icon name="chevron" size={19} />
    </button>
  );
  return (
    <Dialog
      title="Cài đặt"
      icon="settings"
      about="Quản lý tài khoản và các tùy chọn của Thiên Cơ Các."
      className="settings"
      onClose={onClose}
    >
      <div className="rows">
        {signedIn
          ? row("shield", "Tài khoản và thiết bị", "Xem thiết bị, mật khẩu và đồng bộ", onAccount, "row", true)
          : row("login", "Đăng nhập", "Để đồng bộ ghi chú giữa các thiết bị", onAccount, "row", true)}
        <div className="row" role="group" aria-label="Giao diện">
          <span className="tile">
            <Icon name="contrast" size={18} />
          </span>
          <span className="title">Giao diện</span>
          <span className="note">Màu của ứng dụng</span>
          <span className="choices">
            {THEMES.map(([name, label]) => (
              <button key={name} type="button" aria-pressed={theme === name} disabled={theme === null} onClick={() => onTheme(name)}>
                {label}
              </button>
            ))}
          </span>
        </div>
        <button
          type="button"
          className="row"
          role="switch"
          aria-checked={autostart === true}
          disabled={autostart === null}
          onClick={() => onAutostart(!autostart)}
        >
          <span className="tile">
            <Icon name="monitor" size={18} />
          </span>
          <span className="title">Khởi động cùng Windows</span>
          <span className="note">Tự mở ứng dụng khi đăng nhập Windows</span>
          <span className="switch" aria-hidden="true" />
        </button>
        {row("download", "Xuất tất cả ghi chú", "Lưu ghi chú thành các file .md", onExport)}
        {row("login", "Thoát hẳn app", "Dừng cả tiến trình trong khay hệ thống", onQuit, "row quit")}
      </div>
      <div className="actions">
        <button type="button" className="primary" onClick={onClose}>
          Xong
        </button>
      </div>
    </Dialog>
  );
}
