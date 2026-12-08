import type { AppBadgeVariant } from "../../../components/ui/AppBadge";
import { VI } from "../../../shared/i18n";

export function getTaskStateBadge(state: number): { variant: AppBadgeVariant; label: string } {
  if (state === 1) {
    return { variant: "success", label: VI.statusDone };
  }
  if (state === -1) {
    return { variant: "danger", label: VI.statusFailed };
  }
  return { variant: "warning", label: VI.statusProcessing };
}
