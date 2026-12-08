import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { useState } from "react";
import { AppButton } from "../../../components/ui/AppButton";
import { AppDialog } from "../../../components/ui/AppDialog";
import { AppTabs } from "../../../components/ui/AppTabs";
import {
  fetchCatalogs,
  fetchLocalMaterials,
  uploadBgmFile,
  uploadMaterialFile,
} from "../../../shared/api";
import type { Locale } from "../../../shared/i18n";
import { toast } from "../../../shared/toastStore";

interface MaterialUploadDialogProps {
  open: boolean;
  locale: Locale;
  onClose: () => void;
  onUploaded: (kind: "material" | "bgm", file: string) => void;
}

export function MaterialUploadDialog({
  open,
  locale,
  onClose,
  onUploaded,
}: MaterialUploadDialogProps) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<"material" | "bgm">("material");
  const [busy, setBusy] = useState(false);

  const materialsQuery = useQuery({
    queryKey: ["local-materials"],
    queryFn: fetchLocalMaterials,
    enabled: open && tab === "material",
  });

  async function handleFileSelect(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy(true);
    try {
      if (tab === "material") {
        const res = await uploadMaterialFile(file);
        onUploaded("material", res.file);
        await materialsQuery.refetch();
      } else {
        const res = await uploadBgmFile(file);
        onUploaded("bgm", res.file);
        const refreshed = await fetchCatalogs(true);
        queryClient.setQueryData(["studio-catalogs"], refreshed);
      }
      toast.success(locale === "vi" ? "Đã tải lên tệp thành công" : "Upload complete");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setBusy(false);
      event.target.value = "";
    }
  }

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      title={locale === "vi" ? "Tải lên tư liệu cục bộ" : "Upload local media"}
      footer={
        <AppButton variant="secondary" onClick={onClose}>
          {locale === "vi" ? "Đóng" : "Close"}
        </AppButton>
      }
    >
      <div className="flex flex-col gap-3">
        <AppTabs
          value={tab}
          onChange={setTab}
          items={[
            { key: "material", label: locale === "vi" ? "Video / Ảnh" : "Video / Image" },
            { key: "bgm", label: locale === "vi" ? "Nhạc nền" : "Background music" },
          ]}
        />

        <label className="flex cursor-pointer items-center justify-center gap-2 rounded-[3px] border-2 border-dashed border-border-strong bg-muted p-4 text-xs font-bold hover:border-sign-yellow">
          <Upload className="size-4" />
          <span>
            {busy
              ? locale === "vi"
                ? "Đang tải lên..."
                : "Uploading..."
              : locale === "vi"
                ? "Chọn tệp từ máy"
                : "Choose file"}
          </span>
          <input
            type="file"
            disabled={busy}
            accept={
              tab === "material"
                ? ".mp4,.mov,.mkv,.webm,.jpg,.jpeg,.png"
                : ".mp3,.m4a,.aac,.wav,.flac,.ogg"
            }
            onChange={handleFileSelect}
            className="hidden"
          />
        </label>

        {tab === "material" && (
          <div className="max-h-48 overflow-y-auto rounded-[3px] border border-border">
            {(materialsQuery.data?.files ?? []).length === 0 ? (
              <p className="m-0 p-2.5 text-xs text-muted-foreground">
                {locale === "vi" ? "Chưa có tư liệu cục bộ" : "No local materials yet"}
              </p>
            ) : (
              <ul className="m-0 list-none divide-y divide-border p-0 text-xs">
                {(materialsQuery.data?.files ?? []).map((item) => (
                  <li
                    key={item.file}
                    className="flex items-center justify-between px-2.5 py-1.5 tabular-nums"
                  >
                    <span className="truncate font-medium">{item.name}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {(item.size / (1024 * 1024)).toFixed(2)} MB
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </AppDialog>
  );
}
