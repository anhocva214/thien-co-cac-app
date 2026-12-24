/** "Cài đặt" on Windows: the account, starting with Windows, exporting, and quitting for good. */
import { Dialog } from "../Dialog";
import { Icon, type IconName } from "../icons/Icon";

interface Props {
  signedIn: boolean;
  /** Null until Windows has said. */
  autostart: boolean | null;
  onAccount: () => void;
  onAutostart: (on: boolean) => void;
  onExport: () => void;
  onQuit: () => void;
  onClose: () => void;
}

export function SettingsDialog({ signedIn, autostart, onAccount, onAutostart, onExport, onQuit, onClose }: Props) {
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
