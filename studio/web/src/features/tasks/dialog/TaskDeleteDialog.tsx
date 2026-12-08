import { AppButton } from "../../../components/ui/AppButton";
import { AppDialog } from "../../../components/ui/AppDialog";
import { type Locale, MESSAGES } from "../../../shared/i18n";

interface TaskDeleteDialogProps {
  open: boolean;
  taskId: string | null;
  locale: Locale;
  busy: boolean;
  onClose: () => void;
  onConfirm: (taskId: string) => void;
}

export function TaskDeleteDialog({
  open,
  taskId,
  locale,
  busy,
  onClose,
  onConfirm,
}: TaskDeleteDialogProps) {
  const t = MESSAGES[locale];

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="sm"
      title={locale === "vi" ? "Xóa tác vụ" : "Delete task"}
      footer={
        <>
          <AppButton variant="secondary" disabled={busy} onClick={onClose}>
            {t.cancelBtn}
          </AppButton>
          <AppButton
            variant="danger"
            loading={busy}
            onClick={() => {
              if (taskId) onConfirm(taskId);
            }}
          >
            {t.deleteBtn}
          </AppButton>
        </>
      }
    >
      <p className="m-0 text-xs text-foreground">
        {locale === "vi"
          ? `Xóa tác vụ ${taskId ?? ""} và tệp tạm của tác vụ này?`
          : `Delete task ${taskId ?? ""} and its generated files?`}
      </p>
    </AppDialog>
  );
}
