# MoneyPrinterProMaxPlus (MPPMP) - Product & UI Audit Criteria

## 1. Sản phẩm & Người dùng
- **Bản chất:** Web/PWA + Thin-Client Desktop Studio sản xuất video tự động hướng **MCP Agent** kết hợp thao tác trực tiếp trên máy tính và điện thoại (`Agent | Dự án | Nguyên liệu | Lịch sử | Cài đặt`).
- **Ngôn ngữ giao diện:** 100% tiếng Việt trực tiếp trong component (không xây hệ thống đa ngôn ngữ i18n cho UI web), văn phong tối giản, không dùng dấu ngoặc kép thừa, tiêu đề <= 6 từ, nhãn điều khiển <= 4 từ.

## 2. Tiêu chí Đa loại Video & Đa Tỷ lệ Khung hình (`9:16` · `16:9` · `1:1`)
Mọi đợt thiết kế hoặc audit UI phải kiểm tra đầy đủ 3 nhánh sản xuất video:
1. **AI Storyboard / Flow song ngữ (`CanvasEditorPage` - `Thẻ`, `Node`, `NLE`):**
   - Hỗ trợ cả chế độ chạy `Đồng loạt` (`parallel`, KOC Review / Kiến thức) và `Nối khung` (`chained`, Timelapse ASMR 3 hồi `Slow + Macro -> Hyper-Timelapse -> Slow + Macro`).
   - Trên mobile (`<768px`) mặc định mở `Thẻ cảnh` (`FlowManualDeck`) kèm xem ảnh `Khung đầu / Khung cuối`, copy prompt 1 chạm và nạp loạt clip.
2. **Dựng nhanh Stock / TTS / Phụ đề Video có sẵn (`StudioPage`):**
   - Có lối vào trực tiếp từ danh sách Video của Dự án (`Stock · Phụ đề`) và từ Lịch sử (`Tạo bản mới từ đây`) cho nhu cầu ghép kho Pexels/Pixabay hoặc tải video có sẵn lên chèn phụ đề, dịch, lồng tiếng.
3. **Nhất quán Tỷ lệ & Vùng an toàn (Safe Zone):**
   - Bộ chọn tỷ lệ (`9:16`, `16:9`, `1:1`) và chế độ chạy luôn chỉnh được trên điện thoại.
   - Khung xem thử (`FlowFullPreviewDialog`, `FlowManualDeck`, `StageCanvasPanel`) co giãn đúng tỷ lệ thực, đặt phụ đề nằm trong khung video (không trôi vào dải đen letterbox).
   - Video dọc `9:16` trên Stage có lớp phủ **Universal Cross-Post Safe Zone** (Trên `14.1%`, Dưới `35%`, Phải `17.6%`, Trái `6.5%`) tránh vùng bị UI TikTok, YouTube Shorts và Facebook Reels che khuất.

## 3. Tiêu chí Đăng tải Đa nền tảng
1. **Đa kênh mở rộng (API trực tiếp + Chia sẻ nhanh di động):**
   - Kênh API chính thức: **YouTube Data API v3** (Shorts & Long-form) và **Facebook Graph API v26.0** (tự động phân luồng **Reels** cho video dọc `9:16` `3-90s` hoặc **Video Fanpage**).
   - Kênh di động bổ trợ: Khối **Chia sẻ nhanh TikTok · IG Reels** sinh caption đúng chuẩn từng nền tảng, sao chép 1 chạm, tải MP4 hoặc gửi qua `navigator.share` trên điện thoại.
   - Không khóa cứng nhãn nền tảng bằng biểu thức 2 nhánh `YT/FB`; luôn tra cứu qua bảng định danh nền tảng mở rộng.
2. **Toàn vẹn Bản nháp MCP & Metadata theo từng kênh:**
   - Khi mở bản nháp do MCP chuẩn bị (`publish_draft`), tuyệt đối giữ nguyên danh sách kênh, quyền hiển thị và định dạng của bản nháp.
   - Hiển thị đầy đủ tiêu đề (kèm bộ đếm `<=100` ký tự), mô tả, thẻ tag YouTube và tùy chọn ghi đè caption riêng cho Facebook (`platform_overrides`).
   - Có thẻ **Preflight** kiểm tra tỷ lệ/thời lượng trước khi bấm đăng và nút **Thử lại** riêng cho từng kênh bị lỗi mà không đăng trùng lên kênh đã thành công.

## 4. Tiêu chuẩn Mobile PWA bắt buộc
- Dùng chung nguồn token `studio/web/src/styles/tokens.css` (`--ctrl-*-h`, `--fs-*`, `--r-*`, `--sp-*`): mọi `<input>`, `AppTextarea`, `AppDropdown`, `AppButton` và `AppTabs` dùng `14px` (`md`) / `13px` (`sm`) trên mobile và `13px` (`md`) / `12px` (`sm`) trên desktop, toàn bộ `<label>` dùng `--fs-label` (`13px` mobile / `12px` desktop), riêng iOS WebKit áp `@supports (-webkit-touch-callout: none)` giữ `>= 16px` khi focus để chặn Safari auto-zoom mà không làm phình ô nhập trên Android.
- Vùng chạm điều khiển trên mobile `36-44px` (`--ctrl-sm-h`/`--ctrl-md-h`/`--ctrl-lg-h`), tối thiểu `>=24x24px` (WCAG 2.2 AA SC 2.5.8).
- Bảng nhiều cột (`Video`, `Lịch sử`) tự chuyển sang danh sách thẻ dọc dưới `768px`, không bắt cuộn ngang để bấm thao tác chính.
- `Toaster` neo phía trên thanh điều hướng đáy + `env(safe-area-inset-bottom)`; bề mặt kéo thả (`Stage`, `NLE`, `Node`) gắn `touch-action: none` và xử lý `pointercancel`.
