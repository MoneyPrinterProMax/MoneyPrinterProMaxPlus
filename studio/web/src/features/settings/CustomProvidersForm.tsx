import { useQuery } from "@tanstack/react-query";
import { Check, FlaskConical, Plus, Sparkles, Star, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown, type DropdownOption } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppTabs } from "../../components/ui/AppTabs";
import { AppToggle } from "../../components/ui/AppToggle";
import {
  ApiError,
  type CustomProviderCategory,
  type CustomProviderRecord,
  createCustomProvider,
  deleteCustomProvider,
  fetchCustomProviders,
  testCustomProvider,
  updateCustomProvider,
} from "../../shared/api";
import { MASKED_PLACEHOLDER, VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";

interface CustomProvidersFormProps {
  onSaved?: () => void;
}

const CATEGORY_TABS: ReadonlyArray<{ key: "all" | CustomProviderCategory; label: string }> = [
  { key: "all", label: "Tất cả" },
  { key: "llm", label: "LLM" },
  { key: "video", label: "Video API" },
  { key: "image", label: "Ảnh AI" },
  { key: "tts", label: "Giọng đọc" },
];

const CATEGORY_OPTIONS: ReadonlyArray<DropdownOption<CustomProviderCategory>> = [
  { value: "llm", label: "Mô hình ngôn ngữ (LLM)" },
  { value: "video", label: "Sinh video (Video API)" },
  { value: "image", label: "Sinh ảnh (Image AI)" },
  { value: "tts", label: "Giọng đọc (TTS)" },
];

const ADAPTER_OPTIONS: Record<CustomProviderCategory, ReadonlyArray<DropdownOption<string>>> = {
  llm: [{ value: "openai_compatible", label: "Chuẩn OpenAI" }],
  video: [
    { value: "async_rest_poll", label: "REST bất đồng bộ" },
    { value: "flowkit", label: "Flow Kit (Google Flow)" },
    { value: "sync_json", label: "REST đồng bộ JSON" },
  ],
  image: [
    { value: "openai_images", label: "Ảnh chuẩn OpenAI" },
    { value: "rest_json", label: "Ảnh JSON REST" },
  ],
  tts: [{ value: "openai_speech", label: "Giọng chuẩn OpenAI" }],
};

const FLOWKIT_MODEL_OPTIONS: ReadonlyArray<DropdownOption<"omni_flash" | "veo">> = [
  { value: "omni_flash", label: "Omni 1.2 Flash" },
  { value: "veo", label: "Veo 3.1" },
];

export function CustomProvidersForm({ onSaved }: CustomProvidersFormProps) {
  const [filterCat, setFilterCat] = useState<"all" | CustomProviderCategory>("all");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const [category, setCategory] = useState<CustomProviderCategory>("video");
  const [label, setLabel] = useState("");
  const [adapter, setAdapter] = useState("async_rest_poll");
  const [baseUrl, setBaseUrl] = useState("");
  const [submitUrl, setSubmitUrl] = useState("");
  const [pollUrlTemplate, setPollUrlTemplate] = useState("");
  const [modelName, setModelName] = useState("");
  const [flowModelFamily, setFlowModelFamily] = useState<"omni_flash" | "veo">("omni_flash");
  const [flowProjectId, setFlowProjectId] = useState("");
  const [voiceName, setVoiceName] = useState("alloy");
  const [jobIdExpr, setJobIdExpr] = useState("id || task_id || data.id");
  const [statusExpr, setStatusExpr] = useState("status || data.status");
  const [videoUrlExpr, setVideoUrlExpr] = useState("output.video_url || video_url || data.url");
  const [imageB64Expr, setImageB64Expr] = useState("data[0].b64_json");
  const [imageUrlExpr, setImageUrlExpr] = useState("data[0].url");
  const [doneValues, setDoneValues] = useState("completed, succeeded, done, success");
  const [errorValues, setErrorValues] = useState("failed, error, canceled");
  const [apiKey, setApiKey] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [setDefault, setSetDefault] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);

  const apiFilter = filterCat === "all" ? "" : filterCat;
  const listQuery = useQuery({
    queryKey: ["studio-custom-providers", apiFilter],
    queryFn: () => fetchCustomProviders(apiFilter),
  });

  const providers = listQuery.data?.providers ?? [];

  const resetForm = (nextCat: CustomProviderCategory = "video") => {
    setEditingId(null);
    setCategory(nextCat);
    setLabel("");
    setAdapter(ADAPTER_OPTIONS[nextCat][0]?.value ?? "");
    setBaseUrl("");
    setSubmitUrl("");
    setPollUrlTemplate("");
    setModelName("");
    setFlowModelFamily("omni_flash");
    setFlowProjectId("");
    setVoiceName("alloy");
    setJobIdExpr("id || task_id || data.id");
    setStatusExpr("status || data.status");
    setVideoUrlExpr("output.video_url || video_url || data.url");
    setImageB64Expr("data[0].b64_json");
    setImageUrlExpr("data[0].url");
    setDoneValues("completed, succeeded, done, success");
    setErrorValues("failed, error, canceled");
    setApiKey("");
    setEnabled(true);
    setSetDefault(false);
  };

  const openCreate = (cat: CustomProviderCategory = filterCat === "all" ? "video" : filterCat) => {
    resetForm(cat);
    setEditorOpen(true);
  };

  const openEdit = (item: CustomProviderRecord) => {
    const cfg = item.config ?? {};
    setEditingId(item.id);
    setCategory(item.category);
    setLabel(item.label);
    setAdapter(item.adapter || (ADAPTER_OPTIONS[item.category][0]?.value ?? ""));
    setBaseUrl(String(cfg.base_url ?? ""));
    setSubmitUrl(String(cfg.submit_url ?? ""));
    setPollUrlTemplate(String(cfg.poll_url_template ?? ""));
    setModelName(String(cfg.default_model ?? cfg.model ?? ""));
    setFlowModelFamily(
      String(cfg.model_family ?? "").toLowerCase() === "veo" ? "veo" : "omni_flash",
    );
    setFlowProjectId(String(cfg.flow_project_id ?? ""));
    const rawVoices = Array.isArray(cfg.voices)
      ? cfg.voices.join(", ")
      : String(cfg.voices ?? "alloy, nova");
    setVoiceName(rawVoices || "alloy");
    setJobIdExpr(String(cfg.job_id_expr ?? "id || task_id"));
    setStatusExpr(String(cfg.status_expr ?? "status"));
    setVideoUrlExpr(String(cfg.video_url_expr ?? "output.video_url"));
    setImageB64Expr(String(cfg.image_b64_expr ?? "data[0].b64_json"));
    setImageUrlExpr(String(cfg.image_url_expr ?? "data[0].url"));
    const dv = Array.isArray(cfg.success_statuses) ? cfg.success_statuses.join(", ") : "";
    const ev = Array.isArray(cfg.failure_statuses) ? cfg.failure_statuses.join(", ") : "";
    setDoneValues(dv || "completed, succeeded, done, success");
    setErrorValues(ev || "failed, error, canceled");
    setApiKey("");
    setEnabled(item.enabled);
    setSetDefault(item.is_default);
    setEditorOpen(true);
  };

  const applyAsyncVideoPreset = () => {
    setCategory("video");
    setAdapter("async_rest_poll");
    if (!label.trim()) setLabel("API Video ngoài");
    setSubmitUrl("https://api.example.com/v1/videos/generations");
    setPollUrlTemplate("https://api.example.com/v1/videos/{{job_id}}");
    setModelName("kling-v2");
    setJobIdExpr("id || task_id");
    setStatusExpr("status");
    setVideoUrlExpr("output.video_url || video.url");
    setDoneValues("completed, succeeded, done");
    setErrorValues("failed, error");
  };

  const applyFlowKitPreset = () => {
    setCategory("video");
    setAdapter("flowkit");
    if (!label.trim()) setLabel("Flow Kit");
    setBaseUrl("http://127.0.0.1:8100");
    setSubmitUrl("http://127.0.0.1:8100");
    setFlowModelFamily("omni_flash");
    setFlowProjectId("");
  };

  const buildConfigPayload = (): Record<string, unknown> => {
    const splitList = (raw: string) =>
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

    if (category === "llm") {
      return { base_url: baseUrl.trim(), default_model: modelName.trim() || "gpt-4o-mini" };
    }
    if (category === "tts") {
      const voices = splitList(voiceName);
      return {
        base_url: baseUrl.trim(),
        model: modelName.trim() || "tts-1",
        voices: voices.length ? voices : ["alloy"],
      };
    }
    if (category === "image") {
      return {
        base_url: baseUrl.trim() || submitUrl.trim(),
        model: modelName.trim() || "gpt-image-1",
        image_b64_expr: imageB64Expr.trim(),
        image_url_expr: imageUrlExpr.trim(),
      };
    }
    if (category === "video" && adapter === "flowkit") {
      return {
        base_url: baseUrl.trim() || submitUrl.trim() || "http://127.0.0.1:8100",
        model_family: flowModelFamily,
        omni_version: "1.2",
        flow_project_id: flowProjectId.trim(),
        requires_api_key: false,
        supports_start_frame: true,
      };
    }
    return {
      submit_url: submitUrl.trim(),
      poll_url_template: pollUrlTemplate.trim(),
      model: modelName.trim(),
      job_id_expr: jobIdExpr.trim(),
      status_expr: statusExpr.trim(),
      video_url_expr: videoUrlExpr.trim(),
      success_statuses: splitList(doneValues),
      failure_statuses: splitList(errorValues),
    };
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const config = buildConfigPayload();
      const secrets: Record<string, string> = {};
      if (apiKey.trim()) secrets.api_key = apiKey.trim();

      if (editingId) {
        await updateCustomProvider(editingId, {
          label: label.trim(),
          adapter,
          config,
          secrets: Object.keys(secrets).length ? secrets : undefined,
          enabled,
          set_default: setDefault,
        });
        toast.success("Đã cập nhật nhà cung cấp");
      } else {
        await createCustomProvider({
          category,
          label: label.trim(),
          adapter,
          config,
          secrets,
          enabled,
          set_default: setDefault,
        });
        toast.success("Đã thêm API tùy chỉnh");
      }
      setEditorOpen(false);
      await listQuery.refetch();
      onSaved?.();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Lưu nhà cung cấp thất bại");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    try {
      const res = await testCustomProvider(id);
      if (res.ok) {
        toast.success(`Kết nối tốt${res.latency_ms ? ` · ${res.latency_ms} ms` : ""}`);
      } else {
        toast.error(res.message || "Kiểm tra kết nối thất bại");
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Lỗi kiểm tra API");
    } finally {
      setTestingId(null);
    }
  };

  const handleToggleDefault = async (item: CustomProviderRecord) => {
    try {
      await updateCustomProvider(item.id, { set_default: true, enabled: true });
      await listQuery.refetch();
      onSaved?.();
      toast.success(`Đã đặt ${item.label} làm mặc định`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Không đặt được mặc định");
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteCustomProvider(id);
      await listQuery.refetch();
      onSaved?.();
      toast.success("Đã xóa API tùy chỉnh");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Xóa thất bại");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5 sm:px-4">
        <AppTabs
          variant="segmented"
          size="sm"
          aria-label="Lọc nhóm API"
          value={filterCat}
          onChange={setFilterCat}
          items={CATEGORY_TABS}
        />
        <AppButton
          size="sm"
          variant="primary"
          iconLeft={<Plus className="size-3.5" />}
          onClick={() => openCreate()}
        >
          Thêm API
        </AppButton>
      </header>

      <div className="flex-1 space-y-3 overflow-y-auto p-3 sm:p-4">
        {editorOpen ? (
          <AppCard
            title={editingId ? "Sửa nguồn API" : "Thêm API mới"}
            actions={
              category === "video" ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <AppButton
                    size="sm"
                    iconLeft={<Sparkles className="size-3.5" />}
                    onClick={applyFlowKitPreset}
                  >
                    Mẫu Flow Kit
                  </AppButton>
                  <AppButton
                    size="sm"
                    iconLeft={<Sparkles className="size-3.5" />}
                    onClick={applyAsyncVideoPreset}
                  >
                    Chèn mẫu Video
                  </AppButton>
                </div>
              ) : undefined
            }
          >
            <form onSubmit={handleSubmit} className="space-y-3">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <AppDropdown
                  label="Nhóm API"
                  searchable={false}
                  disabled={Boolean(editingId)}
                  options={CATEGORY_OPTIONS}
                  value={category}
                  onChange={(next) => {
                    if (!next) return;
                    setCategory(next);
                    setAdapter(ADAPTER_OPTIONS[next][0]?.value ?? "");
                  }}
                />
                <AppInput
                  label="Tên hiển thị"
                  required
                  value={label}
                  onChange={setLabel}
                  placeholder="Ví dụ: OpenRouter / Kling"
                />
                <AppDropdown
                  label="Giao thức"
                  searchable={false}
                  options={ADAPTER_OPTIONS[category]}
                  value={adapter}
                  onChange={(next) => {
                    if (!next) return;
                    setAdapter(next);
                    if (next === "flowkit" && !baseUrl.trim() && !submitUrl.trim()) {
                      setBaseUrl("http://127.0.0.1:8100");
                      setSubmitUrl("http://127.0.0.1:8100");
                      if (!label.trim()) setLabel("Flow Kit");
                    }
                  }}
                />
              </div>

              {category === "llm" ||
              category === "tts" ||
              (category === "image" && adapter === "openai_images") ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <AppInput
                    type="url"
                    label="Địa chỉ gốc"
                    required
                    value={baseUrl}
                    onChange={setBaseUrl}
                    placeholder="https://api.example.com/v1"
                  />
                  <AppInput
                    label="Tên mô hình"
                    required={category === "llm"}
                    value={modelName}
                    onChange={setModelName}
                    placeholder="Ví dụ: gpt-4o-mini"
                  />
                  {category === "tts" ? (
                    <AppInput
                      label="Danh sách giọng"
                      value={voiceName}
                      onChange={setVoiceName}
                      placeholder="alloy, nova"
                    />
                  ) : null}
                </div>
              ) : category === "image" ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <AppInput
                    type="url"
                    label="Địa chỉ gốc"
                    required
                    value={baseUrl || submitUrl}
                    onChange={(next) => {
                      setBaseUrl(next);
                      setSubmitUrl(next);
                    }}
                    placeholder="https://api.example.com/v1"
                  />
                  <AppInput
                    label="Tên mô hình"
                    value={modelName}
                    onChange={setModelName}
                    placeholder="gpt-image-1"
                  />
                  <AppInput
                    label="Đường dẫn ảnh Base64"
                    value={imageB64Expr}
                    onChange={setImageB64Expr}
                    placeholder="data[0].b64_json"
                  />
                  <AppInput
                    label="Đường dẫn tệp ảnh"
                    value={imageUrlExpr}
                    onChange={setImageUrlExpr}
                    placeholder="data[0].url"
                  />
                </div>
              ) : adapter === "flowkit" ? (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <AppInput
                    type="url"
                    label="Địa chỉ Flow Kit"
                    required
                    value={baseUrl || submitUrl}
                    onChange={(next) => {
                      setBaseUrl(next);
                      setSubmitUrl(next);
                    }}
                    placeholder="http://127.0.0.1:8100"
                  />
                  <AppDropdown
                    label="Dòng mô hình"
                    searchable={false}
                    options={FLOWKIT_MODEL_OPTIONS}
                    value={flowModelFamily}
                    onChange={(next) => {
                      if (next) setFlowModelFamily(next);
                    }}
                  />
                  <AppInput
                    label="Mã dự án Flow"
                    value={flowProjectId}
                    onChange={setFlowProjectId}
                    placeholder="Mặc định phiên"
                  />
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <AppInput
                    type="url"
                    label="Địa chỉ gửi lệnh"
                    required
                    value={submitUrl}
                    onChange={setSubmitUrl}
                    placeholder="https://api.example.com/v1/videos"
                  />
                  {adapter === "async_rest_poll" ? (
                    <AppInput
                      label="Mẫu địa chỉ chờ"
                      required
                      value={pollUrlTemplate}
                      onChange={setPollUrlTemplate}
                      placeholder="https://api.example.com/v1/videos/{{job_id}}"
                    />
                  ) : null}
                  <AppInput
                    label="Đường dẫn tệp video"
                    value={videoUrlExpr}
                    onChange={setVideoUrlExpr}
                    placeholder="output.video_url"
                  />
                  <AppInput
                    label="Đường dẫn mã lệnh"
                    value={jobIdExpr}
                    onChange={setJobIdExpr}
                    placeholder="id || task_id"
                  />
                  <AppInput
                    label="Đường dẫn trạng thái"
                    value={statusExpr}
                    onChange={setStatusExpr}
                    placeholder="status"
                  />
                  <AppInput
                    label="Tên mô hình"
                    value={modelName}
                    onChange={setModelName}
                    placeholder="Tùy chọn"
                  />
                  <AppInput
                    label="Giá trị hoàn tất"
                    value={doneValues}
                    onChange={setDoneValues}
                    placeholder="completed, succeeded, done"
                  />
                  <AppInput
                    label="Giá trị báo lỗi"
                    value={errorValues}
                    onChange={setErrorValues}
                    placeholder="failed, error"
                  />
                </div>
              )}

              <div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2">
                <AppInput
                  type="password"
                  label="Khóa API"
                  revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                  value={apiKey}
                  onChange={setApiKey}
                  placeholder={
                    editingId
                      ? MASKED_PLACEHOLDER
                      : adapter === "flowkit"
                        ? "Không bắt buộc"
                        : "sk-..."
                  }
                />
                <div className="flex flex-wrap items-center gap-5 pb-1.5">
                  <AppToggle checked={enabled} onChange={setEnabled} label="Đang bật" />
                  <AppToggle checked={setDefault} onChange={setSetDefault} label="Đặt mặc định" />
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <AppButton
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={saving}
                  iconLeft={<Check className="size-3.5" />}
                >
                  {saving ? "Đang lưu..." : "Lưu API"}
                </AppButton>
                <AppButton size="sm" variant="ghost" onClick={() => setEditorOpen(false)}>
                  {VI.cancelBtn}
                </AppButton>
              </div>
            </form>
          </AppCard>
        ) : null}

        <AppCard noPadding>
          {providers.length === 0 ? (
            <p className="m-0 px-3.5 py-6 text-center text-xs text-muted-foreground">Chưa có API</p>
          ) : (
            <div className="divide-y divide-border">
              {providers.map((item) => {
                const endpoint = String(
                  item.config?.base_url ||
                    item.config?.submit_url ||
                    item.config?.model_family ||
                    item.config?.model ||
                    "",
                );
                const categoryBadge =
                  CATEGORY_TABS.find((t) => t.key === item.category)?.label ??
                  item.category.toUpperCase();
                const adapterLabel =
                  ADAPTER_OPTIONS[item.category]?.find((a) => a.value === item.adapter)?.label ??
                  item.adapter;
                return (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">{item.label}</span>
                        <AppBadge size="sm" variant="neutral" label={categoryBadge} />
                        {item.is_default ? (
                          <AppBadge size="sm" variant="success" label="Mặc định" />
                        ) : null}
                      </div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {endpoint || adapterLabel}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <AppButton
                        size="sm"
                        loading={testingId === item.id}
                        iconLeft={<FlaskConical className="size-3.5" />}
                        onClick={() => void handleTest(item.id)}
                      >
                        {testingId === item.id ? "Đang thử..." : "Kiểm tra"}
                      </AppButton>
                      {!item.is_default ? (
                        <AppButton
                          size="sm"
                          iconLeft={<Star className="size-3.5" />}
                          onClick={() => void handleToggleDefault(item)}
                        >
                          Mặc định
                        </AppButton>
                      ) : null}
                      <AppButton size="sm" onClick={() => openEdit(item)}>
                        Sửa
                      </AppButton>
                      <AppButton
                        size="sm"
                        variant="ghost"
                        aria-label={`Xóa ${item.label}`}
                        iconLeft={<Trash2 className="size-3.5 text-destructive-fg" />}
                        onClick={() => void handleDelete(item.id)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </AppCard>
      </div>
    </div>
  );
}
