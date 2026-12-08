import type { BootstrapInfo, CatalogsResponse, TaskVideoPayload } from "../../../shared/api";

const DRAFT_STORAGE_KEY = "mppm-draft";
const SERVER_PREFS_STORAGE_KEY = "mppm-server-prefs";

export interface ServerMachinePrefs {
  n_threads?: number;
  voice_name?: string;
  font_name?: string;
  video_source?: string;
  video_materials?: TaskVideoPayload["video_materials"];
  bgm_type?: string;
  bgm_file?: string;
}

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

function loadAllServerPrefs(): Record<string, ServerMachinePrefs> {
  try {
    const raw = localStorage.getItem(SERVER_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, ServerMachinePrefs>)
      : {};
  } catch {
    return {};
  }
}

export function loadServerMachinePrefs(serverId: string): ServerMachinePrefs | null {
  if (!serverId) return null;
  const all = loadAllServerPrefs();
  const entry = all[serverId];
  return entry && typeof entry === "object" ? entry : null;
}

export function saveServerMachinePrefs(serverId: string, params: TaskVideoPayload): void {
  if (!serverId) return;
  try {
    const all = loadAllServerPrefs();
    all[serverId] = {
      n_threads: params.n_threads,
      voice_name: params.voice_name,
      font_name: params.font_name,
      video_source: params.video_source,
      video_materials: params.video_materials ?? null,
      bgm_type: params.bgm_type,
      bgm_file: params.bgm_file,
    };
    localStorage.setItem(SERVER_PREFS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota errors.
  }
}

export function reconcileParamsForServer(
  params: TaskVideoPayload,
  options: {
    serverPrefs?: ServerMachinePrefs | null;
    applyServerPrefs?: boolean;
    bootstrap?: BootstrapInfo;
    catalogs?: CatalogsResponse;
    localMaterialFiles?: Set<string> | null;
  },
): { next: TaskVideoPayload; changed: boolean; adjustments: string[] } {
  const next: TaskVideoPayload = { ...params };
  let changed = false;
  const adjustments: string[] = [];
  const {
    serverPrefs,
    applyServerPrefs = false,
    bootstrap,
    catalogs,
    localMaterialFiles,
  } = options;

  if (applyServerPrefs) {
    if (serverPrefs) {
      if (
        typeof serverPrefs.n_threads === "number" &&
        Number.isFinite(serverPrefs.n_threads) &&
        serverPrefs.n_threads >= 1 &&
        serverPrefs.n_threads !== next.n_threads
      ) {
        next.n_threads = Math.round(serverPrefs.n_threads);
        changed = true;
      }
      if (
        typeof serverPrefs.voice_name === "string" &&
        serverPrefs.voice_name !== next.voice_name
      ) {
        next.voice_name = serverPrefs.voice_name;
        changed = true;
      }
      if (typeof serverPrefs.font_name === "string" && serverPrefs.font_name !== next.font_name) {
        next.font_name = serverPrefs.font_name;
        changed = true;
      }
      if (
        typeof serverPrefs.video_source === "string" &&
        serverPrefs.video_source !== next.video_source
      ) {
        next.video_source = serverPrefs.video_source;
        changed = true;
      }
      if (serverPrefs.video_materials !== undefined) {
        const nextMats = serverPrefs.video_materials ?? null;
        if (JSON.stringify(nextMats) !== JSON.stringify(next.video_materials ?? null)) {
          next.video_materials = nextMats;
          changed = true;
        }
      }
      if (typeof serverPrefs.bgm_type === "string" && serverPrefs.bgm_type !== next.bgm_type) {
        next.bgm_type = serverPrefs.bgm_type;
        changed = true;
      }
      if (typeof serverPrefs.bgm_file === "string" && serverPrefs.bgm_file !== next.bgm_file) {
        next.bgm_file = serverPrefs.bgm_file;
        changed = true;
      }
    } else if (bootstrap?.machine) {
      const recThreads = bootstrap.machine.recommended_n_threads;
      if (Number.isFinite(recThreads) && recThreads >= 1 && recThreads !== next.n_threads) {
        next.n_threads = Math.round(recThreads);
        changed = true;
      }
      const { defaults } = bootstrap.machine;
      if (defaults.voice_name && defaults.voice_name !== next.voice_name) {
        next.voice_name = defaults.voice_name;
        changed = true;
      }
      if (defaults.font_name && defaults.font_name !== next.font_name) {
        next.font_name = defaults.font_name;
        changed = true;
      }
      if (defaults.video_source && defaults.video_source !== next.video_source) {
        next.video_source = defaults.video_source;
        changed = true;
      }
    }
  }

  const maxThreads = Math.max(1, bootstrap?.machine?.cpu_threads ?? 32);
  const clampedThreads = Math.max(1, Math.min(maxThreads, Math.round(next.n_threads || 2)));
  if (clampedThreads !== next.n_threads) {
    next.n_threads = clampedThreads;
    changed = true;
  }

  if (catalogs) {
    const allVoices = catalogs.voice_groups.flatMap((group) => group.voices);
    if (allVoices.length > 0 && !allVoices.includes(next.voice_name)) {
      const voiceSet = new Set(allVoices);
      const candidates = [
        bootstrap?.active_voice_name ?? "",
        bootstrap?.machine?.defaults?.voice_name ?? "",
        "vi-VN-HoaiMyNeural-Female",
        allVoices.find((voice) => voice.startsWith("vi-VN")) ?? "",
        allVoices[0],
      ];
      const fallbackVoice = candidates.find((candidate) => candidate && voiceSet.has(candidate));
      if (fallbackVoice && fallbackVoice !== next.voice_name) {
        next.voice_name = fallbackVoice;
        changed = true;
        adjustments.push("giọng đọc");
      }
    }

    if (
      catalogs.fonts.length > 0 &&
      !catalogs.fonts.some((font) => font.value === next.font_name)
    ) {
      const defaultFont = bootstrap?.machine?.defaults?.font_name;
      const fallbackFont =
        catalogs.fonts.find((font) => font.value === defaultFont)?.value ??
        catalogs.fonts.find((font) => font.vietnamese_ready)?.value ??
        catalogs.fonts[0]?.value;
      if (fallbackFont && fallbackFont !== next.font_name) {
        next.font_name = fallbackFont;
        changed = true;
        adjustments.push("phông chữ");
      }
    }

    if (
      catalogs.video_sources.length > 0 &&
      !catalogs.video_sources.some((src) => src.id === next.video_source)
    ) {
      const fallbackSource =
        catalogs.video_sources.find((src) => src.id === "pexels")?.id ??
        catalogs.video_sources[0]?.id;
      if (fallbackSource && fallbackSource !== next.video_source) {
        next.video_source = fallbackSource;
        changed = true;
        adjustments.push("nguồn tư liệu");
      }
    }

    if (next.bgm_type === "custom" && next.bgm_file) {
      const bgmFiles = new Set(catalogs.bgm_files.map((item) => item.file));
      if (!bgmFiles.has(next.bgm_file)) {
        next.bgm_type = "random";
        next.bgm_file = "";
        changed = true;
        adjustments.push("nhạc nền");
      }
    }
  }

  if (
    localMaterialFiles &&
    Array.isArray(next.video_materials) &&
    next.video_materials.length > 0
  ) {
    const kept = next.video_materials.filter(
      (item) => item.provider !== "local" || localMaterialFiles.has(item.url),
    );
    if (kept.length !== next.video_materials.length) {
      next.video_materials = kept.length > 0 ? kept : null;
      if (kept.length === 0 && next.video_source === "local") {
        next.video_source = "pexels";
      }
      changed = true;
      adjustments.push("tệp cục bộ");
    }
  }

  return { next, changed, adjustments };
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
