/** Sign-in, sign-up, forgotten password, and the account's devices and password. */
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { AccountApiError, MIN_PASSWORD_LENGTH, type DeviceInfo } from "@ghichu/account-client";
import type { Account } from "./useAccount";
import { END_TEXT, RECOVER_FAILED, errorText, problemText } from "./messages";

interface Props {
  account: Account;
  /** Title of a note, for the ones that cannot sync. */
  titleOf: (id: string) => string;
  onClose: () => void;
}

const codeOf = (e: unknown) => (e instanceof AccountApiError ? e.code : "unknown");

function useTask() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (job: () => Promise<unknown>, text: (code: string) => string = errorText): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await job();
      return true;
    } catch (e) {
      setError(text(codeOf(e)));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

function Shell({ title, onClose, children }: { title: string; onClose: (() => void) | null; children: ReactNode }) {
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
  return (
    <div className="overlay">
      <div className="dialog account" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

function Field(props: { label: string; type?: string; value: string; onChange: (v: string) => void; autoComplete: string; autoFocus?: boolean }) {
  const { label, onChange, type = "text", ...rest } = props;
  return (
    <label>
      {label}
      <input {...rest} type={type} required spellCheck={false} autoCapitalize="none" onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

const ErrorLine = ({ text }: { text: string | null }) => (text ? <p className="error" role="alert">{text}</p> : null);

type View = "login" | "register" | "recover";
const TITLES: Record<View, string> = { login: "Đăng nhập", register: "Tạo tài khoản", recover: "Quên mật khẩu" };

function SignIn({ account, onClose }: Props) {
  const [view, setView] = useState<View>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [words, setWords] = useState("");
  const { busy, error, setError, run } = useTask();
  const go = (v: View) => {
    setView(v);
    setError(null);
    setPassword("");
    setAgain("");
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (view !== "login" && password !== again) return setError(errorText("mismatch"));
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
    <Shell title={TITLES[view]} onClose={busy ? null : onClose}>
      {account.ended && view === "login" ? <p className="muted">{END_TEXT[account.ended]}</p> : null}
      {view === "register" ? (
        <p className="muted">Ghi chú được mã hóa trước khi rời máy này. Máy chủ không đọc được, và không đặt lại mật khẩu giúp được.</p>
      ) : null}
      {view === "recover" ? <p className="muted">Nhập 24 từ đã chép lúc tạo tài khoản và chọn mật khẩu mới. Các thiết bị khác sẽ phải đăng nhập lại.</p> : null}
      <form onSubmit={(e) => void submit(e)}>
        <Field label="Email" type="email" value={email} onChange={setEmail} autoComplete="username" autoFocus />
        {view === "recover" ? (
          <label>
            24 từ khôi phục
            <textarea required rows={4} spellCheck={false} autoCapitalize="none" autoComplete="off" value={words} onChange={(e) => setWords(e.target.value)} />
          </label>
        ) : null}
        <Field
          label={view === "login" ? "Mật khẩu" : `Mật khẩu mới (ít nhất ${MIN_PASSWORD_LENGTH} ký tự)`}
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete={view === "login" ? "current-password" : "new-password"}
        />
        {view === "login" ? null : <Field label="Nhập lại mật khẩu" type="password" value={again} onChange={setAgain} autoComplete="new-password" />}
        <ErrorLine text={error} />
        <div className="actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Để sau
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Đang xử lý…" : view === "recover" ? "Đặt mật khẩu mới" : TITLES[view]}
          </button>
        </div>
      </form>
      <p className="links">
        {view === "login" ? (
          <>
            <button type="button" disabled={busy} onClick={() => go("register")}>Tạo tài khoản</button>
            <button type="button" disabled={busy} onClick={() => go("recover")}>Quên mật khẩu</button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={() => go("login")}>Đã có tài khoản, đăng nhập</button>
        )}
      </p>
    </Shell>
  );
}

const DAY = new Intl.DateTimeFormat("vi", { dateStyle: "medium", timeStyle: "short" });

function Manage({ account, titleOf, onClose }: Props) {
  /** Null while loading; a slow network must not hold up the rest of the dialog. */
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [notLoaded, setNotLoaded] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const { busy, error, setError, run } = useTask();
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
    setAsking(null);
    if (await run(() => account.revoke(id))) await refresh();
  };
  const change = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== again) return setError(errorText("mismatch"));
    if (!(await run(() => account.changePassword(password)))) return;
    setChanging(false);
    setPassword("");
    setAgain("");
    setDone("Đã đổi mật khẩu. Các thiết bị khác phải đăng nhập lại.");
  };
  const problems = account.status?.problems ?? [];
  return (
    <Shell title="Tài khoản" onClose={busy ? null : onClose}>
      <p>{account.email}</p>
      {account.status?.ended === "outdated" ? <p className="error">{END_TEXT.outdated}</p> : null}
      {account.notKept ? <p className="error">Không cất được phiên đăng nhập vào kho khóa của máy, nên lần mở app sau sẽ phải đăng nhập lại.</p> : null}
      {problems.length > 0 ? (
        <>
          <h3>Chưa đồng bộ được</h3>
          <ul className="plain">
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
      <ul className="plain devices">
        {(devices ?? []).map((d) => (
          <li key={d.deviceId}>
            <span>
              {d.name}
              <span className="muted"> {d.current ? "máy này" : `dùng lần cuối ${DAY.format(new Date(d.lastSeenAt))}`}</span>
            </span>
            {d.current ? null : asking === d.deviceId ? (
              <button type="button" className="danger" disabled={busy} onClick={() => void revoke(d.deviceId)}>
                Gỡ thật?
              </button>
            ) : (
              <button type="button" disabled={busy} title="Thiết bị đó ngừng đồng bộ ngay" onClick={() => setAsking(d.deviceId)}>
                Gỡ
              </button>
            )}
          </li>
        ))}
      </ul>
      {changing ? (
        <form onSubmit={(e) => void change(e)}>
          <input type="text" autoComplete="username" value={account.email ?? ""} readOnly hidden />
          <Field label={`Mật khẩu mới (ít nhất ${MIN_PASSWORD_LENGTH} ký tự)`} type="password" value={password} onChange={setPassword} autoComplete="new-password" autoFocus />
          <Field label="Nhập lại mật khẩu" type="password" value={again} onChange={setAgain} autoComplete="new-password" />
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => setChanging(false)}>Thôi</button>
            <button type="submit" className="primary" disabled={busy}>{busy ? "Đang xử lý…" : "Đổi mật khẩu"}</button>
          </div>
        </form>
      ) : null}
      {done ? <p role="status">{done}</p> : null}
      <ErrorLine text={error} />
      {asking === "sign-out" ? (
        <>
          <p>Ghi chú vẫn ở lại trên máy này nhưng không đồng bộ nữa, cho tới khi đăng nhập lại.</p>
          <div className="actions">
            <button type="button" onClick={() => setAsking(null)}>Ở lại</button>
            <button type="button" className="danger" disabled={busy} onClick={() => void run(account.signOut)}>Đăng xuất</button>
          </div>
        </>
      ) : (
        <div className="actions">
          <button type="button" disabled={busy} onClick={() => setAsking("sign-out")}>Đăng xuất…</button>
          {changing ? null : (
            <button type="button" disabled={busy} onClick={() => (setDone(null), setChanging(true))}>Đổi mật khẩu…</button>
          )}
          <button type="button" className="primary" disabled={busy} onClick={onClose}>Xong</button>
        </div>
      )}
    </Shell>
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
  if (!asked) {
    return (
      <Shell title="Chép lại 24 từ này" onClose={null}>
        <p>
          Đây là cách duy nhất để lấy lại ghi chú khi quên mật khẩu. Không ai đọc hay gửi lại các từ này cho bạn được, kể cả máy chủ.
          Chép đúng thứ tự và cất ở nơi an toàn.
        </p>
        <ol className="words">
          {list.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ol>
        <div className="actions">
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
      </Shell>
    );
  }
  const check = (e: FormEvent) => {
    e.preventDefault();
    if (asked.every((at, i) => typed[i]!.trim().toLowerCase() === list[at])) onConfirm();
    else setWrong(true);
  };
  return (
    <Shell title="Kiểm tra bản chép" onClose={null}>
      <p>Nhập các từ sau từ bản vừa chép:</p>
      <form onSubmit={check}>
        {asked.map((at, i) => (
          <Field
            key={at}
            label={`Từ số ${at + 1}`}
            value={typed[i]!}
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
    </Shell>
  );
}

function MergeQuestion({ from, answer }: { from: string; answer: (yes: boolean) => void }) {
  return (
    <Shell title="Đưa ghi chú vào tài khoản khác?" onClose={null}>
      <p>
        Ghi chú trên máy này đang thuộc tài khoản {from}. Nếu tiếp tục, tất cả sẽ được chép vào tài khoản bạn đang đăng nhập và hiện trên
        các thiết bị của tài khoản đó.
      </p>
      <div className="actions">
        <button type="button" autoFocus onClick={() => answer(false)}>Dừng lại</button>
        <button type="button" className="danger" onClick={() => answer(true)}>Chép vào và tiếp tục</button>
      </div>
    </Shell>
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

/** One line under the note list: whether notes are syncing. Opens the account. */
export function SyncLine({ account, onOpen }: { account: Account; onOpen: () => void }) {
  if (account.phase === "loading") return null;
  const s = account.status;
  const problems = s?.problems.length ?? 0;
  let text = "Đăng nhập để đồng bộ";
  let warn = false;
  if (account.phase === "out") {
    if (account.ended) [text, warn] = ["Cần đăng nhập lại để đồng bộ", true];
  } else if (s?.state === "ended") [text, warn] = ["Cập nhật app để đồng bộ", true];
  else if (s?.state === "offline") text = "Ngoại tuyến, sẽ tự nối lại";
  else if (problems > 0) [text, warn] = [`${problems} ghi chú chưa đồng bộ được`, true];
  else if (s?.state === "synced") text = "Đã đồng bộ";
  else text = s && s.waiting > 1 ? `Đang đồng bộ (còn ${s.waiting})…` : "Đang đồng bộ…";
  return (
    <button type="button" className={`sync-line${warn ? " warn" : ""}`} onClick={onOpen} title={account.email ?? undefined}>
      <span role="status">{text}</span>
    </button>
  );
}
