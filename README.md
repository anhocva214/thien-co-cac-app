# Ghi chú (tên tạm)

App ghi chú tối giản, nhiều người cùng sửa theo thời gian thực, mã hóa đầu-cuối. Windows trước, sau đó macOS, Android, iOS.

**Trạng thái:** giai đoạn 1 — dựng khung và thử nghiệm đồng bộ mã hóa. Chưa có tài khoản và chưa lưu dữ liệu lâu dài; máy chủ thử nghiệm giữ mọi thứ trong bộ nhớ.

## Cấu trúc

| Thư mục | Nội dung |
|---|---|
| `packages/crypto` | Mã hóa nội dung (XChaCha20-Poly1305), chữ ký (Ed25519), bọc khóa (sealed box) — libsodium |
| `packages/sync-protocol` | Định dạng bản tin giữa máy khách và máy chủ, kiểm tra input không tin cậy |
| `packages/sync-client` | Nối Yjs với máy chủ: hàng đợi offline, gộp, bỏ bản tin không hợp lệ |
| `apps/relay` | Máy chủ trung chuyển: chỉ thấy bản mã, kiểm quyền và chữ ký |
| `apps/desktop` | App Tauri 2 + React + Tiptap |

## Chạy

Cần Node 22+, Rust (MSVC), WebView2.

```sh
npm install
npm test               # toàn bộ test
npm run typecheck
npm run relay:staging  # cửa sổ 1: máy chủ ở http://127.0.0.1:8787, vùng dữ liệu "staging"
npm run desktop        # cửa sổ 2: app (lần đầu biên dịch Rust mất vài phút)
```

`npm run desktop` mở "Thiên Cơ Các (Dev)": ghi chú, khóa và phiên đăng nhập tách riêng với app đã cài, và chỉ nối máy chủ trên máy này. Bộ cài nối `https://thiencocac-relay.anhocoder.com`. Trên VPS: `bash apps/relay/run.sh` (dùng `apps/relay/.env`).

## Mô hình bảo mật (bản thử nghiệm)

- Máy chủ không có khóa ghi chú; nó chỉ kiểm: kết nối có giữ khóa ký không, người ký có quyền Sửa không, chữ ký hợp lệ không, đồng hồ có mới hơn không.
- Phần đầu bản tin (phiên bản, ghi chú, ảnh chụp, đồng hồ, người ký) được ràng buộc vào bản mã và chữ ký, nên máy chủ không chuyển được bản mã sang ghi chú khác hoặc phát lại.
- Chưa có: tài khoản (OPAQUE), lưu trữ bền, phân phối khóa qua máy chủ, đổi khóa khi gỡ thành viên, ảnh chụp gộp. Xem kế hoạch các giai đoạn sau.
