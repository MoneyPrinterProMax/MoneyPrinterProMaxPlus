import type { AppBadgeVariant } from "../../../components/ui/AppBadge";
import type { Locale } from "../../../shared/i18n";

export function getTaskStateBadge(
  state: number,
  locale: Locale,
): { variant: AppBadgeVariant; label: string } {
  if (state === 1) {
    return { variant: "success", label: locale === "vi" ? "Hoàn tất" : "Complete" };
  }
  if (state === -1) {
    return { variant: "danger", label: locale === "vi" ? "Lỗi" : "Failed" };
  }
  return { variant: "warning", label: locale === "vi" ? "Đang xử lý" : "Processing" };
}
