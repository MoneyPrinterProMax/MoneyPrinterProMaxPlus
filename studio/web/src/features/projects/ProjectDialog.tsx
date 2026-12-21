import { useQuery } from "@tanstack/react-query";
import { Check, FolderPlus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppTextarea } from "../../components/ui/AppTextarea";
import {
  createProject,
  deleteProject,
  type FlowExecutionMode,
  type FlowGeneratorId,
  type FlowGeneratorInfo,
  fetchSocialAccounts,
  type ProjectSocialDefaults,
  type ProjectTemplate,
  patchProject,
  type StudioIngredient,
  type StudioProject,
  type TimelineAspect,
  type TimelineResolution,
} from "../../shared/api";
import { VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";

interface ProjectDialogProps {
  open: boolean;
  mode: "create" | "edit";
  project: StudioProject | null;
  templates: ProjectTemplate[];
  ingredients?: StudioIngredient[];
  generators?: FlowGeneratorInfo[];
  canDelete: boolean;
  onOpenIngredients?: () => void;
  onClose: () => void;
  onSaved: (activeProjectId?: string) => void;
}

const PRIVACY_OPTIONS = [
  { label: "Riêng tư", value: "private" },
  { label: "Không công khai", value: "unlisted" },
  { label: "Công khai", value: "public" },
];

const FACEBOOK_MODE_OPTIONS = [
  { label: "Tự động", value: "auto" },
  { label: "Facebook Reels", value: "reels" },
  { label: "Video Fanpage", value: "video" },
];

const ASPECT_OPTIONS: Array<{ value: TimelineAspect; label: string }> = [
  { value: "9:16", label: "9:16 Dọc" },
  { value: "16:9", label: "16:9 Ngang" },
  { value: "1:1", label: "1:1 Vuông" },
];

const RESOLUTION_OPTIONS: Array<{ value: TimelineResolution; label: string }> = [
  { value: "720p", label: "720p HD" },
  { value: "1080p", label: "1080p Full HD" },
  { value: "4k", label: "4K UHD" },
];

const DURATION_PRESETS = [16, 32, 45, 60, 90] as const;

const CHAINED_TEMPLATES = new Set(["timelapse_makeover", "shopee_ai_kol"]);

const FALLBACK_GENERATORS: Array<{ value: FlowGeneratorId; label: string }> = [
  { value: "manual", label: "Tự tải file lên (Thủ công)" },
  { value: "puppet_2d", label: "Hoạt hình 2D" },
  { value: "gemini_image", label: "Gemini Image (Khóa nhân vật)" },
  { value: "muse2api_image", label: "muse.ai Image (Module)" },
  { value: "gemini_veo", label: "Gemini Veo API" },
  { value: "muse2api_video", label: "muse.ai Video (Module)" },
  { value: "wavespeed", label: "WaveSpeed AI Video" },
  { value: "volcengine_seedance", label: "Volcano Seedance" },
  { value: "metaso_minimax", label: "MiniMax Hailuo" },
  { value: "pexels", label: "Pexels Stock Video" },
];

export function ProjectDialog({
  open,
  mode,
  project,
  templates,
  ingredients = [],
  generators = [],
  canDelete,
  onOpenIngredients,
  onClose,
  onSaved,
}: ProjectDialogProps) {
  const [name, setName] = useState("");
  const [templateId, setTemplateId] = useState("koc_review");
  const [description, setDescription] = useState("");
  const [visualStylePrompt, setVisualStylePrompt] = useState("");
  const [flowInstructions, setFlowInstructions] = useState("");
  const [aspect, setAspect] = useState<TimelineAspect>("9:16");
  const [resolution, setResolution] = useState<TimelineResolution>("1080p");
  const [targetDurationSec, setTargetDurationSec] = useState("60");
  const [defaultGenerator, setDefaultGenerator] = useState<FlowGeneratorId>("manual");
  const [defaultExecMode, setDefaultExecMode] = useState<FlowExecutionMode>("parallel");
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [scriptPrompt, setScriptPrompt] = useState("");
  const [ytChannelId, setYtChannelId] = useState("");
  const [ytPrivacy, setYtPrivacy] = useState<ProjectSocialDefaults["youtube_privacy"]>("private");
  const [fbPageId, setFbPageId] = useState("");
  const [fbMode, setFbMode] = useState<ProjectSocialDefaults["facebook_mode"]>("auto");
  const [defaultDescription, setDefaultDescription] = useState("");
  const [hashtagsText, setHashtagsText] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const initialSnapshotRef = useRef("");

  const currentSnapshot = JSON.stringify({
    name,
    templateId,
    description,
    visualStylePrompt,
    flowInstructions,
    aspect,
    resolution,
    targetDurationSec,
    defaultGenerator,
    defaultExecMode,
    pinnedIds,
    systemPrompt,
    scriptPrompt,
    ytChannelId,
    ytPrivacy,
    fbPageId,
    fbMode,
    defaultDescription,
    hashtagsText,
  });
  const isDirty =
    open && initialSnapshotRef.current !== "" && currentSnapshot !== initialSnapshotRef.current;

  const socialQuery = useQuery({
    queryKey: ["social-accounts-project-dialog"],
    queryFn: fetchSocialAccounts,
    enabled: open,
    staleTime: 60_000,
  });

  const seededDialogKeyRef = useRef("");
  useEffect(() => {
    if (!open) {
      seededDialogKeyRef.current = "";
      setConfirmDelete(false);
      setConfirmDiscard(false);
      initialSnapshotRef.current = "";
      return;
    }
    const seedKey =
      mode === "edit"
        ? `edit:${project?.id ?? ""}`
        : `create:${templates.length > 0 ? "ready" : "loading"}`;
    if (seededDialogKeyRef.current === seedKey) return;
    if (seededDialogKeyRef.current === "create:loading" && seedKey === "create:ready" && isDirty) {
      return;
    }
    seededDialogKeyRef.current = seedKey;
    setConfirmDiscard(false);
    if (mode === "edit" && project) {
      const nextName = project.name;
      const nextTplId = project.template_id;
      const nextDesc = project.description;
      const nextVisual = project.visual_style_prompt;
      const nextFlowInst = project.flow_instructions ?? "";
      const nextAspect = (project.default_params?.video_aspect as TimelineAspect) || "9:16";
      const nextRes = project.resolution ?? "1080p";
      const nextDur = String(project.target_duration_sec ?? 60);
      const nextGen = project.default_video_generator ?? "manual";
      const nextExec = project.default_execution_mode ?? "parallel";
      const nextPins = project.pinned_ingredient_ids ?? [];
      const nextSys = String(project.default_params?.custom_system_prompt ?? "");
      const nextScr = String(project.default_params?.video_script_prompt ?? "");
      const nextYtChannel = project.social_defaults?.youtube_channel_id ?? "";
      const nextYt = project.social_defaults?.youtube_privacy ?? "private";
      const nextFbPage = project.social_defaults?.facebook_page_id ?? "";
      const nextFbMode = project.social_defaults?.facebook_mode ?? "auto";
      const nextDefaultDesc = project.social_defaults?.default_description ?? "";
      const nextTags = (project.social_defaults?.default_hashtags ?? []).join(", ");
      setName(nextName);
      setTemplateId(nextTplId);
      setDescription(nextDesc);
      setVisualStylePrompt(nextVisual);
      setFlowInstructions(nextFlowInst);
      setAspect(nextAspect);
      setResolution(nextRes);
      setTargetDurationSec(nextDur);
      setDefaultGenerator(nextGen);
      setDefaultExecMode(nextExec);
      setPinnedIds(nextPins);
      setSystemPrompt(nextSys);
      setScriptPrompt(nextScr);
      setYtChannelId(nextYtChannel);
      setYtPrivacy(nextYt);
      setFbPageId(nextFbPage);
      setFbMode(nextFbMode);
      setDefaultDescription(nextDefaultDesc);
      setHashtagsText(nextTags);
      initialSnapshotRef.current = JSON.stringify({
        name: nextName,
        templateId: nextTplId,
        description: nextDesc,
        visualStylePrompt: nextVisual,
        flowInstructions: nextFlowInst,
        aspect: nextAspect,
        resolution: nextRes,
        targetDurationSec: nextDur,
        defaultGenerator: nextGen,
        defaultExecMode: nextExec,
        pinnedIds: nextPins,
        systemPrompt: nextSys,
        scriptPrompt: nextScr,
        ytChannelId: nextYtChannel,
        ytPrivacy: nextYt,
        fbPageId: nextFbPage,
        fbMode: nextFbMode,
        defaultDescription: nextDefaultDesc,
        hashtagsText: nextTags,
      });
    } else {
      const tpl = templates.find((t) => t.template_id === "koc_review") ?? templates[0];
      const nextTplId = tpl?.template_id ?? "koc_review";
      const nextVisual = tpl?.visual_style_prompt ?? "";
      const nextFlowInst = tpl?.flow_instructions ?? "";
      const nextAspect = ((tpl?.default_params?.video_aspect as TimelineAspect) ||
        "9:16") as TimelineAspect;
      const nextDur = String(tpl?.target_duration_sec ?? 60);
      const nextFbMode = (tpl?.social_defaults?.facebook_mode ??
        "auto") as ProjectSocialDefaults["facebook_mode"];
      const nextDefaultDesc = tpl?.social_defaults?.default_description ?? "";
      const nextTags = (tpl?.social_defaults?.default_hashtags ?? []).join(", ");
      const nextExec = CHAINED_TEMPLATES.has(nextTplId) ? "chained" : "parallel";
      setName("");
      setTemplateId(nextTplId);
      setDescription("");
      setVisualStylePrompt(nextVisual);
      setFlowInstructions(nextFlowInst);
      setAspect(nextAspect);
      setResolution("1080p");
      setTargetDurationSec(nextDur);
      setDefaultGenerator("manual");
      setDefaultExecMode(nextExec);
      setPinnedIds([]);
      setSystemPrompt("");
      setScriptPrompt("");
      setYtChannelId("");
      setYtPrivacy("private");
      setFbPageId("");
      setFbMode(nextFbMode);
      setDefaultDescription(nextDefaultDesc);
      setHashtagsText(nextTags);
      initialSnapshotRef.current = JSON.stringify({
        name: "",
        templateId: nextTplId,
        description: "",
        visualStylePrompt: nextVisual,
        flowInstructions: nextFlowInst,
        aspect: nextAspect,
        resolution: "1080p",
        targetDurationSec: nextDur,
        defaultGenerator: "manual",
        defaultExecMode: nextExec,
        pinnedIds: [],
        systemPrompt: "",
        scriptPrompt: "",
        ytChannelId: "",
        ytPrivacy: "private",
        fbPageId: "",
        fbMode: nextFbMode,
        defaultDescription: nextDefaultDesc,
        hashtagsText: nextTags,
      });
    }
  }, [open, mode, project, templates, isDirty]);

  function handleRequestClose() {
    if (busy) return;
    if (!isDirty || confirmDiscard) {
      setConfirmDiscard(false);
      onClose();
      return;
    }
    setConfirmDiscard(true);
  }

  function handleSelectTemplate(nextTplId: string) {
    setTemplateId(nextTplId);
    const tpl = templates.find((t) => t.template_id === nextTplId);
    if (!tpl) return;
    setVisualStylePrompt(tpl.visual_style_prompt);
    if (mode === "create") {
      setFlowInstructions(tpl.flow_instructions ?? "");
      setTargetDurationSec(String(tpl.target_duration_sec ?? 60));
      setFbMode(
        (tpl.social_defaults?.facebook_mode ?? "auto") as ProjectSocialDefaults["facebook_mode"],
      );
      setDefaultDescription(tpl.social_defaults?.default_description ?? "");
      setHashtagsText((tpl.social_defaults?.default_hashtags ?? []).join(", "));
    }
    const tplAspect = tpl.default_params?.video_aspect;
    if (tplAspect === "9:16" || tplAspect === "16:9" || tplAspect === "1:1") {
      setAspect(tplAspect);
    }
    if (tpl.default_video_generator) {
      setDefaultGenerator(tpl.default_video_generator);
    }
    setDefaultExecMode(CHAINED_TEMPLATES.has(nextTplId) ? "chained" : "parallel");
  }

  function togglePin(id: string) {
    setPinnedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  const ytChannels =
    socialQuery.data?.youtube.channels && socialQuery.data.youtube.channels.length > 0
      ? socialQuery.data.youtube.channels
      : socialQuery.data?.youtube.connected && socialQuery.data.youtube.channel_id
        ? [
            {
              id: socialQuery.data.youtube.channel_id,
              title: socialQuery.data.youtube.channel_title || socialQuery.data.youtube.channel_id,
            },
          ]
        : [];
  const fbPages = socialQuery.data?.facebook.pages ?? [];

  const singleYt = ytChannels.length === 1 ? ytChannels[0] : undefined;
  const ytChannelOptions = [
    {
      label: singleYt ? `Tự động (${singleYt.title || singleYt.id})` : "Chưa gán kênh",
      value: "",
    },
    ...ytChannels.map((ch) => ({
      label: ch.title || ch.id,
      value: ch.id,
    })),
    ...(ytChannelId && !ytChannels.some((ch) => ch.id === ytChannelId)
      ? [{ label: `${ytChannelId} (đã gỡ)`, value: ytChannelId }]
      : []),
  ];

  const singleFb = fbPages.length === 1 ? fbPages[0] : undefined;
  const fbPageOptions = [
    {
      label: singleFb ? `Tự động (${singleFb.name || singleFb.id})` : "Chưa gán Fanpage",
      value: "",
    },
    ...fbPages.map((p) => ({
      label: p.name,
      value: p.id,
    })),
    ...(fbPageId && !fbPages.some((p) => p.id === fbPageId)
      ? [{ label: `${fbPageId} (đã gỡ)`, value: fbPageId }]
      : []),
  ];

  const generatorOptions =
    generators.length > 0
      ? generators.map((g) => ({
          value: g.id,
          label: g.configured ? g.label : `${g.label} (Chưa có key)`,
        }))
      : FALLBACK_GENERATORS;

  async function handleSubmit() {
    if (!name.trim()) {
      toast.error("Vui lòng nhập tên dự án");
      return;
    }
    const parsedDur = Math.max(10, Math.min(3600, Math.round(Number(targetDurationSec) || 60)));
    const parsedTags = hashtagsText
      .split(/[,\s]+/)
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean);
    setBusy(true);
    try {
      if (mode === "create") {
        const res = await createProject({
          name: name.trim(),
          template_id: templateId,
          description: description.trim(),
          visual_style_prompt: visualStylePrompt.trim(),
          flow_instructions: flowInstructions.trim(),
          target_duration_sec: parsedDur,
          resolution,
          default_video_generator: defaultGenerator,
          default_execution_mode: defaultExecMode,
          pinned_ingredient_ids: pinnedIds,
          default_params: { video_aspect: aspect },
          social_defaults: {
            youtube_channel_id: ytChannelId,
            youtube_privacy: ytPrivacy,
            facebook_page_id: fbPageId,
            facebook_mode: fbMode,
            default_description: defaultDescription.trim(),
            default_hashtags: parsedTags,
          },
          set_active: true,
        });
        toast.success("Đã tạo dự án mới");
        onSaved(res.project.id);
        onClose();
      } else if (project) {
        await patchProject(project.id, {
          name: name.trim(),
          template_id: templateId,
          description: description.trim(),
          visual_style_prompt: visualStylePrompt.trim(),
          flow_instructions: flowInstructions.trim(),
          target_duration_sec: parsedDur,
          resolution,
          default_video_generator: defaultGenerator,
          default_execution_mode: defaultExecMode,
          pinned_ingredient_ids: pinnedIds,
          default_params: {
            video_aspect: aspect,
            custom_system_prompt: systemPrompt.trim(),
            video_script_prompt: scriptPrompt.trim(),
          },
          social_defaults: {
            youtube_channel_id: ytChannelId,
            youtube_privacy: ytPrivacy,
            facebook_page_id: fbPageId,
            facebook_mode: fbMode,
            default_description: defaultDescription.trim(),
            default_hashtags: parsedTags,
          },
        });
        toast.success("Đã lưu dự án");
        onSaved(project.id);
        onClose();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể lưu dự án");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!project) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    try {
      const res = await deleteProject(project.id);
      toast.success("Đã xóa dự án");
      onSaved(res.active_project_id);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể xóa dự án");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppDialog
      open={open}
      onClose={handleRequestClose}
      size="lg"
      title={mode === "create" ? VI.newProjectBtn : VI.editProjectBtn}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <div>
            {mode === "edit" && canDelete && (
              <AppButton
                size="sm"
                variant="danger"
                iconLeft={<Trash2 className="size-3.5" />}
                loading={busy}
                onClick={() => void handleDelete()}
              >
                {confirmDelete ? "Xác nhận xóa" : VI.deleteBtn}
              </AppButton>
            )}
          </div>
          <div className="flex items-center gap-2">
            <AppButton
              size="sm"
              variant={confirmDiscard ? "danger" : "secondary"}
              onClick={handleRequestClose}
            >
              {confirmDiscard ? "Bỏ thay đổi?" : VI.cancelBtn}
            </AppButton>
            <AppButton
              size="sm"
              variant="primary"
              loading={busy}
              onClick={() => void handleSubmit()}
            >
              {mode === "create" ? VI.newProjectBtn : VI.saveProjectBtn}
            </AppButton>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <AppInput
            name="project-name"
            label="Tên dự án"
            required
            placeholder="Dọn Nhà Hoang Timelapse"
            value={name}
            onChange={(val) => {
              setConfirmDiscard(false);
              setName(val);
            }}
          />
          <AppInput
            name="project-description"
            label="Chủ đề cố định"
            placeholder="Cải tạo nhà bỏ hoang um tùm…"
            value={description}
            onChange={(val) => {
              setConfirmDiscard(false);
              setDescription(val);
            }}
          />
        </div>

        {templates.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-label font-medium text-muted-foreground">
              Loại video & mẫu dự án
            </span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {templates.map((tpl) => {
                const selected = templateId === tpl.template_id;
                const tplAspect = String(tpl.default_params?.video_aspect ?? "9:16");
                return (
                  <button
                    key={tpl.template_id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => handleSelectTemplate(tpl.template_id)}
                    className={[
                      "ui-transition flex flex-col items-start gap-1 rounded-[8px] border px-3 py-2.5 text-left",
                      selected
                        ? "border-primary bg-accent-soft text-accent-fg"
                        : "border-border bg-muted text-foreground hover:border-input-hover",
                    ].join(" ")}
                  >
                    <div className="flex w-full items-center justify-between gap-2 text-xs font-semibold">
                      <span className="truncate">{tpl.name}</span>
                      <span className="shrink-0 rounded bg-card/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {tplAspect}
                      </span>
                    </div>
                    {tpl.description && (
                      <span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                        {tpl.description}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <AppDropdown
            label="Khung hình"
            searchable={false}
            options={ASPECT_OPTIONS}
            value={aspect}
            onChange={(next) => setAspect((next as TimelineAspect) ?? "9:16")}
          />
          <AppDropdown
            label="Độ phân giải"
            searchable={false}
            options={RESOLUTION_OPTIONS}
            value={resolution}
            onChange={(next) => setResolution((next as TimelineResolution) ?? "1080p")}
          />
          <div className="flex flex-col gap-1.5">
            <AppInput
              type="number"
              label="Thời lượng (giây)"
              min={10}
              max={3600}
              value={targetDurationSec}
              onChange={setTargetDurationSec}
            />
            <div className="flex flex-wrap gap-1">
              {DURATION_PRESETS.map((sec) => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => setTargetDurationSec(String(sec))}
                  className={[
                    "min-h-8 rounded-[6px] border px-2.5 py-1 text-xs tabular-nums md:min-h-0 md:px-1.5 md:py-0.5 md:text-[11px]",
                    Number(targetDurationSec) === sec
                      ? "border-primary bg-accent-soft font-semibold text-accent-fg"
                      : "border-border bg-muted text-muted-foreground hover:text-foreground",
                  ].join(" ")}
                >
                  {sec}s
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <AppDropdown
            label="Nguồn sinh video"
            searchable={false}
            options={generatorOptions}
            value={defaultGenerator}
            onChange={(next) => setDefaultGenerator((next as FlowGeneratorId) ?? "manual")}
          />
          <div className="flex flex-col gap-1.5">
            <span className="text-label font-medium text-muted-foreground">Kiểu chạy</span>
            <div className="grid grid-cols-2 gap-1 rounded-[8px] border border-border bg-muted p-1">
              {(
                [
                  { value: "parallel", label: "Đồng loạt" },
                  { value: "chained", label: "Nối End-Frame" },
                ] as const
              ).map((opt) => {
                const active = defaultExecMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setDefaultExecMode(opt.value)}
                    className={[
                      "ui-transition h-9 rounded-[6px] px-2 text-xs md:h-7",
                      active
                        ? "border border-border bg-card font-semibold text-foreground"
                        : "border border-transparent font-medium text-muted-foreground hover:text-foreground",
                    ].join(" ")}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <AppTextarea
          id="mppm-proj-visual"
          name="project-visual-style"
          label="Phong cách hình ảnh"
          rows={2}
          placeholder="Photorealistic, natural lighting…"
          value={visualStylePrompt}
          onChange={(next) => {
            setConfirmDiscard(false);
            setVisualStylePrompt(next);
          }}
        />

        <AppTextarea
          id="mppm-proj-flow-inst"
          name="project-flow-instructions"
          label="Instructions Google Flow"
          rows={3}
          placeholder="Camera rules, negative rules, continuity constraints…"
          value={flowInstructions}
          onChange={(next) => {
            setConfirmDiscard(false);
            setFlowInstructions(next);
          }}
        />

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-label font-medium text-muted-foreground">
              Nguyên liệu mặc định ({pinnedIds.length})
            </span>
            {onOpenIngredients && (
              <button
                type="button"
                onClick={onOpenIngredients}
                className="ui-transition inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <FolderPlus className="size-3.5" />
                <span>{ingredients.length > 0 ? "Quản lý" : "Tạo nguyên liệu"}</span>
              </button>
            )}
          </div>
          {ingredients.length > 0 ? (
            <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-[8px] border border-border bg-muted/40 p-2">
              {ingredients.map((ing) => {
                const active = pinnedIds.includes(ing.id);
                return (
                  <button
                    key={ing.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => togglePin(ing.id)}
                    className={[
                      "ui-transition inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs",
                      active
                        ? "border-primary bg-accent-soft font-semibold text-accent-fg"
                        : "border-border bg-card text-muted-foreground hover:text-foreground",
                    ].join(" ")}
                  >
                    {active && <Check className="size-3" />}
                    <span>@{ing.tag}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="rounded-[8px] border border-dashed border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              Chưa có nguyên liệu
            </div>
          )}
        </div>

        {mode === "edit" && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <AppTextarea
              id="mppm-proj-sys"
              name="project-system-prompt"
              label="Vai trò AI"
              rows={2}
              value={systemPrompt}
              onChange={(next) => {
                setConfirmDiscard(false);
                setSystemPrompt(next);
              }}
            />
            <AppTextarea
              id="mppm-proj-scr"
              name="project-script-prompt"
              label="Khuôn kịch bản"
              rows={2}
              value={scriptPrompt}
              onChange={(next) => {
                setConfirmDiscard(false);
                setScriptPrompt(next);
              }}
            />
          </div>
        )}

        <div className="flex flex-col gap-3 border-t border-border pt-3">
          <span className="text-section font-semibold text-foreground">Kênh đăng của dự án</span>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <AppDropdown
              label={VI.youtubeChannelLabel}
              searchable={false}
              options={ytChannelOptions}
              value={ytChannelId}
              onChange={(next) => setYtChannelId(next ?? "")}
            />
            <AppDropdown
              label={VI.youtubePrivacyLabel}
              searchable={false}
              options={PRIVACY_OPTIONS}
              value={ytPrivacy}
              onChange={(next) =>
                setYtPrivacy((next ?? "private") as ProjectSocialDefaults["youtube_privacy"])
              }
            />
            <AppDropdown
              label={VI.facebookPageLabel}
              searchable={false}
              options={fbPageOptions}
              value={fbPageId}
              onChange={(next) => setFbPageId(next ?? "")}
            />
            <AppDropdown
              label={VI.facebookModeLabel}
              searchable={false}
              options={FACEBOOK_MODE_OPTIONS}
              value={fbMode}
              onChange={(next) =>
                setFbMode((next ?? "auto") as ProjectSocialDefaults["facebook_mode"])
              }
            />
          </div>

          <AppTextarea
            id="mppm-proj-default-desc"
            name="project-default-description"
            label="Mô tả mặc định"
            rows={2}
            value={defaultDescription}
            onChange={(next) => {
              setConfirmDiscard(false);
              setDefaultDescription(next);
            }}
          />

          <AppInput
            label="Hashtag mặc định"
            placeholder="koc, review, shorts, reels"
            value={hashtagsText}
            onChange={setHashtagsText}
          />
        </div>
      </div>
    </AppDialog>
  );
}
