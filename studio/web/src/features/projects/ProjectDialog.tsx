import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import {
  createProject,
  deleteProject,
  fetchSocialAccounts,
  type ProjectSocialDefaults,
  type ProjectTemplate,
  patchProject,
  type StudioProject,
} from "../../shared/api";
import { VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";

interface ProjectDialogProps {
  open: boolean;
  mode: "create" | "edit";
  project: StudioProject | null;
  templates: ProjectTemplate[];
  canDelete: boolean;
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

export function ProjectDialog({
  open,
  mode,
  project,
  templates,
  canDelete,
  onClose,
  onSaved,
}: ProjectDialogProps) {
  const [name, setName] = useState("");
  const [templateId, setTemplateId] = useState("koc_review");
  const [description, setDescription] = useState("");
  const [visualStylePrompt, setVisualStylePrompt] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [scriptPrompt, setScriptPrompt] = useState("");
  const [ytPrivacy, setYtPrivacy] = useState<ProjectSocialDefaults["youtube_privacy"]>("private");
  const [fbPageId, setFbPageId] = useState("");
  const [fbMode, setFbMode] = useState<ProjectSocialDefaults["facebook_mode"]>("auto");
  const [hashtagsText, setHashtagsText] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const socialQuery = useQuery({
    queryKey: ["social-accounts-project-dialog"],
    queryFn: fetchSocialAccounts,
    enabled: open && mode === "edit",
    staleTime: 60_000,
  });

  useEffect(() => {
    if (!open) {
      setConfirmDelete(false);
      return;
    }
    if (mode === "edit" && project) {
      setName(project.name);
      setTemplateId(project.template_id);
      setDescription(project.description);
      setVisualStylePrompt(project.visual_style_prompt);
      setSystemPrompt(String(project.default_params?.custom_system_prompt ?? ""));
      setScriptPrompt(String(project.default_params?.video_script_prompt ?? ""));
      setYtPrivacy(project.social_defaults?.youtube_privacy ?? "private");
      setFbPageId(project.social_defaults?.facebook_page_id ?? "");
      setFbMode(project.social_defaults?.facebook_mode ?? "auto");
      setHashtagsText((project.social_defaults?.default_hashtags ?? []).join(", "));
    } else {
      setName("");
      setTemplateId("koc_review");
      setDescription("");
      setVisualStylePrompt("");
      setSystemPrompt("");
      setScriptPrompt("");
      setYtPrivacy("private");
      setFbPageId("");
      setFbMode("auto");
      setHashtagsText("");
    }
  }, [open, mode, project]);

  const fbPageOptions = [
    { label: "Theo cài đặt chung", value: "" },
    ...(socialQuery.data?.facebook.pages ?? []).map((p) => ({
      label: p.name,
      value: p.id,
    })),
  ];

  async function handleSubmit() {
    if (!name.trim()) {
      toast.error("Vui lòng nhập tên dự án");
      return;
    }
    setBusy(true);
    try {
      if (mode === "create") {
        const res = await createProject({
          name: name.trim(),
          template_id: templateId,
          description: description.trim(),
          set_active: true,
        });
        toast.success("Đã tạo dự án mới");
        onSaved(res.project.id);
        onClose();
      } else if (project) {
        const parsedTags = hashtagsText
          .split(/[,\s]+/)
          .map((t) => t.trim().replace(/^#/, ""))
          .filter(Boolean);
        await patchProject(project.id, {
          name: name.trim(),
          description: description.trim(),
          visual_style_prompt: visualStylePrompt.trim(),
          default_params: {
            custom_system_prompt: systemPrompt.trim(),
            video_script_prompt: scriptPrompt.trim(),
          },
          social_defaults: {
            youtube_privacy: ytPrivacy,
            facebook_page_id: fbPageId,
            facebook_mode: fbMode,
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
      onClose={onClose}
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
                onClick={handleDelete}
              >
                {confirmDelete ? "Xác nhận xóa" : VI.deleteBtn}
              </AppButton>
            )}
          </div>
          <div className="flex items-center gap-2">
            <AppButton size="sm" variant="secondary" onClick={onClose}>
              {VI.cancelBtn}
            </AppButton>
            <AppButton size="sm" variant="primary" loading={busy} onClick={handleSubmit}>
              {mode === "create" ? VI.newProjectBtn : VI.saveProjectBtn}
            </AppButton>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <AppInput
          label="Tên dự án"
          required
          placeholder="KOC Linh Review"
          value={name}
          onChange={setName}
        />

        {mode === "create" && templates.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-foreground">Mẫu thiết lập sẵn</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {templates.map((tpl) => {
                const selected = templateId === tpl.template_id;
                return (
                  <button
                    key={tpl.template_id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setTemplateId(tpl.template_id)}
                    className={[
                      "ui-transition flex flex-col gap-1 rounded-[10px] border p-3 text-left",
                      selected
                        ? "border-primary bg-accent-soft"
                        : "border-border bg-muted hover:border-input-hover",
                    ].join(" ")}
                  >
                    <span className="text-[13px] font-semibold text-foreground">{tpl.name}</span>
                    <span className="text-xs text-muted-foreground">{tpl.description}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <AppInput
          label="Mô tả ngắn"
          placeholder="Kênh video dọc về..."
          value={description}
          onChange={setDescription}
        />

        {mode === "edit" && (
          <>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="mppm-proj-visual" className="text-[13px] font-medium text-foreground">
                Phong cách hình ảnh
              </label>
              <textarea
                id="mppm-proj-visual"
                rows={2}
                placeholder="Photorealistic, natural lighting, zero text..."
                value={visualStylePrompt}
                onChange={(e) => setVisualStylePrompt(e.target.value)}
                className="ui-transition w-full rounded-[8px] border border-input bg-input-bg p-2.5 text-[13px] text-foreground focus:border-ring focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="mppm-proj-sys" className="text-[13px] font-medium text-foreground">
                  Vai trò AI viết lời
                </label>
                <textarea
                  id="mppm-proj-sys"
                  rows={3}
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  className="ui-transition w-full rounded-[8px] border border-input bg-input-bg p-2.5 text-[13px] text-foreground focus:border-ring focus:outline-none"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="mppm-proj-scr" className="text-[13px] font-medium text-foreground">
                  Khuôn kịch bản mặc định
                </label>
                <textarea
                  id="mppm-proj-scr"
                  rows={3}
                  value={scriptPrompt}
                  onChange={(e) => setScriptPrompt(e.target.value)}
                  className="ui-transition w-full rounded-[8px] border border-input bg-input-bg p-2.5 text-[13px] text-foreground focus:border-ring focus:outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-3">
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

            <AppInput
              label="Thẻ gắn mặc định"
              placeholder="koc, review, skincare"
              value={hashtagsText}
              onChange={setHashtagsText}
            />
          </>
        )}
      </div>
    </AppDialog>
  );
}
