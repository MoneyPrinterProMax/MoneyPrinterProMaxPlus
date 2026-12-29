import {
  getBackendInfo,
  invokeTauri,
  isTauriRuntime,
  normalizeBackendUrl,
  saveActiveBackendToken,
} from "./tauri";

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export interface BootstrapInfo {
  app_name: string;
  upstream_version: string;
  runtime_root: string;
  storage_root: string;
  configured_storage_dir: string;
  desktop_mode: boolean;
  remote_mode?: boolean;
  ffmpeg_ready: boolean;
  ffmpeg_path: string;
  redis_enabled: boolean;
  active_task_count: number;
  total_task_count: number;
  active_project_id?: string;
  project_count?: number;
  ingredient_count?: number;
  studio_role?: "gateway" | "worker" | "all" | string;
  auth_enabled?: boolean;
  r2?: {
    enabled: boolean;
    bucket: string;
    endpoint_configured?: boolean;
    public_base_url?: string;
  };
  workers?: {
    online_count: number;
    total_count: number;
    queued_jobs: number;
    running_jobs: number;
  };
  modules?: {
    wavespeed?: WaveSpeedBootstrapSummary;
    muse2api?: Muse2ApiBootstrapSummary;
  };
  custom_provider_count?: never;
  active_llm_provider: string;
  active_voice_name: string;
  video_codec_configured?: string;
  video_codec_effective?: string;
  video_codec_fallback?: boolean;
  whisper?: {
    backend: string;
    endpoint: string;
    fallback_cpu: boolean;
    model_size?: string;
    device?: string;
  };
  machine?: {
    hostname: string;
    os_platform: string;
    cpu_threads: number;
    recommended_n_threads: number;
    available_video_codecs: string[];
    codecs_probed: boolean;
    cuda_available: boolean;
    subtitle_provider: string;
    defaults: {
      video_source: string;
      voice_name: string;
      font_name: string;
      bgm_type: string;
      bgm_volume: number;
      subtitle_enabled: boolean;
      subtitle_position: string;
      subtitle_display_mode: string;
      subtitle_animation: string;
    };
  };
  last_backup?: {
    last_run_utc: string;
    ok: boolean;
    mode: string;
    dry_run: boolean;
    error: string;
  } | null;
  capabilities?: {
    can_open_folder: boolean;
    can_edit_storage: boolean;
    chatgpt_oauth_supported: boolean;
  };
}

export interface LlmProviderField {
  config_suffix: string;
  label_key: string;
  required: boolean;
  secret: boolean;
  default_value: string;
}

export interface LlmProviderEndpoint {
  endpoint_id: string;
  default_label: string;
  base_url: string;
  api_key_url: string;
  model_docs_url: string;
}

export interface LlmProviderSpec {
  provider_id: string;
  default_label: string;
  adapter: string;
  api_key_url: string;
  default_model: string;
  default_base_url: string;
  model_docs_url: string;
  requires_api_key: boolean;
  requires_model_name: boolean;
  requires_base_url: boolean;
  show_api_key: boolean;
  show_base_url: boolean;
  extra_fields: LlmProviderField[];
  endpoints: LlmProviderEndpoint[];
  default_endpoint_id: string;
  international_endpoint_id: string;
}

export interface VoiceGroup {
  provider: string;
  label: string;
  supports_rate: boolean;
  voices: string[];
}

export interface FontCatalogItem {
  value: string;
  label: string;
  vietnamese_ready: boolean;
}

export interface BgmCatalogItem {
  name: string;
  file: string;
  size: number;
}

export interface VideoSourceCatalogItem {
  id: string;
  category: "stock_video" | "ai_video" | "ai_image" | "local";
  paid_confirm_field?: string | null;
}

export interface JsonSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  anyOf?: Array<{ type?: string; enum?: unknown[]; $ref?: string }>;
  $ref?: string;
}

export interface CatalogsResponse {
  llm_providers: LlmProviderSpec[];
  voice_groups: VoiceGroup[];
  fonts: FontCatalogItem[];
  bgm_files: BgmCatalogItem[];
  video_sources: VideoSourceCatalogItem[];
  task_video_schema: {
    properties?: Record<string, JsonSchemaProperty>;
    $defs?: Record<string, { enum?: unknown[]; type?: string }>;
  };
}

export interface SecretMeta {
  configured: boolean;
  masked: string;
  count: number;
}

export interface SettingsResponse {
  sections: Record<string, Record<string, unknown>>;
  secrets: Record<string, Record<string, SecretMeta>>;
  storage: {
    active_directory: string;
    configured_directory: string;
    can_pick_directory: boolean;
  };
  config_file: string;
  saved_immediately?: boolean;
}

export interface TaskVideoPayload {
  video_subject: string;
  video_script: string;
  video_terms?: string[] | string | null;
  video_aspect: "9:16" | "16:9" | "1:1";
  video_fit_mode: "cover" | "contain";
  image_motion: "zoom" | "static";
  video_concat_mode: "random" | "sequential";
  video_transition_mode: string | null;
  video_clip_duration: number;
  video_clip_speed: number;
  match_materials_to_script: boolean;
  video_count: number;
  video_source: string;
  video_materials?: Array<{ provider: string; url: string; duration: number }> | null;
  custom_audio_file?: string | null;
  video_language: string;
  voice_name: string;
  voice_volume: number;
  voice_rate: number;
  bgm_type: string;
  bgm_file: string;
  bgm_volume: number;
  video_music_prompt: string;
  subtitle_enabled: boolean;
  subtitle_position: string;
  subtitle_display_mode: "sentence" | "word_by_word";
  subtitle_animation: "none" | "pop_spring";
  custom_position: number;
  font_name: string;
  text_fore_color: string;
  text_background_color: boolean | string;
  rounded_subtitle_background: boolean;
  font_size: number;
  stroke_color: string;
  stroke_width: number;
  n_threads: number;
  paragraph_number: number;
  video_script_prompt: string;
  custom_system_prompt: string;
  confirm_aigei_charge?: boolean;
  confirm_modelflare_charge?: boolean;
  [extra: string]: unknown;
}

export interface TaskStatusRecord {
  task_id: string;
  state: number;
  progress: number;
  videos?: string[];
  combined_videos?: string[];
  failed_stage?: string;
  error?: string;
  cross_post_state?: "pending" | "processing" | "complete" | "failed";
  cross_post_results?: CrossPostPlatformResult[];
  cross_post_error?: string;
  cross_post_published_at?: number;
  cross_post_scheduled_at?: string | null;
  cross_post_synced_at?: number;
  cross_post_first_comment?: string;
  created_at?: number;
  updated_at?: number;
  params?: Partial<TaskVideoPayload>;
  timeline_id?: string;
  generation_activity?: {
    phase?: string;
    provider?: string;
    remote_id?: string;
    remote_status?: string;
    downloaded_bytes?: number;
    total_bytes?: number;
    updated_at?: number;
  };
  [extra: string]: unknown;
}

export interface TaskLiveResponse {
  task_id: string;
  task: TaskStatusRecord | null;
  generation_activity?: TaskStatusRecord["generation_activity"];
  task_dir: string;
  local_files: string[];
  video_urls?: string[];
  thumbnail_url?: string;
  publish_draft?: PublishDraft | null;
  next_seq: number;
  lines: Array<{ seq: number; level: string; text: string }>;
}

export interface OAuthStatusResponse {
  openai_chatgpt: { authorized: boolean; connected?: boolean; email?: string; error?: string };
  openai_codex: { authorized: boolean };
  kimi_code: { authorized: boolean; region?: string };
}

function buildHeaders(token: string, hasJsonBody: boolean, extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  if (token) headers.set("x-studio-token", token);
  if (isTauriRuntime()) headers.set("x-tauri-desktop", "1");
  if (hasJsonBody && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

function parseErrorText(status: number, rawText: string): ApiError {
  try {
    const parsed = JSON.parse(rawText) as {
      code?: unknown;
      message?: unknown;
      detail?: unknown;
    };
    const msg =
      typeof parsed.message === "string" && parsed.message
        ? parsed.message
        : typeof parsed.detail === "string" && parsed.detail
          ? parsed.detail
          : `HTTP ${status}`;
    const code = typeof parsed.code === "string" ? parsed.code : undefined;
    return new ApiError(status, msg, code);
  } catch {
    return new ApiError(status, rawText || `HTTP ${status}`);
  }
}

async function parseError(response: Response): Promise<ApiError> {
  return parseErrorText(response.status, await response.text());
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const backend = await getBackendInfo();
  if (backend.isRemote && !backend.baseUrl) {
    throw new ApiError(0, "Chưa cấu hình máy chủ backend", "BACKEND_UNCONFIGURED");
  }
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  const isFormData = typeof FormData !== "undefined" && init.body instanceof FormData;
  const response = await fetch(`${base}${path}`, {
    ...init,
    credentials: init.credentials ?? "include",
    cache: init.cache ?? "no-store",
    headers: buildHeaders(backend.token, Boolean(init.body) && !isFormData, init.headers),
  });
  if (!response.ok) {
    const err = await parseError(response);
    if (
      err.status === 401 &&
      !path.startsWith("/api/studio/auth/") &&
      typeof window !== "undefined"
    ) {
      window.dispatchEvent(new CustomEvent("mppm:auth-unauthorized"));
    }
    throw err;
  }
  return (await response.json()) as T;
}

export async function probeBackendConnection(
  baseUrl: string,
  token: string,
): Promise<BootstrapInfo> {
  const normalized = normalizeBackendUrl(baseUrl);
  if (!normalized) {
    throw new ApiError(0, "Vui lòng nhập địa chỉ máy chủ", "BACKEND_UNCONFIGURED");
  }
  const response = await fetch(`${normalized}/api/studio/bootstrap`, {
    credentials: "include",
    cache: "no-store",
    headers: buildHeaders(token.trim(), false),
  });
  if (!response.ok) {
    throw await parseError(response);
  }
  return (await response.json()) as BootstrapInfo;
}

export async function apiV1Data<T>(path: string, init: RequestInit = {}): Promise<T> {
  const envelope = await apiRequest<{ status: number; message?: string; data: T }>(path, init);
  return envelope.data;
}

export const fetchBootstrap = () => apiRequest<BootstrapInfo>("/api/studio/bootstrap");

export const fetchCatalogs = (refresh = false) =>
  apiRequest<CatalogsResponse>(`/api/studio/catalogs${refresh ? "?refresh=true" : ""}`);

export const fetchSettings = () => apiRequest<SettingsResponse>("/api/studio/settings");

export const patchSettings = (sections: Record<string, Record<string, unknown>>) =>
  apiRequest<SettingsResponse>("/api/studio/settings", {
    method: "PATCH",
    body: JSON.stringify({ sections }),
  });

export const saveStorageDirectory = (path: string) =>
  apiRequest<{ path: string; restart_required: boolean }>("/api/studio/settings/storage", {
    method: "POST",
    body: JSON.stringify({ path }),
  });

export const testLlmConnection = () =>
  apiRequest<{ ok: boolean; provider: string; model: string; latency_ms: number; message: string }>(
    "/api/studio/settings/test-llm",
    { method: "POST" },
  );

export const fetchOAuthStatus = () => apiRequest<OAuthStatusResponse>("/api/studio/oauth/status");

export const startOAuthFlow = (provider: string, region = "global") =>
  apiRequest<{
    provider: string;
    mode: "browser" | "device_code";
    flow_id: string;
    authorize_url?: string;
    user_code?: string;
    verification_uri?: string;
  }>(`/api/studio/oauth/${encodeURIComponent(provider)}/start`, {
    method: "POST",
    body: JSON.stringify({ region }),
  });

export const pollOAuthFlow = (provider: string, flowId: string, region = "global") =>
  apiRequest<{ authorized: boolean; pending?: boolean }>(
    `/api/studio/oauth/${encodeURIComponent(provider)}/poll`,
    {
      method: "POST",
      body: JSON.stringify({ flow_id: flowId, region }),
    },
  );

export const disconnectOAuth = (provider: string) =>
  apiRequest<{ disconnected: boolean }>(
    `/api/studio/oauth/${encodeURIComponent(provider)}/disconnect`,
    { method: "POST" },
  );

export const submitVideoTask = (payload: TaskVideoPayload) =>
  apiV1Data<{ task_id: string }>("/api/v1/videos", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const submitAudioTask = (payload: {
  video_script: string;
  video_language: string;
  voice_name: string;
  voice_volume: number;
  voice_rate: number;
  bgm_type: string;
  bgm_file: string;
  bgm_volume: number;
  video_source: string;
}) =>
  apiV1Data<{ task_id: string }>("/api/v1/audio", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const fetchTasks = (page = 1, pageSize = 50) =>
  apiV1Data<{ tasks: TaskStatusRecord[]; total: number; page: number; page_size: number }>(
    `/api/v1/tasks?page=${page}&page_size=${pageSize}`,
  );

export const fetchTaskLive = (taskId: string, after = 0) =>
  apiRequest<TaskLiveResponse>(
    `/api/studio/tasks/${encodeURIComponent(taskId)}/live?after=${after}`,
  );

export const deleteTask = (taskId: string) =>
  apiV1Data<null>(`/api/v1/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });

export const fetchLocalMaterials = () =>
  apiV1Data<{ files: Array<{ name: string; size: number; file: string }> }>(
    "/api/v1/video_materials",
  );

export const uploadMaterialFile = (file: File) => {
  const form = new FormData();
  form.append("file", file);
  return apiV1Data<{ file: string }>("/api/v1/video_materials", {
    method: "POST",
    body: form,
  });
};

export const uploadBgmFile = (file: File) => {
  const form = new FormData();
  form.append("file", file);
  return apiV1Data<{ file: string }>("/api/v1/musics", {
    method: "POST",
    body: form,
  });
};

export async function fetchVoicePreviewBlobUrl(payload: {
  voice_name: string;
  voice_rate: number;
  text?: string;
}): Promise<string> {
  const backend = await getBackendInfo();
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  const response = await fetch(`${base}/api/studio/voices/preview`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: buildHeaders(backend.token, true),
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw await parseError(response);
  }
  const contentType = response.headers.get("content-type") || "audio/mpeg";
  const buffer = await response.arrayBuffer();
  return URL.createObjectURL(new Blob([buffer], { type: contentType }));
}

export interface CrossPostPlatformResult {
  platform: "youtube" | "facebook" | string;
  success: boolean;
  video_id?: string;
  url?: string;
  mode?: string;
  page_id?: string;
  page_name?: string;
  privacy_status?: string;
  video_state?: string;
  scheduled_at?: string;
  remote_status?: "scheduled" | "published" | "private" | "removed";
  remote_checked_at?: number;
  first_comment_status?: "pending" | "posted" | "failed";
  first_comment_id?: string;
  first_comment_error?: string;
  first_comment_posted_at?: number;
  error?: string;
  [extra: string]: unknown;
}

export interface SocialAccountsSummary {
  youtube: {
    connected: boolean;
    client_id: string;
    has_client_secret: boolean;
    has_api_key?: boolean;
    channel_id: string;
    channel_title: string;
    channels?: Array<{ id: string; title: string }>;
    default_privacy: "private" | "unlisted" | "public";
    made_for_kids: boolean;
  };
  facebook: {
    connected: boolean;
    app_id: string;
    has_app_secret: boolean;
    default_page_id: string;
    default_mode: "auto" | "reels" | "video";
    pages: Array<{ id: string; name: string }>;
  };
}

export interface PlatformCopyOverride {
  title?: string;
  description?: string;
  tags?: string[];
  scheduled_at?: string;
}

export interface PublishTaskPayload {
  platforms: Array<"youtube" | "facebook">;
  title: string;
  description: string;
  tags?: string[];
  youtube_channel_id?: string;
  youtube_privacy?: string;
  youtube_made_for_kids?: boolean;
  facebook_page_id?: string;
  facebook_mode?: string;
  video_file?: string;
  scheduled_at?: string;
  first_comment?: string;
  platform_overrides?: Partial<Record<"youtube" | "facebook", PlatformCopyOverride>>;
}

export interface FirstCommentResultItem {
  platform: string;
  status: string;
  comment_id: string;
  error: string;
  updated: boolean;
}

export const postTaskFirstComment = (
  taskId: string,
  payload?: { platforms?: Array<"youtube" | "facebook">; first_comment?: string },
) =>
  apiRequest<{
    task_id: string;
    first_comment: string;
    results: FirstCommentResultItem[];
  }>(`/api/studio/tasks/${encodeURIComponent(taskId)}/first-comment`, {
    method: "POST",
    body: JSON.stringify(payload ?? {}),
  });

export const fetchSocialAccounts = () =>
  apiRequest<SocialAccountsSummary>("/api/studio/social/accounts");

export interface SocialStatusSyncResponse {
  checked_count: number;
  updated_count: number;
  updated_task_ids: string[];
  throttled_count: number;
  warnings: string[];
  synced_at: number;
}

export const syncSocialPublishStatus = (payload?: { task_ids?: string[]; force?: boolean }) =>
  apiRequest<SocialStatusSyncResponse>("/api/studio/social/sync-status", {
    method: "POST",
    body: JSON.stringify(payload ?? {}),
  });

export interface YoutubeAnalyticsChannelTotals {
  subscribers?: number;
  views?: number;
  videos?: number;
}

export interface YoutubeAnalyticsPeriodMetrics {
  views?: number;
  engaged_views?: number;
  engaged_view_rate_pct?: number;
  estimated_minutes_watched?: number;
  average_view_duration_sec?: number;
  average_view_percentage?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  subscribers_gained?: number;
  subscribers_lost?: number;
}

export interface YoutubeTrafficSourceItem {
  source: string;
  views: number;
  estimated_minutes_watched: number;
}

export interface YoutubeCountryItem {
  country: string;
  views: number;
  estimated_minutes_watched: number;
  average_view_duration_sec: number;
  average_view_percentage: number;
  views_share_pct: number;
}

export interface YoutubeDeviceItem {
  device_type: string;
  views: number;
  estimated_minutes_watched: number;
  views_share_pct: number;
}

export interface YoutubeAnalyticsVideo {
  video_id: string;
  url: string;
  title?: string;
  episode_title?: string;
  published_at?: string;
  publish_at?: string;
  scheduled_at?: string;
  privacy_status?: string;
  duration_sec?: number;
  views_total?: number;
  likes_total?: number;
  comments_total?: number;
  views_period?: number;
  engaged_views?: number;
  engaged_view_rate_pct?: number;
  estimated_minutes_watched?: number;
  average_view_duration_sec?: number;
  average_view_percentage?: number;
  likes_period?: number;
  comments_period?: number;
  shares_period?: number;
  task_id?: string;
  timeline_id?: string;
  project_id?: string;
}

export interface YoutubeAnalyticsSection {
  connected: boolean;
  channel_id?: string;
  channel_title?: string;
  channel_totals?: YoutubeAnalyticsChannelTotals;
  period_metrics?: YoutubeAnalyticsPeriodMetrics;
  traffic_sources?: YoutubeTrafficSourceItem[];
  countries?: YoutubeCountryItem[];
  devices?: YoutubeDeviceItem[];
  tier1_views_share_pct?: number;
  analytics_lag_pending?: boolean;
  videos?: YoutubeAnalyticsVideo[];
  analytics_warning?: string;
}

export interface FacebookPageTotals {
  followers_count?: number;
  fan_count?: number;
}

export interface FacebookSummaryTotals {
  plays?: number;
  replays?: number;
  reach?: number;
  avg_watch_time_sec?: number;
  views_3s?: number;
  likes?: number;
  comments?: number;
  published_count?: number;
  scheduled_count?: number;
}

export interface FacebookAnalyticsVideo {
  video_id: string;
  url: string;
  title?: string;
  episode_title?: string;
  created_time?: string;
  length_sec?: number;
  published?: boolean;
  scheduled_publish_time?: string;
  scheduled_at?: string;
  views_count?: number;
  likes_count?: number;
  comments_count?: number;
  avg_watch_time_sec?: number;
  total_watch_time_sec?: number;
  views_3s?: number;
  hold_3s_pct?: number;
  replay_rate_pct?: number;
  reach?: number;
  metrics?: Record<string, number>;
  task_id?: string;
  timeline_id?: string;
  project_id?: string;
}

export interface FacebookAnalyticsSection {
  connected: boolean;
  page_id?: string;
  page_name?: string;
  page_totals?: FacebookPageTotals;
  summary_totals?: FacebookSummaryTotals;
  videos?: FacebookAnalyticsVideo[];
  analytics_warning?: string;
}

export interface SocialAnalyticsResponse {
  window_days: number;
  generated_at: string;
  cached: boolean;
  untrusted_external_metadata?: boolean;
  youtube?: YoutubeAnalyticsSection;
  facebook?: FacebookAnalyticsSection;
}

export const fetchSocialAnalytics = (params?: {
  days?: number;
  platforms?: string;
  limit?: number;
  refresh?: boolean;
  project_id?: string;
}) => {
  const qs = new URLSearchParams();
  if (params?.days !== undefined) qs.set("days", String(params.days));
  if (params?.platforms) qs.set("platforms", params.platforms);
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  if (params?.refresh) qs.set("refresh", "true");
  if (params?.project_id) qs.set("project_id", params.project_id);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiRequest<SocialAnalyticsResponse>(`/api/studio/social/analytics${suffix}`);
};

export type AutoReplyMode = "off" | "semi_auto" | "full_auto";
export type SocialCommentStatus = "draft_ready" | "queued" | "replied" | "failed" | "ignored";

export interface AutoReplyConfig {
  mode: AutoReplyMode;
  platforms: Array<"youtube" | "facebook">;
  lookback_days: number;
  min_delay_sec: number;
  max_delay_sec: number;
  max_replies_per_hour: number;
  tone_instructions: string;
}

export interface FacebookWebhookPublicStatus {
  active: boolean;
  app_subscribed: boolean;
  subscribed_page_ids: string[];
  callback_url: string;
  events_received: number;
  last_event_at: number;
  last_error: string;
}

export interface FacebookWebhookAdminConfig extends FacebookWebhookPublicStatus {
  verify_token: string;
}

export interface AutoReplyStateResponse {
  config: AutoReplyConfig;
  counts: Record<SocialCommentStatus, number>;
  replied_last_hour: number;
  last_scan_at: number;
  last_scan_warnings: string[];
  facebook_webhook?: FacebookWebhookPublicStatus;
}

export interface SocialCommentRecord {
  id: string;
  platform: "youtube" | "facebook";
  task_id: string;
  timeline_id: string;
  project_id: string;
  episode_title: string;
  video_id: string;
  target_channel_id: string;
  comment_id: string;
  author_name: string;
  comment_text: string;
  comment_published_at: string;
  status: SocialCommentStatus;
  classification: string;
  reply_text: string;
  reply_comment_id: string;
  due_at: number | null;
  replied_at: number | null;
  attempts: number;
  last_error: string;
  created_at: number;
  updated_at: number;
}

export interface SocialCommentsListResponse {
  comments: SocialCommentRecord[];
  state: AutoReplyStateResponse;
}

export interface SocialCommentsScanSummary {
  throttled: boolean;
  scanned_videos: number;
  new_comments: number;
  drafted: number;
  queued: number;
  ignored: number;
  already_replied: number;
  sent: number;
  failed: number;
  warnings: string[];
}

export const fetchAutoReplyState = () =>
  apiRequest<AutoReplyStateResponse>("/api/studio/social/auto-reply");

export const updateAutoReplyConfig = (payload: Partial<AutoReplyConfig>) =>
  apiRequest<AutoReplyStateResponse>("/api/studio/social/auto-reply", {
    method: "PUT",
    body: JSON.stringify(payload),
  });

export const fetchSocialComments = (params?: {
  status?: string;
  platform?: string;
  limit?: number;
}) => {
  const qs = new URLSearchParams();
  if (params?.status) qs.set("status", params.status);
  if (params?.platform) qs.set("platform", params.platform);
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiRequest<SocialCommentsListResponse>(`/api/studio/social/comments${suffix}`);
};

export const scanSocialComments = () =>
  apiRequest<{ scan: SocialCommentsScanSummary; state: AutoReplyStateResponse }>(
    "/api/studio/social/comments/scan",
    { method: "POST", body: "{}" },
  );

export const replyToSocialComment = (recordId: string, replyText: string) =>
  apiRequest<{ ok: boolean; id: string; status: string; reply_comment_id: string }>(
    `/api/studio/social/comments/${encodeURIComponent(recordId)}/reply`,
    {
      method: "POST",
      body: JSON.stringify({ reply_text: replyText }),
    },
  );

export const redraftSocialComment = (recordId: string) =>
  apiRequest<{ id: string; status: string; classification: string; reply_text: string }>(
    `/api/studio/social/comments/${encodeURIComponent(recordId)}/redraft`,
    { method: "POST", body: "{}" },
  );

export const ignoreSocialComment = (recordId: string) =>
  apiRequest<{ id: string; status: string }>(
    `/api/studio/social/comments/${encodeURIComponent(recordId)}/ignore`,
    { method: "POST", body: "{}" },
  );

export const fetchFacebookWebhookConfig = () =>
  apiRequest<FacebookWebhookAdminConfig>("/api/studio/social/facebook/webhook/config");

export const subscribeFacebookWebhook = (callbackOrigin?: string) =>
  apiRequest<FacebookWebhookAdminConfig>("/api/studio/social/facebook/webhook/subscribe", {
    method: "POST",
    body: JSON.stringify({ callback_origin: callbackOrigin ?? "" }),
  });

export const saveYoutubeSocialConfig = (payload: {
  client_id: string;
  client_secret: string;
  api_key?: string;
  default_privacy: string;
  made_for_kids: boolean;
}) =>
  apiRequest<SocialAccountsSummary>("/api/studio/social/youtube/config", {
    method: "PUT",
    body: JSON.stringify(payload),
  });

export const startYoutubeSocialOAuth = (redirect_uri: string) =>
  apiRequest<{ state: string; redirect_uri: string; authorize_url: string; expires_at: number }>(
    "/api/studio/social/youtube/oauth/start",
    {
      method: "POST",
      body: JSON.stringify({ redirect_uri }),
    },
  );

export const exchangeYoutubeSocialCallback = (callback_url: string) =>
  apiRequest<SocialAccountsSummary>("/api/studio/social/youtube/oauth/exchange", {
    method: "POST",
    body: JSON.stringify({ callback_url }),
  });

export const disconnectYoutubeSocial = () =>
  apiRequest<SocialAccountsSummary>("/api/studio/social/youtube/disconnect", {
    method: "POST",
  });

export const removeYoutubeSocialChannel = (channelId: string) =>
  apiRequest<SocialAccountsSummary>(
    `/api/studio/social/youtube/channels/${encodeURIComponent(channelId)}`,
    {
      method: "DELETE",
    },
  );

export const connectFacebookSocial = (payload: {
  access_token: string;
  app_id: string;
  app_secret: string;
  default_page_id: string;
  default_mode: string;
}) =>
  apiRequest<SocialAccountsSummary>("/api/studio/social/facebook/connect", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const disconnectFacebookSocial = () =>
  apiRequest<SocialAccountsSummary>("/api/studio/social/facebook/disconnect", {
    method: "POST",
  });

export const removeFacebookSocialPage = (pageId: string) =>
  apiRequest<SocialAccountsSummary>(
    `/api/studio/social/facebook/pages/${encodeURIComponent(pageId)}`,
    {
      method: "DELETE",
    },
  );

export interface McpSessionRecord {
  session_id: string;
  client_name: string;
  client_version: string;
  transport: "http" | "stdio";
  protocol_version: string;
  state: "connected" | "idle" | "disconnected";
  last_activity: string;
  call_count: number;
  connected_at: number;
  last_seen_at: number;
}

export interface McpStatusResponse {
  server_ready: boolean;
  protocol_version: string;
  http_tools_count: number;
  stdio_tools_count: number;
  connected_count: number;
  active_count: number;
  total_calls: number;
  last_activity_at: number | null;
  sessions: McpSessionRecord[];
}

export const fetchMcpStatus = () => apiRequest<McpStatusResponse>("/api/studio/mcp/status");

export interface McpActivityEvent {
  seq: number;
  ts: number;
  session_id: string;
  transport: "http" | "stdio";
  client_name: string;
  tool_name: string;
  phase: "started" | "progress" | "completed" | "error";
  summary: string;
  entity_type: string;
  entity_id: string;
  project_id: string;
  task_id: string;
  progress_pct: number | null;
}

export interface McpEventsResponse extends McpStatusResponse {
  latest_seq: number;
  active_event: McpActivityEvent | null;
  latest_event: McpActivityEvent | null;
  events: McpActivityEvent[];
}

export const fetchMcpEvents = (afterSeq = 0) =>
  apiRequest<McpEventsResponse>(`/api/studio/mcp/events?after=${Math.max(0, afterSeq)}`);

export const publishTaskVideo = (taskId: string, payload: PublishTaskPayload) =>
  apiRequest<{
    task_id: string;
    platforms: string[];
    video_file: string;
    cross_post_state: string;
  }>(`/api/studio/tasks/${encodeURIComponent(taskId)}/publish`, {
    method: "POST",
    body: JSON.stringify(payload),
  });

export type IngredientKind = "character" | "location" | "product" | "footage" | "audio";
export type IngredientScope = "project" | "global";

export interface ProjectSocialDefaults {
  youtube_channel_id?: string;
  youtube_privacy: "private" | "unlisted" | "public";
  facebook_page_id: string;
  facebook_mode: "auto" | "reels" | "video";
  default_description?: string;
  default_hashtags: string[];
}

export interface ProjectTemplate {
  template_id: string;
  name: string;
  description: string;
  visual_style_prompt: string;
  flow_instructions?: string;
  target_duration_sec?: number;
  default_video_generator?: FlowGeneratorId;
  default_execution_mode?: FlowExecutionMode;
  social_defaults?: Partial<ProjectSocialDefaults>;
  default_params: Partial<TaskVideoPayload>;
}

export type TimelineResolution = "720p" | "1080p" | "4k";
export type FlowGeneratorId =
  | "manual"
  | "puppet_2d"
  | "gemini_image"
  | "gemini_veo"
  | "muse2api_image"
  | "muse2api_video"
  | "wavespeed"
  | "volcengine_seedance"
  | "metaso_minimax"
  | "pexels"
  | (string & {});

export type PuppetBodyPreset =
  | "suit_male"
  | "dress_female"
  | "gown_luxury"
  | "casual_male"
  | "office_female"
  | "matriarch"
  | "guard_doctor"
  | "delivery_apron"
  | "ancient_robe"
  | "prison_stripes"
  | "full_sprite";

export interface PuppetRigConfig {
  body_preset: PuppetBodyPreset;
  facing: "right" | "left";
  head_scale?: number;
}

export type StageOutfit = "default" | Exclude<PuppetBodyPreset, "full_sprite">;
export type StageProp =
  | "none"
  | "tea_cup"
  | "contract"
  | "black_card"
  | "cash_stack"
  | "phone"
  | "mic"
  | "crown"
  | "bandage"
  | (string & {});

export type StageEmotion = "neutral" | "angry" | "smirk" | "cry" | "shock" | "happy" | "kneel";
export type StageAction =
  | "idle"
  | "enter_left"
  | "enter_right"
  | "exit_left"
  | "exit_right"
  | "step_forward"
  | "step_back"
  | "jump_angry"
  | "tremble"
  | "slap_strike"
  | "fall_knees"
  | "point";
export type StageVfx =
  | "none"
  | "anger_vein"
  | "sweat_drop"
  | "shock_lines"
  | "slap_mark"
  | "dark_gloom"
  | "question_marks";
export type StageSfx =
  | "none"
  | "slap"
  | "table_slam"
  | "glass_shatter"
  | "boom_sting"
  | "thunder"
  | "phone_ring"
  | "crowd_gasp"
  | "footsteps";
export type StageCamera = "wide" | "focus_speaker" | "close_reaction" | "impact_shake";

export interface StageLine {
  speaker: string;
  side?: "left" | "center" | "right";
  emotion: StageEmotion;
  action: StageAction;
  vfx: StageVfx;
  sfx: StageSfx;
  camera: StageCamera;
  outfit?: StageOutfit;
  prop?: StageProp;
  text: string;
  pause_after?: number;
}

export interface StageLineTiming {
  speaker: string;
  text: string;
  start_offset: number;
  end_offset: number;
}
export type FlowExecutionMode = "parallel" | "chained";

export interface CostRunEntry {
  id: string;
  project_id: string;
  timeline_id: string;
  timeline_name: string;
  slot_index: number;
  slot_title: string;
  filename: string;
  media_kind: "image" | "video";
  generator_id: string;
  model_id: string;
  input_tokens: number;
  output_tokens: number;
  video_tokens: number;
  thought_tokens: number;
  duration_sec: number;
  cost_usd: number;
  pricing_source: string;
  created_at: number;
  is_active_take: boolean;
  slot_deleted: boolean;
}

export interface CostSummary {
  total_cost_usd: number;
  active_cost_usd: number;
  regen_cost_usd: number;
  image_cost_usd: number;
  video_cost_usd: number;
  run_count: number;
  regen_count: number;
  image_count: number;
  video_count: number;
  entries?: CostRunEntry[];
}

export interface ProjectCostTimelineRow {
  timeline_id: string;
  timeline_name: string;
  is_deleted: boolean;
  total_cost_usd: number;
  active_cost_usd: number;
  regen_cost_usd: number;
  image_cost_usd: number;
  video_cost_usd: number;
  run_count: number;
  regen_count: number;
  last_run_at: number;
}

export interface ProjectCostLedgerResponse {
  project_id: string;
  cost_summary: CostSummary;
  by_timeline: ProjectCostTimelineRow[];
  entries: CostRunEntry[];
}

export function formatUsd(value?: number | null): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

export interface FlowGeneratorInfo {
  id: FlowGeneratorId;
  label: string;
  requires_key: boolean;
  configured: boolean;
  supports_start_frame: boolean;
  settings_section: string;
  hint_vi: string;
}

export interface StudioProject {
  id: string;
  name: string;
  template_id: string;
  description: string;
  visual_style_prompt: string;
  flow_instructions?: string;
  default_params: Partial<TaskVideoPayload>;
  target_duration_sec?: number;
  resolution?: TimelineResolution;
  default_video_generator?: FlowGeneratorId;
  default_execution_mode?: FlowExecutionMode;
  pinned_ingredient_ids: string[];
  social_defaults: ProjectSocialDefaults;
  cost_summary?: CostSummary;
  created_at: number;
  updated_at: number;
}

export const fetchProjectCostLedger = (projectId: string, limit = 200) =>
  apiRequest<ProjectCostLedgerResponse>(
    `/api/studio/projects/${encodeURIComponent(projectId)}/costs?limit=${limit}`,
  );

export interface ProjectsListResponse {
  active_project_id: string;
  projects: StudioProject[];
  templates: ProjectTemplate[];
  task_counts: Record<string, number>;
}

export interface IngredientAsset {
  id: string;
  filename: string;
  thumb_filename: string;
  width: number;
  height: number;
  warnings: string[];
  media_url: string;
  thumb_url: string;
  local_path?: string;
  stage_label?: string;
  parent_asset_id?: string;
  is_primary?: boolean;
  created_at?: number;
}

export interface StudioIngredient {
  id: string;
  tag: string;
  name: string;
  kind: IngredientKind;
  scope: IngredientScope;
  project_id: string;
  anchor_prompt: string;
  facts: string[];
  voice_name: string;
  voice_rate: number | null;
  bgm_file: string;
  bgm_volume: number | null;
  local_material_files: string[];
  puppet_rig?: PuppetRigConfig;
  reference_assets: IngredientAsset[];
  quality_warnings: string[];
  created_at: number;
  updated_at: number;
}

export interface CompilePlanResponse {
  project: StudioProject;
  resolved_ingredient_ids: string[];
  ingredients: StudioIngredient[];
  clean_subject: string;
  clean_script: string;
  custom_system_prompt: string;
  video_script_prompt: string;
  scenes: Array<{ index: number; beat: string; prompt: string }>;
  video_terms: string[];
  suggested_voice_name: string;
  suggested_voice_rate: number | null;
  suggested_bgm_file: string;
  suggested_bgm_volume: number | null;
  suggested_local_materials: string[];
}

export interface PlatformCopyItem {
  title: string;
  description: string;
  hashtags: string[];
  scheduled_at?: string;
}

export interface PublishDraft {
  platforms: Array<"youtube" | "facebook">;
  title: string;
  description: string;
  tags: string[];
  youtube_privacy: "private" | "unlisted" | "public";
  youtube_made_for_kids: boolean | null;
  facebook_page_id: string;
  facebook_mode: "auto" | "reels" | "video";
  video_file: string;
  first_comment?: string;
  platform_copy?: Partial<Record<"youtube" | "facebook", PlatformCopyItem>>;
  staged_by: string;
  staged_at: number;
  approval_state?:
    | "pending"
    | "approved"
    | "scheduling"
    | "scheduled"
    | "published"
    | "schedule_failed";
  approved_at?: number | null;
  approved_by?: string;
  approved_fingerprint?: string;
  scheduled_at?: string;
  scheduled_by?: string;
}

export interface TaskProjectLink {
  task_id: string;
  project_id: string;
  ingredient_ids: string[];
  params_snapshot: Partial<TaskVideoPayload> & { timeline_id?: string };
  publish_draft?: PublishDraft | null;
  created_at: number;
}

export const fetchProjects = () => apiRequest<ProjectsListResponse>("/api/studio/projects");

export const createProject = (payload: {
  name: string;
  template_id?: string;
  description?: string;
  visual_style_prompt?: string;
  flow_instructions?: string;
  default_params?: Partial<TaskVideoPayload>;
  target_duration_sec?: number;
  resolution?: TimelineResolution;
  default_video_generator?: FlowGeneratorId;
  default_execution_mode?: FlowExecutionMode;
  pinned_ingredient_ids?: string[];
  social_defaults?: Partial<ProjectSocialDefaults>;
  set_active?: boolean;
}) =>
  apiRequest<{ project: StudioProject } & ProjectsListResponse>("/api/studio/projects", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const setActiveProject = (project_id: string) =>
  apiRequest<{ active_project_id: string; project: StudioProject }>("/api/studio/projects/active", {
    method: "PUT",
    body: JSON.stringify({ project_id }),
  });

export const patchProject = (
  projectId: string,
  payload: {
    name?: string;
    template_id?: string;
    description?: string;
    visual_style_prompt?: string;
    flow_instructions?: string;
    default_params?: Partial<TaskVideoPayload>;
    target_duration_sec?: number;
    resolution?: TimelineResolution;
    default_video_generator?: FlowGeneratorId;
    default_execution_mode?: FlowExecutionMode;
    pinned_ingredient_ids?: string[];
    social_defaults?: Partial<ProjectSocialDefaults>;
  },
) =>
  apiRequest<{ project: StudioProject }>(`/api/studio/projects/${encodeURIComponent(projectId)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });

export const deleteProject = (projectId: string) =>
  apiRequest<{ deleted_id: string; active_project_id: string }>(
    `/api/studio/projects/${encodeURIComponent(projectId)}`,
    { method: "DELETE" },
  );

export const fetchIngredients = (params?: {
  project_id?: string;
  include_global?: boolean;
  kind?: string;
}) => {
  const query = new URLSearchParams();
  if (params?.project_id) query.set("project_id", params.project_id);
  if (params?.include_global === false) query.set("include_global", "false");
  if (params?.kind) query.set("kind", params.kind);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiRequest<{ ingredients: StudioIngredient[] }>(`/api/studio/ingredients${suffix}`);
};

export const createIngredient = (payload: {
  name: string;
  tag?: string;
  kind: IngredientKind;
  scope: IngredientScope;
  project_id?: string;
  anchor_prompt?: string;
  facts?: string[];
  voice_name?: string;
  voice_rate?: number | null;
  bgm_file?: string;
  bgm_volume?: number | null;
  local_material_files?: string[];
  puppet_rig?: PuppetRigConfig;
}) =>
  apiRequest<{ ingredient: StudioIngredient }>("/api/studio/ingredients", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const patchIngredient = (
  ingredientId: string,
  payload: Partial<{
    name: string;
    tag: string;
    kind: IngredientKind;
    scope: IngredientScope;
    project_id: string;
    anchor_prompt: string;
    facts: string[];
    voice_name: string;
    voice_rate: number | null;
    bgm_file: string;
    bgm_volume: number | null;
    local_material_files: string[];
    puppet_rig: PuppetRigConfig;
  }>,
) =>
  apiRequest<{ ingredient: StudioIngredient }>(
    `/api/studio/ingredients/${encodeURIComponent(ingredientId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
  );

export const deleteIngredient = (ingredientId: string) =>
  apiRequest<{ deleted_id: string }>(
    `/api/studio/ingredients/${encodeURIComponent(ingredientId)}`,
    {
      method: "DELETE",
    },
  );

export const uploadIngredientAsset = (
  ingredientId: string,
  file: File,
  opts?: {
    stage_label?: string;
    replace_asset_id?: string;
    make_primary?: boolean;
    keep_history?: boolean;
  },
) => {
  const form = new FormData();
  form.append("file", file);
  const query = new URLSearchParams();
  if (opts?.stage_label) query.set("stage_label", opts.stage_label);
  if (opts?.replace_asset_id) query.set("replace_asset_id", opts.replace_asset_id);
  if (opts?.make_primary !== undefined) query.set("make_primary", String(opts.make_primary));
  if (opts?.keep_history !== undefined) query.set("keep_history", String(opts.keep_history));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiRequest<{ ingredient: StudioIngredient; asset: IngredientAsset }>(
    `/api/studio/ingredients/${encodeURIComponent(ingredientId)}/assets${suffix}`,
    {
      method: "POST",
      body: form,
    },
  );
};

export const patchIngredientAsset = (
  ingredientId: string,
  assetId: string,
  payload: { stage_label?: string; make_primary?: boolean },
) =>
  apiRequest<{ ingredient: StudioIngredient }>(
    `/api/studio/ingredients/${encodeURIComponent(ingredientId)}/assets/${encodeURIComponent(assetId)}`,
    { method: "PATCH", body: JSON.stringify(payload) },
  );

export const transformIngredientAsset = (
  ingredientId: string,
  assetId: string,
  payload: {
    crop_aspect?: "" | "9:16" | "16:9" | "1:1";
    remove_bg?: "" | "auto" | "white" | "green";
    flip_horizontal?: boolean;
    resize_max?: number;
    brightness?: number;
    contrast?: number;
    saturation?: number;
    warmth?: number;
    match_asset_id?: string;
    match_ingredient_id?: string;
    match_strength?: number;
    stage_label?: string;
    replace?: boolean;
    make_primary?: boolean;
    keep_history?: boolean;
  },
) =>
  apiRequest<{ ingredient: StudioIngredient; asset: IngredientAsset }>(
    `/api/studio/ingredients/${encodeURIComponent(ingredientId)}/assets/${encodeURIComponent(assetId)}/transform`,
    { method: "POST", body: JSON.stringify(payload) },
  );

export const saveTaskPublishDraft = (
  taskId: string,
  payload: {
    platforms: Array<"youtube" | "facebook">;
    title: string;
    description: string;
    tags: string[];
    youtube_privacy?: "private" | "unlisted" | "public";
    youtube_made_for_kids?: boolean | null;
    facebook_page_id?: string;
    facebook_mode?: "auto" | "reels" | "video";
    video_file?: string;
    scheduled_at?: string;
    first_comment?: string;
    platform_copy?: Partial<Record<"youtube" | "facebook", PlatformCopyItem>>;
    staged_by?: string;
  },
) =>
  apiRequest<{ link: TaskProjectLink; publish_draft: PublishDraft | null }>(
    `/api/studio/tasks/${encodeURIComponent(taskId)}/publish-draft`,
    { method: "POST", body: JSON.stringify(payload) },
  );

export const approveTaskPublishDraft = (
  taskId: string,
  payload?: Parameters<typeof saveTaskPublishDraft>[1],
) =>
  apiRequest<{ link: TaskProjectLink; publish_draft: PublishDraft | null }>(
    `/api/studio/tasks/${encodeURIComponent(taskId)}/publish-draft/approve`,
    {
      method: "POST",
      body: payload ? JSON.stringify(payload) : undefined,
    },
  );

export const revokeTaskPublishApproval = (taskId: string) =>
  apiRequest<{ link: TaskProjectLink | null; publish_draft: PublishDraft | null }>(
    `/api/studio/tasks/${encodeURIComponent(taskId)}/publish-draft/revoke`,
    { method: "POST" },
  );

export type TimelineAspect = "9:16" | "16:9" | "1:1";
export type TimelineFitMode = "cover" | "contain";
export type TimelineMotion =
  | "none"
  | "zoom_in"
  | "zoom_out"
  | "pan_up"
  | "pan_down"
  | "pan_left"
  | "pan_right"
  | "shake";
export type SlotPanelMotion = "" | "auto" | TimelineMotion;
export type TimelineTransition = "none" | "xfade";
export type ClipSourceType =
  | "local_material"
  | "ingredient"
  | "task_video"
  | "timeline_media"
  | "flow_inbox"
  | "bgm";

export type FlowMode = "ingredients" | "frame_relay" | "scene_break";
export type FlowSlotStatus = "missing" | "generating" | "matched" | "duration_short" | "failed";

export interface TimelineFlowSlot {
  id: string;
  slot_index: number;
  title_vi: string;
  slug_filename: string;
  voiceover_vi: string;
  voice_name?: string;
  voice_rate?: number | null;
  veo_prompt_en: string;
  flow_mode: FlowMode;
  camera_motion: string;
  panel_motion?: SlotPanelMotion;
  clip_volume?: number | null;
  hard_cut_parts?: boolean;
  anchor_ingredient_id: string;
  start_asset_id?: string;
  end_asset_id?: string;
  ingredient_tags: string[];
  tts_duration_sec: number;
  recommended_flow_seconds: number;
  target_speed?: number | null;
  target_playback_sec?: number | null;
  extend_needed: boolean;
  stage_lines?: StageLine[];
  stage_vo_file?: string;
  line_timings?: StageLineTiming[];
  status: FlowSlotStatus;
  status_note: string;
  matched_files: string[];
  selected_file: string;
  alternate_takes: string[];
  matched_duration_sec: number;
  end_frame_url: string;
  prev_end_frame_url: string;
  video_url?: string;
  audio_url?: string;
  node_x?: number | null;
  node_y?: number | null;
  cost_usd?: number;
  active_take_cost_usd?: number;
  regen_cost_usd?: number;
  generation_runs?: CostRunEntry[];
}

export interface TimelineFlowChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  idea_summary: string;
  proposed_slots: TimelineFlowSlot[];
  created_at: number;
}

export interface MuseScriptTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  video_title: string;
  scene_count: number;
  account_id: string;
  account_label: string;
  migrated_from_label: string;
  created_at: number;
}

export interface MuseScriptSession {
  account_id: string;
  account_label: string;
  thread_url: string;
  messages: Array<{ role: string; content: string }>;
  turns: MuseScriptTurn[];
  awaiting_review: boolean;
  auto_export_video: boolean;
}

export interface FlowSyncResponse {
  timeline?: TimelineSequence;
  timeline_id?: string;
  inbox_dir?: string;
  shotlist_path?: string;
  matched_count?: number;
  total_slots?: number;
  missing_slots?: number[];
  duration_short_slots?: number[];
  unmatched_files?: string[];
  uploaded_files?: string[];
  sync_job?: ActionJob;
}

export interface TimelineColorAdjust {
  brightness: number;
  contrast: number;
  red_shift: number;
  blue_shift: number;
}

export interface TimelineV1Clip {
  id: string;
  label: string;
  source_type: ClipSourceType;
  filename: string;
  ingredient_id: string;
  asset_id: string;
  task_id: string;
  media_kind?: "image" | "video" | "audio";
  is_image: boolean;
  natural_duration: number;
  trim_start: number;
  trim_end: number;
  speed: number;
  volume: number;
  fit_mode: TimelineFitMode;
  motion: TimelineMotion;
  transition_in: TimelineTransition;
  transition_duration: number;
  anchor_ingredient_id: string;
  linked_prev_end_frame: boolean;
  intentional_scene_break: boolean;
  auto_color_match: boolean;
  color_adjust: TimelineColorAdjust;
  prompt: string;
  beat_text: string;
  first_frame_url: string;
  last_frame_url: string;
}

export interface TimelineV2Clip {
  id: string;
  label: string;
  source_type: ClipSourceType;
  filename: string;
  ingredient_id: string;
  asset_id: string;
  task_id: string;
  is_image: boolean;
  start_sec: number;
  duration: number;
  trim_start: number;
  x_pct: number;
  y_pct: number;
  width_pct: number;
  opacity: number;
}

export interface TimelineSubtitleItem {
  id: string;
  text: string;
  start_sec: number;
  end_sec: number;
  linked_a1_id: string;
  linked_v1_id: string;
}

export interface TimelineA1Clip {
  id: string;
  label: string;
  text: string;
  voice_name: string;
  voice_rate: number;
  source_type: ClipSourceType;
  filename: string;
  start_sec: number;
  duration: number;
  trim_start: number;
  trim_end: number;
  volume: number;
  linked_v1_id: string;
}

export interface TimelineA2Clip {
  id: string;
  label: string;
  source_type: ClipSourceType;
  filename: string;
  start_sec: number;
  duration: number;
  trim_start: number;
  volume: number;
  fade_in: number;
  fade_out: number;
  loop: boolean;
  duck_under_voice?: boolean;
}

export interface TimelineSubtitleStyle {
  enabled: boolean;
  font_name: string;
  font_size: number;
  text_color: string;
  stroke_color: string;
  stroke_width: number;
  x_pct: number;
  y_pct: number;
  max_width_pct: number;
  display_mode?: "sentence" | "word_by_word";
  animation?: "none" | "pop_spring";
}

export interface TimelineV1LayoutSlot {
  clip_id: string;
  index: number;
  start_sec: number;
  end_sec: number;
  effective_duration: number;
  overlap_in_sec: number;
}

export interface ContinuitySeam {
  seam_id: string;
  index: number;
  from_clip_id: string;
  to_clip_id: string;
  from_label: string;
  to_label: string;
  from_last_frame_url: string;
  to_first_frame_url: string;
  score: number;
  status: "seamless" | "warning" | "broken" | "scene_break";
  metrics: {
    luma_similarity: number;
    color_similarity: number;
    structure_similarity: number;
  };
  reasons: string[];
  recommended_fix: string;
  suggested_color_adjust: TimelineColorAdjust;
}

export interface ContinuityAuditReport {
  overall_score: number;
  seam_count: number;
  broken_seams_count: number;
  warning_seams_count: number;
  strict_gate_passed: boolean;
  seams: ContinuitySeam[];
}

export interface AnimalCoverConfig {
  enabled: boolean;
  reference_video_file: string;
  reference_video_url?: string;
  source_url: string;
  reference_duration_sec: number;
  animal_subject: string;
  animal_style: "anthro_2legs" | "natural_4legs";
  audio_mode: "keep_original" | "ai_generated";
  cover_mode: "auto" | "muse_v2v" | "keyframe_fallback";
}

export interface TimelineSequence {
  id: string;
  project_id: string;
  name: string;
  aspect: TimelineAspect;
  resolution?: TimelineResolution;
  target_duration_sec?: number;
  flash_hook_sec?: number;
  fps: number;
  strict_continuity: boolean;
  auto_duck_bgm: boolean;
  subtitle_style: TimelineSubtitleStyle;
  track_muted: Record<"v1" | "v2" | "t1" | "a1" | "a2", boolean>;
  v1_clips: TimelineV1Clip[];
  v2_clips: TimelineV2Clip[];
  t1_items: TimelineSubtitleItem[];
  a1_clips: TimelineA1Clip[];
  a2_clips: TimelineA2Clip[];
  flow_idea?: string;
  flow_voice_name?: string;
  flow_generator?: FlowGeneratorId;
  flow_execution_mode?: FlowExecutionMode;
  flow_ingredient_ids?: string[] | null;
  flow_chat_messages?: TimelineFlowChatMessage[];
  muse_script_session?: MuseScriptSession;
  animal_cover?: AnimalCoverConfig;
  flow_slots?: TimelineFlowSlot[];
  v1_layout: TimelineV1LayoutSlot[];
  total_duration: number;
  last_task_id: string;
  preview_task_id?: string;
  preview_filename: string;
  exported_video_filename?: string;
  exported_thumbnail_filename?: string;
  exported_video_url?: string;
  exported_thumbnail_url?: string;
  custom_thumbnail_filename?: string;
  custom_thumbnail_updated_at?: number;
  thumbnail_url?: string;
  exported_at?: number;
  exported_size_bytes?: number;
  exported_duration_sec?: number;
  continuity?: ContinuityAuditReport;
  cost_summary?: CostSummary;
  created_at: number;
  updated_at: number;
}

export interface TimelineSummary {
  id: string;
  project_id: string;
  name: string;
  aspect: TimelineAspect;
  resolution?: TimelineResolution;
  target_duration_sec?: number;
  flow_generator?: FlowGeneratorId;
  flow_execution_mode?: FlowExecutionMode;
  flow_ingredient_ids?: string[] | null;
  v1_count: number;
  a1_count: number;
  flow_slots_count?: number;
  flow_matched_count?: number;
  total_duration: number;
  strict_continuity: boolean;
  last_task_id: string;
  exported_video_filename?: string;
  exported_thumbnail_filename?: string;
  exported_video_url?: string;
  exported_thumbnail_url?: string;
  custom_thumbnail_filename?: string;
  custom_thumbnail_updated_at?: number;
  thumbnail_url?: string;
  exported_at?: number;
  exported_size_bytes?: number;
  exported_duration_sec?: number;
  cost_summary?: CostSummary;
  created_at: number;
  updated_at: number;
}

export const fetchTimelines = (projectId = "") =>
  apiRequest<{ timelines: TimelineSummary[] }>(
    `/api/studio/timelines${projectId ? `?project_id=${encodeURIComponent(projectId)}` : ""}`,
  );

export const createTimeline = (payload: {
  project_id?: string;
  name?: string;
  aspect?: TimelineAspect;
  resolution?: TimelineResolution;
  target_duration_sec?: number;
  flow_generator?: FlowGeneratorId;
  flow_execution_mode?: FlowExecutionMode;
  flow_ingredient_ids?: string[] | null;
  strict_continuity?: boolean;
  auto_duck_bgm?: boolean;
  script?: string;
  ingredient_ids?: string[];
  voice_name?: string;
  voice_rate?: number;
  beats?: Array<Record<string, unknown>>;
}) =>
  apiRequest<{ timeline: TimelineSequence }>("/api/studio/timelines", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const fetchTimeline = (timelineId: string, audit = true) =>
  apiRequest<{ timeline: TimelineSequence }>(
    `/api/studio/timelines/${encodeURIComponent(timelineId)}?audit=${audit ? "true" : "false"}`,
  );

export const patchTimeline = (
  timelineId: string,
  payload: Partial<{
    name: string;
    project_id: string;
    aspect: TimelineAspect;
    resolution: TimelineResolution;
    target_duration_sec: number;
    strict_continuity: boolean;
    auto_duck_bgm: boolean;
    subtitle_style: Partial<TimelineSubtitleStyle>;
    track_muted: Partial<Record<"v1" | "v2" | "t1" | "a1" | "a2", boolean>>;
    v1_clips: Partial<TimelineV1Clip>[];
    v2_clips: Partial<TimelineV2Clip>[];
    t1_items: Partial<TimelineSubtitleItem>[];
    a1_clips: Partial<TimelineA1Clip>[];
    a2_clips: Partial<TimelineA2Clip>[];
    flow_idea: string;
    flow_voice_name: string;
    flow_generator: FlowGeneratorId;
    flow_execution_mode: FlowExecutionMode;
    flow_ingredient_ids: string[] | null;
    flow_chat_messages: TimelineFlowChatMessage[];
    muse_script_session: Partial<MuseScriptSession>;
    animal_cover: Partial<AnimalCoverConfig>;
    flow_slots: Partial<TimelineFlowSlot>[];
    ops: Array<Record<string, unknown>>;
  }>,
) =>
  apiRequest<{ timeline: TimelineSequence }>(
    `/api/studio/timelines/${encodeURIComponent(timelineId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
  );

export const fetchFlowGenerators = () =>
  apiRequest<{ generators: FlowGeneratorInfo[] }>("/api/studio/timelines/flow/generators");

export const upsertFlowStoryboard = (
  timelineId: string,
  payload: {
    idea: string;
    scene_count?: number;
    voice_name?: string;
    voice_rate?: number;
    ingredient_ids?: string[];
    slots?: Array<Record<string, unknown>>;
    auto_synthesize_tts?: boolean;
    use_llm?: boolean;
  },
) =>
  apiRequest<FlowSyncResponse>(
    `/api/studio/timelines/${encodeURIComponent(timelineId)}/flow/storyboard`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

export const startFlowGeneration = (
  timelineId: string,
  payload: {
    generator?: FlowGeneratorId;
    execution_mode?: FlowExecutionMode;
    slot_indices?: number[];
    force_regenerate?: boolean;
    wait?: boolean;
    auto_export_video?: boolean;
  },
) =>
  apiRequest<{
    timeline: TimelineSequence;
    started_slots: number[];
    generator: FlowGeneratorId;
    execution_mode: FlowExecutionMode;
  }>(`/api/studio/timelines/${encodeURIComponent(timelineId)}/flow/generate`, {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const cancelFlowGeneration = (timelineId: string) =>
  apiRequest<{ timeline: TimelineSequence; cancelled: boolean }>(
    `/api/studio/timelines/${encodeURIComponent(timelineId)}/flow/cancel`,
    { method: "POST" },
  );

export interface StorageStatusResponse {
  database: {
    db_path: string;
    size_bytes: number;
    journal_mode: string;
    counts?: Record<string, number>;
  };
  r2: {
    enabled: boolean;
    bucket: string;
    endpoint_configured: boolean;
    public_base_url: string;
  };
}

export interface PresignUploadResponse {
  filename: string;
  mode: "r2_presigned_put" | "local_direct";
  r2_key: string;
  method: "PUT" | "POST";
  upload_url: string;
  content_type: string;
  expires_in: number;
}

export const fetchStorageStatus = () =>
  apiRequest<StorageStatusResponse>("/api/studio/storage/status");

export const presignStorageUpload = (payload: {
  category: "timeline" | "ingredient" | "material";
  entity_id: string;
  bucket?: string;
  filename: string;
  content_type?: string;
  slot_index?: number;
}) =>
  apiRequest<PresignUploadResponse>("/api/studio/storage/presign-upload", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const commitStorageUpload = <T = FlowSyncResponse>(payload: {
  r2_key: string;
  category: "timeline" | "ingredient" | "material";
  entity_id: string;
  filename?: string;
  content_type?: string;
  slot_index?: number;
  auto_sync?: boolean;
  auto_synthesize_tts?: boolean;
  async_sync?: boolean;
  stage_label?: string;
  make_primary?: boolean;
}) =>
  apiRequest<T>("/api/studio/storage/commit-upload", {
    method: "POST",
    body: JSON.stringify(payload),
  });

async function putFileToPresignedUrl(
  uploadUrl: string,
  file: File,
  contentType: string,
  onProgress?: (loadedRatio: number) => void,
): Promise<void> {
  if (typeof XMLHttpRequest === "undefined") {
    const res = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType || "application/octet-stream" },
      body: file,
    });
    if (!res.ok) {
      throw new ApiError(res.status, `Lỗi tải tệp lên R2 (HTTP ${res.status})`);
    }
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader("Content-Type", contentType || "application/octet-stream");
    xhr.upload.onprogress = (ev) => {
      if (onProgress && ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(1, ev.loaded / ev.total));
      }
    };
    xhr.onerror = () => {
      reject(new ApiError(0, "Không thể tải tệp trực tiếp lên R2"));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1);
        resolve();
        return;
      }
      reject(new ApiError(xhr.status, `R2 trả về mã HTTP ${xhr.status}`));
    };
    xhr.send(file);
  });
}

export const uploadFlowInboxFiles = async (
  timelineId: string,
  files: File[],
  autoSync = true,
  slotIndex?: number,
  onProgress?: (percent: number) => void,
  asyncSync = false,
): Promise<FlowSyncResponse> => {
  const firstFile = files[0];
  if (firstFile) {
    let firstPresign: PresignUploadResponse | null = null;
    try {
      firstPresign = await presignStorageUpload({
        category: "timeline",
        entity_id: timelineId,
        bucket: "inbox",
        filename: firstFile.name,
        content_type: firstFile.type || "video/mp4",
        slot_index: files.length === 1 ? slotIndex : undefined,
      });
    } catch {
      // Fallback to gateway multipart upload only when R2 is disabled or presign fails.
      firstPresign = null;
    }
    if (firstPresign?.mode === "r2_presigned_put") {
      try {
        let lastSyncResult: FlowSyncResponse | null = null;
        for (let idx = 0; idx < files.length; idx += 1) {
          const current = files[idx];
          if (!current) continue;
          const signed =
            idx === 0
              ? firstPresign
              : await presignStorageUpload({
                  category: "timeline",
                  entity_id: timelineId,
                  bucket: "inbox",
                  filename: current.name,
                  content_type: current.type || "video/mp4",
                });
          await putFileToPresignedUrl(signed.upload_url, current, signed.content_type, (ratio) => {
            if (onProgress) {
              const overall = ((idx + ratio) / files.length) * 95;
              onProgress(Math.min(95, Math.round(overall)));
            }
          });
          const isLast = idx === files.length - 1;
          lastSyncResult = await commitStorageUpload<FlowSyncResponse>({
            r2_key: signed.r2_key,
            category: "timeline",
            entity_id: timelineId,
            filename: signed.filename,
            content_type: signed.content_type,
            slot_index: files.length === 1 ? slotIndex : undefined,
            auto_sync: isLast ? autoSync : false,
            async_sync: isLast ? asyncSync : false,
          });
        }
        onProgress?.(100);
        if (lastSyncResult) {
          return lastSyncResult;
        }
      } catch {
        // Fallback to gateway multipart upload when CORS blocks direct R2 PUT (e.g. Tauri desktop origin).
      }
    }
  }

  const form = new FormData();
  for (const file of files) {
    form.append("files", file);
  }
  const slotParam = slotIndex ? `&slot_index=${slotIndex}` : "";
  const asyncParam = asyncSync ? "&async_sync=true" : "";
  const path = `/api/studio/timelines/${encodeURIComponent(timelineId)}/flow/inbox/upload?auto_sync=${autoSync ? "true" : "false"}${slotParam}${asyncParam}`;
  if (!onProgress || typeof XMLHttpRequest === "undefined") {
    return apiRequest<FlowSyncResponse>(path, {
      method: "POST",
      body: form,
    });
  }

  const backend = await getBackendInfo();
  if (backend.isRemote && !backend.baseUrl) {
    throw new ApiError(0, "Chưa cấu hình máy chủ backend", "BACKEND_UNCONFIGURED");
  }
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  const headers = buildHeaders(backend.token, false);

  return new Promise<FlowSyncResponse>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${base}${path}`);
    xhr.withCredentials = true;
    headers.forEach((value, key) => {
      xhr.setRequestHeader(key, value);
    });
    xhr.upload.onprogress = (ev) => {
      const pct =
        ev.lengthComputable && ev.total > 0
          ? Math.min(100, Math.round((ev.loaded / ev.total) * 100))
          : 50;
      onProgress(pct);
    };
    xhr.upload.onload = () => {
      onProgress(100);
    };
    xhr.onerror = () => {
      reject(new ApiError(0, "Không thể kết nối máy chủ khi tải tệp lên"));
    };
    xhr.onload = () => {
      const rawText = xhr.responseText || "";
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(rawText) as FlowSyncResponse);
        } catch {
          reject(new ApiError(xhr.status, "Phản hồi máy chủ không hợp lệ"));
        }
        return;
      }
      if (xhr.status === 401 && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("mppm:auth-unauthorized"));
      }
      reject(parseErrorText(xhr.status, rawText));
    };
    xhr.send(form);
  });
};

export const syncFlowInbox = (
  timelineId: string,
  payload?: {
    pace_mode?: "smart_fit" | "keep_raw";
    auto_harmonize?: boolean;
    clip_audio_volume?: number;
    auto_synthesize_tts?: boolean;
  },
) =>
  apiRequest<FlowSyncResponse>(
    `/api/studio/timelines/${encodeURIComponent(timelineId)}/flow/sync`,
    {
      method: "POST",
      body: JSON.stringify(payload ?? {}),
    },
  );

export const uploadTimelineThumbnail = (timelineId: string, file: File) => {
  const form = new FormData();
  form.append("file", file);
  return apiRequest<{
    timeline: TimelineSequence;
    thumbnail_url: string;
    width: number;
    height: number;
    size_bytes: number;
  }>(`/api/studio/timelines/${encodeURIComponent(timelineId)}/thumbnail/upload`, {
    method: "POST",
    body: form,
  });
};

export const uploadTimelineAnimalCover = (
  timelineId: string,
  file: File,
  opts?: Partial<
    Pick<AnimalCoverConfig, "animal_subject" | "animal_style" | "audio_mode" | "cover_mode">
  >,
) => {
  const form = new FormData();
  form.append("file", file);
  const qs = new URLSearchParams();
  if (opts?.animal_subject !== undefined) qs.set("animal_subject", opts.animal_subject);
  if (opts?.animal_style) qs.set("animal_style", opts.animal_style);
  if (opts?.audio_mode) qs.set("audio_mode", opts.audio_mode);
  if (opts?.cover_mode) qs.set("cover_mode", opts.cover_mode);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiRequest<{
    timeline: TimelineSequence;
    reference_video_file: string;
    reference_duration_sec: number;
  }>(`/api/studio/timelines/${encodeURIComponent(timelineId)}/animal-cover/upload${suffix}`, {
    method: "POST",
    body: form,
  });
};

export const importTimelineAnimalCoverUrl = (
  timelineId: string,
  payload: { url: string } & Partial<
    Pick<AnimalCoverConfig, "animal_subject" | "animal_style" | "audio_mode" | "cover_mode">
  >,
) =>
  apiRequest<{
    timeline: TimelineSequence;
    reference_video_file: string;
    reference_duration_sec: number;
  }>(`/api/studio/timelines/${encodeURIComponent(timelineId)}/animal-cover/import-url`, {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const swapFlowSlotTake = (
  timelineId: string,
  payload: { slot_index: number; filename: string; auto_synthesize_tts?: boolean },
) =>
  apiRequest<FlowSyncResponse>(
    `/api/studio/timelines/${encodeURIComponent(timelineId)}/flow/swap-take`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

export const openFlowInboxDirectory = (timelineId: string) =>
  apiRequest<{ opened: boolean; inbox_dir: string }>(
    `/api/studio/timelines/${encodeURIComponent(timelineId)}/flow/open-inbox`,
    { method: "POST" },
  );

export const deleteTimeline = (timelineId: string) =>
  apiRequest<{ deleted_id: string }>(`/api/studio/timelines/${encodeURIComponent(timelineId)}`, {
    method: "DELETE",
  });

export type TimelineRenderTarget = "auto" | "cloud_fast" | "windows_worker";

export const renderTimeline = (
  timelineId: string,
  payload?: {
    quality?: "preview" | "final";
    force_bypass_continuity?: boolean;
    render_target?: TimelineRenderTarget;
    wait?: boolean;
  },
) =>
  apiRequest<{
    task_id: string;
    timeline_id: string;
    quality?: string;
    render_target?: TimelineRenderTarget;
    state: number;
    progress: number;
    overall_continuity_score?: number;
    job_id?: string;
    job_type?: string;
    status?: string;
    video_url?: string;
    thumbnail_url?: string;
    preview_url?: string;
  }>(`/api/studio/timelines/${encodeURIComponent(timelineId)}/render`, {
    method: "POST",
    body: JSON.stringify(payload ?? {}),
  });

export const deleteIngredientAsset = (ingredientId: string, assetId: string) =>
  apiRequest<{ ingredient: StudioIngredient }>(
    `/api/studio/ingredients/${encodeURIComponent(ingredientId)}/assets/${encodeURIComponent(assetId)}`,
    { method: "DELETE" },
  );

export const promoteMaterialToIngredient = (payload: {
  source_type: "local_material" | "task_video";
  filename: string;
  task_id?: string;
  name?: string;
  tag?: string;
  kind?: IngredientKind;
  scope?: IngredientScope;
  project_id?: string;
  anchor_prompt?: string;
}) =>
  apiRequest<{ ingredient: StudioIngredient }>("/api/studio/ingredients/from-material", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const fetchTaskLinks = () =>
  apiRequest<{ links: Record<string, TaskProjectLink> }>("/api/studio/tasks/links");

export const linkTaskToProject = (
  taskId: string,
  payload: {
    project_id?: string;
    ingredient_ids?: string[];
    params_snapshot?: Partial<TaskVideoPayload>;
  },
) =>
  apiRequest<{ link: TaskProjectLink }>(`/api/studio/tasks/${encodeURIComponent(taskId)}/link`, {
    method: "POST",
    body: JSON.stringify(payload),
  });

// --- Auth & Pegacorn MFA ---

export interface AuthUser {
  id: string;
  username: string;
  display_name: string;
  role: string;
  must_change_password: boolean;
  two_factor_required: boolean;
  totp_enabled: boolean;
  totp_enabled_at?: number | null;
  passkey_count: number;
}

export interface AuthStatusResponse {
  auth_enabled: boolean;
  registration_disabled?: boolean;
  user_count: number;
  mfa_service_configured: boolean;
  enforce_2fa: boolean;
  authenticated: boolean;
  user: AuthUser | null;
}

export interface AuthLoginResponse {
  authenticated: boolean;
  mfa_required?: boolean;
  mfa_token?: string;
  methods?: Array<"totp" | "passkey" | string>;
  user: AuthUser | null;
  session_token?: string;
}

export interface PasskeyItem {
  id: string;
  name: string;
  deviceType?: string;
  backedUp?: boolean;
  lastUsedAt?: string | null;
  createdAt?: string;
}

export interface ApiTokenItem {
  id: string;
  name: string;
  prefix: string;
  kind: "mcp" | "worker" | string;
  last_used_at?: number | null;
  expires_at?: number | null;
  created_at: number;
}

export interface AuthSecurityResponse {
  user: AuthUser;
  mfa_service_configured: boolean;
  subject: {
    totpEnabled: boolean;
    totpEnabledAt?: string | null;
    recoveryCodesRemaining: number;
    passkeyCount: number;
    passkeys: PasskeyItem[];
    lockedUntil?: string | null;
  };
  tokens: ApiTokenItem[];
}

export const fetchAuthStatus = () => apiRequest<AuthStatusResponse>("/api/studio/auth/status");

export const loginWithPassword = async (payload: { username: string; password: string }) => {
  const res = await apiRequest<AuthLoginResponse>("/api/studio/auth/login", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (res.authenticated && res.session_token) {
    saveActiveBackendToken(res.session_token);
  }
  return res;
};

export const logoutSession = async () => {
  const res = await apiRequest<{ ok: boolean }>("/api/studio/auth/logout", { method: "POST" });
  if (isTauriRuntime()) {
    saveActiveBackendToken("");
    void invokeTauri("disconnect_muse_worker").catch(() => {});
  }
  return res;
};

export const verifyMfaTotp = async (payload: {
  mfa_token: string;
  code: string;
  allow_recovery?: boolean;
}) => {
  const res = await apiRequest<{
    authenticated: boolean;
    method: string;
    recoveryCodesRemaining?: number | null;
    user: AuthUser;
    session_token?: string;
  }>("/api/studio/auth/mfa/totp", {
    method: "POST",
    body: JSON.stringify({ allow_recovery: true, ...payload }),
  });
  if (res.authenticated && res.session_token) {
    saveActiveBackendToken(res.session_token);
  }
  return res;
};

export const startMfaPasskey = (mfaToken: string) =>
  apiRequest<{ challengeId: string; options: Record<string, unknown> }>(
    "/api/studio/auth/mfa/passkey/options",
    { method: "POST", body: JSON.stringify({ mfa_token: mfaToken }) },
  );

export const finishMfaPasskey = async (payload: {
  mfa_token: string;
  challenge_id: string;
  credential: Record<string, unknown>;
}) => {
  const res = await apiRequest<{ authenticated: boolean; user: AuthUser; session_token?: string }>(
    "/api/studio/auth/mfa/passkey/verify",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
  if (res.authenticated && res.session_token) {
    saveActiveBackendToken(res.session_token);
  }
  return res;
};

export const startPasskeyLogin = () =>
  apiRequest<{ challengeId: string; options: Record<string, unknown> }>(
    "/api/studio/auth/passkey/login/options",
    { method: "POST", body: JSON.stringify({}) },
  );

export const finishPasskeyLogin = async (payload: {
  challenge_id: string;
  credential: Record<string, unknown>;
}) => {
  const res = await apiRequest<{ authenticated: boolean; user: AuthUser; session_token?: string }>(
    "/api/studio/auth/passkey/login/verify",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
  if (res.authenticated && res.session_token) {
    saveActiveBackendToken(res.session_token);
  }
  return res;
};

export const fetchSecurityProfile = () =>
  apiRequest<AuthSecurityResponse>("/api/studio/auth/security");

export const changeAccountPassword = (payload: {
  current_password: string;
  new_password: string;
}) =>
  apiRequest<{ ok: boolean; user: AuthUser }>("/api/studio/auth/password", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const setupTotp2fa = (currentPassword: string) =>
  apiRequest<{
    setupToken: string;
    manualKey: string;
    otpauthUrl: string;
    expiresAt?: string;
  }>("/api/studio/auth/totp/setup", {
    method: "POST",
    body: JSON.stringify({ current_password: currentPassword }),
  });

export const enableTotp2fa = (payload: { setup_token: string; code: string }) =>
  apiRequest<{ totpEnabledAt: string; recoveryCodes: string[] }>("/api/studio/auth/totp/enable", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const regenerateRecoveryCodes = (payload: { current_password: string; code: string }) =>
  apiRequest<{ recoveryCodes: string[] }>("/api/studio/auth/totp/recovery/regenerate", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const disableTotp2fa = (payload: { current_password: string; code: string }) =>
  apiRequest<{ totpEnabled: boolean }>("/api/studio/auth/totp/disable", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const startPasskeyRegister = (currentPassword: string) =>
  apiRequest<{ challengeId: string; options: Record<string, unknown> }>(
    "/api/studio/auth/passkeys/register/options",
    { method: "POST", body: JSON.stringify({ current_password: currentPassword }) },
  );

export const finishPasskeyRegister = (payload: {
  challenge_id: string;
  name: string;
  credential: Record<string, unknown>;
}) =>
  apiRequest<{ passkey: PasskeyItem }>("/api/studio/auth/passkeys/register/verify", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const renamePasskey = (passkeyId: string, name: string) =>
  apiRequest<{ passkey: PasskeyItem }>(
    `/api/studio/auth/passkeys/${encodeURIComponent(passkeyId)}`,
    { method: "PATCH", body: JSON.stringify({ name }) },
  );

export const deletePasskey = (passkeyId: string, currentPassword: string) =>
  apiRequest<{ ok: boolean }>(`/api/studio/auth/passkeys/${encodeURIComponent(passkeyId)}`, {
    method: "DELETE",
    body: JSON.stringify({ current_password: currentPassword }),
  });

export const createApiToken = (payload: {
  name: string;
  kind: "mcp" | "worker";
  expires_days?: number;
}) =>
  apiRequest<{ token: ApiTokenItem; raw_token: string }>("/api/studio/auth/tokens", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const revokeApiToken = (tokenId: string) =>
  apiRequest<{ ok: boolean }>(`/api/studio/auth/tokens/${encodeURIComponent(tokenId)}`, {
    method: "DELETE",
  });

// --- Custom API Providers ---

export type CustomProviderCategory = "llm" | "video" | "tts";

export interface CustomProviderRecord {
  id: string;
  category: CustomProviderCategory;
  label: string;
  adapter: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  has_api_key?: boolean;
  enabled: boolean;
  is_default: boolean;
  created_at: number;
  updated_at: number;
}

export const fetchCustomProviders = (category = "") =>
  apiRequest<{ providers: CustomProviderRecord[] }>(
    `/api/studio/providers${category ? `?category=${encodeURIComponent(category)}` : ""}`,
  );

export const createCustomProvider = (payload: {
  category: CustomProviderCategory;
  label: string;
  adapter: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  enabled?: boolean;
  set_default?: boolean;
}) =>
  apiRequest<{ provider: CustomProviderRecord }>("/api/studio/providers", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const updateCustomProvider = (
  providerId: string,
  payload: {
    label?: string;
    adapter?: string;
    config?: Record<string, unknown>;
    secrets?: Record<string, string>;
    enabled?: boolean;
    set_default?: boolean;
  },
) =>
  apiRequest<{ provider: CustomProviderRecord }>(
    `/api/studio/providers/${encodeURIComponent(providerId)}`,
    { method: "PATCH", body: JSON.stringify(payload) },
  );

export const deleteCustomProvider = (providerId: string) =>
  apiRequest<{ deleted_id: string }>(`/api/studio/providers/${encodeURIComponent(providerId)}`, {
    method: "DELETE",
  });

export const testCustomProvider = (providerId: string) =>
  apiRequest<{ ok: boolean; provider_id: string; latency_ms?: number; message?: string }>(
    `/api/studio/providers/${encodeURIComponent(providerId)}/test`,
    { method: "POST" },
  );

// --- Tailnet Windows Worker ---

export interface WorkerNodeSummary {
  worker_id: string;
  hostname: string;
  tailnet_ip: string;
  capabilities: Record<string, unknown>;
  status: "online" | "offline";
  active_job_id: string;
  last_heartbeat_at: number;
}

export interface WorkerStatusResponse {
  online_count: number;
  total_count: number;
  queued_jobs: number;
  running_jobs: number;
  workers: WorkerNodeSummary[];
}

export const fetchWorkerStatus = () =>
  apiRequest<WorkerStatusResponse>("/api/studio/worker/status");

// --- Detached Backend Action Jobs ---

export type ActionJobStatus = "queued" | "running" | "completed" | "failed";

export interface ActionJob {
  job_id: string;
  action_type: string;
  scope_type: string;
  scope_id: string;
  status: ActionJobStatus;
  progress: number;
  label: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
  error: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  deduped?: boolean;
}

export const startActionJob = (payload: {
  action_type: string;
  scope_type?: string;
  scope_id?: string;
  payload?: Record<string, unknown>;
}) =>
  apiRequest<{ job: ActionJob }>("/api/studio/jobs", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const fetchActionJobs = (params?: {
  scope_type?: string;
  scope_id?: string;
  action_type?: string;
  active_only?: boolean;
  limit?: number;
}) => {
  const query = new URLSearchParams();
  if (params?.scope_type) query.set("scope_type", params.scope_type);
  if (params?.scope_id) query.set("scope_id", params.scope_id);
  if (params?.action_type) query.set("action_type", params.action_type);
  if (params?.active_only === false) query.set("active_only", "false");
  if (params?.limit) query.set("limit", String(params.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiRequest<{ jobs: ActionJob[] }>(`/api/studio/jobs${suffix}`);
};

export const fetchActionJob = (jobId: string) =>
  apiRequest<{ job: ActionJob }>(`/api/studio/jobs/${encodeURIComponent(jobId)}`);

// --- Web Push Notifications ---

export interface NotificationCategory {
  id: string;
  label: string;
}

export interface PushDeviceSummary {
  id: string;
  label: string;
  updated_at: number;
}

export interface NotificationsConfigResponse {
  vapid_public_key: string;
  preferences: Record<string, boolean>;
  categories: NotificationCategory[];
  subscription_count: number;
  desktop_connected?: boolean;
  devices?: PushDeviceSummary[];
}

export interface DesktopNotificationEvent {
  seq: number;
  event_id: string;
  ts: number;
  category: string;
  title: string;
  body: string;
  url: string;
  tag: string;
}

export const fetchNotificationsConfig = () =>
  apiRequest<NotificationsConfigResponse>("/api/studio/notifications/config");

export const fetchNotificationEvents = (afterSeq = 0) =>
  apiRequest<{ latest_seq: number; events: DesktopNotificationEvent[] }>(
    `/api/studio/notifications/events?after_seq=${Math.max(0, Math.floor(afterSeq))}`,
  );

export const subscribeWebPush = (payload: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  user_agent?: string;
}) =>
  apiRequest<{ subscription: { id: string; endpoint: string }; subscription_count: number }>(
    "/api/studio/notifications/subscribe",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

export const unsubscribeWebPush = (endpoint: string) =>
  apiRequest<{ deleted: boolean; subscription_count: number }>(
    "/api/studio/notifications/unsubscribe",
    {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    },
  );

export const patchNotificationPreferences = (preferences: Record<string, boolean>) =>
  apiRequest<{ preferences: Record<string, boolean> }>("/api/studio/notifications/preferences", {
    method: "PATCH",
    body: JSON.stringify({ preferences }),
  });

export const sendTestWebPush = (endpoint = "", channel: "all" | "web" | "desktop" = "all") =>
  apiRequest<{ sent: number; failed: number; pruned: number }>("/api/studio/notifications/test", {
    method: "POST",
    body: JSON.stringify({ endpoint, channel }),
  });

export const deleteWebPushDevice = (subId: string) =>
  apiRequest<{ deleted: boolean; subscription_count: number }>(
    `/api/studio/notifications/subscriptions/${encodeURIComponent(subId)}`,
    { method: "DELETE" },
  );

// --- Extension Modules (muse2api) ---

export type Muse2ApiExecutionTarget = "local" | "worker" | "external_api";

export interface Muse2ApiExternalApiConfig {
  base_url: string;
  video_model: string;
  image_model: string;
  chat_model: string;
  video_submit_path: string;
  video_poll_path_template: string;
  video_url_jmespath: string;
  image_submit_path: string;
  image_poll_path_template: string;
  image_url_jmespath: string;
  chat_path: string;
  headers_json: string;
  max_concurrency: number;
  supports_end_frame: boolean;
  has_api_key?: boolean;
}

export interface Muse2ApiBootstrapSummary {
  enabled: boolean;
  execution_target?: Muse2ApiExecutionTarget;
  worker_connected?: boolean;
  worker_id?: string;
  worker_hostname?: string;
  state: string;
  ready: boolean;
  source_installed: boolean;
  installed_commit: string;
  installed_version: string;
  latest_commit: string;
  update_available: boolean;
  last_checked_at: number;
  account_count: number;
  chromium_available: boolean;
  local_chromium_available?: boolean;
  active_account_id?: string;
  active_account_label?: string;
  standby_account_count?: number;
  manual_action_count?: number;
  quota_exhausted?: boolean;
  quota_message?: string;
}

export interface Muse2ApiAccountQuota {
  plan: string;
  used_pct: number | null;
  resets_at: string;
  extra_used_pct?: number | null;
  extra_left: string;
  found: boolean;
  checked_at: number;
}

export interface Muse2ApiAccountSummary {
  id: string;
  label: string;
  enabled: boolean;
  is_active: boolean;
  auth_mode?: "companion_profile" | "cookie";
  profile_state?: string;
  display_name?: string;
  email?: string;
  otp_host?: string;
  quota_exhausted: boolean;
  quota_exhausted_at?: number;
  quota?: Muse2ApiAccountQuota | null;
  cooldown_until: number;
  status: string;
  cookie_count: number;
  has_required_cookies: boolean;
  missing_cookies: string[];
  earliest_expiry: number | null;
  last_used_at: number;
  last_error: string;
  success_count: number;
  fail_count: number;
}

export interface Muse2ApiAccountTestResponse {
  ok: boolean;
  busy: boolean;
  account_id: string;
  latency_ms: number;
  quota: Muse2ApiAccountQuota | null;
  message: string;
  status: Muse2ApiStatusResponse;
}

export interface Muse2ApiStatusResponse {
  module_id: string;
  repo: string;
  pinned_commit: string;
  enabled: boolean;
  execution_target?: Muse2ApiExecutionTarget;
  worker_connected?: boolean;
  worker_id?: string;
  worker_hostname?: string;
  state: string;
  ready: boolean;
  running: boolean;
  port: number;
  cdp_port: number;
  check_interval_hours: number;
  source_installed: boolean;
  has_previous_version: boolean;
  installed_commit: string;
  installed_version: string;
  previous_commit: string;
  latest_commit: string;
  latest_commit_date: string;
  latest_commit_message: string;
  latest_tag: string;
  last_checked_at: number;
  update_available: boolean;
  last_check_error: string;
  runtime_error: string;
  chromium_available: boolean;
  local_chromium_available?: boolean;
  active_account_id: string;
  active_account_label: string;
  standby_account_count: number;
  manual_action_count?: number;
  quota_exhausted: boolean;
  quota_message: string;
  external_api?: Muse2ApiExternalApiConfig;
  accounts: Muse2ApiAccountSummary[];
  logs: string[];
}

export const fetchMuse2ApiStatus = () =>
  apiRequest<Muse2ApiStatusResponse>("/api/studio/modules/muse2api/status");

export const patchMuse2ApiConfig = (payload: {
  enabled?: boolean;
  execution_target?: Muse2ApiExecutionTarget;
  external_api?: Partial<Muse2ApiExternalApiConfig> & {
    api_key?: string;
    clear_api_key?: boolean;
  };
}) =>
  apiRequest<Muse2ApiStatusResponse>("/api/studio/modules/muse2api/config", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });

export const testMuse2ApiExternalApi = () =>
  apiRequest<{
    ok: boolean;
    latency_ms: number;
    message: string;
    status: Muse2ApiStatusResponse;
  }>("/api/studio/modules/muse2api/external-api/test", {
    method: "POST",
  });

export const checkMuse2ApiUpdate = () =>
  apiRequest<Muse2ApiStatusResponse>("/api/studio/modules/muse2api/check-update", {
    method: "POST",
  });

export const addMuse2ApiAccount = (payload: {
  label: string;
  cookies: string;
  activate?: boolean;
}) =>
  apiRequest<{
    account: Muse2ApiAccountSummary;
    accounts?: Muse2ApiAccountSummary[];
    added_count?: number;
    updated_count?: number;
    status: Muse2ApiStatusResponse;
  }>("/api/studio/modules/muse2api/accounts", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const addMuse2ApiAccountsBatch = (payload: {
  accounts_text: string;
  label_prefix?: string;
  activate?: boolean;
}) =>
  apiRequest<{ accounts: Muse2ApiAccountSummary[]; status: Muse2ApiStatusResponse }>(
    "/api/studio/modules/muse2api/accounts/batch",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

export const patchMuse2ApiAccount = (
  accountId: string,
  payload: { label?: string; enabled?: boolean },
) =>
  apiRequest<{ account: Muse2ApiAccountSummary; status: Muse2ApiStatusResponse }>(
    `/api/studio/modules/muse2api/accounts/${encodeURIComponent(accountId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
  );

export const loginMuse2ApiAccount = (accountId: string) =>
  apiRequest<{ ok: boolean; status: Muse2ApiStatusResponse }>(
    `/api/studio/modules/muse2api/accounts/${encodeURIComponent(accountId)}/login`,
    { method: "POST" },
  );

export const focusMuse2ApiAccount = (accountId: string, minimize = false) =>
  apiRequest<{ ok: boolean; account_id: string; minimized: boolean }>(
    `/api/studio/modules/muse2api/accounts/${encodeURIComponent(accountId)}/focus`,
    {
      method: "POST",
      body: JSON.stringify({ minimize }),
    },
  );

export const selectMuse2ApiAccount = (accountId: string) =>
  apiRequest<{ account: Muse2ApiAccountSummary; status: Muse2ApiStatusResponse }>(
    `/api/studio/modules/muse2api/accounts/${encodeURIComponent(accountId)}/select`,
    { method: "POST" },
  );

export const renewMuse2ApiAccount = (accountId: string) =>
  apiRequest<{ results: Array<Record<string, unknown>>; status: Muse2ApiStatusResponse }>(
    `/api/studio/modules/muse2api/accounts/${encodeURIComponent(accountId)}/renew`,
    { method: "POST" },
  );

export const testMuse2ApiAccount = (accountId: string) =>
  apiRequest<Muse2ApiAccountTestResponse>(
    `/api/studio/modules/muse2api/accounts/${encodeURIComponent(accountId)}/test`,
    { method: "POST" },
  );

export const deleteMuse2ApiAccount = (accountId: string) =>
  apiRequest<{ deleted: string; status: Muse2ApiStatusResponse }>(
    `/api/studio/modules/muse2api/accounts/${encodeURIComponent(accountId)}`,
    { method: "DELETE" },
  );

export interface Muse2ApiBridgePairingResponse {
  pairing_code: string;
  gateway_url: string;
  worker_token: string;
  status: Muse2ApiStatusResponse;
}

export const createMuse2ApiBridgePairing = () =>
  apiRequest<Muse2ApiBridgePairingResponse>("/api/studio/modules/muse2api/bridge-pairing", {
    method: "POST",
  });

export async function downloadMuse2ApiExtensionZip(): Promise<void> {
  const backend = await getBackendInfo();
  if (backend.isRemote && !backend.baseUrl) {
    throw new ApiError(0, "Chưa cấu hình máy chủ backend", "BACKEND_UNCONFIGURED");
  }
  const base = backend.baseUrl ? backend.baseUrl.replace(/\/+$/, "") : "";
  const response = await fetch(`${base}/api/studio/modules/muse2api/extension.zip`, {
    credentials: "include",
    cache: "no-store",
    headers: buildHeaders(backend.token, false),
  });
  if (!response.ok) {
    throw await parseError(response);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "mppmp-muse-bridge.zip";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// --- Extension Modules (WaveSpeed AI) ---

export interface WaveSpeedModelPreset {
  id: string;
  label: string;
  price_hint?: string;
}

export interface WaveSpeedBootstrapSummary {
  enabled: boolean;
  state: string;
  ready: boolean;
  i2v_model: string;
  account_count: number;
  active_account_label?: string;
  active_balance_usd?: number | null;
  standby_account_count?: number;
  credit_exhausted?: boolean;
}

export interface WaveSpeedAccountSummary {
  id: string;
  label: string;
  masked_key: string;
  is_active: boolean;
  credit_exhausted: boolean;
  balance_usd: number | null;
  currency: string;
  checked_at: number;
  last_used_at: number;
  last_error: string;
  success_count: number;
  fail_count: number;
}

export interface WaveSpeedStatusResponse {
  module_id: string;
  enabled: boolean;
  state: string;
  ready: boolean;
  i2v_model: string;
  t2v_model: string;
  default_duration_mode: "auto" | "5" | "8";
  max_concurrency: number;
  i2v_presets: WaveSpeedModelPreset[];
  t2v_presets: WaveSpeedModelPreset[];
  active_account_id: string;
  active_account_label: string;
  active_balance_usd: number | null;
  standby_account_count: number;
  credit_exhausted: boolean;
  credit_message: string;
  accounts: WaveSpeedAccountSummary[];
}

export interface WaveSpeedAccountTestResponse {
  ok: boolean;
  account_id: string;
  latency_ms: number;
  balance_usd: number | null;
  currency: string;
  message: string;
  status: WaveSpeedStatusResponse;
}

export const fetchWaveSpeedStatus = () =>
  apiRequest<WaveSpeedStatusResponse>("/api/studio/modules/wavespeed/status");

export const patchWaveSpeedConfig = (payload: {
  enabled?: boolean;
  i2v_model?: string;
  t2v_model?: string;
  default_duration_mode?: "auto" | "5" | "8";
  max_concurrency?: number;
}) =>
  apiRequest<WaveSpeedStatusResponse>("/api/studio/modules/wavespeed/config", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });

export const addWaveSpeedAccount = (payload: {
  label: string;
  api_key: string;
  activate?: boolean;
}) =>
  apiRequest<{ account: WaveSpeedAccountSummary; status: WaveSpeedStatusResponse }>(
    "/api/studio/modules/wavespeed/accounts",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );

export const selectWaveSpeedAccount = (accountId: string) =>
  apiRequest<{ account: WaveSpeedAccountSummary; status: WaveSpeedStatusResponse }>(
    `/api/studio/modules/wavespeed/accounts/${encodeURIComponent(accountId)}/select`,
    { method: "POST" },
  );

export const testWaveSpeedAccount = (accountId: string) =>
  apiRequest<WaveSpeedAccountTestResponse>(
    `/api/studio/modules/wavespeed/accounts/${encodeURIComponent(accountId)}/test`,
    { method: "POST" },
  );

export const deleteWaveSpeedAccount = (accountId: string) =>
  apiRequest<{ deleted: string; status: WaveSpeedStatusResponse }>(
    `/api/studio/modules/wavespeed/accounts/${encodeURIComponent(accountId)}`,
    { method: "DELETE" },
  );

export type YoutubeRadarFormat = "all" | "short" | "long" | "mid";
export type YoutubeRadarSort = "viral_score" | "breakout" | "velocity" | "views";

export interface YoutubeRadarVideo {
  video_id: string;
  url: string;
  channel_id: string;
  channel_title: string;
  channel_subs: number;
  channel_age_days: number;
  channel_watched: boolean;
  region: string;
  format: "short" | "long" | "mid";
  title: string;
  title_vi: string;
  thumbnail_url: string;
  published_at: string;
  duration_sec: number;
  views: number;
  likes: number;
  comments: number;
  views_per_hour: number;
  delta_views_24h: number;
  breakout_ratio: number;
  outlier_score: number;
  viral_score: number;
  ai_replicable_score: number;
  ai_format_tag: "faceless_broll" | "ai_animation" | "ai_kol" | "general" | "excluded" | string;
  ai_exclude_reason: string;
  suggested_mode: "flow" | "puppet_2d" | "ai_kol" | string;
  key_phrase: string;
  hook_angle_vi: string;
  tags: string[];
  source_kind: string;
  last_seen_at: number;
}

export interface YoutubeRadarKeyword {
  keyword: string;
  keyword_vi: string;
  regions: string[];
  formats: string[];
  video_count: number;
  avg_breakout_ratio: number;
  avg_views_per_hour: number;
  max_views: number;
  best_ai_format_tag: string;
  suggested_mode: string;
  sample_video_ids: string[];
  viral_score: number;
}

export interface YoutubeRadarChannel {
  channel_id: string;
  title: string;
  country: string;
  subscribers: number;
  ai_style: string;
  watched: boolean;
}

export interface YoutubeRadarTrend {
  region: string;
  keyword: string;
  traffic: string;
}

export interface YoutubeRadarResponse {
  keywords: YoutubeRadarKeyword[];
  videos: YoutubeRadarVideo[];
  trends: YoutubeRadarTrend[];
  watched_channels: YoutubeRadarChannel[];
  quota: {
    date: string;
    units_used: number;
    search_calls: number;
    daily_limit: number;
  };
  auth_status: {
    configured: boolean;
    mode: "oauth" | "api_key" | "none" | string;
    channel_count: number;
    has_api_key: boolean;
  };
  last_scan_at: number;
  regions_available: string[];
  scan_summary?: {
    scanned_videos: number;
    ai_ready_count: number;
    new_watched_channels: number;
    units_spent: number;
    search_calls_spent: number;
    trends_count: number;
    auth_mode: string;
    warnings: string[];
  };
}

export interface YoutubeRadarScanPayload {
  regions?: string[];
  format?: "all" | "short" | "long";
  niche?: string;
  keywords?: string[];
  days?: number;
  max_search_calls?: number;
  include_trends?: boolean;
  include_most_popular?: boolean;
  include_watched_channels?: boolean;
  use_llm?: boolean;
}

export const fetchYoutubeRadar = (params?: {
  region?: string;
  format?: YoutubeRadarFormat;
  ai_only?: boolean;
  ai_tag?: string;
  min_breakout?: number;
  search?: string;
  sort?: YoutubeRadarSort;
  limit?: number;
}) => {
  const qs = new URLSearchParams();
  if (params?.region) qs.set("region", params.region);
  if (params?.format) qs.set("format", params.format);
  if (params?.ai_only !== undefined) qs.set("ai_only", String(params.ai_only));
  if (params?.ai_tag) qs.set("ai_tag", params.ai_tag);
  if (params?.min_breakout !== undefined && params.min_breakout > 0) {
    qs.set("min_breakout", String(params.min_breakout));
  }
  if (params?.search) qs.set("search", params.search);
  if (params?.sort) qs.set("sort", params.sort);
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiRequest<YoutubeRadarResponse>(`/api/studio/radar/youtube${suffix}`);
};

export const scanYoutubeRadar = (payload: YoutubeRadarScanPayload) =>
  apiRequest<YoutubeRadarResponse>("/api/studio/radar/youtube/scan", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const toggleYoutubeRadarChannelWatch = (channelId: string, watched: boolean) =>
  apiRequest<{ channel_id: string; watched: boolean }>(
    `/api/studio/radar/youtube/channels/${encodeURIComponent(channelId)}/watch`,
    {
      method: "POST",
      body: JSON.stringify({ watched }),
    },
  );

export const createTimelineFromRadar = (
  videoId: string,
  payload?: { project_id?: string; mode?: string },
) =>
  apiRequest<{ timeline: TimelineSequence; project_id: string }>(
    `/api/studio/radar/youtube/videos/${encodeURIComponent(videoId)}/create-timeline`,
    {
      method: "POST",
      body: JSON.stringify(payload ?? {}),
    },
  );
