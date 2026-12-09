import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Trash2, Upload, X } from "lucide-react";
import { useEffect, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppDropdown, type DropdownOption } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import {
  type CatalogsResponse,
  createIngredient,
  deleteIngredientAsset,
  fetchLocalMaterials,
  type IngredientAsset,
  type IngredientKind,
  type IngredientScope,
  patchIngredient,
  type StudioIngredient,
  uploadIngredientAsset,
  uploadMaterialFile,
} from "../../shared/api";
import { INGREDIENT_KIND_VI, INGREDIENT_SCOPE_VI, VI } from "../../shared/i18n";
import { type BackendInfo, getBackendInfo, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";

interface IngredientDialogProps {
  open: boolean;
  ingredient: StudioIngredient | null;
  activeProjectId: string;
  catalogs?: CatalogsResponse;
  onClose: () => void;
  onSaved: (ingredient: StudioIngredient) => void;
}

const KIND_OPTIONS: DropdownOption<IngredientKind>[] = [
  { value: "character", label: INGREDIENT_KIND_VI.character },
  { value: "location", label: INGREDIENT_KIND_VI.location },
  { value: "product", label: INGREDIENT_KIND_VI.product },
  { value: "footage", label: INGREDIENT_KIND_VI.footage },
  { value: "audio", label: INGREDIENT_KIND_VI.audio },
];

const SCOPE_OPTIONS: DropdownOption<IngredientScope>[] = [
  { value: "project", label: INGREDIENT_SCOPE_VI.project },
  { value: "global", label: INGREDIENT_SCOPE_VI.global },
];

export function IngredientDialog({
  open,
  ingredient,
  activeProjectId,
  catalogs,
  onClose,
  onSaved,
}: IngredientDialogProps) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [tag, setTag] = useState("");
  const [kind, setKind] = useState<IngredientKind>("character");
  const [scope, setScope] = useState<IngredientScope>("project");
  const [anchorPrompt, setAnchorPrompt] = useState("");
  const [factsText, setFactsText] = useState("");
  const [voiceName, setVoiceName] = useState("");
  const [bgmFile, setBgmFile] = useState("");
  const [localFiles, setLocalFiles] = useState<string[]>([]);
  const [assets, setAssets] = useState<IngredientAsset[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [pendingImages, setPendingImages] = useState<Array<{ file: File; previewUrl: string }>>([]);
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const needsLocalFiles = open && (kind === "footage" || kind === "product");
  const localMaterialsQuery = useQuery({
    queryKey: ["local-materials-ing-dialog"],
    queryFn: fetchLocalMaterials,
    enabled: needsLocalFiles,
  });

  useEffect(() => {
    if (!open) return;
    void getBackendInfo().then(setBackendInfo);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setPendingImages((prev) => {
        for (const item of prev) URL.revokeObjectURL(item.previewUrl);
        return [];
      });
      return;
    }
    if (ingredient) {
      setName(ingredient.name);
      setTag(ingredient.tag);
      setKind(ingredient.kind);
      setScope(ingredient.scope);
      setAnchorPrompt(ingredient.anchor_prompt);
      setFactsText(ingredient.facts.join("\n"));
      setVoiceName(ingredient.voice_name);
      setBgmFile(ingredient.bgm_file);
      setLocalFiles(ingredient.local_material_files);
      setAssets(ingredient.reference_assets);
      setWarnings(ingredient.quality_warnings);
    } else {
      setName("");
      setTag("");
      setKind("character");
      setScope("project");
      setAnchorPrompt("");
      setFactsText("");
      setVoiceName("");
      setBgmFile("");
      setLocalFiles([]);
      setAssets([]);
      setWarnings([]);
    }
  }, [open, ingredient]);

  const voiceOptions: DropdownOption<string>[] = [
    { value: "", label: "Theo cấu hình dự án" },
    ...(catalogs?.voice_groups ?? []).flatMap((g) =>
      g.voices.map((v) => ({ value: v, label: v, description: g.label })),
    ),
  ];

  const bgmOptions: DropdownOption<string>[] = [
    { value: "", label: "Theo cấu hình dự án" },
    ...(catalogs?.bgm_files ?? []).map((b) => ({ value: b.file, label: b.name })),
  ];

  async function handleImagePicked(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length === 0) return;

    if (!ingredient) {
      setPendingImages((prev) => {
        const remainingSlots = Math.max(0, 4 - prev.length);
        const added = files.slice(0, remainingSlots).map((file) => ({
          file,
          previewUrl: URL.createObjectURL(file),
        }));
        return [...prev, ...added];
      });
      return;
    }

    setBusy(true);
    try {
      let latest = ingredient;
      for (const file of files) {
        if (latest.reference_assets.length >= 4) break;
        const res = await uploadIngredientAsset(latest.id, file);
        latest = res.ingredient;
      }
      setAssets(latest.reference_assets);
      setWarnings(latest.quality_warnings);
      void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
      toast.success("Đã tải ảnh tham chiếu");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải ảnh thất bại");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveAsset(assetId: string) {
    if (!ingredient) return;
    setBusy(true);
    try {
      const res = await deleteIngredientAsset(ingredient.id, assetId);
      setAssets(res.ingredient.reference_assets);
      setWarnings(res.ingredient.quality_warnings);
      void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa ảnh");
    } finally {
      setBusy(false);
    }
  }

  async function handleUploadClip(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    try {
      const res = await uploadMaterialFile(file);
      setLocalFiles((prev) => (prev.includes(res.file) ? prev : [...prev, res.file]));
      await localMaterialsQuery.refetch();
      toast.success("Đã tải tư liệu lên máy chủ");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải lên thất bại");
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
    if (!name.trim()) {
      toast.error("Vui lòng nhập tên nguyên liệu");
      return;
    }
    const facts = factsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    setBusy(true);
    try {
      let saved: StudioIngredient;
      if (ingredient) {
        const res = await patchIngredient(ingredient.id, {
          name: name.trim(),
          tag: tag.trim(),
          kind,
          scope,
          project_id: scope === "project" ? activeProjectId : "",
          anchor_prompt: anchorPrompt.trim(),
          facts,
          voice_name: voiceName,
          bgm_file: bgmFile,
          local_material_files: localFiles,
        });
        saved = res.ingredient;
      } else {
        const res = await createIngredient({
          name: name.trim(),
          tag: tag.trim(),
          kind,
          scope,
          project_id: scope === "project" ? activeProjectId : "",
          anchor_prompt: anchorPrompt.trim(),
          facts,
          voice_name: voiceName,
          bgm_file: bgmFile,
          local_material_files: localFiles,
        });
        saved = res.ingredient;
        for (const item of pendingImages.slice(0, 4)) {
          const uploaded = await uploadIngredientAsset(saved.id, item.file);
          saved = uploaded.ingredient;
        }
      }
      toast.success("Đã lưu nguyên liệu");
      onSaved(saved);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể lưu nguyên liệu");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="lg"
      title={ingredient ? "Sửa nguyên liệu" : VI.addIngredientBtn}
      footer={
        <>
          <AppButton size="sm" variant="secondary" onClick={onClose}>
            {VI.cancelBtn}
          </AppButton>
          <AppButton size="sm" variant="primary" loading={busy} onClick={handleSave}>
            {VI.saveSettingsBtn}
          </AppButton>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <AppInput label="Tên nguyên liệu" required value={name} onChange={setName} />
          <AppInput label="Mã @tag" placeholder="koc_linh" value={tag} onChange={setTag} />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <AppDropdown
            label="Phân loại"
            searchable={false}
            options={KIND_OPTIONS}
            value={kind}
            onChange={(next) => setKind(next ?? "character")}
          />
          <AppDropdown
            label="Phạm vi sử dụng"
            searchable={false}
            options={SCOPE_OPTIONS}
            value={scope}
            onChange={(next) => setScope(next ?? "project")}
          />
        </div>

        {(kind === "character" || kind === "location" || kind === "product") && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="mppm-ing-anchor" className="text-[13px] font-medium text-foreground">
              Mô tả khóa hình ảnh
            </label>
            <textarea
              id="mppm-ing-anchor"
              rows={2}
              placeholder="25yo creator, oval face, pastel cardigan..."
              value={anchorPrompt}
              onChange={(e) => setAnchorPrompt(e.target.value)}
              className="ui-transition w-full rounded-[8px] border border-input bg-input-bg p-2.5 text-[13px] text-foreground focus:border-ring focus:outline-none"
            />
          </div>
        )}

        {(kind === "character" || kind === "product") && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="mppm-ing-facts" className="text-[13px] font-medium text-foreground">
              Thông tin thật mỗi dòng
            </label>
            <textarea
              id="mppm-ing-facts"
              rows={3}
              placeholder="Vitamin B5 5%..."
              value={factsText}
              onChange={(e) => setFactsText(e.target.value)}
              className="ui-transition w-full rounded-[8px] border border-input bg-input-bg p-2.5 text-[13px] text-foreground focus:border-ring focus:outline-none"
            />
          </div>
        )}

        {kind === "character" && (
          <AppDropdown
            label="Giọng đọc gắn kèm"
            options={voiceOptions}
            value={voiceName}
            onChange={(next) => setVoiceName(next ?? "")}
          />
        )}

        {kind === "audio" && (
          <AppDropdown
            label="Nhạc nền gắn kèm"
            options={bgmOptions}
            value={bgmFile}
            onChange={(next) => setBgmFile(next ?? "")}
          />
        )}

        {(kind === "footage" || kind === "product") && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-medium text-foreground">Tệp clip gắn kèm</span>
              <label className="ui-transition inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border border-border bg-secondary px-2.5 text-xs font-medium text-foreground hover:bg-secondary-hover">
                <Upload className="size-3" />
                <span>Tải clip mới</span>
                <input
                  type="file"
                  disabled={busy}
                  accept=".mp4,.mov,.mkv,.webm,.jpg,.jpeg,.png"
                  onChange={handleUploadClip}
                  className="hidden"
                />
              </label>
            </div>
            <div className="max-h-32 overflow-y-auto rounded-[8px] border border-border bg-muted p-2">
              {(localMaterialsQuery.data?.files ?? []).length === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">Chưa có tệp nào</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {(localMaterialsQuery.data?.files ?? []).map((item) => {
                    const selected = localFiles.includes(item.file);
                    return (
                      <button
                        key={item.file}
                        type="button"
                        aria-pressed={selected}
                        onClick={() =>
                          setLocalFiles((prev) =>
                            prev.includes(item.file)
                              ? prev.filter((f) => f !== item.file)
                              : [...prev, item.file],
                          )
                        }
                        className={[
                          "ui-transition rounded-full px-2.5 py-1 text-xs",
                          selected
                            ? "bg-primary font-medium text-primary-foreground"
                            : "border border-border bg-card text-foreground hover:bg-secondary",
                        ].join(" ")}
                      >
                        {item.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {kind !== "audio" && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-medium text-foreground">
                Ảnh tham chiếu (tối đa 4)
              </span>
              {assets.length + pendingImages.length < 4 && (
                <label className="ui-transition inline-flex h-7 cursor-pointer items-center gap-1 rounded-[7px] border border-border bg-secondary px-2.5 text-xs font-medium text-foreground hover:bg-secondary-hover">
                  <Upload className="size-3" />
                  <span>Chọn ảnh</span>
                  <input
                    type="file"
                    multiple
                    disabled={busy}
                    accept=".jpg,.jpeg,.png,.webp"
                    onChange={handleImagePicked}
                    className="hidden"
                  />
                </label>
              )}
            </div>

            {warnings.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {warnings.map((w) => (
                  <AppBadge
                    key={w}
                    variant="warning"
                    size="sm"
                    iconLeft={<AlertTriangle className="size-3" />}
                    label={w}
                  />
                ))}
              </div>
            )}

            {(assets.length > 0 || pendingImages.length > 0) && (
              <div className="grid grid-cols-4 gap-2">
                {assets.map((asset) => (
                  <div
                    key={asset.id}
                    className="group relative aspect-square overflow-hidden rounded-[8px] border border-border bg-stage"
                  >
                    {backendInfo && (
                      <img
                        src={resolveMediaSrc(asset.thumb_url, backendInfo)}
                        alt={asset.filename}
                        className="h-full w-full object-cover"
                      />
                    )}
                    <button
                      type="button"
                      aria-label="Xóa ảnh tham chiếu"
                      onClick={() => void handleRemoveAsset(asset.id)}
                      className="absolute right-1 top-1 rounded-full bg-black/70 p-1 text-white hover:bg-destructive"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                ))}
                {pendingImages.map((item) => (
                  <div
                    key={`${item.file.name}-${item.file.size}-${item.file.lastModified}`}
                    className="relative aspect-square overflow-hidden rounded-[8px] border border-dashed border-border-strong bg-stage"
                  >
                    <img
                      src={item.previewUrl}
                      alt={item.file.name}
                      className="h-full w-full object-cover"
                    />
                    <button
                      type="button"
                      aria-label="Bỏ ảnh"
                      onClick={() => {
                        URL.revokeObjectURL(item.previewUrl);
                        setPendingImages((prev) => prev.filter((entry) => entry !== item));
                      }}
                      className="absolute right-1 top-1 rounded-full bg-black/70 p-0.5 text-white hover:bg-destructive"
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </AppDialog>
  );
}
