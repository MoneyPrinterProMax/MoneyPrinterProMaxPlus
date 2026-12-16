import { AppButton } from "../../../components/ui/AppButton";
import { AppDialog } from "../../../components/ui/AppDialog";
import { formatDateTime } from "../../../shared/dateTime";
import { VI } from "../../../shared/i18n";

interface TaskDeleteDialogProps {
  open: boolean;
  taskId: string | null;
  taskTitle?: string;
  publishedAt?: number | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (taskId: string) => void;
}

export function TaskDeleteDialog({
  open,
  taskId,
  taskTitle,
  publishedAt,
  busy,
  onClose,
  onConfirm,
}: TaskDeleteDialogProps) {
  const displayTitle = taskTitle && taskTitle !== "-" ? taskTitle : "tác vụ này";
  const timeText = publishedAt ? formatDateTime(publishedAt) : "";
  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="sm"
      title="Xóa tác vụ"
      footer={
        <>
          <AppButton variant="secondary" disabled={busy} onClick={onClose}>
            {VI.cancelBtn}
          </AppButton>
          <AppButton
            variant="danger"
            loading={busy}
            onClick={() => {
              if (taskId) onConfirm(taskId);
            }}
          >
            {VI.deleteBtn}
          </AppButton>
        </>
      }
    >
      <p className="m-0 text-[13px] leading-relaxed text-foreground">
        Bạn có chắc muốn xóa <span className="font-semibold">{displayTitle}</span>
        {timeText && timeText !== "-" ? (
          <span className="text-muted-foreground tabular-nums"> ({timeText})</span>
        ) : null}{" "}
        và toàn bộ tệp tạm liên quan không?
      </p>
    </AppDialog>
  );
}
