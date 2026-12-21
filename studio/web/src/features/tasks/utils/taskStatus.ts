import type { AppBadgeVariant } from "../../../components/ui/AppBadge";
import type {
  CrossPostPlatformResult,
  PublishDraft,
  TaskProjectLink,
  TaskStatusRecord,
} from "../../../shared/api";
import { VI } from "../../../shared/i18n";
import { formatShortScheduleVi } from "./publishPlatforms";

export function getTaskStateBadge(state: number): { variant: AppBadgeVariant; label: string } {
  if (state === 1) {
    return { variant: "success", label: VI.statusDone };
  }
  if (state === -1) {
    return { variant: "danger", label: VI.statusFailed };
  }
  return { variant: "warning", label: VI.statusProcessing };
}

export function resolvePlatformEntryBadge(entry: CrossPostPlatformResult): {
  label: string;
  variant: AppBadgeVariant;
} {
  if (!entry.success) {
    return { label: "Thất bại", variant: "danger" };
  }
  if (entry.remote_status === "removed") {
    return { label: "Đã gỡ", variant: "danger" };
  }
  if (entry.remote_status === "private") {
    return { label: "Riêng tư", variant: "neutral" };
  }
  if (
    entry.remote_status === "scheduled" ||
    (!entry.remote_status && Boolean(entry.scheduled_at))
  ) {
    return { label: "Đã hẹn giờ", variant: "success" };
  }
  if (entry.remote_status === "published") {
    return { label: "Đã đăng", variant: "success" };
  }
  return { label: "Hoàn tất", variant: "success" };
}

export function isTaskStillScheduled(
  task?: TaskStatusRecord | null,
  draft?: PublishDraft | null,
): string {
  const successEntries = (task?.cross_post_results ?? []).filter((e) => e.success);
  if (successEntries.length > 0 && successEntries.every((e) => Boolean(e.remote_status))) {
    const scheduledEntries = successEntries.filter((e) => e.remote_status === "scheduled");
    if (scheduledEntries.length === 0) return "";
    const scheduledTimes = scheduledEntries
      .map((e) => String(e.scheduled_at || "").trim())
      .filter(Boolean)
      .sort();
    return (
      scheduledTimes[0] ||
      String(task?.cross_post_scheduled_at || draft?.scheduled_at || "").trim() ||
      "scheduled"
    );
  }
  if (task?.cross_post_scheduled_at) {
    return String(task.cross_post_scheduled_at).trim();
  }
  if (draft?.approval_state === "scheduled") {
    return String(draft.scheduled_at || "").trim() || "scheduled";
  }
  return "";
}

export function resolveTaskPublishBadge(
  task?: TaskStatusRecord | null,
  draft?: PublishDraft | null,
  opts?: { includeScheduleTime?: boolean; completeFallbackLabel?: string },
): {
  label: string;
  variant: AppBadgeVariant;
  isPublished: boolean;
  hasDraftToReview: boolean;
} | null {
  const successEntries = (task?.cross_post_results ?? []).filter((e) => e.success);
  if (task?.cross_post_state === "complete" || successEntries.length > 0) {
    const removedCount = successEntries.filter((e) => e.remote_status === "removed").length;
    const privateCount = successEntries.filter((e) => e.remote_status === "private").length;
    const publishedCount = successEntries.filter((e) => e.remote_status === "published").length;
    if (successEntries.length > 0 && removedCount === successEntries.length) {
      return {
        label: "Đã gỡ trên kênh",
        variant: "danger",
        isPublished: false,
        hasDraftToReview: false,
      };
    }
    if (publishedCount > 0 && removedCount > 0) {
      return {
        label: `Đã đăng ${publishedCount}/${successEntries.length}`,
        variant: "warning",
        isPublished: true,
        hasDraftToReview: false,
      };
    }
    const schedIso = isTaskStillScheduled(task, draft);
    if (schedIso) {
      const label =
        opts?.includeScheduleTime && schedIso !== "scheduled"
          ? `Đã hẹn ${formatShortScheduleVi(schedIso)}`
          : "Đã hẹn giờ";
      return {
        label,
        variant: "success",
        isPublished: true,
        hasDraftToReview: false,
      };
    }
    if (successEntries.length > 0 && privateCount === successEntries.length) {
      return {
        label: "Riêng tư",
        variant: "neutral",
        isPublished: true,
        hasDraftToReview: false,
      };
    }
    return {
      label: opts?.completeFallbackLabel ?? "Đã đăng",
      variant: "success",
      isPublished: true,
      hasDraftToReview: false,
    };
  }
  if (task?.cross_post_state === "processing" || task?.cross_post_state === "pending") {
    return {
      label: "Đang đăng",
      variant: "warning",
      isPublished: false,
      hasDraftToReview: false,
    };
  }
  if (task?.cross_post_state === "failed") {
    return {
      label: "Lỗi đăng",
      variant: "danger",
      isPublished: false,
      hasDraftToReview: false,
    };
  }
  if (draft?.approval_state === "approved") {
    return {
      label: "Đã duyệt chờ hẹn",
      variant: "outline",
      isPublished: false,
      hasDraftToReview: false,
    };
  }
  if (draft?.approval_state === "published") {
    return {
      label: "Đã đăng",
      variant: "success",
      isPublished: true,
      hasDraftToReview: false,
    };
  }
  if (draft) {
    return {
      label: draft.scheduled_at
        ? `Nháp hẹn ${formatShortScheduleVi(draft.scheduled_at)}`
        : "Chờ duyệt",
      variant: "default",
      isPublished: false,
      hasDraftToReview: true,
    };
  }
  return null;
}

export function collectTaskIdsNeedingAutoSync(
  tasks: readonly TaskStatusRecord[],
  links: Record<string, TaskProjectLink>,
  nowMs = Date.now(),
): string[] {
  const nowSec = nowMs / 1000;
  const due: string[] = [];
  for (const task of tasks) {
    if (task.cross_post_state === "pending" || task.cross_post_state === "processing") {
      continue;
    }
    const hasRemoteVid = (task.cross_post_results ?? []).some(
      (e) =>
        e.success && (e.platform === "youtube" || e.platform === "facebook") && Boolean(e.video_id),
    );
    if (!hasRemoteVid) continue;
    const schedIso = isTaskStillScheduled(task, links[task.task_id]?.publish_draft);
    const hasPendingComment = (task.cross_post_results ?? []).some(
      (e) =>
        e.success &&
        (e.platform === "youtube" || e.platform === "facebook") &&
        e.first_comment_status === "pending" &&
        e.remote_status !== "private" &&
        e.remote_status !== "removed",
    );
    if (!schedIso && !hasPendingComment) continue;
    const schedMs = schedIso && schedIso !== "scheduled" ? Date.parse(schedIso) : 0;
    const isOverdue =
      hasPendingComment || (!Number.isNaN(schedMs) && schedMs > 0 && schedMs <= nowMs);
    const lastSynced = Number(task.cross_post_synced_at ?? 0);
    const minAge = isOverdue ? 60 : 300;
    if (lastSynced <= 0 || nowSec - lastSynced >= minAge) {
      due.push(task.task_id);
      if (due.length >= 20) break;
    }
  }
  return due;
}
