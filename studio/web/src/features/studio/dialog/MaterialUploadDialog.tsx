import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BookmarkPlus, Upload } from "lucide-react";
import { useState } from "react";
import { AppButton } from "../../../components/ui/AppButton";
import { AppDialog } from "../../../components/ui/AppDialog";
import { AppTabs } from "../../../components/ui/AppTabs";
import {
  fetchCatalogs,
  fetchLocalMaterials,
  promoteMaterialToIngredient,
  uploadBgmFile,
  uploadMaterialFile,
} from "../../../shared/api";
import { VI } from "../../../shared/i18n";
import { toast } from "../../../shared/toastStore";

interface MaterialUploadDialogProps {
  open: boolean;
  activeProjectId?: string;
  onClose: () => void;
  onUploaded: (kind: "material" | "bgm", file: string) => void;
}

export function MaterialUploadDialog({
  open,
  activeProjectId = "default",
  onClose,
  onUploaded,
}: MaterialUploadDialogProps) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<"material" | "bgm">("material");
  const [busy, setBusy] = useState(false);
  const [promotingFile, setPromotingFile] = useState<string | null>(null);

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
        await queryClient.invalidateQueries({ queryKey: ["studio-catalogs"] });
      }
      toast.success("Đã tải lên tệp thành công");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải lên thất bại");
    } finally {
      setBusy(false);
      event.target.value = "";
    }
  }

  async function handlePromoteMaterial(file: string, displayName: string) {
    setPromotingFile(file);
    try {
      await promoteMaterialToIngredient({
        source_type: "local_material",
        filename: file,
        name: displayName.replace(/\.[^.]+$/, ""),
        project_id: activeProjectId,
      });
      await queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
      await queryClient.invalidateQueries({ queryKey: ["studio-bootstrap"] });
      toast.success("Đã lưu thành nguyên liệu");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể lưu nguyên liệu");
    } finally {
      setPromotingFile(null);
    }
  }

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      title="Tải lên tư liệu"
      footer={
        <AppButton variant="secondary" onClick={onClose}>
          {VI.closeLabel}
        </AppButton>
      }
    >
      <div className="flex flex-col gap-4">
        <AppTabs
          value={tab}
          onChange={setTab}
          items={[
            { key: "material", label: "Video hoặc Ảnh" },
            { key: "bgm", label: "Nhạc nền" },
          ]}
        />

        <label className="ui-transition flex cursor-pointer flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed border-border-strong bg-muted p-6 text-[13px] font-medium text-foreground hover:border-primary hover:bg-secondary">
          <Upload className="size-5 text-muted-foreground" />
          <span>{busy ? "Đang tải lên..." : "Chọn tệp từ máy"}</span>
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
          <div className="max-h-48 overflow-y-auto rounded-[8px] border border-border">
            {(materialsQuery.data?.files ?? []).length === 0 ? (
              <p className="m-0 p-3 text-xs text-muted-foreground">Chưa có tư liệu nào</p>
            ) : (
              <ul className="m-0 list-none divide-y divide-border p-0 text-xs">
                {(materialsQuery.data?.files ?? []).map((item) => (
                  <li
                    key={item.file}
                    className="flex items-center justify-between gap-2 px-3 py-2 tabular-nums"
                  >
                    <span className="truncate font-medium text-foreground">{item.name}</span>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-muted-foreground">
                        {(item.size / (1024 * 1024)).toFixed(2)} MB
                      </span>
                      <AppButton
                        size="sm"
                        variant="ghost"
                        title={VI.saveAsIngredientBtn}
                        aria-label={`${VI.saveAsIngredientBtn} ${item.name}`}
                        loading={promotingFile === item.file}
                        iconLeft={<BookmarkPlus className="size-3.5" />}
                        onClick={() => void handlePromoteMaterial(item.file, item.name)}
                      />
                    </div>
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
