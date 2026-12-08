import type { TaskVideoPayload } from "../../../shared/api";

const DRAFT_STORAGE_KEY = "mppm-draft";

export const DEFAULT_VIDEO_PARAMS: TaskVideoPayload = {
  video_subject: "",
  video_script: "",
  video_terms: [],
  video_aspect: "9:16",
  video_fit_mode: "cover",
  image_motion: "zoom",
  video_concat_mode: "random",
  video_transition_mode: null,
  video_clip_duration: 5,
  video_clip_speed: 1.0,
  match_materials_to_script: false,
  video_count: 1,
  video_source: "pexels",
  video_materials: null,
  custom_audio_file: null,
  video_language: "",
  voice_name: "vi-VN-HoaiMyNeural-Female",
  voice_volume: 1.0,
  voice_rate: 1.0,
  bgm_type: "random",
  bgm_file: "",
  bgm_volume: 0.2,
  video_music_prompt: "",
  subtitle_enabled: true,
  subtitle_position: "bottom",
  subtitle_display_mode: "sentence",
  subtitle_animation: "none",
  custom_position: 70,
  font_name: "BeVietnamPro-Bold.ttf",
  text_fore_color: "#FFFFFF",
  text_background_color: false,
  rounded_subtitle_background: false,
  font_size: 60,
  stroke_color: "#000000",
  stroke_width: 1.5,
  n_threads: 2,
  paragraph_number: 1,
  video_script_prompt: "",
  custom_system_prompt: "",
  confirm_aigei_charge: false,
  confirm_modelflare_charge: false,
};

export const KNOWN_VIDEO_FIELDS = new Set<string>([
  "video_subject",
  "video_script",
  "video_terms",
  "video_aspect",
  "video_fit_mode",
  "image_motion",
  "video_concat_mode",
  "video_transition_mode",
  "video_clip_duration",
  "video_clip_speed",
  "match_materials_to_script",
  "video_count",
  "video_source",
  "video_materials",
  "custom_audio_file",
  "video_language",
  "voice_name",
  "voice_volume",
  "voice_rate",
  "bgm_type",
  "bgm_file",
  "bgm_volume",
  "video_music_prompt",
  "sonilo_bgm_prompt",
  "subtitle_enabled",
  "subtitle_position",
  "subtitle_display_mode",
  "subtitle_animation",
  "custom_position",
  "font_name",
  "text_fore_color",
  "text_background_color",
  "rounded_subtitle_background",
  "font_size",
  "stroke_color",
  "stroke_width",
  "n_threads",
  "paragraph_number",
  "video_script_prompt",
  "custom_system_prompt",
  "confirm_aigei_charge",
  "confirm_modelflare_charge",
]);

export function loadDraftParams(): TaskVideoPayload {
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return DEFAULT_VIDEO_PARAMS;
    const parsed = JSON.parse(raw) as Partial<TaskVideoPayload>;
    return { ...DEFAULT_VIDEO_PARAMS, ...parsed };
  } catch {
    return DEFAULT_VIDEO_PARAMS;
  }
}

export function saveDraftParams(params: TaskVideoPayload): void {
  try {
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(params));
  } catch {
    // Ignore storage quota errors.
  }
}

export function normalizeTermsList(terms: TaskVideoPayload["video_terms"]): string[] {
  if (Array.isArray(terms)) {
    return terms.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof terms === "string") {
    return terms
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}
