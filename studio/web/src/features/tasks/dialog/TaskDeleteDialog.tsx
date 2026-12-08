import { AppButton } from "../../../components/ui/AppButton";
import { AppDialog } from "../../../components/ui/AppDialog";
import { VI } from "../../../shared/i18n";

interface TaskDeleteDialogProps {
  open: boolean;
  taskId: string | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (taskId: string) => void;
}

export function TaskDeleteDialog({
  open,
  taskId,
  busy,
  onClose,
  onConfirm,
}: TaskDeleteDialogProps) {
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
        Bạn có chắc muốn xóa tác vụ <span className="font-mono text-xs">{taskId ?? ""}</span> và
        toàn bộ tệp tạm liên quan không?
      </p>
    </AppDialog>
  );
}
