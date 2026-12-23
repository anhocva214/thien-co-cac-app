/** What the user reads when an account or sync step fails. */
import type { EndReason } from "@ghichu/sync-engine";

const ERRORS: Record<string, string> = {
  weak_password: "Mật khẩu cần ít nhất 10 ký tự.",
  mismatch: "Hai lần nhập mật khẩu chưa giống nhau.",
  network: "Chưa nối được máy chủ. Kiểm tra mạng rồi thử lại.",
  invalid_credentials: "Email hoặc mật khẩu chưa đúng.",
  invalid_phrase: "24 từ chưa đúng. Kiểm tra lỗi gõ và thứ tự các từ.",
  not_allowed: "Email này chưa được phép đăng ký. Nhờ người quản lý máy chủ thêm email vào danh sách.",
  unavailable: "Email này đã có tài khoản. Hãy đăng nhập.",
  bad_request: "Email chưa đúng định dạng.",
  rate_limited: "Thử quá nhiều lần. Đợi khoảng 15 phút rồi thử lại.",
  busy: "Máy chủ đang bận. Thử lại sau ít phút.",
  expired: "Bước này để quá lâu nên đã hết hạn. Hãy làm lại.",
  unauthenticated: "Máy này đã bị đăng xuất. Hãy đăng nhập lại.",
  account_integrity: "Dữ liệu tài khoản trên máy chủ không khớp nên app không mở, để an toàn.",
  server_key_mismatch: "Máy chủ này không phải máy chủ app tin cậy nên app không đăng nhập.",
};

export const errorText = (code: string) => ERRORS[code] ?? `Có lỗi, chưa làm được (${code}).`;

export const RECOVER_FAILED = "Email hoặc 24 từ chưa đúng.";

export const END_TEXT: Record<EndReason, string> = {
  signed_out: "Máy này đã bị đăng xuất, có thể vì mật khẩu vừa đổi hoặc lâu không dùng. Ghi chú vẫn còn trên máy.",
  revoked: "Máy này đã bị gỡ khỏi tài khoản từ một thiết bị khác. Ghi chú vẫn còn trên máy nhưng không đồng bộ nữa.",
  outdated: "Bản app này đã cũ nên chưa đồng bộ được. Hãy cập nhật app.",
};

const PROBLEMS: Record<string, string> = {
  too_large: "quá dài để gửi (tối đa khoảng 600 KB mỗi lần sửa)",
  corrupt: "dữ liệu trên máy này bị hỏng",
  integrity: "nhận được dữ liệu không hợp lệ và đã bỏ qua",
};

export const problemText = (code: string) => PROBLEMS[code] ?? `lỗi ${code}`;
