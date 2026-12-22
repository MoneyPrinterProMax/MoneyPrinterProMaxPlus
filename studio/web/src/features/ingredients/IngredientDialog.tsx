import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  Crop,
  Download,
  Eraser,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppDropdown, type DropdownOption } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppTextarea } from "../../components/ui/AppTextarea";
import {
  type CatalogsResponse,
  createIngredient,
  deleteIngredientAsset,
  fetchCatalogs,
  fetchLocalMaterials,
  type IngredientAsset,
  type IngredientKind,
  type IngredientScope,
  type PuppetBodyPreset,
  patchIngredient,
  patchIngredientAsset,
  type StudioIngredient,
  type TimelineAspect,
  transformIngredientAsset,
  uploadBgmFile,
  uploadIngredientAsset,
  uploadMaterialFile,
} from "../../shared/api";
import { INGREDIENT_KIND_VI, INGREDIENT_SCOPE_VI, VI } from "../../shared/i18n";
import {
  type BackendInfo,
  downloadMediaFile,
  getBackendInfo,
  resolveMediaSrc,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { ingredientDownloadUrl, slugifyIngredientRefName } from "../canvas/flowInstructions";

interface IngredientDialogProps {
  open: boolean;
  ingredient: StudioIngredient | null;
  activeProjectId: string;
  defaultAspect?: TimelineAspect;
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

const BODY_PRESET_OPTIONS: DropdownOption<PuppetBodyPreset>[] = [
  { value: "suit_male", label: "Vest nam" },
  { value: "casual_male", label: "Áo thun nam" },
  { value: "dress_female", label: "Váy nữ" },
  { value: "gown_luxury", label: "Đầm dạ hội" },
  { value: "office_female", label: "Công sở nữ" },
  { value: "matriarch", label: "Phu nhân" },
  { value: "guard_doctor", label: "Blouse / Vệ sĩ" },
  { value: "delivery_apron", label: "Tạp dề / Shipper" },
  { value: "ancient_robe", label: "Áo cổ trang" },
  { value: "prison_stripes", label: "Áo tù nhân" },
  { value: "full_sprite", label: "Ảnh nguyên người" },
];

const FACING_OPTIONS: DropdownOption<"right" | "left">[] = [
  { value: "right", label: "Nhìn phải" },
  { value: "left", label: "Nhìn trái" },
];

const STAGE_LABEL_PRESETS = ["neutral", "angry", "smirk", "cry", "shock"] as const;
const PART_LABEL_PRESETS = [
  "preview",
  "part:torso",
  "part:upper_arm",
  "part:forearm",
  "part:thigh",
  "part:shin",
] as const;

export function IngredientDialog({
  open,
  ingredient,
  activeProjectId,
  defaultAspect = "9:16",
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
  const [bodyPreset, setBodyPreset] = useState<PuppetBodyPreset>("suit_male");
  const [facing, setFacing] = useState<"right" | "left">("right");
  const [bgmFile, setBgmFile] = useState("");
  const [localFiles, setLocalFiles] = useState<string[]>([]);
  const [assets, setAssets] = useState<IngredientAsset[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [pendingImages, setPendingImages] = useState<
    Array<{ id: string; file: File; previewUrl: string; stageLabel?: string }>
  >([]);
  const [aiAspect, setAiAspect] = useState<TimelineAspect>(defaultAspect);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const pendingImagesRef = useRef<typeof pendingImages>([]);
  const seededIngKeyRef = useRef("");
  pendingImagesRef.current = pendingImages;

  useEffect(() => {
    return () => {
      for (const item of pendingImagesRef.current) {
        URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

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
      seededIngKeyRef.current = "";
      setPendingImages((prev) => {
        for (const item of prev) URL.revokeObjectURL(item.previewUrl);
        return [];
      });
      return;
    }
    const seedKey = ingredient ? `edit:${ingredient.id}` : "create";
    if (seededIngKeyRef.current === seedKey) {
      if (ingredient && ingredient.reference_assets.length !== assets.length) {
        setAssets(ingredient.reference_assets);
      }
      return;
    }
    seededIngKeyRef.current = seedKey;
    if (ingredient) {
      setName(ingredient.name);
      setTag(ingredient.tag);
      setKind(ingredient.kind);
      setScope(ingredient.scope);
      setAnchorPrompt(ingredient.anchor_prompt);
      setFactsText(ingredient.facts.join("\n"));
      setVoiceName(ingredient.voice_name);
      setBodyPreset(ingredient.puppet_rig?.body_preset ?? "suit_male");
      setFacing(ingredient.puppet_rig?.facing ?? "right");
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
      setBodyPreset("suit_male");
      setFacing("right");
      setBgmFile("");
      setLocalFiles([]);
      setAssets([]);
      setWarnings([]);
    }
    setAiAspect(defaultAspect);
    setCopiedPrompt(false);
  }, [open, ingredient, defaultAspect, assets.length]);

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
      const remainingSlots = Math.max(0, 16 - pendingImagesRef.current.length);
      if (remainingSlots <= 0) return;
      const added = files.slice(0, remainingSlots).map((file, idx) => ({
        id: `pick-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        previewUrl: URL.createObjectURL(file),
      }));
      setPendingImages((prev) => [...prev, ...added]);
      return;
    }

    setBusy(true);
    try {
      let latest = ingredient;
      for (const file of files) {
        if (latest.reference_assets.length >= 16) break;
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

  async function handleSetPrimaryAsset(assetId: string) {
    if (!ingredient) return;
    setBusy(true);
    try {
      const res = await patchIngredientAsset(ingredient.id, assetId, { make_primary: true });
      setAssets(res.ingredient.reference_assets);
      void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
      toast.success("Đã đặt làm ảnh chính");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể đổi ảnh chính");
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateStageLabel(assetId: string, label: string) {
    if (!ingredient) return;
    try {
      const res = await patchIngredientAsset(ingredient.id, assetId, { stage_label: label });
      setAssets(res.ingredient.reference_assets);
      void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể lưu nhãn");
    }
  }

  async function handleCropAsset(assetId: string, cropAspect: "9:16" | "16:9") {
    if (!ingredient) return;
    setBusy(true);
    try {
      const res = await transformIngredientAsset(ingredient.id, assetId, {
        crop_aspect: cropAspect,
        stage_label: `Khung ${cropAspect}`,
        replace: true,
        make_primary: true,
        keep_history: true,
      });
      setAssets(res.ingredient.reference_assets);
      setWarnings(res.ingredient.quality_warnings);
      void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
      toast.success(`Đã tạo bản ${cropAspect}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể cắt ảnh");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveBgAsset(asset: IngredientAsset) {
    if (!ingredient) return;
    setBusy(true);
    try {
      const res = await transformIngredientAsset(ingredient.id, asset.id, {
        remove_bg: "auto",
        stage_label: asset.stage_label || "Đã tách nền",
        replace: true,
        make_primary: Boolean(asset.is_primary),
        keep_history: true,
      });
      setAssets(res.ingredient.reference_assets);
      setWarnings(res.ingredient.quality_warnings);
      void queryClient.invalidateQueries({ queryKey: ["studio-ingredients"] });
      toast.success("Đã tách nền PNG");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tách nền");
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

  async function handleUploadBgm(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    try {
      const res = await uploadBgmFile(file);
      setBgmFile(res.file);
      const refreshed = await fetchCatalogs(true);
      queryClient.setQueryData(["studio-catalogs"], refreshed);
      await queryClient.invalidateQueries({ queryKey: ["studio-catalogs"] });
      toast.success("Đã tải nhạc nền lên máy chủ");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Tải nhạc nền thất bại");
    } finally {
      setBusy(false);
    }
  }

  function buildImagePrompt() {
    return anchorPrompt.trim() || name.trim();
  }

  async function handleCopyPrompt() {
    const core = buildImagePrompt();
    if (!core) {
      toast.error("Vui lòng nhập mô tả khóa hình ảnh");
      return;
    }
    const fullPrompt = `${core}. Reference frame (${aiAspect}), photorealistic, consistent subject identity, no text overlay, no watermarks.`;
    try {
      await navigator.clipboard.writeText(fullPrompt);
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1_500);
      toast.success("Đã chép prompt tạo ảnh");
    } catch {
      toast.error("Không thể sao chép vào clipboard");
    }
  }

  async function handleDownloadAsset(url: string, filename: string) {
    try {
      await downloadMediaFile(url, filename);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tải ảnh tham chiếu");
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
          ...(kind === "character" ? { puppet_rig: { body_preset: bodyPreset, facing } } : {}),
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
          ...(kind === "character" ? { puppet_rig: { body_preset: bodyPreset, facing } } : {}),
        });
        saved = res.ingredient;
        for (const item of pendingImages.slice(0, 12)) {
          const uploaded = await uploadIngredientAsset(
            saved.id,
            item.file,
            item.stageLabel ? { stage_label: item.stageLabel } : undefined,
          );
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
          <AppButton size="sm" variant="secondary" disabled={busy} onClick={onClose}>
            {VI.cancelBtn}
          </AppButton>
          <AppButton size="sm" variant="primary" loading={busy} onClick={handleSave}>
            {VI.saveAsIngredientBtn}
          </AppButton>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <AppInput
            label="Tên nguyên liệu"
            name="ingredient-name"
            autoComplete="off"
            required
            value={name}
            onChange={setName}
          />
          <AppInput
            label="Tên ref @tag"
            name="ingredient-tag"
            autoComplete="off"
            placeholder={slugifyIngredientRefName(name) || "nha_hoang"}
            value={tag}
            onChange={setTag}
          />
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
          <AppTextarea
            id="mppm-ing-anchor"
            name="ingredient-anchor"
            label="Mô tả khóa hình ảnh"
            rows={2}
            placeholder="25yo creator, oval face, pastel cardigan…"
            value={anchorPrompt}
            onChange={setAnchorPrompt}
          />
        )}

        {(kind === "character" || kind === "product") && (
          <AppTextarea
            id="mppm-ing-facts"
            name="ingredient-facts"
            label="Thông tin thật mỗi dòng"
            rows={3}
            placeholder="Vitamin B5 5%…"
            value={factsText}
            onChange={setFactsText}
          />
        )}

        {kind === "character" && (
          <>
            <AppDropdown
              label="Giọng đọc gắn kèm"
              options={voiceOptions}
              value={voiceName}
              onChange={(next) => setVoiceName(next ?? "")}
            />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <AppDropdown
                label="Kiểu thân 2D"
                searchable={false}
                options={BODY_PRESET_OPTIONS}
                value={bodyPreset}
                onChange={(next) => setBodyPreset(next ?? "suit_male")}
              />
              <AppDropdown
                label="Hướng mặt ảnh"
                searchable={false}
                options={FACING_OPTIONS}
                value={facing}
                onChange={(next) => setFacing(next ?? "right")}
              />
            </div>
          </>
        )}

        {kind === "audio" && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-label font-medium text-muted-foreground">Nhạc nền gắn kèm</span>
              <label
                className={[
                  "ui-transition inline-flex h-[var(--ctrl-sm-h)] items-center gap-1 rounded-ctrl-sm border border-border bg-secondary px-2.5 text-ctrl-sm font-medium text-foreground hover:bg-secondary-hover has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/30",
                  busy ? "pointer-events-none opacity-50" : "cursor-pointer",
                ].join(" ")}
              >
                <Upload className="size-3" />
                <span>Tải nhạc mới</span>
                <input
                  type="file"
                  disabled={busy}
                  accept=".mp3,.m4a,.aac,.wav,.flac,.ogg"
                  onChange={handleUploadBgm}
                  className="peer sr-only"
                />
              </label>
            </div>
            <AppDropdown
              aria-label="Nhạc nền gắn kèm"
              options={bgmOptions}
              value={bgmFile}
              onChange={(next) => setBgmFile(next ?? "")}
            />
          </div>
        )}

        {(kind === "footage" || kind === "product") && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-label font-medium text-muted-foreground">Tệp clip gắn kèm</span>
              <label className="ui-transition inline-flex h-[var(--ctrl-sm-h)] cursor-pointer items-center gap-1 rounded-ctrl-sm border border-border bg-secondary px-2.5 text-ctrl-sm font-medium text-foreground hover:bg-secondary-hover has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/30">
                <Upload className="size-3" />
                <span>Tải clip mới</span>
                <input
                  type="file"
                  disabled={busy}
                  accept=".mp4,.mov,.mkv,.webm,.jpg,.jpeg,.png"
                  onChange={handleUploadClip}
                  className="peer sr-only"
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-label font-medium text-muted-foreground">
                Ảnh tham chiếu (tối đa 16 trạng thái)
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <AppDropdown<TimelineAspect>
                  size="sm"
                  fullWidth={false}
                  searchable={false}
                  aria-label="Tỷ lệ ảnh"
                  disabled={busy}
                  options={[
                    { value: "9:16", label: "9:16" },
                    { value: "16:9", label: "16:9" },
                    { value: "1:1", label: "1:1" },
                  ]}
                  value={aiAspect}
                  onChange={(next) => {
                    if (next) setAiAspect(next);
                  }}
                />
                <AppButton
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  iconLeft={
                    copiedPrompt ? <Check className="size-3" /> : <Copy className="size-3" />
                  }
                  onClick={() => void handleCopyPrompt()}
                >
                  {copiedPrompt ? "Đã chép" : "Copy Prompt"}
                </AppButton>
                {assets.length + pendingImages.length < 16 && (
                  <label
                    className={[
                      "ui-transition inline-flex h-[var(--ctrl-sm-h)] items-center gap-1 rounded-ctrl-sm border border-border bg-secondary px-2.5 text-ctrl-sm font-medium text-foreground hover:bg-secondary-hover has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/30",
                      busy ? "pointer-events-none opacity-50" : "cursor-pointer",
                    ].join(" ")}
                  >
                    <Upload className="size-3" />
                    <span>Chọn ảnh</span>
                    <input
                      type="file"
                      multiple
                      disabled={busy}
                      accept=".jpg,.jpeg,.png,.webp"
                      onChange={handleImagePicked}
                      className="peer sr-only"
                    />
                  </label>
                )}
              </div>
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
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {assets.map((asset) => {
                  const assetDownloadHref = ingredientDownloadUrl(asset.media_url, backendInfo);
                  return (
                    <div
                      key={asset.id}
                      className={[
                        "group relative flex flex-col overflow-hidden rounded-[8px] border bg-stage",
                        asset.is_primary ? "border-accent ring-1 ring-accent" : "border-border",
                      ].join(" ")}
                    >
                      <div className="relative flex aspect-square w-full items-center justify-center overflow-hidden bg-stage p-1">
                        {backendInfo && (
                          <img
                            src={resolveMediaSrc(asset.thumb_url, backendInfo)}
                            alt={asset.stage_label || asset.filename}
                            loading="lazy"
                            className="h-full w-full object-contain"
                          />
                        )}
                        {asset.is_primary && (
                          <span className="absolute left-1 top-1 rounded-pill bg-accent px-1.5 py-0.5 text-meta font-semibold text-accent-foreground">
                            Chính
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          aria-label="Xóa ảnh tham chiếu"
                          onClick={() => void handleRemoveAsset(asset.id)}
                          className="absolute right-1 top-1 rounded-full bg-black/70 p-1 text-white hover:bg-destructive disabled:opacity-50"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </div>
                      <div className="flex flex-col gap-1 border-t border-border bg-card p-1.5">
                        <input
                          type="text"
                          name={`stage-label-${asset.id}`}
                          autoComplete="off"
                          defaultValue={asset.stage_label ?? ""}
                          placeholder="Trạng thái…"
                          onBlur={(e) => {
                            const next = e.target.value.trim();
                            if (next !== (asset.stage_label ?? "")) {
                              void handleUpdateStageLabel(asset.id, next);
                            }
                          }}
                          className="w-full rounded-pill border border-input bg-input-bg px-1.5 py-0.5 text-meta text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none"
                        />
                        {kind === "character" && (
                          <div className="flex flex-wrap gap-1">
                            {STAGE_LABEL_PRESETS.map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                aria-pressed={asset.stage_label === preset}
                                disabled={busy}
                                onClick={() => void handleUpdateStageLabel(asset.id, preset)}
                                className={[
                                  "ui-transition min-h-6 rounded-full px-2 py-0.5 text-[10px] font-medium focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none md:min-h-5 md:px-1.5",
                                  asset.stage_label === preset
                                    ? "bg-primary text-primary-foreground"
                                    : "bg-muted text-muted-foreground hover:text-foreground",
                                ].join(" ")}
                              >
                                {preset}
                              </button>
                            ))}
                            {PART_LABEL_PRESETS.map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                aria-pressed={asset.stage_label === preset}
                                disabled={busy}
                                onClick={() => void handleUpdateStageLabel(asset.id, preset)}
                                className={[
                                  "ui-transition min-h-6 rounded-full px-2 py-0.5 text-[10px] font-medium focus-visible:ring-2 focus-visible:ring-ring/40 focus:outline-none md:min-h-5 md:px-1.5",
                                  asset.stage_label === preset
                                    ? "bg-accent text-accent-foreground"
                                    : "bg-muted text-muted-foreground hover:text-foreground",
                                ].join(" ")}
                              >
                                {preset}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="flex items-center justify-between gap-1">
                          <span
                            title={asset.filename}
                            className="min-w-0 truncate font-mono text-meta text-muted-foreground"
                          >
                            {asset.filename}
                          </span>
                          {assetDownloadHref && (
                            <button
                              type="button"
                              aria-label={`Tải ${asset.filename}`}
                              title={`Tải ${asset.filename}`}
                              onClick={() =>
                                void handleDownloadAsset(assetDownloadHref, asset.filename)
                              }
                              className="ui-transition inline-flex size-7 shrink-0 items-center justify-center rounded border border-border bg-secondary text-foreground hover:bg-secondary-hover md:size-6"
                            >
                              <Download className="size-3" />
                            </button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          {!asset.is_primary ? (
                            <button
                              type="button"
                              disabled={busy}
                              title="Đặt làm ảnh chính"
                              onClick={() => void handleSetPrimaryAsset(asset.id)}
                              className="inline-flex min-h-7 items-center gap-1 rounded bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-secondary-hover disabled:opacity-50 md:min-h-6 md:px-1.5 md:text-[10px]"
                            >
                              <Star className="size-3 md:size-2.5" />
                              <span>Chính</span>
                            </button>
                          ) : (
                            <span className="text-[10px] text-muted-foreground">Đang dùng</span>
                          )}
                          <div className="flex flex-wrap items-center gap-1">
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={`Tách nền ${asset.filename}`}
                              title="Tách nền trong suốt"
                              onClick={() => void handleRemoveBgAsset(asset)}
                              className="inline-flex min-h-7 items-center gap-0.5 rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50 md:min-h-6 md:px-1.5 md:text-[10px]"
                            >
                              <Eraser className="size-3 md:size-2.5" />
                              <span>Tách nền</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              title="Cắt khung 9:16"
                              onClick={() => void handleCropAsset(asset.id, "9:16")}
                              className="inline-flex min-h-7 items-center gap-0.5 rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50 md:min-h-6 md:px-1.5 md:text-[10px]"
                            >
                              <Crop className="size-3 md:size-2.5" />
                              <span>9:16</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              title="Cắt khung 16:9"
                              onClick={() => void handleCropAsset(asset.id, "16:9")}
                              className="inline-flex min-h-7 items-center gap-0.5 rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50 md:min-h-6 md:px-1.5 md:text-[10px]"
                            >
                              <span>16:9</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
                {pendingImages.map((item) => (
                  <div
                    key={item.id}
                    className="relative flex aspect-square items-center justify-center overflow-hidden rounded-[8px] border border-dashed border-border-strong bg-stage p-1"
                  >
                    <img
                      src={item.previewUrl}
                      alt={item.stageLabel || item.file.name}
                      loading="lazy"
                      className="h-full w-full object-contain"
                    />
                    {item.stageLabel && (
                      <span className="absolute right-1 bottom-1 left-1 truncate rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white">
                        {item.stageLabel}
                      </span>
                    )}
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
