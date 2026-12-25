/** Sign-in, sign-up, forgotten password, and the account's devices and password. */
import { useCallback, useEffect, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AccountApiError, MIN_PASSWORD_LENGTH, type DeviceInfo } from "@ghichu/account-client";
import { Dialog } from "../Dialog";
import { Icon, type IconName } from "../icons/Icon";
import { MOBILE } from "../platform";
import type { Account } from "./useAccount";
import { END_TEXT, RECOVER_FAILED, errorText, problemText } from "./messages";

interface Props {
  account: Account;
  /** Title of a note, for the ones that cannot sync. */
  titleOf: (id: string) => string;
  /** While a question over the account is open: the way back to the account, for a phone's Back. */
  backRef: RefObject<(() => void) | null>;
  onClose: () => void;
}

const codeOf = (e: unknown) => (e instanceof AccountApiError ? e.code : "unknown");

function useTask() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code: string; text: string } | null>(null);
  const fail = useCallback((code: string, text = errorText(code)) => setError({ code, text }), []);
  const run = useCallback(async (job: () => Promise<unknown>, text: (code: string) => string = errorText): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await job();
      return true;
    } catch (e) {
      fail(codeOf(e), text(codeOf(e)));
      return false;
    } finally {
      setBusy(false);
    }
  }, [fail]);
  return { busy, error, fail, clear: useCallback(() => setError(null), []), run };
}

interface FieldProps {
  label: string;
  type?: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: string;
  autoFocus?: boolean;
  placeholder?: string;
  /** What was typed here is why the last try failed. */
  wrong?: boolean;
}
function Field({ label, onChange, type = "text", wrong = false, ...rest }: FieldProps) {
  return (
    <label>
      {label}
      <input
        {...rest}
        type={type}
        required
        spellCheck={false}
        autoCapitalize="none"
        aria-invalid={wrong || undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

const PASSWORD_LABEL = `Mật khẩu mới (ít nhất ${MIN_PASSWORD_LENGTH} ký tự)`;
/** The new password, twice. */
function NewPassword(props: {
  password: string;
  again: string;
  onPassword: (v: string) => void;
  onAgain: (v: string) => void;
  error: string | undefined;
  autoFocus?: boolean;
}) {
  const { password, again, onPassword, onAgain, error, autoFocus } = props;
  return (
    <>
      <Field
        label={PASSWORD_LABEL}
        type="password"
        value={password}
        onChange={onPassword}
        autoComplete="new-password"
        autoFocus={autoFocus}
        wrong={error === "weak_password"}
      />
      <Field
        label="Nhập lại mật khẩu"
        type="password"
        value={again}
        onChange={onAgain}
        autoComplete="new-password"
        wrong={error === "mismatch"}
      />
    </>
  );
}

const Warning = ({ children }: { children: ReactNode }) => (
  <p className="warn">
    <Icon name="info" size={18} />
    <span>{children}</span>
  </p>
);

const ErrorLine = ({ text }: { text: string | null }) => (text ? <p className="error" role="alert">{text}</p> : null);

type View = "login" | "register" | "recover";
const TITLES: Record<View, string> = { login: "Đăng nhập", register: "Tạo tài khoản", recover: "Quên mật khẩu" };
const ICONS: Record<View, IconName> = { login: "login", register: "shield", recover: "lock" };
const ABOUT: Record<View, string> = {
  login: "Đồng bộ ghi chú giữa các thiết bị. Không cần tài khoản để ghi chú.",
  register: "Ghi chú được mã hóa trước khi rời máy. Máy chủ không đọc được và không đặt lại mật khẩu giúp bạn.",
  recover: "Nhập 24 từ đã chép và chọn mật khẩu mới. Các thiết bị khác phải đăng nhập lại.",
};

function SignIn({ account, onClose }: Props) {
  const [view, setView] = useState<View>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [words, setWords] = useState("");
  const { busy, error, fail, clear, run } = useTask();
  const go = (v: View) => {
    setView(v);
    clear();
    setPassword("");
    setAgain("");
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (view !== "login" && password !== again) return fail("mismatch");
    if (view === "login") await run(() => account.login(email, password));
    else if (view === "register") await run(() => account.register(email, password));
    else {
      await run(
        () => account.recover(email, words, password),
        (code) => (code === "invalid_credentials" ? RECOVER_FAILED : errorText(code)),
      );
    }
  };
  return (
    <Dialog
      title={TITLES[view]}
      icon={ICONS[view]}
      about={busy ? "Đang gửi yêu cầu. Vui lòng chờ." : ABOUT[view]}
      className="account"
      page={view === "login" ? undefined : "title"}
      onClose={busy ? null : onClose}
    >
      {account.ended && view === "login" ? <Warning>{END_TEXT[account.ended]}</Warning> : null}
      <form onSubmit={(e) => void submit(e)}>
        <Field
          label="Email"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="username"
          autoFocus
          wrong={error?.code === "bad_request" || error?.code === "unavailable" || error?.code === "not_allowed"}
        />
        {view === "recover" ? (
          <label>
            24 từ khôi phục
            <textarea
              required
              rows={4}
              placeholder="Nhập 24 từ theo đúng thứ tự…"
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
              aria-invalid={error?.code === "invalid_phrase" || error?.code === "invalid_credentials" || undefined}
              value={words}
              onChange={(e) => setWords(e.target.value)}
            />
          </label>
        ) : null}
        {view === "login" ? (
          <Field
            label="Mật khẩu"
            type="password"
            value={password}
            onChange={setPassword}
            autoComplete="current-password"
            wrong={error?.code === "invalid_credentials"}
          />
        ) : (
          <NewPassword password={password} again={again} onPassword={setPassword} onAgain={setAgain} error={error?.code} />
        )}
        <ErrorLine text={error?.text ?? null} />
        <div className="actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Để sau
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Đang xử lý…" : view === "recover" ? "Đặt mật khẩu mới" : TITLES[view]}
          </button>
        </div>
      </form>
      {busy ? null : (
        <p className="links">
          {view === "login" ? (
            <>
              <button type="button" onClick={() => go("register")}>
                Tạo tài khoản
              </button>
              <button type="button" onClick={() => go("recover")}>
                Quên mật khẩu?
              </button>
            </>
          ) : (
            <button type="button" onClick={() => go("login")}>
              Đã có tài khoản, đăng nhập
            </button>
          )}
        </p>
      )}
    </Dialog>
  );
}

/** "23 thg 12, 14:05". */
function lastSeen(iso: string): string {
  const at = new Date(iso);
  const year = at.getFullYear() === new Date().getFullYear() ? "" : `, ${at.getFullYear()}`;
  const time = `${at.getHours()}`.padStart(2, "0") + ":" + `${at.getMinutes()}`.padStart(2, "0");
  return `${at.getDate()} thg ${at.getMonth() + 1}${year}, ${time}`;
}

function ChangePassword({ account, onBack, onDone }: { account: Account; onBack: () => void; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const { busy, error, fail, run } = useTask();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== again) return fail("mismatch");
    if (await run(() => account.changePassword(password))) onDone();
  };
  return (
    <Dialog
      title="Đổi mật khẩu"
      icon="lock"
      about="Sau khi đổi mật khẩu, các thiết bị khác phải đăng nhập lại."
      className="account"
      onClose={busy ? null : onBack}
    >
      <form onSubmit={(e) => void submit(e)}>
        <input type="text" autoComplete="username" value={account.email ?? ""} readOnly hidden />
        <NewPassword password={password} again={again} onPassword={setPassword} onAgain={setAgain} error={error?.code} autoFocus />
        <ErrorLine text={error?.text ?? null} />
        <div className="actions">
          <button type="button" disabled={busy} onClick={onBack}>
            Thôi
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Đang xử lý…" : "Đổi mật khẩu"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function SignOut({ account, onBack }: { account: Account; onBack: () => void }) {
  const { busy, error, run } = useTask();
  return (
    <Dialog
      title="Đăng xuất?"
      icon="login"
      about="Ghi chú vẫn ở lại trên máy này nhưng không đồng bộ nữa, cho tới khi đăng nhập lại."
      className="account"
      role="alertdialog"
      onClose={busy ? null : onBack}
    >
      <ErrorLine text={error?.text ?? null} />
      <div className="actions">
        <button type="button" className="primary" autoFocus disabled={busy} onClick={onBack}>
          Ở lại
        </button>
        <button type="button" className="danger" disabled={busy} onClick={() => void run(account.signOut)}>
          Đăng xuất
        </button>
      </div>
    </Dialog>
  );
}

function Device(props: { device: DeviceInfo; asking: boolean; busy: boolean; onAsk: () => void; onRevoke: () => void }) {
  const { device: d, asking, busy, onAsk, onRevoke } = props;
  return (
    <li className={asking ? "asking" : undefined}>
      <Icon name={d.name.startsWith("Android") ? "phone" : "monitor"} size={21} />
      <span className="text">
        <span className="title">{d.name}</span>
        <span className="note">
          {asking ? "Xác nhận gỡ khỏi tài khoản." : d.current ? "Máy này" : `Lần cuối ${lastSeen(d.lastSeenAt)}`}
        </span>
      </span>
      {d.current ? null : asking ? (
        <button type="button" className="danger" autoFocus disabled={busy} onClick={onRevoke}>
          Gỡ thật?
        </button>
      ) : (
        <button type="button" disabled={busy} title="Thiết bị đó ngừng đồng bộ ngay" onClick={onAsk}>
          Gỡ
        </button>
      )}
    </li>
  );
}

function Manage({ account, titleOf, backRef, onClose }: Props) {
  const [view, setView] = useState<"account" | "password" | "sign-out">("account");
  /** Null while loading; a slow network must not hold up the rest of the dialog. */
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [notLoaded, setNotLoaded] = useState<string | null>(null);
  /** The device "Gỡ" was pressed for, until confirmed. */
  const [asking, setAsking] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const { busy, error, clear, run } = useTask();
  const { devices: load } = account;
  const refresh = useCallback(async () => {
    setNotLoaded(null);
    try {
      setDevices((await load()).filter((d) => d.signedIn));
    } catch (e) {
      setNotLoaded(errorText(codeOf(e)));
    }
  }, [load]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const revoke = async (id: string) => {
    const done = await run(() => account.revoke(id));
    // Before the list is read again: "Gỡ thật?" must not be there to press twice.
    setAsking(null);
    if (done) await refresh();
  };
  const go = (v: typeof view) => {
    setAsking(null);
    setChanged(false);
    clear();
    setView(v);
  };
  const back = useCallback(() => setView("account"), []);
  useEffect(() => {
    backRef.current = view === "account" ? null : back;
    return () => {
      backRef.current = null;
    };
  }, [view, back, backRef]);
  if (view === "sign-out") return <SignOut account={account} onBack={back} />;
  if (view === "password") {
    return (
      <ChangePassword
        account={account}
        onBack={back}
        onDone={() => {
          setChanged(true);
          back();
          void refresh();
        }}
      />
    );
  }

  const sync = syncLine(account);
  const problems = account.status?.problems ?? [];
  const count = sync.tone === "success" && devices ? ` · ${devices.length} thiết bị` : "";
  return (
    <Dialog
      title="Tài khoản"
      icon="shield"
      about={account.email}
      className="account manage"
      page="bar"
      onClose={busy ? null : onClose}
    >
      <p className={`strip ${sync.tone}`} role="status">
        <Icon name={sync.icon} size={18} />
        {sync.text}
        {count}
      </p>
      {account.status?.ended === "outdated" ? <p className="error">{END_TEXT.outdated}</p> : null}
      {account.notKept ? (
        <p className="error">Không cất được phiên đăng nhập vào kho khóa của máy, nên lần mở app sau sẽ phải đăng nhập lại.</p>
      ) : null}
      {problems.length > 0 ? (
        <>
          <h3>Chưa đồng bộ được</h3>
          <ul className="problems">
            {problems.map((p) => (
              <li key={p.id}>
                “{titleOf(p.id)}”: {problemText(p.code)}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <h3>Thiết bị đang đăng nhập</h3>
      {notLoaded ? <p className="muted">{notLoaded}</p> : devices === null ? <p className="muted">Đang tải…</p> : null}
      <ul className="devices">
        {(devices ?? []).map((d) => (
          <Device
            key={d.deviceId}
            device={d}
            asking={asking === d.deviceId}
            busy={busy}
            onAsk={() => setAsking(d.deviceId)}
            onRevoke={() => void revoke(d.deviceId)}
          />
        ))}
      </ul>
      {changed ? <p role="status">Đã đổi mật khẩu. Các thiết bị khác phải đăng nhập lại.</p> : null}
      <ErrorLine text={error?.text ?? null} />
      {MOBILE ? (
        <div className="actions">
          <button type="button" disabled={busy} onClick={() => go("password")}>
            Đổi mật khẩu
          </button>
          <button type="button" className="danger" disabled={busy} onClick={() => go("sign-out")}>
            Đăng xuất
          </button>
        </div>
      ) : (
        <div className="actions">
          <button type="button" disabled={busy} onClick={() => go("sign-out")}>
            Đăng xuất…
          </button>
          <button type="button" disabled={busy} onClick={() => go("password")}>
            Đổi mật khẩu…
          </button>
          <button type="button" className="primary" autoFocus disabled={busy} onClick={onClose}>
            Xong
          </button>
        </div>
      )}
    </Dialog>
  );
}

/** Three different places in the phrase, in order. */
function pickThree(count: number): number[] {
  const places = Array.from({ length: count }, (_, i) => i);
  const random = crypto.getRandomValues(new Uint32Array(3));
  return [...random].map((r) => places.splice(r % places.length, 1)[0]!).sort((a, b) => a - b);
}

/** Shown after sign-up and at every start until done: these words exist nowhere else. */
export function RecoveryWords({ words, onConfirm }: { words: string; onConfirm: () => void }) {
  const list = words.split(" ");
  const [asked, setAsked] = useState<number[] | null>(null);
  const [typed, setTyped] = useState(["", "", ""]);
  const [wrong, setWrong] = useState(false);
  const [copied, setCopied] = useState(false);
  const [file, setFile] = useState<"none" | "saving" | "saved" | "failed">("none");
  const saveFile = () => {
    const before = file === "saved" ? "saved" : "none";
    setFile("saving");
    void invoke<boolean>("words_save", { words }).then((saved) => setFile(saved ? "saved" : before), () => setFile("failed"));
  };
  if (!asked) {
    return (
      <Dialog
        title="Chép lại 24 từ này"
        icon="shield"
        about="Bước 1/2 · Đây là cách duy nhất lấy lại ghi chú đã đồng bộ khi quên mật khẩu."
        className="account"
        page="title"
        onClose={null}
      >
        <Warning>Chép đúng thứ tự và cất ở nơi an toàn. Không ai có thể gửi lại 24 từ này, kể cả máy chủ.</Warning>
        <ol className="words">
          {list.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ol>
        <ErrorLine text={file === "failed" ? "Chưa lưu được file. Thử lại hoặc chọn thư mục khác." : null} />
        <div className="actions">
          {MOBILE ? null : (
            <button type="button" disabled={file === "saving"} onClick={saveFile}>
              {file === "saved" ? "Đã tải file" : "Tải file"}
            </button>
          )}
          <button type="button" onClick={() => void navigator.clipboard.writeText(words).then(() => setCopied(true), () => {})}>
            {copied ? "Đã sao chép" : "Sao chép"}
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              setTyped(["", "", ""]);
              setWrong(false);
              setAsked(pickThree(list.length));
            }}
          >
            Tôi đã chép xong
          </button>
        </div>
      </Dialog>
    );
  }
  const check = (e: FormEvent) => {
    e.preventDefault();
    if (asked.every((at, i) => typed[i]!.trim().toLowerCase() === list[at])) onConfirm();
    else setWrong(true);
  };
  return (
    <Dialog
      title="Kiểm tra bản chép"
      icon="shield"
      about="Bước 2/2 · Nhập các từ sau từ bản vừa chép. Không thể bỏ qua bước này."
      className="account"
      page="title"
      onClose={null}
    >
      <form onSubmit={check}>
        {asked.map((at, i) => (
          <Field
            key={at}
            label={`Từ số ${at + 1}`}
            value={typed[i]!}
            placeholder={`Nhập từ số ${at + 1}`}
            wrong={wrong && typed[i]!.trim().toLowerCase() !== list[at]}
            autoComplete="off"
            autoFocus={i === 0}
            onChange={(v) => setTyped((t) => t.map((x, k) => (k === i ? v : x)))}
          />
        ))}
        <ErrorLine text={wrong ? "Chưa khớp. Xem lại 24 từ và sửa bản chép." : null} />
        <div className="actions">
          <button type="button" onClick={() => setAsked(null)}>Xem lại 24 từ</button>
          <button type="submit" className="primary">Xác nhận</button>
        </div>
      </form>
    </Dialog>
  );
}

function MergeQuestion({ from, answer }: { from: string; answer: (yes: boolean) => void }) {
  return (
    <Dialog
      title="Đưa ghi chú vào tài khoản khác?"
      icon="info"
      about={`Ghi chú trên máy này thuộc tài khoản ${from}. Nếu tiếp tục, tất cả sẽ được chép vào tài khoản bạn đang đăng nhập và hiện trên các thiết bị của tài khoản đó.`}
      className="account"
      role="alertdialog"
      onClose={null}
    >
      <div className="actions">
        <button type="button" className="primary" autoFocus onClick={() => answer(false)}>Dừng lại</button>
        <button type="button" className="danger" onClick={() => answer(true)}>Chép vào và tiếp tục</button>
      </div>
    </Dialog>
  );
}

export function AccountDialog(props: Props) {
  const { account } = props;
  return (
    <>
      {account.phase === "in" ? <Manage {...props} /> : <SignIn {...props} />}
      {account.mergeFrom !== null ? <MergeQuestion from={account.mergeFrom} answer={account.answerMerge} /> : null}
    </>
  );
}

interface SyncLine {
  text: string;
  tone: "" | "accent" | "success" | "warning" | "danger";
  icon: IconName;
}
/** Whether notes are syncing, in a few words. */
function syncLine(account: Account): SyncLine {
  const s = account.status;
  const problems = s?.problems.length ?? 0;
  if (account.phase !== "in") {
    if (account.ended) return { text: "Cần đăng nhập lại để đồng bộ", tone: "warning", icon: "info" };
    return { text: "Để đồng bộ", tone: "accent", icon: "cloud" };
  }
  if (s?.state === "ended") return { text: "Cập nhật app để đồng bộ", tone: "danger", icon: "info" };
  if (s?.state === "offline") return { text: "Ngoại tuyến, sẽ tự nối lại", tone: "warning", icon: "cloud" };
  if (problems > 0) return { text: `${problems} ghi chú chưa đồng bộ được`, tone: "danger", icon: "info" };
  if (s?.state === "synced") return { text: "Đã đồng bộ", tone: "success", icon: "cloud" };
  return { text: s && s.waiting > 1 ? `Đang đồng bộ (còn ${s.waiting})…` : "Đang đồng bộ…", tone: "", icon: "clock" };
}

/** At the foot of the note list: the account, and whether notes are syncing. Opens the account. */
export function AccountRow({ account, onOpen }: { account: Account; onOpen: () => void }) {
  if (account.phase === "loading") return null;
  const signedIn = account.phase === "in";
  const { text, tone, icon } = syncLine(account);
  return (
    <button type="button" className="account-row" onClick={onOpen} title={account.email ?? undefined}>
      <span className="avatar" aria-hidden="true">
        {signedIn && account.email ? account.email[0]!.toUpperCase() : <Icon name="login" size={15} />}
      </span>
      <span className="who">
        <span className="title">{signedIn ? "Tài khoản" : "Đăng nhập"}</span>
        <span role="status" className={`sync ${tone}`}>
          <Icon name={icon} size={13} />
          {text}
        </span>
      </span>
    </button>
  );
}
