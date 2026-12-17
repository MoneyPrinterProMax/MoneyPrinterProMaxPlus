import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import {
  syncSocialPublishStatus,
  type TaskProjectLink,
  type TaskStatusRecord,
} from "../../shared/api";
import { collectTaskIdsNeedingAutoSync } from "./utils/taskStatus";

const CLIENT_RETRY_COOLDOWN_MS = 60_000;

export function useAutoSyncPublishStatus(
  serverId: string,
  tasks: readonly TaskStatusRecord[],
  links: Record<string, TaskProjectLink>,
) {
  const queryClient = useQueryClient();
  const lastAttemptRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const dueIds = collectTaskIdsNeedingAutoSync(tasks, links);
    if (dueIds.length === 0) return;
    const nowMs = Date.now();
    const toSync = dueIds.filter((tid) => {
      const key = `${serverId}:${tid}`;
      const prev = lastAttemptRef.current.get(key) ?? 0;
      return nowMs - prev >= CLIENT_RETRY_COOLDOWN_MS;
    });
    if (toSync.length === 0) return;
    for (const tid of toSync) {
      lastAttemptRef.current.set(`${serverId}:${tid}`, nowMs);
    }
    let cancelled = false;
    void Promise.resolve(syncSocialPublishStatus({ task_ids: toSync, force: false }))
      .then((res) => {
        if (cancelled || !res?.updated_count) return;
        void queryClient.invalidateQueries({ queryKey: ["tasks-list"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-task-links"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-task-live"] });
        void queryClient.invalidateQueries({ queryKey: ["studio-social-analytics"] });
      })
      .catch(() => {
        // Background sync fails softly without blocking or spamming the UI.
      });
    return () => {
      cancelled = true;
    };
  }, [serverId, tasks, links, queryClient]);
}
