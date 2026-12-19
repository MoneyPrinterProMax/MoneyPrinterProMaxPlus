# MoneyPrinterProMaxPlus (MPPMP) - Product & UI Audit Criteria

## 1. Sản phẩm & Người dùng
- **Bản chất:** Web/PWA + Thin-Client Desktop Studio sản xuất video tự động hướng **MCP Agent** kết hợp thao tác trực tiếp trên máy tính và điện thoại (`Agent | Dự án | Nguyên liệu | Lịch sử | Cài đặt`).
- **Ngôn ngữ giao diện:** 100% tiếng Việt trực tiếp trong component (không xây hệ thống đa ngôn ngữ i18n cho UI web), văn phong tối giản, không dùng dấu ngoặc kép thừa, tiêu đề <= 6 từ, nhãn điều khiển <= 4 từ.

## 2. Tiêu chí Đa loại Video & Đa Tỷ lệ Khung hình (`9:16` · `16:9` · `1:1`)
Mọi đợt thiết kế hoặc audit UI phải kiểm tra đầy đủ 3 nhánh sản xuất video:
1. **AI Storyboard / Flow song ngữ (`CanvasEditorPage` - Sơ đồ Node):**
   - Hỗ trợ cả chế độ chạy `Đồng loạt` (`parallel`, KOC Review / Kiến thức) và `Nối khung` (`chained`, Timelapse ASMR 3 hồi `Slow + Macro -> Hyper-Timelapse -> Slow + Macro`).
   - Hiển thị sơ đồ 2D Node trên desktop (`>=768px`) và danh sách Node dọc trên mobile (`<768px`), đi kèm `FlowSettingsSidebar` (bên trái desktop, drawer trên mobile) hỗ trợ xem ảnh `Khung đầu / Khung cuối`, copy prompt 1 chạm, nạp clip từng cảnh / `Nạp loạt clip` (tự xếp tiền tố `S01..SN` và cũ -> mới `lastModified`, mở modal xem thumbnail + sắp xếp nhanh + kéo thả cảm ứng đổi vị trí trước khi tải) và `Xuất MP4`.
2. **Quản lý tư liệu thủ công Google Flow (`IngredientsPage`):**
   - Hỗ trợ tải clip/ảnh/nhạc nền (`Tải tư liệu` / `Tải nhạc mới`), gắn nhãn trạng thái, sao chép prompt khóa hình ảnh và chuyển đổi tư liệu thành Nguyên liệu dùng cho luồng Flow.
3. **Nhất quán Tỷ lệ khung hình:**
   - Bộ chọn tỷ lệ (`9:16`, `16:9`, `1:1`) và chế độ chạy luôn chỉnh được trên điện thoại.
   - Khung xem thử (`FlowFullPreviewDialog`) co giãn đúng tỷ lệ thực, đặt phụ đề nằm trong khung video (không trôi vào dải đen letterbox).

## 3. Tiêu chí Đăng tải Đa nền tảng
1. **Phân cấp 3 tầng kênh đăng (Hệ thống -> Dự án -> Video):**
   - **Cài đặt hệ thống (`Cài đặt -> Đăng tải`):** Chỉ thêm/gỡ danh sách kênh YouTube (`youtube.channels[]` qua OAuth `select_account`) và Fanpage Facebook (`facebook.pages[]`) kèm khóa GCP/App; bỏ hoàn toàn chọn kênh mặc định hay quyền hiển thị/định dạng dùng chung.
   - **Cấp Dự án (`Thiết lập dự án`):** Gán `youtube_channel_id`, `facebook_page_id`, `youtube_privacy`, `facebook_mode`, `default_description` và `default_hashtags` trên `social_defaults` của từng dự án (tự suy diễn khi hệ thống chỉ có 1 kênh hoặc 1 Fanpage).
   - **Cấp Video (`PublishVideoDialog`):** Hiển thị thẻ kênh YouTube và Fanpage dạng chỉ đọc theo dự án (kèm nút `Gán kênh` / `Mở cài đặt` nếu chưa gán khi có nhiều kênh), không cho đổi kênh/Fanpage/quyền/định dạng ở từng video.
2. **Đa kênh mở rộng (API trực tiếp + Chia sẻ nhanh di động):**
   - Kênh API chính thức: **YouTube Data API v3** (Shorts & Long-form) và **Facebook Graph API v26.0** (tự động phân luồng **Reels** cho video dọc `9:16` `3-90s` hoặc **Video Fanpage**).
   - Kênh di động bổ trợ: Khối **Chia sẻ nhanh TikTok · IG Reels** lấy nội dung từ nháp MCP hoặc tiêu đề/mô tả hiện có, sao chép 1 chạm, tải MP4 hoặc gửi qua `navigator.share` trên điện thoại.
   - Không khóa cứng nhãn nền tảng bằng biểu thức 2 nhánh `YT/FB`; luôn tra cứu qua bảng định danh nền tảng mở rộng.
3. **Toàn vẹn Bản nháp MCP & Metadata theo từng kênh:**
   - Khi mở bản nháp do MCP chuẩn bị (`publish_draft`), giữ nguyên danh sách kênh và metadata copy riêng từng kênh từ bản nháp, trong khi kênh YouTube/Fanpage thực tế giải quyết theo `social_defaults` của dự án.
   - Hiển thị đầy đủ tiêu đề (kèm bộ đếm `<=100` ký tự), mô tả, thẻ tag YouTube và tùy chọn ghi đè caption riêng cho Facebook (`platform_overrides`).
   - Có thẻ **Preflight** kiểm tra tỷ lệ/thời lượng trước khi bấm đăng và nút **Thử lại** riêng cho từng kênh bị lỗi mà không đăng trùng lên kênh đã thành công.

## 4. Tiêu chuẩn Mobile PWA bắt buộc
- Dùng chung nguồn token `studio/web/src/styles/tokens.css` (`--ctrl-*-h`, `--fs-*`, `--r-*`, `--sp-*`): mọi `<input>`, `AppTextarea`, `AppDropdown`, `AppButton` và `AppTabs` dùng `14px` (`md`) / `13px` (`sm`) trên mobile và `13px` (`md`) / `12px` (`sm`) trên desktop, toàn bộ `<label>` dùng `--fs-label` (`13px` mobile / `12px` desktop), riêng iOS WebKit áp `@supports (-webkit-touch-callout: none)` giữ `>= 16px` khi focus để chặn Safari auto-zoom mà không làm phình ô nhập trên Android.
- Vùng chạm điều khiển trên mobile `36-44px` (`--ctrl-sm-h`/`--ctrl-md-h`/`--ctrl-lg-h`), tối thiểu `>=24x24px` (WCAG 2.2 AA SC 2.5.8).
- Bảng nhiều cột (`Video`, `Lịch sử`) tự chuyển sang danh sách thẻ dọc dưới `768px`, không bắt cuộn ngang để bấm thao tác chính.
- `Toaster` neo phía trên thanh điều hướng đáy + `env(safe-area-inset-bottom)`; bề mặt kéo thả (`Node`) gắn `touch-action: none` và xử lý `pointercancel`.
