<div align="center">
  <img src="extension/public/icons/icon-128.png" alt="SubPulse Logo" width="88" height="88" />
  <h1>SubPulse</h1>
  <p><strong>Tiện ích dịch phim &amp; video thời gian thực độ trễ siêu thấp với chế độ Cinema HUD trên mọi trang web.</strong></p>
  <p>
    <a href="https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.0"><img src="https://img.shields.io/badge/release-v1.2.0-111827?style=flat-square" alt="Release v1.2.0" /></a>
    <a href="https://github.com/Thanhh2615/subpulse/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Thanhh2615/subpulse/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
    <img src="https://img.shields.io/badge/Chrome-MV3-1d4ed8?style=flat-square" alt="Chrome MV3" />
    <img src="https://img.shields.io/badge/Python-Companion%203.10%2B-0f766e?style=flat-square" alt="Python Companion" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-15803d?style=flat-square" alt="MIT License" /></a>
  </p>
  <p><a href="README.md">English</a> | <strong>Tiếng Việt</strong></p>
</div>

---

**SubPulse** là tiện ích mở rộng Chromium Manifest V3 (hoạt động trên `Chrome`, `Edge`, `Brave`) kết hợp tùy chọn với **Local Whisper Companion** chạy cục bộ bằng Python. SubPulse cho phép dịch cả phụ đề mềm lẫn âm thanh trực tiếp từ tab trình duyệt thông qua lớp phủ **Cinema HUD** cô lập CSS, hỗ trợ YouTube, Netflix, Google Meet lẫn các web phát video HLS/DASH nhúng `<iframe>`.

---

## Hình ảnh thực tế (Visual Showcase)

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/cinema-hud-demo.png" alt="Cinema HUD Overlay Demo" /><br />
      <sub><strong>Chế độ Cinema HUD</strong> — Phụ đề song ngữ gọn gàng kèm nhãn độ trễ LIVE</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/options-engines-dark.png" alt="Options Workbench Dark" /><br />
      <sub><strong>Workbench Engine &amp; Model (Tối)</strong> — Quản lý API key và tự nạp danh sách model</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/options-context-dark.png" alt="Context and Glossary Workbench" /><br />
      <sub><strong>Ngữ cảnh &amp; Prompt</strong> — Preset phong cách, từ điển 40 thuật ngữ và xem trước KV-cache</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/options-hud-dark.png" alt="HUD Preview Workbench" /><br />
      <sub><strong>Tinh chỉnh Giao diện HUD</strong> — Khung xem trước 16:9 nền, cỡ chữ và vị trí kéo thả</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/options-engines-light.png" alt="Options Workbench Light" /><br />
      <sub><strong>Giao diện Sáng</strong> — Chuyển mượt mà giữa Tự động, Sáng (Porcelain) và Tối (OLED)</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/popup-dark.png" alt="Extension Popup" width="260" /><br />
      <sub><strong>Popup điều khiển nhanh</strong> — Bật thu âm thanh tab, Silent Monitor và phím tắt</sub>
    </td>
  </tr>
</table>

---

## Kiến trúc tối ưu tốc độ 4 tầng

| Tầng | Nguồn đầu vào | Độ trễ cảm nhận | Cơ chế xử lý |
| :--- | :--- | :--- | :--- |
| **Tầng 0** | Phụ đề mềm (`.vtt`, `.srt`, `.ttml`, `json3`, `<track>`) | **~0 ms** | Hook thụ động ở `MAIN` world (`page-hook.js`) + `LookaheadCueScheduler` dịch đón đầu `30s` + hủy lô cũ khi tua bằng `AbortController` |
| **Tầng 1** | Âm thanh tab -> **Gemini Live** hoặc **Deepgram Nova Live** | **~350–650 ms** | `Offscreen` `AudioWorklet` (`16 kHz Int16 PCM`) + chốt lượt nói có giới hạn (`Gemini Live`) / ổn định từ khóa LocalAgreement-2 (`Deepgram`) |
| **Tầng 2** | Âm thanh tab -> **Groq Whisper** / **OpenAI Whisper** / **Gemini Flash VAD** | **~700–1300 ms** | `MicroVadSegmenter` cắt đoạn sau khoảng lặng `320ms`, tự chia ở điểm trũng năng lượng (`2400ms` kèm `200ms` overlap) và `120ms` pre-roll |
| **Tầng 3** | Âm thanh tab -> **Local Whisper Companion (`127.0.0.1`)** | **~450–900 ms** | Server Python WebSocket chạy `faster-whisper` (CUDA `int8_float16` hoặc CPU `int8`), Silero VAD và bộ lọc ảo giác |

```mermaid
flowchart LR
    A["Trình phát Video / Iframe"] -->|".vtt / .srt / json3 / TextTracks"| B["page-hook.js (MAIN) & MediaObserver"]
    B -->|"Đón đầu 30s phụ đề"| C["Service Worker & FrameArbiter"]
    A -->|"chrome.tabCapture"| D["Offscreen AudioWorklet (16kHz PCM)"]
    D -->|"1-Hop / Streaming / Micro-VAD"| E["Gemini Live · Deepgram · Groq · OpenAI · Local Companion"]
    C -->|"System Prompt + Từ điển + Cache"| F["Google Free · Gemini Flash · OpenAI-Compatible"]
    E --> C
    F --> C
    C -->|"Chọn đúng 1 frame thắng cuộc"| G["Shadow DOM Cinema HUD + Lịch sử 100 câu"]
```

---

## Cài đặt nhanh

### Cách 1 — Tải bản đóng gói sẵn (Khuyên dùng)
1. Tải `subpulse-extension-v1.2.0.zip` và đối chiếu `SHA256SUMS.txt` tại trang [GitHub Releases](https://github.com/Thanhh2615/subpulse/releases/tag/v1.2.0).
2. Giải nén tệp zip ra một thư mục (ví dụ `subpulse-extension/`).
3. Mở `chrome://extensions` (Chrome) hoặc `edge://extensions` (Edge) và bật **Developer mode**.
4. Chọn **Load unpacked** rồi trỏ vào thư mục vừa giải nén chứa tệp `manifest.json`.
5. Bấm biểu tượng **SubPulse** trên thanh công cụ -> chọn **Cài đặt API**, nhập khóa Gemini / Groq / Deepgram / OpenAI, bấm **Tải model** rồi nhấn **Lưu cài đặt**.

### Cách 2 — Tự build từ mã nguồn

```powershell
git clone https://github.com/Thanhh2615/subpulse.git
cd subpulse
npm ci
npm run build
```

Sau đó bấm **Load unpacked** và chọn thư mục `extension/dist`.

### Kiểm tra & Cập nhật 1-Click ngay trong Extension
- SubPulse tự động kiểm tra bản phát hành mới trên GitHub Releases (`Thanhh2615/subpulse`) và hiện thanh thông báo trên Popup cũng như mục **Cập nhật** trong trang Cài đặt.
- Khi **Local Companion** (`127.0.0.1:8765`) đang chạy và đã cấu hình Bearer Token, bấm **Cập nhật** sẽ tự động tìm thư mục unpacked SubPulse, tải gói `.zip` cùng `SHA256SUMS.txt` từ nguồn HTTPS chính thức, xác thực `SHA-256`, ghi đè an toàn (tự khôi phục nếu có lỗi) rồi tự nạp lại extension.
- Nếu chưa bật Companion, giao diện tự động chuyển sang nút **Tải gói ZIP** trực tiếp từ GitHub Releases.

---

## Phím tắt điều khiển HUD

| Phím tắt | Chức năng |
| :--- | :--- |
| `Alt + T` | Bật / tạm dừng dịch trên tab đang xem |
| `Alt + B` | Bật / tắt dòng phụ đề gốc song ngữ |
| `Alt + H` | Ẩn / hiện nhanh toàn bộ lớp phủ Cinema HUD |
| `Alt + L` | Khóa / mở khóa kéo thả vị trí HUD theo chiều dọc |

---

## Thiết lập Local Whisper Companion (Chạy Offline / GPU)

Hoàn toàn tùy chọn — dùng khi bạn muốn nhận diện giọng nói ngoại tuyến trên máy cá nhân mà không gửi âm thanh lên đám mây:

```powershell
powershell -ExecutionPolicy Bypass -File .\companion\start-companion.ps1
```

Script tự tạo môi trường Python tại `companion/.venv-whisper`, cài `faster-whisper`, sinh token bảo mật lưu ở `%LOCALAPPDATA%\SubPulse\companion_token.txt` và mở WebSocket nội bộ `ws://127.0.0.1:8765/ws/stream`. Xem chi tiết cấu hình CLI, CUDA và giao thức nhị phân tại [docs/LOCAL_COMPANION.md](docs/LOCAL_COMPANION.md).

---

## Kiểm thử & Phát triển

```powershell
npm run typecheck
npm test
npm run build
.\companion\.venv\Scripts\python.exe -m pytest companion/tests -v -c companion/pyproject.toml
```

Để thử nhanh phụ đề mềm `0ms` và chuyển quyền Fullscreen qua `<iframe>`, chạy static server bất kỳ (`npx serve .`) rồi mở `/demo/test-cinema.html`.

---

## Chỉ mục tài liệu kỹ thuật

- [Kiến trúc hệ thống (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)
- [Engine, Model & Tối ưu độ trễ (`docs/ENGINES_AND_LATENCY.md`)](docs/ENGINES_AND_LATENCY.md)
- [Ngữ cảnh, System Prompt & Từ điển (`docs/CONTEXT_AND_PROMPTS.md`)](docs/CONTEXT_AND_PROMPTS.md)
- [Cài đặt Local Whisper Companion (`docs/LOCAL_COMPANION.md`)](docs/LOCAL_COMPANION.md)
- [Xử lý sự cố thường gặp (`docs/TROUBLESHOOTING.md`)](docs/TROUBLESHOOTING.md)
- [Bảo mật (`SECURITY.md`)](SECURITY.md) · [Lịch sử phiên bản (`CHANGELOG.md`)](CHANGELOG.md) · [Giấy phép MIT (`LICENSE`)](LICENSE)
