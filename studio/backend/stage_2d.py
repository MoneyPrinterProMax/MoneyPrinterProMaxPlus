"""Zero-AI-cost 2D articulated puppet animation renderer with RMS lip-sync, comic VFX, and procedural Foley SFX."""

from __future__ import annotations

import contextlib
import functools
import hashlib
import math
import subprocess
import threading
import wave
from pathlib import Path
from typing import Any

import av
import numpy as np
from loguru import logger
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageOps

from app.utils import utils
from studio.backend import continuity, project_store, stage_compiler, timeline_store
from studio.backend.errors import StudioHttpError

_STAGE_SIZES: dict[str, tuple[int, int]] = {
    "9:16": (720, 1280),
    "16:9": (1280, 720),
    "1:1": (720, 720),
}
_FPS = 30
_SAMPLE_RATE = 44100
_SAMPLES_PER_FRAME = _SAMPLE_RATE // _FPS  # 1470 samples cleanly aligned to 30fps
_INK = (26, 30, 42, 255)

_BODY_PALETTES: dict[str, dict[str, Any]] = {
    "suit_male": {
        "torso": (42, 49, 66, 255),
        "shirt": (245, 247, 250, 255),
        "accent": (200, 48, 54, 255),
        "pants": (30, 35, 48, 255),
        "sleeve": (42, 49, 66, 255),
        "shoe": (18, 20, 26, 255),
        "skirt": False,
        "tie": True,
    },
    "dress_female": {
        "torso": (184, 41, 74, 255),
        "shirt": (252, 224, 212, 255),
        "accent": (245, 194, 66, 255),
        "pants": (248, 212, 194, 255),
        "sleeve": (248, 212, 194, 255),
        "shoe": (132, 22, 48, 255),
        "skirt": True,
        "tie": False,
    },
    "casual_male": {
        "torso": (59, 130, 246, 255),
        "shirt": (241, 245, 249, 255),
        "accent": (251, 191, 36, 255),
        "pants": (51, 65, 85, 255),
        "sleeve": (59, 130, 246, 255),
        "shoe": (241, 245, 249, 255),
        "skirt": False,
        "tie": False,
    },
    "office_female": {
        "torso": (241, 245, 249, 255),
        "shirt": (226, 232, 240, 255),
        "accent": (30, 41, 59, 255),
        "pants": (30, 41, 59, 255),
        "sleeve": (241, 245, 249, 255),
        "shoe": (30, 41, 59, 255),
        "skirt": True,
        "tie": True,
    },
    "matriarch": {
        "torso": (15, 82, 67, 255),
        "shirt": (236, 253, 245, 255),
        "accent": (234, 179, 8, 255),
        "pants": (19, 78, 74, 255),
        "sleeve": (15, 82, 67, 255),
        "shoe": (24, 34, 32, 255),
        "skirt": True,
        "tie": False,
    },
    "guard_doctor": {
        "torso": (244, 247, 252, 255),
        "shirt": (37, 99, 235, 255),
        "accent": (14, 165, 233, 255),
        "pants": (30, 41, 59, 255),
        "sleeve": (244, 247, 252, 255),
        "shoe": (20, 24, 34, 255),
        "skirt": False,
        "tie": False,
    },
    "gown_luxury": {
        "torso": (124, 24, 68, 255),
        "shirt": (252, 226, 214, 255),
        "accent": (245, 194, 66, 255),
        "pants": (248, 212, 194, 255),
        "sleeve": (248, 212, 194, 255),
        "shoe": (212, 165, 48, 255),
        "skirt": True,
        "tie": False,
    },
    "delivery_apron": {
        "torso": (100, 116, 139, 255),
        "shirt": (226, 232, 240, 255),
        "accent": (234, 179, 8, 255),
        "pants": (51, 65, 85, 255),
        "sleeve": (100, 116, 139, 255),
        "shoe": (71, 85, 105, 255),
        "skirt": False,
        "tie": False,
    },
    "ancient_robe": {
        "torso": (232, 240, 236, 255),
        "shirt": (186, 218, 206, 255),
        "accent": (212, 165, 48, 255),
        "pants": (196, 214, 208, 255),
        "sleeve": (232, 240, 236, 255),
        "shoe": (42, 48, 56, 255),
        "skirt": True,
        "tie": False,
    },
    "prison_stripes": {
        "torso": (232, 236, 242, 255),
        "shirt": (203, 213, 225, 255),
        "accent": (71, 85, 105, 255),
        "pants": (218, 224, 232, 255),
        "sleeve": (232, 236, 242, 255),
        "shoe": (51, 65, 85, 255),
        "skirt": False,
        "tie": False,
    },
}

_HEAD_PROPS = frozenset({"crown", "bandage"})


@functools.lru_cache(maxsize=32)
def _build_shadow_patch(sw: int, sh: int) -> Image.Image:
    """Thread-safe cached soft ground contact shadow patch."""
    pw = sw * 2 + 12
    ph = sh * 2 + 12
    patch = Image.new("RGBA", (pw, ph), (0, 0, 0, 0))
    sd = ImageDraw.Draw(patch)
    sd.ellipse((2, 2, pw - 3, ph - 3), fill=(20, 16, 14, 24))
    sd.ellipse((int(pw * 0.13), int(ph * 0.18), int(pw * 0.87), int(ph * 0.85)), fill=(20, 16, 14, 46))
    sd.ellipse((int(pw * 0.26), int(ph * 0.28), int(pw * 0.74), int(ph * 0.75)), fill=(20, 16, 14, 68))
    return patch


def _draw_floor_shadow(canvas: Image.Image, cx: float, foot_y: float, sh_w: int, sh_h: int) -> None:
    """Alpha-composite a soft layered contact shadow (avoid Draw RGBA alpha overwrite)."""
    patch = _build_shadow_patch(max(8, int(sh_w)), max(4, int(sh_h)))
    _composite_clipped(
        canvas,
        patch,
        int(round(cx - patch.width * 0.5)),
        int(round(foot_y - patch.height * 0.54)),
    )

_SKIN_TONE = (252, 219, 198, 255)
_EMOTION_ALIASES: dict[str, tuple[str, ...]] = {
    "neutral": ("neutral", "binh thuong", "mac dinh", "chinh", "face"),
    "angry": ("angry", "gian", "tuc", "quat", "du"),
    "smirk": ("smirk", "khay", "nhech", "lanh", "mia mai"),
    "cry": ("cry", "khoc", "buon", "nuoc mat"),
    "shock": ("shock", "soc", "kinh ngac", "hoang", "sung"),
    "happy": ("happy", "vui", "cuoi", "tuoi"),
    "kneel": ("kneel", "quy", "cau xin", "cry"),
}


@functools.lru_cache(maxsize=16)
def synth_foley_sfx(sfx_name: str, sr: int = _SAMPLE_RATE) -> np.ndarray:
    """Synthesize clean stereo float32 comic Foley SFX via numpy without external assets."""
    name = (sfx_name or "none").strip().lower()
    if name == "none":
        return np.zeros((0, 2), dtype=np.float32)

    rng = np.random.default_rng(42)

    def _stereo(mono: np.ndarray, gain: float = 0.72) -> np.ndarray:
        peak = float(np.max(np.abs(mono))) or 1.0
        norm = (mono / peak * gain).astype(np.float32)
        return np.stack([norm, norm], axis=1)

    if name == "slap":
        n = int(sr * 0.28)
        t = np.arange(n, dtype=np.float32) / sr
        noise = rng.normal(0.0, 1.0, n).astype(np.float32)
        # Sharp high-frequency transient + low palm thud
        hp = noise - np.concatenate([[0.0], noise[:-1]]) * 0.85
        crack = hp * np.exp(-t * 58.0)
        thump = np.sin(2.0 * np.pi * (220.0 - 110.0 * t) * t) * np.exp(-t * 22.0)
        return _stereo(crack * 0.9 + thump * 0.45, gain=0.82)

    if name == "table_slam":
        n = int(sr * 0.42)
        t = np.arange(n, dtype=np.float32) / sr
        freq = 92.0 - 58.0 * np.minimum(1.0, t / 0.18)
        sub = np.sin(2.0 * np.pi * freq * t) * np.exp(-t * 9.5)
        rattle = rng.normal(0.0, 1.0, n).astype(np.float32) * np.exp(-t * 24.0) * 0.35
        return _stereo(sub + rattle, gain=0.85)

    if name == "glass_shatter":
        n = int(sr * 0.65)
        t = np.arange(n, dtype=np.float32) / sr
        shards = sum(
            np.sin(2.0 * np.pi * f * t + rng.uniform(0, 6.28)) * np.exp(-t * (7.0 + idx * 2.5))
            for idx, f in enumerate((2650.0, 3490.0, 4420.0, 5810.0, 7120.0))
        )
        burst = rng.normal(0.0, 1.0, n).astype(np.float32) * np.exp(-t * 16.0) * 0.55
        return _stereo(shards * 0.35 + burst, gain=0.72)

    if name == "boom_sting":
        n = int(sr * 0.85)
        t = np.arange(n, dtype=np.float32) / sr
        freq = 84.0 * np.exp(-t * 2.4) + 26.0
        phase = np.cumsum(freq / sr) * 2.0 * np.pi
        body = np.sin(phase) * np.exp(-t * 3.4)
        punch = np.sin(2.0 * np.pi * 140.0 * t) * np.exp(-t * 35.0) * 0.4
        return _stereo(body + punch, gain=0.82)

    if name == "thunder":
        n = int(sr * 1.15)
        t = np.arange(n, dtype=np.float32) / sr
        raw = rng.normal(0.0, 1.0, n).astype(np.float32)
        # Moving average low-pass for deep rumble
        k = 64
        rumble = np.convolve(raw, np.ones(k, dtype=np.float32) / k, mode="same")
        env = np.minimum(1.0, t / 0.08) * np.exp(-np.maximum(0.0, t - 0.12) * 2.2)
        return _stereo(rumble * env, gain=0.78)

    if name == "phone_ring":
        n = int(sr * 0.78)
        t = np.arange(n, dtype=np.float32) / sr
        gate = ((t < 0.28) | ((t >= 0.40) & (t < 0.68))).astype(np.float32)
        tone = np.sin(2.0 * np.pi * 440.0 * t) + np.sin(2.0 * np.pi * 480.0 * t)
        return _stereo(tone * gate * 0.5, gain=0.55)

    if name == "crowd_gasp":
        n = int(sr * 0.48)
        t = np.arange(n, dtype=np.float32) / sr
        raw = rng.normal(0.0, 1.0, n).astype(np.float32)
        smooth = np.convolve(raw, np.ones(14, dtype=np.float32) / 14, mode="same")
        env = np.sin(np.pi * np.minimum(1.0, t / 0.45)) ** 1.4
        return _stereo(smooth * env, gain=0.65)

    if name == "footsteps":
        n = int(sr * 0.65)
        t = np.arange(n, dtype=np.float32) / sr
        out = np.zeros(n, dtype=np.float32)
        for hit in (0.04, 0.24, 0.44):
            dt = np.maximum(0.0, t - hit)
            mask = (t >= hit) & (dt < 0.14)
            out[mask] += np.sin(2.0 * np.pi * 115.0 * dt[mask]) * np.exp(-dt[mask] * 36.0)
        return _stereo(out, gain=0.65)

    return np.zeros((0, 2), dtype=np.float32)


def decode_audio_stereo_f32(path: Path, sample_rate: int = _SAMPLE_RATE) -> np.ndarray:
    """Decode any WAV/MP3/AAC clip into contiguous stereo float32 PCM via PyAV."""
    if path.suffix.lower() == ".wav":
        try:
            with wave.open(str(path), "rb") as wf:
                if wf.getframerate() == sample_rate and wf.getsampwidth() == 2:
                    raw = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16)
                    ch = max(1, wf.getnchannels())
                    f32 = (raw.astype(np.float32) / 32768.0).reshape(-1, ch)
                    if ch == 1:
                        return np.repeat(f32, 2, axis=1)
                    return f32[:, :2]
        except Exception:
            pass

    chunks: list[np.ndarray] = []
    with av.open(str(path)) as container:
        resampler = av.AudioResampler(format="fltp", layout="stereo", rate=sample_rate)
        for frame in container.decode(audio=0):
            for rframe in resampler.resample(frame):
                arr = rframe.to_ndarray()
                if arr.ndim == 2 and arr.shape[0] >= 2:
                    chunks.append(arr[:2].T.astype(np.float32))
                elif arr.ndim == 2 and arr.shape[0] == 1:
                    chunks.append(np.repeat(arr.T, 2, axis=1).astype(np.float32))
        for rframe in resampler.resample(None):
            arr = rframe.to_ndarray()
            if arr.ndim == 2 and arr.shape[0] >= 2:
                chunks.append(arr[:2].T.astype(np.float32))
    if not chunks:
        return np.zeros((0, 2), dtype=np.float32)
    return np.ascontiguousarray(np.vstack(chunks))


def _write_stereo_wav(path: Path, pcm: np.ndarray, sr: int = _SAMPLE_RATE) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(pcm, -0.99, 0.99)
    int16 = (clipped * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(int16.tobytes())


def _synth_offline_speech_pcm(text: str, rate: float, *, is_male: bool) -> np.ndarray:
    """Deterministic syllable-paced fallback waveform when Edge TTS is disabled or offline."""
    words = max(1, len(str(text or "").split()))
    dur = max(0.85, min(28.0, (words * 0.36) / max(0.6, rate)))
    n = int(round(dur * _SAMPLE_RATE))
    t = np.arange(n, dtype=np.float32) / _SAMPLE_RATE
    f0 = 122.0 if is_male else 212.0
    # Modulate envelope at natural syllable rate (~4.5 Hz) so RMS lip-sync opens/closes realistically
    syllable = np.maximum(0.0, np.sin(2.0 * np.pi * (4.4 * rate) * t)) ** 0.85
    gate = (t > 0.04) & (t < dur - 0.06)
    carrier = (
        0.55 * np.sin(2.0 * np.pi * f0 * t)
        + 0.30 * np.sin(2.0 * np.pi * (f0 * 2.0) * t)
        + 0.15 * np.sin(2.0 * np.pi * (f0 * 3.0) * t)
    )
    mono = (carrier * syllable * gate * 0.28).astype(np.float32)
    return np.stack([mono, mono], axis=1)


def _compute_mouth_levels(pcm: np.ndarray) -> list[int]:
    """Convert audio segment PCM into 30fps discrete mouth aperture states (0=closed, 1=half, 2=open)."""
    n_frames = max(1, (len(pcm) + _SAMPLES_PER_FRAME - 1) // _SAMPLES_PER_FRAME)
    if len(pcm) == 0:
        return [0] * n_frames
    mono = pcm.mean(axis=1)
    pad_len = n_frames * _SAMPLES_PER_FRAME - len(mono)
    if pad_len > 0:
        mono = np.concatenate([mono, np.zeros(pad_len, dtype=np.float32)])
    blocks = mono.reshape(n_frames, _SAMPLES_PER_FRAME)
    rms = np.sqrt(np.mean(blocks * blocks, axis=1))
    peak = float(np.percentile(rms, 95)) if len(rms) > 2 else float(np.max(rms))
    if peak < 1e-4:
        return [0] * n_frames

    levels: list[int] = []
    open_streak = 0
    for val in rms / peak:
        if val < 0.14:
            lv = 0
            open_streak = 0
        elif val < 0.46:
            lv = 1
            open_streak = 0
        else:
            open_streak += 1
            # Break long vowel plateaus visually so characters look articulate rather than frozen open
            lv = 1 if (open_streak % 5 == 0) else 2
        levels.append(lv)
    return levels


def _pick_character_voice(
    speaker_tag: str,
    chars_by_tag: dict[str, dict[str, Any]],
    *,
    default_voice: str,
    default_rate: float,
) -> tuple[str, float, bool]:
    ing = chars_by_tag.get(speaker_tag) or {}
    rig = project_store._normalize_puppet_rig(ing.get("puppet_rig"))
    body = rig["body_preset"]
    is_male = body in {"suit_male", "casual_male"}
    vname = str(ing.get("voice_name") or "").strip()
    vrate = float(ing.get("voice_rate") or default_rate or 1.0)
    if vname:
        return vname, vrate, is_male
    if speaker_tag == "narrator" or not ing:
        return (default_voice or "vi-VN-HoaiMyNeural-Female"), vrate, is_male
    if is_male:
        return "vi-VN-NamMinhNeural-Male", vrate, True
    return "vi-VN-HoaiMyNeural-Female", min(1.12, max(1.02, vrate)), False


def prepare_stage_slot_audio(
    *,
    timeline_id: str,
    slot_index: int,
    stage_lines: list[dict[str, Any]],
    chars_by_tag: dict[str, dict[str, Any]],
    default_voice: str,
    default_rate: float,
    media_dir: Path,
    allow_synth: bool = True,
) -> dict[str, Any]:
    """Synthesize multi-voice TTS, SFX track, and frame-exact 30fps lip-sync timelines for one scene slot."""
    media_dir.mkdir(parents=True, exist_ok=True)
    vo_chunks: list[np.ndarray] = []
    line_windows: list[dict[str, Any]] = []
    line_timings: list[dict[str, Any]] = []
    sfx_events: list[tuple[int, np.ndarray]] = []

    frame_cursor = 0
    tts_online = bool(allow_synth)

    for line in stage_lines:
        speaker = str(line.get("speaker") or "narrator").lower()
        text = str(line.get("text") or "").strip()
        sfx_name = str(line.get("sfx") or "none").lower()
        action = str(line.get("action") or "idle").lower()
        pause_after = float(line.get("pause_after") or 0.18)

        voice_name, voice_rate, is_male = _pick_character_voice(
            speaker, chars_by_tag, default_voice=default_voice, default_rate=default_rate
        )
        pcm = np.zeros((0, 2), dtype=np.float32)
        if text:
            if tts_online:
                try:
                    clip_name, _ = timeline_store._synth_one_tts_clip(
                        text, voice_name, voice_rate, media_dir, timeline_id=timeline_id
                    )
                    pcm = decode_audio_stereo_f32(media_dir / clip_name, _SAMPLE_RATE)
                except Exception as exc:
                    logger.debug(f"TTS unavailable in stage_2d, using offline envelope: {exc}")
                    tts_online = False
            if len(pcm) == 0:
                pcm = _synth_offline_speech_pcm(text, voice_rate, is_male=is_male)
        elif sfx_name != "none":
            # Silent beat carrying pure SFX still gets minimum 0.8s visual beat
            pcm = np.zeros((int(0.8 * _SAMPLE_RATE), 2), dtype=np.float32)

        if len(pcm) == 0:
            continue

        # Align spoken segment to exact 30fps frame boundary
        speak_frames = max(6, (len(pcm) + _SAMPLES_PER_FRAME - 1) // _SAMPLES_PER_FRAME)
        target_speak_samples = speak_frames * _SAMPLES_PER_FRAME
        if len(pcm) < target_speak_samples:
            pcm = np.vstack([pcm, np.zeros((target_speak_samples - len(pcm), 2), dtype=np.float32)])
        elif len(pcm) > target_speak_samples:
            pcm = pcm[:target_speak_samples]

        pause_frames = max(1, int(round(pause_after * _FPS)))
        pause_samples = pause_frames * _SAMPLES_PER_FRAME

        mouth_seq = _compute_mouth_levels(pcm) if text else ([0] * speak_frames)
        mouth_seq.extend([0] * pause_frames)

        start_frame = frame_cursor
        end_frame = frame_cursor + speak_frames + pause_frames
        speak_end_frame = frame_cursor + speak_frames

        if sfx_name != "none":
            sfx_arr = synth_foley_sfx(sfx_name, _SAMPLE_RATE)
            if len(sfx_arr) > 0:
                offset_sec = 0.22 if action == "slap_strike" else 0.03
                sfx_sample_pos = int(round((start_frame / _FPS + offset_sec) * _SAMPLE_RATE))
                sfx_events.append((sfx_sample_pos, sfx_arr))

        vo_chunks.append(pcm)
        vo_chunks.append(np.zeros((pause_samples, 2), dtype=np.float32))

        if text:
            line_timings.append(
                {
                    "speaker": speaker,
                    "text": text,
                    "start_offset": round(start_frame / _FPS, 3),
                    "end_offset": round(speak_end_frame / _FPS, 3),
                }
            )
        line_windows.append(
            {
                **line,
                "start_frame": start_frame,
                "speak_end_frame": speak_end_frame,
                "end_frame": end_frame,
                "mouth_levels": mouth_seq,
            }
        )
        frame_cursor = end_frame

    if not line_windows:
        line_windows.append(
            {
                "speaker": "narrator",
                "side": "center",
                "emotion": "neutral",
                "action": "idle",
                "vfx": "none",
                "sfx": "none",
                "camera": "wide",
                "outfit": "default",
                "prop": "none",
                "text": "",
                "start_frame": 0,
                "speak_end_frame": 30,
                "end_frame": 30,
                "mouth_levels": [0] * 30,
            }
        )
        frame_cursor = 30

    total_frames = max(30, frame_cursor)
    total_samples = total_frames * _SAMPLES_PER_FRAME
    vo_pcm = np.vstack(vo_chunks) if vo_chunks else np.zeros((total_samples, 2), dtype=np.float32)
    if len(vo_pcm) < total_samples:
        vo_pcm = np.vstack([vo_pcm, np.zeros((total_samples - len(vo_pcm), 2), dtype=np.float32)])
    vo_pcm = vo_pcm[:total_samples]

    sfx_pcm = np.zeros((total_samples, 2), dtype=np.float32)
    for pos, arr in sfx_events:
        if pos >= total_samples:
            continue
        end = min(total_samples, pos + len(arr))
        take = end - pos
        if take > 0:
            sfx_pcm[pos:end] += arr[:take]
    sfx_pcm = np.clip(sfx_pcm, -0.95, 0.95)

    vo_filename = f"S{slot_index:02d}_stage_vo.wav"
    vo_wav_path = media_dir / vo_filename
    _write_stereo_wav(vo_wav_path, vo_pcm, _SAMPLE_RATE)

    sfx_wav_path = media_dir / f".tmp_S{slot_index:02d}_sfx.wav"
    _write_stereo_wav(sfx_wav_path, sfx_pcm, _SAMPLE_RATE)

    return {
        "vo_filename": vo_filename,
        "vo_wav_path": vo_wav_path,
        "sfx_wav_path": sfx_wav_path,
        "total_frames": total_frames,
        "duration_sec": round(total_frames / _FPS, 3),
        "line_windows": line_windows,
        "line_timings": line_timings,
    }


def _match_emotion_key(stage_label: str) -> tuple[str, bool]:
    folded = stage_compiler._fold_text(stage_label)
    is_open = "open" in folded or "_mo" in folded or "noi" in folded
    for emo, aliases in _EMOTION_ALIASES.items():
        if any(a in folded for a in aliases):
            return emo, is_open
    return "neutral", is_open


def _prepare_head_rgba(
    path: Path, target_w: int, *, max_aspect: float = 1.55, max_h: int | None = None
) -> tuple[Image.Image, bool]:
    """Load an uploaded character image cleanly as RGBA, removing uniform backgrounds or applying comic oval framing."""
    with Image.open(path) as opened:
        opened.load()
        img = ImageOps.exif_transpose(opened).convert("RGBA")

    w, h = img.size
    arr = np.asarray(img, dtype=np.uint8)
    alpha = arr[:, :, 3]
    corners_transparent = (
        min(int(alpha[0, 0]), int(alpha[0, w - 1]), int(alpha[h - 1, 0]), int(alpha[h - 1, w - 1])) < 128
    )

    if corners_transparent and float(np.mean(alpha < 32)) > 0.05:
        cleaned = project_store.remove_background_rgba(img, "auto", trim_transparent=True)
        has_native_cutout = True
    else:
        cand = project_store.remove_background_rgba(img, "auto", trim_transparent=False)
        removed_frac = float(np.mean(np.asarray(cand)[:, :, 3] < 32))
        if removed_frac >= 0.08:
            cleaned = project_store.remove_background_rgba(cand, "auto", trim_transparent=True)
            has_native_cutout = True
        else:
            # Busy photo background: crop top-center bust into a clean circular comic cutout with ink ring
            side = min(w, h)
            left = (w - side) // 2
            top = max(0, min(h - side, int((h - side) * 0.25)))
            square = img.crop((left, top, left + side, top + side))
            mask = Image.new("L", (side, side), 0)
            ImageDraw.Draw(mask).ellipse((3, 3, side - 4, side - 4), fill=255)
            square.putalpha(mask)
            ImageDraw.Draw(square).ellipse((2, 2, side - 3, side - 3), outline=_INK, width=max(3, side // 45))
            cleaned = square
            has_native_cutout = False

    cw, ch = cleaned.size
    aspect_limit = max(0.65, min(max_aspect, ch / max(1, cw)))
    out_w = max(48, target_w)
    out_h = max(48, int(round(out_w * aspect_limit)))
    if max_h is not None and out_h > max_h:
        scale = max_h / max(1, out_h)
        out_w = max(42, int(round(out_w * scale)))
        out_h = max(42, int(max_h))
    resized = cleaned.resize((out_w, out_h), Image.Resampling.LANCZOS)
    return resized, has_native_cutout


_PART_PREFIXES = ("part:", "bone:")
_PART_ALIASES: dict[str, tuple[str, ...]] = {
    "torso": ("torso", "than", "ao"),
    "upper_arm": ("upper_arm", "bap_tay"),
    "forearm": ("forearm", "lower_arm", "cang_tay"),
    "thigh": ("thigh", "upper_leg", "dui"),
    "shin": ("shin", "lower_leg", "calf", "chan"),
}


def _parse_part_stage_label(stage_label: str) -> tuple[str, str] | None:
    folded = stage_compiler._fold_text(stage_label)
    if not folded:
        return None
    if folded in {"preview", "rig_preview", "poster"}:
        return ("preview", "")
    body = folded
    for pref in _PART_PREFIXES:
        if body.startswith(pref):
            body = body[len(pref) :].strip()
            break
    if ":" in body:
        head_part, sub = body.split(":", 1)
        head_part = head_part.strip()
        sub = sub.strip()
        if head_part in _PART_ALIASES["torso"] and sub in stage_compiler.VALID_STAGE_OUTFITS:
            return ("torso", sub)
    for slot, aliases in _PART_ALIASES.items():
        if body in aliases:
            return ("torso", "default") if slot == "torso" else (slot, "")
    return None


def _band_mid_x(alpha_mask: np.ndarray, f0: float, f1: float) -> float:
    h, w = alpha_mask.shape
    r0 = max(0, min(h - 1, int(h * f0)))
    r1 = max(r0 + 1, min(h, int(h * f1)))
    xs = np.where(alpha_mask[r0:r1, :])[1]
    return float(xs.min() + xs.max()) * 0.5 if xs.size else w * 0.5


def _prepare_part_rgba(
    path: Path, slot: str
) -> tuple[Image.Image, tuple[float, float], tuple[float, float]]:
    """Load a Spine2D modular body-part sprite as trimmed RGBA with top/bottom bone pivots."""
    with Image.open(path) as opened:
        opened.load()
        img = ImageOps.exif_transpose(opened).convert("RGBA")

    w, h = img.size
    alpha = np.asarray(img, dtype=np.uint8)[:, :, 3]
    corners_transparent = (
        min(int(alpha[0, 0]), int(alpha[0, w - 1]), int(alpha[h - 1, 0]), int(alpha[h - 1, w - 1])) < 128
    )
    if corners_transparent:
        bbox = img.getbbox()
        cleaned = img.crop(bbox) if bbox else img
    else:
        cleaned = project_store.remove_background_rgba(img, "auto", trim_transparent=True)

    cw, ch = cleaned.size
    mask = np.asarray(cleaned, dtype=np.uint8)[:, :, 3] > 32
    if slot == "upper_arm":
        ax, ay = _band_mid_x(mask, 0.08, 0.26), ch * 0.11
        bx, by = _band_mid_x(mask, 0.76, 0.94), ch * 0.86
    elif slot == "forearm":
        ax, ay = _band_mid_x(mask, 0.05, 0.22), ch * 0.12
        bx, by = _band_mid_x(mask, 0.70, 0.88), ch * 0.86
    elif slot == "thigh":
        ax, ay = _band_mid_x(mask, 0.06, 0.24), ch * 0.14
        bx, by = _band_mid_x(mask, 0.76, 0.94), ch * 0.86
    elif slot == "shin":
        ax, ay = _band_mid_x(mask, 0.04, 0.20), ch * 0.10
        bx, by = _band_mid_x(mask, 0.65, 0.82), ch * 0.94
    else:
        ax, ay = cw * 0.5, ch * 0.04
        bx, by = cw * 0.5, ch * 0.96
    return cleaned, (ax, ay), (bx, by)


def _mirror_part(
    part: tuple[Image.Image, tuple[float, float], tuple[float, float]],
) -> tuple[Image.Image, tuple[float, float], tuple[float, float]]:
    img, (ax, ay), (bx, by) = part
    return ImageOps.mirror(img), (img.width - ax, ay), (img.width - bx, by)


def _composite_clipped(canvas: Image.Image, layer: Image.Image, dx: int, dy: int) -> None:
    if dx >= canvas.width or dy >= canvas.height or dx + layer.width <= 0 or dy + layer.height <= 0:
        return
    sx0 = max(0, -dx)
    sy0 = max(0, -dy)
    px0 = max(0, dx)
    py0 = max(0, dy)
    cw = min(layer.width - sx0, canvas.width - px0)
    ch = min(layer.height - sy0, canvas.height - py0)
    if cw > 0 and ch > 0:
        canvas.alpha_composite(layer, dest=(px0, py0), source=(sx0, sy0, sx0 + cw, sy0 + ch))


def _paste_bone_sprite(
    canvas: Image.Image,
    part: tuple[Image.Image, tuple[float, float], tuple[float, float]],
    p0: tuple[float, float],
    p1: tuple[float, float],
    ref_len: float,
) -> None:
    """Scale, rotate, and anchor one modular bone sprite onto segment p0 -> p1 with fixed thickness."""
    spr, (ax, ay), (bx, by) = part
    x0, y0 = p0
    x1, y1 = p1
    dx, dy = x1 - x0, y1 - y0
    bone_len = math.hypot(dx, dy)
    if bone_len < 2.0 or ref_len < 2.0:
        return
    u0x, u0y = bx - ax, by - ay
    rest_v = max(1.0, abs(u0y))
    sx = ref_len / rest_v
    rem_sq = max(4.0, bone_len * bone_len - (u0x * sx) ** 2)
    sy = math.sqrt(rem_sq) / rest_v
    rw = max(8, int(round(spr.width * sx)))
    rh = max(8, int(round(spr.height * sy)))
    resized = spr.resize((rw, rh), Image.Resampling.BICUBIC)
    ux = u0x * (rw / max(1, spr.width))
    uy = u0y * (rh / max(1, spr.height))
    theta = math.atan2(-dy, dx) - math.atan2(-uy, ux)
    rot = resized.rotate(math.degrees(theta), resample=Image.Resampling.BICUBIC, expand=True)
    rot_w, rot_h = rot.size
    dax = ax * (rw / max(1, spr.width)) - rw * 0.5
    day = ay * (rh / max(1, spr.height)) - rh * 0.5
    cos_t, sin_t = math.cos(theta), math.sin(theta)
    arx = rot_w * 0.5 + dax * cos_t + day * sin_t
    ary = rot_h * 0.5 - dax * sin_t + day * cos_t
    _composite_clipped(canvas, rot, int(round(x0 - arx)), int(round(y0 - ary)))


def _build_default_cartoon_head(tag: str, head_w: int) -> Image.Image:
    """Fallback clean cartoon vector head when a character ingredient has no uploaded images yet."""
    seed = int(hashlib.sha256(tag.encode("utf-8")).hexdigest()[:6], 16)
    hair_palette = (
        (34, 38, 48, 255),
        (92, 54, 38, 255),
        (168, 122, 62, 255),
        (140, 42, 68, 255),
    )
    hair = hair_palette[seed % len(hair_palette)]
    s = max(64, head_w)
    im = Image.new("RGBA", (s, int(s * 1.1)), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    w, h = im.size
    # Hair back
    d.ellipse((int(w * 0.08), int(h * 0.04), int(w * 0.92), int(h * 0.72)), fill=hair, outline=_INK, width=3)
    # Ears
    d.ellipse((int(w * 0.05), int(h * 0.42), int(w * 0.19), int(h * 0.58)), fill=_SKIN_TONE, outline=_INK, width=2)
    d.ellipse((int(w * 0.81), int(h * 0.42), int(w * 0.95), int(h * 0.58)), fill=_SKIN_TONE, outline=_INK, width=2)
    # Face
    d.ellipse((int(w * 0.13), int(h * 0.14), int(w * 0.87), int(h * 0.92)), fill=_SKIN_TONE, outline=_INK, width=3)
    # Fringe bangs
    d.chord((int(w * 0.12), int(h * 0.05), int(w * 0.88), int(h * 0.46)), 180, 360, fill=hair, outline=_INK, width=2)
    # Eyes + brows
    d.line((int(w * 0.28), int(h * 0.40), int(w * 0.43), int(h * 0.41)), fill=_INK, width=3)
    d.line((int(w * 0.57), int(h * 0.41), int(w * 0.72), int(h * 0.40)), fill=_INK, width=3)
    d.ellipse((int(w * 0.31), int(h * 0.46), int(w * 0.41), int(h * 0.58)), fill=_INK)
    d.ellipse((int(w * 0.59), int(h * 0.46), int(w * 0.69), int(h * 0.58)), fill=_INK)
    d.ellipse((int(w * 0.33), int(h * 0.48), int(w * 0.36), int(h * 0.51)), fill=(255, 255, 255, 255))
    d.ellipse((int(w * 0.61), int(h * 0.48), int(w * 0.64), int(h * 0.51)), fill=(255, 255, 255, 255))
    # Subtle closed mouth line
    d.arc((int(w * 0.42), int(h * 0.68), int(w * 0.58), int(h * 0.78)), 10, 170, fill=_INK, width=2)
    return im


def _dim_rgba(img: Image.Image, factor: float = 0.84) -> Image.Image:
    r, g, b, a = img.split()
    rgb = ImageEnhance.Brightness(Image.merge("RGB", (r, g, b))).enhance(factor)
    rr, gg, bb = rgb.split()
    return Image.merge("RGBA", (rr, gg, bb, a))


def _dim_col(col: tuple[int, int, int, int], dimmed: bool) -> tuple[int, int, int, int]:
    if not dimmed:
        return col
    return (int(col[0] * 0.84), int(col[1] * 0.84), int(col[2] * 0.84), col[3])


class _ActorAssets:
    """Cached head/sprite variants for one character in the 2D stage scene."""

    def __init__(self, tag: str, ing: dict[str, Any] | None, target_head_w: int, body_h: int) -> None:
        self.tag = tag
        self.rig = project_store._normalize_puppet_rig((ing or {}).get("puppet_rig"))
        self.body_preset = self.rig["body_preset"]
        self.facing = self.rig["facing"]
        self.is_full_sprite = self.body_preset == "full_sprite"
        self.head_w = max(56, int(round(target_head_w * float(self.rig.get("head_scale") or 1.0))))
        self.body_h = body_h

        # keyed by (emotion, is_open_variant)
        self.heads_right: dict[tuple[str, bool], Image.Image] = {}
        self.heads_left: dict[tuple[str, bool], Image.Image] = {}
        self.sprites_right: dict[str, Image.Image] = {}
        self.sprites_left: dict[str, Image.Image] = {}
        self.parts_right: dict[str, tuple[Image.Image, tuple[float, float], tuple[float, float]]] = {}
        self.parts_left: dict[str, tuple[Image.Image, tuple[float, float], tuple[float, float]]] = {}
        self.torsos_right: dict[str, tuple[Image.Image, tuple[float, float], tuple[float, float]]] = {}
        self.torsos_left: dict[str, tuple[Image.Image, tuple[float, float], tuple[float, float]]] = {}
        self.preview_head_fallback: Image.Image | None = None
        self.has_open_variant: set[str] = set()
        max_head_h = max(52, int(round(self.head_w * 1.05)))

        iid = str((ing or {}).get("id") or "")
        assets = list((ing or {}).get("reference_assets") or [])
        if iid and assets:
            # Sort primary first so first fill for ("neutral", False) prefers primary
            ordered = sorted(assets, key=lambda a: (0 if a.get("is_primary") else 1))
            for asset in ordered:
                aid = str(asset.get("id") or "")
                try:
                    _, _, fpath = project_store.resolve_ingredient_asset_file(iid, aid)
                except StudioHttpError:
                    continue
                stage_label = str(asset.get("stage_label") or "")
                emo, is_open = _match_emotion_key(stage_label)
                if self.is_full_sprite:
                    spr, _ = _prepare_head_rgba(fpath, int(round(body_h * 0.72)), max_aspect=3.2)
                    max_spr_h = max(48, int(round(body_h * 1.08)))
                    if spr.height > max_spr_h:
                        scale = (body_h * 1.05) / max(1, spr.height)
                        spr = spr.resize(
                            (max(48, int(round(spr.width * scale))), max(48, int(round(spr.height * scale)))),
                            Image.Resampling.LANCZOS,
                        )
                    spr_r = ImageOps.mirror(spr) if self.facing == "left" else spr
                    spr_l = ImageOps.mirror(spr_r)
                    self.sprites_right.setdefault(emo, spr_r)
                    self.sprites_left.setdefault(emo, spr_l)
                else:
                    parsed_part = _parse_part_stage_label(stage_label)
                    if parsed_part is not None:
                        part_slot, part_sub = parsed_part
                        if part_slot == "preview":
                            if self.preview_head_fallback is None:
                                self.preview_head_fallback, _ = _prepare_head_rgba(
                                    fpath, self.head_w, max_h=max_head_h
                                )
                            continue
                        part_raw = _prepare_part_rgba(fpath, part_slot)
                        part_r = _mirror_part(part_raw) if self.facing == "left" else part_raw
                        part_l = _mirror_part(part_r)
                        if part_slot == "torso":
                            outfit_key = part_sub or "default"
                            self.torsos_right.setdefault(outfit_key, part_r)
                            self.torsos_left.setdefault(outfit_key, part_l)
                            if outfit_key == self.body_preset:
                                self.torsos_right.setdefault("default", part_r)
                                self.torsos_left.setdefault("default", part_l)
                        else:
                            self.parts_right.setdefault(part_slot, part_r)
                            self.parts_left.setdefault(part_slot, part_l)
                        continue
                    head_raw, _ = _prepare_head_rgba(fpath, self.head_w, max_h=max_head_h)
                    head_r = ImageOps.mirror(head_raw) if self.facing == "left" else head_raw
                    head_l = ImageOps.mirror(head_r)
                    self.heads_right.setdefault((emo, is_open), head_r)
                    self.heads_left.setdefault((emo, is_open), head_l)
                    if is_open:
                        self.has_open_variant.add(emo)

        if not self.is_full_sprite and not self.heads_right:
            fallback = (
                self.preview_head_fallback
                if self.preview_head_fallback is not None
                else _build_default_cartoon_head(tag, self.head_w)
            )
            fb_r = ImageOps.mirror(fallback) if (self.preview_head_fallback is not None and self.facing == "left") else fallback
            self.heads_right[("neutral", False)] = fb_r
            self.heads_left[("neutral", False)] = ImageOps.mirror(fb_r)

        self.has_bone_parts = bool(self.torsos_right or self.parts_right)
        self._dim_cache: dict[tuple[str, str, bool], Image.Image] = {}
        self._part_dim_cache: dict[tuple[str, str, str, float], Image.Image] = {}
        self._torso_render_cache: dict[tuple[str, str, float, int, int], Image.Image] = {}
        self._band_x_cache: dict[tuple[int, int, int], float] = {}

    def get_alpha_band_offset_x(self, img: Image.Image, f0: float, f1: float) -> float:
        key = (id(img), int(round(f0 * 100)), int(round(f1 * 100)))
        cached = self._band_x_cache.get(key)
        if cached is not None:
            return cached
        mask = np.asarray(img, dtype=np.uint8)[:, :, 3] > 32
        val = _band_mid_x(mask, f0, f1) - img.width * 0.5
        self._band_x_cache[key] = val
        return val

    def get_head(self, emotion: str, mouth_level: int, face_dir: str, *, dimmed: bool) -> tuple[Image.Image | None, bool]:
        """Return (image, uses_dedicated_open_asset)."""
        if self.is_full_sprite:
            pool = self.sprites_right if face_dir == "right" else self.sprites_left
            img = pool.get(emotion) or pool.get("neutral") or next(iter(pool.values()), None)
            if img is None:
                return None, False
            return (self._dimmed_copy(f"spr_{emotion}", face_dir, False, img) if dimmed else img), False

        pool = self.heads_right if face_dir == "right" else self.heads_left
        want_open = mouth_level > 0 and (emotion in self.has_open_variant or "neutral" in self.has_open_variant)
        img = (
            pool.get((emotion, True)) if want_open else None
        ) or pool.get((emotion, False)) or (
            pool.get(("neutral", True)) if want_open else None
        ) or pool.get(("neutral", False)) or next(iter(pool.values()), None)
        if img is None:
            return None, False
        used_open = want_open and ((emotion, True) in pool or ("neutral", True) in pool)
        return (self._dimmed_copy(emotion, face_dir, used_open, img) if dimmed else img), used_open

    def _dimmed_copy(self, emo: str, face_dir: str, used_open: bool, img: Image.Image) -> Image.Image:
        key = (emo, face_dir, used_open)
        cached = self._dim_cache.get(key)
        if cached is not None:
            return cached
        out = _dim_rgba(img)
        self._dim_cache[key] = out
        return out

    def has_torso_variant(self, outfit: str) -> bool:
        return outfit in self.torsos_right

    def get_part(
        self,
        slot: str,
        face_dir: str,
        *,
        dimmed_factor: float = 1.0,
        outfit: str = "default",
    ) -> tuple[Image.Image, tuple[float, float], tuple[float, float]] | None:
        if slot == "torso":
            pool = self.torsos_right if face_dir == "right" else self.torsos_left
            entry = (
                pool.get(outfit)
                or pool.get("default")
                or pool.get(self.body_preset)
                or next(iter(pool.values()), None)
            )
            sub_key = outfit
        else:
            pool = self.parts_right if face_dir == "right" else self.parts_left
            entry = pool.get(slot)
            sub_key = ""
        if entry is None:
            return None
        img, p_a, p_b = entry
        if dimmed_factor >= 0.999:
            return entry
        cache_key = (slot, sub_key, face_dir, round(dimmed_factor, 3))
        dim_img = self._part_dim_cache.get(cache_key)
        if dim_img is None:
            dim_img = _dim_rgba(img, factor=dimmed_factor)
            self._part_dim_cache[cache_key] = dim_img
        return dim_img, p_a, p_b

    def get_rendered_torso(
        self,
        outfit_key: str,
        face_dir: str,
        *,
        dimmed_factor: float,
        body_h: int,
        torso_h: float,
        leg_h: float,
    ) -> Image.Image | None:
        key = (outfit_key, face_dir, round(dimmed_factor, 3), int(round(torso_h)), int(round(leg_h)))
        cached = self._torso_render_cache.get(key)
        if cached is not None:
            return cached
        torso_part = self.get_part("torso", face_dir, dimmed_factor=dimmed_factor, outfit=outfit_key)
        if torso_part is None:
            return None
        tspr, _, _ = torso_part
        t_mask = np.asarray(tspr, dtype=np.uint8)[:, :, 3] > 32
        sh_xs = np.where(
            t_mask[int(tspr.height * 0.10) : max(int(tspr.height * 0.10) + 1, int(tspr.height * 0.28)), :]
        )[1]
        sh_ratio = (float(sh_xs.max() - sh_xs.min() + 1) / max(1, tspr.width)) if sh_xs.size else 0.85
        t_aspect = tspr.height / max(1, tspr.width)
        target_tw = int(round(max(body_h * 0.34, min(body_h * 0.54, (body_h * 0.34) / max(0.55, sh_ratio)))))
        target_th = int(round(min(torso_h + leg_h * 0.72, max(torso_h * 1.18, target_tw * t_aspect))))
        if t_aspect > 0.7:
            target_tw = max(16, int(round(target_th / t_aspect)))
        resized_t = tspr.resize((max(16, target_tw), max(16, target_th)), Image.Resampling.LANCZOS)
        self._torso_render_cache[key] = resized_t
        return resized_t


def _build_stage_backdrop(
    width: int,
    height: int,
    slot: dict[str, Any],
    ingredients: list[dict[str, Any]],
    has_gloom: bool,
) -> Image.Image:
    """Create crisp 2D stage backdrop either from matched @location asset or procedural 2D interior."""
    slot_tags = {str(t or "").strip().lstrip("@").lower() for t in (slot.get("ingredient_tags") or [])}
    loc_ing = next(
        (
            ing
            for ing in ingredients
            if ing.get("kind") == "location"
            and ing.get("reference_assets")
            and (str(ing.get("tag") or "").lower() in slot_tags)
        ),
        None,
    )
    if loc_ing is None:
        loc_ing = next(
            (ing for ing in ingredients if ing.get("kind") == "location" and ing.get("reference_assets")),
            None,
        )

    if loc_ing is not None:
        try:
            _, _, lpath = project_store.resolve_ingredient_asset_file(loc_ing["id"])
            with Image.open(lpath) as opened:
                opened.load()
                bg = ImageOps.exif_transpose(opened).convert("RGB")
            bg = ImageOps.fit(bg, (width, height), method=Image.Resampling.LANCZOS)
            bg = bg.filter(ImageFilter.GaussianBlur(radius=1.2))
            bg = ImageEnhance.Brightness(bg).enhance(0.72 if has_gloom else 0.88)
            return bg.convert("RGBA")
        except Exception:
            pass

    # Procedural clean 2D drama room/office interior
    bg = Image.new("RGBA", (width, height), (242, 236, 224, 255) if not has_gloom else (48, 54, 72, 255))
    d = ImageDraw.Draw(bg)
    horizon_y = int(height * (0.76 if height > width else 0.80))

    wall_top = (247, 241, 229, 255) if not has_gloom else (42, 48, 68, 255)
    wall_low = (229, 218, 198, 255) if not has_gloom else (58, 65, 88, 255)
    d.rectangle((0, 0, width, horizon_y), fill=wall_top)
    d.rectangle((0, int(horizon_y * 0.58), width, horizon_y), fill=wall_low)
    # Wainscoting molding line
    d.line((0, int(horizon_y * 0.58), width, int(horizon_y * 0.58)), fill=(198, 182, 156, 255), width=4)

    # Stylized sunlit / moody window on upper wall
    win_w = int(width * 0.42)
    win_h = int(horizon_y * 0.36)
    wx1 = (width - win_w) // 2
    wy1 = int(horizon_y * 0.14)
    glass_col = (214, 236, 252, 255) if not has_gloom else (30, 41, 64, 255)
    frame_col = (146, 114, 82, 255) if not has_gloom else (66, 74, 96, 255)
    d.rectangle((wx1, wy1, wx1 + win_w, wy1 + win_h), fill=glass_col, outline=frame_col, width=6)
    d.line((wx1 + win_w // 2, wy1, wx1 + win_w // 2, wy1 + win_h), fill=frame_col, width=4)
    d.line((wx1, wy1 + win_h // 2, wx1 + win_w, wy1 + win_h // 2), fill=frame_col, width=4)

    # Hardwood floor with subtle perspective plank lines
    floor_base = (196, 152, 110, 255) if not has_gloom else (74, 62, 56, 255)
    plank_line = (164, 122, 84, 255) if not has_gloom else (52, 42, 38, 255)
    d.rectangle((0, horizon_y, width, height), fill=floor_base)
    d.line((0, horizon_y, width, horizon_y), fill=(110, 82, 56, 255), width=4)
    for frac in (-0.9, -0.45, 0.0, 0.45, 0.9):
        top_x = int(width * (0.5 + frac * 0.45))
        bot_x = int(width * (0.5 + frac * 1.15))
        d.line((top_x, horizon_y, bot_x, height), fill=plank_line, width=2)
    return bg


def _draw_thick_limb(
    d: ImageDraw.ImageDraw,
    p1: tuple[float, float],
    p2: tuple[float, float],
    thickness: int,
    fill: tuple[int, int, int, int],
) -> None:
    x1, y1 = int(round(p1[0])), int(round(p1[1]))
    x2, y2 = int(round(p2[0])), int(round(p2[1]))
    d.line((x1, y1, x2, y2), fill=_INK, width=thickness + 6)
    r_out = (thickness + 6) // 2
    d.ellipse((x1 - r_out, y1 - r_out, x1 + r_out, y1 + r_out), fill=_INK)
    d.ellipse((x2 - r_out, y2 - r_out, x2 + r_out, y2 + r_out), fill=_INK)
    d.line((x1, y1, x2, y2), fill=fill, width=thickness)
    r_in = thickness // 2
    d.ellipse((x1 - r_in, y1 - r_in, x1 + r_in, y1 + r_in), fill=fill)
    d.ellipse((x2 - r_in, y2 - r_in, x2 + r_in, y2 + r_in), fill=fill)


def _draw_mouth_overlay(
    d: ImageDraw.ImageDraw,
    head_cx: float,
    mouth_y: float,
    head_w: int,
    mouth_level: int,
    face_dir: str,
) -> None:
    if mouth_level <= 0:
        return
    shift = int(head_w * (0.04 if face_dir == "right" else -0.04))
    mx = int(round(head_cx + shift))
    my = int(round(mouth_y))
    rx = max(6, int(round(head_w * (0.08 if mouth_level == 1 else 0.11))))
    ry = max(4, int(round(head_w * (0.045 if mouth_level == 1 else 0.085))))

    d.ellipse((mx - rx, my - ry, mx + rx, my + ry), fill=(72, 12, 18, 255), outline=_INK, width=2)
    if mouth_level >= 2:
        # Teeth & tongue inside wide open comic mouth
        tw = max(4, int(rx * 0.72))
        th = max(3, int(ry * 0.38))
        d.rectangle((mx - tw, my - ry + 2, mx + tw, my - ry + 2 + th), fill=(255, 255, 255, 255))
        tongue_ry = max(3, int(ry * 0.5))
        d.chord(
            (mx - tw, my + ry - tongue_ry * 2, mx + tw, my + ry - 1),
            180,
            360,
            fill=(244, 114, 128, 255),
        )


def _draw_vfx_overlay(
    d: ImageDraw.ImageDraw,
    vfx: str,
    head_cx: float,
    head_top: float,
    head_w: int,
    stage_w: int,
    stage_h: int,
    phase: float,
    *,
    impact_pos: tuple[float, float] | None = None,
) -> None:
    if vfx == "anger_vein":
        vx = int(round(head_cx + head_w * 0.34))
        vy = int(round(head_top + head_w * 0.18))
        s = max(10, int(head_w * 0.13 + math.sin(phase * 14.0) * 2.0))
        red = (239, 45, 45, 255)
        for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            d.line((vx + sx * 3, vy + sy * s, vx + sx * 3, vy + sy * 4, vx + sx * s, vy + sy * 4), fill=red, width=4)

    elif vfx == "sweat_drop":
        sx = int(round(head_cx - head_w * 0.36))
        sy = int(round(head_top + head_w * 0.24 + (phase * 38.0) % 18.0))
        sz = max(7, int(head_w * 0.10))
        poly = [(sx, sy - sz), (sx + sz // 2 + 2, sy + sz // 3), (sx, sy + sz), (sx - sz // 2 - 2, sy + sz // 3)]
        d.polygon(poly, fill=(96, 185, 255, 240), outline=_INK)

    elif vfx == "question_marks":
        qx = int(round(head_cx + head_w * 0.38))
        qy = int(round(head_top - head_w * 0.12 - abs(math.sin(phase * 6.0)) * 8.0))
        r = max(5, int(head_w * 0.08))
        d.arc((qx - r, qy - r, qx + r, qy + r), 170, 40, fill=(245, 158, 11, 255), width=4)
        d.line((qx, qy + r, qx, qy + r + 8), fill=(245, 158, 11, 255), width=4)
        d.ellipse((qx - 2, qy + r + 12, qx + 3, qy + r + 17), fill=(245, 158, 11, 255))

    elif vfx == "dark_gloom":
        gx = int(round(head_cx))
        gy = int(round(head_top - 6))
        half = int(head_w * 0.34)
        for off in range(-half, half + 1, max(8, half // 4)):
            d.line((gx + off, gy - 32, gx + off, gy + 8), fill=(76, 60, 122, 210), width=4)

    elif vfx == "slap_mark":
        ix, iy = impact_pos if impact_pos else (head_cx, head_top + head_w * 0.55)
        cx, cy = int(round(ix)), int(round(iy))
        # Red cartoon handprint streaks + white starburst
        for idx in range(5):
            ang = math.radians(-50 + idx * 22)
            x2 = cx + int(math.cos(ang) * 28)
            y2 = cy + int(math.sin(ang) * 28)
            d.line((cx, cy + idx * 2, x2, y2), fill=(225, 29, 72, 235), width=4)
        pts = []
        for k in range(10):
            rad = 36 if k % 2 == 0 else 15
            a = math.radians(k * 36)
            pts.append((cx + int(math.cos(a) * rad), cy + int(math.sin(a) * rad)))
        d.polygon(pts, outline=(255, 255, 255, 240))

    elif vfx == "shock_lines":
        cx, cy = stage_w // 2, stage_h // 2
        outer = max(stage_w, stage_h) * 0.82
        inner = min(stage_w, stage_h) * 0.42
        for k in range(28):
            ang = (2.0 * math.pi * k) / 28.0 + (int(phase * 15) % 3) * 0.04
            x1 = cx + int(math.cos(ang) * inner)
            y1 = cy + int(math.sin(ang) * inner)
            x2 = cx + int(math.cos(ang) * outer)
            y2 = cy + int(math.sin(ang) * outer)
            d.line((x1, y1, x2, y2), fill=(255, 255, 255, 200), width=3)


def _draw_head_prop(
    d: ImageDraw.ImageDraw,
    prop_name: str,
    head_cx: float,
    head_top: float,
    head_w: int,
    head_h: int,
    dimmed: bool,
) -> None:
    if prop_name == "crown":
        cw = max(24, int(head_w * 0.44))
        ch = max(14, int(head_w * 0.22))
        x0 = int(round(head_cx - cw * 0.5))
        y1 = int(round(head_top + 6))
        y0 = y1 - ch
        pts = [
            (x0, y1),
            (x0 - 2, y0 + int(ch * 0.2)),
            (x0 + int(cw * 0.25), y0 + int(ch * 0.55)),
            (int(round(head_cx)), y0),
            (x0 + int(cw * 0.75), y0 + int(ch * 0.55)),
            (x0 + cw + 2, y0 + int(ch * 0.2)),
            (x0 + cw, y1),
        ]
        d.polygon(pts, fill=_dim_col((245, 194, 66, 255), dimmed), outline=_INK, width=2)
        gem_r = max(3, cw // 10)
        d.ellipse(
            (int(head_cx - gem_r), y1 - gem_r * 3, int(head_cx + gem_r), y1 - gem_r),
            fill=_dim_col((220, 38, 38, 255), dimmed),
            outline=_INK,
            width=1,
        )
    elif prop_name == "bandage":
        gw = max(20, int(head_w * 0.34))
        gh = max(11, int(head_h * 0.12))
        px = int(round(head_cx + head_w * 0.08))
        py = int(round(head_top + head_h * 0.24))
        gx0, gy0 = px - gw // 2, py - gh // 2
        gx1, gy1 = gx0 + gw, gy0 + gh
        tape_col = _dim_col((238, 218, 190, 255), dimmed)
        tx_pad = max(5, gw // 3)
        ty_off = max(2, gh // 4)
        d.polygon(
            [(gx0 - tx_pad, gy0 - ty_off), (gx1 + tx_pad, gy1 - ty_off), (gx1 + tx_pad - 2, gy1 + ty_off), (gx0 - tx_pad - 2, gy0 + ty_off)],
            fill=tape_col,
            outline=_INK,
            width=1,
        )
        d.polygon(
            [(gx0 - tx_pad, gy1 - ty_off), (gx1 + tx_pad, gy0 - ty_off), (gx1 + tx_pad - 2, gy0 + ty_off), (gx0 - tx_pad - 2, gy1 + ty_off)],
            fill=tape_col,
            outline=_INK,
            width=1,
        )
        d.rectangle((gx0, gy0, gx1, gy1), fill=_dim_col((250, 250, 247, 255), dimmed), outline=_INK, width=2)
        d.rectangle((gx0 + 2, gy1 - max(3, gh // 3), gx1 - 2, gy1 - 2), fill=_dim_col((226, 232, 240, 255), dimmed))
        fold_col = _dim_col((203, 213, 225, 255), dimmed)
        d.line((gx0 + 4, gy0 + 3, gx0 + gw // 2, gy1 - 3), fill=fold_col, width=1)
        d.line((gx0 + gw // 2, gy0 + 3, gx1 - 4, gy1 - 3), fill=fold_col, width=1)


def _draw_hand_prop(
    canvas: Image.Image,
    d: ImageDraw.ImageDraw,
    prop_name: str,
    hand_xy: tuple[float, float],
    body_h: int,
    dir_sign: float,
    dimmed: bool,
    prop_sprites: dict[tuple[str, str], Image.Image] | None = None,
) -> None:
    if not prop_name or prop_name == "none":
        return
    face_key = "right" if dir_sign > 0 else "left"
    if prop_sprites and (prop_name, face_key) in prop_sprites:
        spr = prop_sprites[(prop_name, face_key)]
        if dimmed:
            spr = _dim_rgba(spr)
        px = int(round(hand_xy[0] + dir_sign * body_h * 0.03 - spr.width * 0.5))
        py = int(round(hand_xy[1] - spr.height * 0.65))
        canvas.alpha_composite(
            spr,
            dest=(max(-spr.width, min(canvas.width, px)), max(-spr.height, min(canvas.height, py))),
        )
        return

    hx = int(round(hand_xy[0] + dir_sign * body_h * 0.035))
    hy = int(round(hand_xy[1]))
    s = max(14, int(round(body_h * 0.085)))

    if prop_name == "tea_cup":
        d.ellipse((hx - s, hy, hx + s, hy + max(6, s // 2)), fill=_dim_col((226, 232, 240, 255), dimmed), outline=_INK, width=2)
        cw = int(s * 0.72)
        ch = int(s * 0.65)
        h_sign = 1 if dir_sign >= 0 else -1
        hb_x0 = hx - int(cw * 1.12) if h_sign < 0 else hx + int(cw * 0.45)
        hb_x1 = hx - int(cw * 0.45) if h_sign < 0 else hx + int(cw * 1.12)
        d.arc((hb_x0, hy - int(ch * 0.82), hb_x1, hy - int(ch * 0.12)), 0, 360, fill=_INK, width=2)
        d.polygon(
            [(hx - cw, hy - ch), (hx + cw, hy - ch), (hx + int(cw * 0.72), hy + 2), (hx - int(cw * 0.72), hy + 2)],
            fill=_dim_col((248, 250, 252, 255), dimmed),
            outline=_INK,
            width=2,
        )
        d.polygon(
            [(hx - int(cw * 0.85), hy - ch // 2), (hx + int(cw * 0.85), hy - ch // 2), (hx + int(cw * 0.68), hy), (hx - int(cw * 0.68), hy)],
            fill=_dim_col((226, 232, 240, 255), dimmed),
        )
        d.ellipse((hx - cw + 2, hy - ch - 3, hx + cw - 2, hy - ch + 4), fill=_dim_col((110, 62, 28, 255), dimmed), outline=_INK, width=1)
    elif prop_name == "contract":
        pw = int(s * 0.9)
        ph = int(s * 1.25)
        x1, y1 = hx - pw // 2, hy - ph
        fold = max(5, pw // 4)
        d.polygon(
            [(x1, y1), (x1 + pw - fold, y1), (x1 + pw, y1 + fold), (x1 + pw, y1 + ph), (x1, y1 + ph)],
            fill=_dim_col((248, 250, 252, 255), dimmed),
            outline=_INK,
            width=2,
        )
        d.polygon(
            [(x1 + pw - fold, y1), (x1 + pw, y1 + fold), (x1 + pw - fold, y1 + fold)],
            fill=_dim_col((226, 232, 240, 255), dimmed),
            outline=_INK,
            width=1,
        )
        for row in range(3):
            ly = y1 + int(ph * (0.28 + row * 0.19))
            d.line((x1 + 4, ly, x1 + pw - 5, ly), fill=_INK, width=2)
        sr = max(3, pw // 5)
        d.ellipse((x1 + pw - sr * 2 - 3, y1 + ph - sr * 2 - 3, x1 + pw - 3, y1 + ph - 3), fill=_dim_col((220, 38, 38, 255), dimmed))
    elif prop_name == "black_card":
        cw, ch = int(s * 1.15), int(s * 0.76)
        x1, y1 = hx - cw // 2, hy - ch
        d.rectangle((x1, y1, x1 + cw, y1 + ch), fill=_dim_col((24, 28, 38, 255), dimmed), outline=_dim_col((245, 194, 66, 255), dimmed), width=2)
        d.rectangle((x1 + 4, y1 + 4, x1 + 4 + max(5, cw // 4), y1 + 4 + max(4, ch // 4)), fill=_dim_col((245, 194, 66, 255), dimmed))
    elif prop_name == "cash_stack":
        cw, ch = int(s * 1.2), int(s * 0.65)
        x1, y1 = hx - cw // 2, hy - ch
        d.rectangle((x1 + 3, y1 + 4, x1 + cw + 3, y1 + ch + 4), fill=_dim_col((22, 118, 64, 255), dimmed), outline=_INK, width=2)
        d.rectangle((x1, y1, x1 + cw, y1 + ch), fill=_dim_col((34, 160, 88, 255), dimmed), outline=_INK, width=2)
        bx1 = hx - max(4, cw // 6)
        d.rectangle((bx1, y1, bx1 + max(8, cw // 3), y1 + ch), fill=_dim_col((252, 243, 214, 255), dimmed), outline=_INK, width=1)
    elif prop_name == "phone":
        pw, ph = int(s * 0.62), int(s * 1.1)
        x1, y1 = hx - pw // 2, hy - ph
        d.rectangle((x1, y1, x1 + pw, y1 + ph), fill=_dim_col((24, 28, 38, 255), dimmed), outline=_INK, width=2)
        d.rectangle((x1 + 3, y1 + 4, x1 + pw - 3, y1 + ph - 5), fill=_dim_col((125, 211, 252, 255), dimmed))
    elif prop_name == "mic":
        mw = max(6, s // 3)
        d.polygon(
            [(hx - mw, hy - int(s * 0.7)), (hx + mw, hy - int(s * 0.7)), (hx + max(3, mw // 2), hy + 4), (hx - max(3, mw // 2), hy + 4)],
            fill=_dim_col((30, 41, 59, 255), dimmed),
            outline=_INK,
            width=2,
        )
        mr = max(6, int(s * 0.45))
        d.ellipse((hx - mr, hy - int(s * 0.7) - mr, hx + mr, hy - int(s * 0.7) + mr // 2), fill=_dim_col((148, 163, 184, 255), dimmed), outline=_INK, width=2)


def _scale_rgba(col: tuple[int, int, int, int], factor: float) -> tuple[int, int, int, int]:
    if factor >= 0.999:
        return col
    return (int(col[0] * factor), int(col[1] * factor), int(col[2] * factor), col[3])


def _near_arm_fk_angles(
    arm_pose: str, hand_prop: str, rel_sec: float, local_phase: float, walk_phase: float
) -> tuple[float, float]:
    """Return (upper_deg, fore_deg) FK angles where 0=down, +90=forward along facing."""
    if arm_pose == "slap":
        swing_t = min(1.0, max(0.0, rel_sec / 0.22))
        return -42.0 + swing_t * 130.0, -18.0 + swing_t * 114.0
    if arm_pose == "point":
        return 76.0, 92.0 + math.sin(local_phase * 8.0) * 3.5
    if arm_pose == "angry":
        return 44.0, 132.0 + math.sin(local_phase * 14.0) * 6.0
    if arm_pose == "beg":
        return 34.0, 108.0
    if arm_pose == "tremble":
        return -8.0 + math.sin(local_phase * 32.0) * 5.0, 26.0
    if arm_pose == "talk":
        amp = 4.0 if hand_prop != "none" else 11.0
        return 22.0, 80.0 + math.sin(local_phase * 8.0) * amp
    if arm_pose == "walk":
        sw = math.sin(walk_phase) * 28.0
        return sw, sw + 18.0
    if hand_prop != "none":
        return 24.0, 84.0
    return -12.0, 2.0


def _arm_joint_targets(
    shoulder: tuple[float, float],
    deg1: float,
    deg2: float,
    dir_sign: float,
    l_upper: float,
    l_fore: float,
) -> tuple[tuple[float, float], tuple[float, float]]:
    t1, t2 = math.radians(deg1), math.radians(deg2)
    elbow = (shoulder[0] + dir_sign * l_upper * math.sin(t1), shoulder[1] + l_upper * math.cos(t1))
    hand = (elbow[0] + dir_sign * l_fore * math.sin(t2), elbow[1] + l_fore * math.cos(t2))
    return elbow, hand


def _draw_puppet_actor(
    canvas: Image.Image,
    actor: _ActorAssets,
    *,
    cx: float,
    foot_y: float,
    face_dir: str,
    emotion: str,
    mouth_level: int,
    action: str,
    dimmed: bool,
    body_h: int,
    rel_sec: float,
    local_phase: float,
    hit_recoil: float,
    outfit: str = "default",
    hand_prop: str = "none",
    head_prop: str = "none",
    prop_sprites: dict[tuple[str, str], Image.Image] | None = None,
) -> tuple[float, float, int]:
    """Draw one articulated 2D puppet body + swapped head onto canvas. Returns (head_cx, head_top, head_w)."""
    d = ImageDraw.Draw(canvas)
    dir_sign = 1.0 if face_dir == "right" else -1.0

    # Vertical crouch/bounce + tremor from action state
    crouch = 0.0
    bob = math.sin(local_phase * 4.2) * 3.0
    shake_x = 0.0
    head_tilt = math.sin(local_phase * 14.0) * 3.5 if mouth_level > 0 else 0.0
    walk_phase = 0.0
    arm_pose = "talk" if mouth_level > 0 else "idle"

    if action in {"enter_left", "enter_right", "exit_left", "exit_right", "step_forward", "step_back"}:
        walk_phase = local_phase * 10.0
        bob = abs(math.sin(walk_phase)) * -7.0
        arm_pose = "walk"
    elif action == "fall_knees" or emotion == "kneel":
        crouch = body_h * 0.24
        bob = 0.0
        arm_pose = "beg"
    elif action == "jump_angry":
        bob = -abs(math.sin(local_phase * 11.0)) * 28.0
        arm_pose = "angry"
    elif action == "tremble":
        shake_x = math.sin(local_phase * 38.0) * 5.0
        crouch = body_h * 0.04
        arm_pose = "tremble"
    elif action == "point":
        arm_pose = "point"
    elif action == "slap_strike":
        arm_pose = "slap" if rel_sec <= 0.48 else "talk"

    if hit_recoil > 0.01:
        shake_x += -dir_sign * hit_recoil * 18.0
        head_tilt += -dir_sign * hit_recoil * 18.0

    draw_cx = cx + shake_x
    draw_foot_y = foot_y + bob

    # Floor shadow ellipse (alpha-composited so light stone floors blend softly)
    sh_w = int(body_h * 0.24)
    sh_h = max(8, int(body_h * 0.045))
    _draw_floor_shadow(canvas, draw_cx, foot_y, sh_w, sh_h)

    head_img, used_open_asset = actor.get_head(emotion, mouth_level, face_dir, dimmed=dimmed)

    if actor.is_full_sprite and head_img is not None:
        sw, sh = head_img.size
        paste_x = int(round(draw_cx - sw / 2))
        paste_y = int(round(draw_foot_y - sh + crouch * 0.4))
        spr = head_img.rotate(head_tilt * 0.35, resample=Image.Resampling.BICUBIC, expand=False) if abs(head_tilt) > 1.0 else head_img
        canvas.alpha_composite(spr, dest=(max(-sw, min(canvas.width, paste_x)), max(-sh, min(canvas.height, paste_y))))
        if mouth_level > 0 and not used_open_asset:
            _draw_mouth_overlay(d, draw_cx, paste_y + sh * 0.28, int(sw * 0.52), mouth_level, face_dir)
        if head_prop in _HEAD_PROPS:
            _draw_head_prop(d, head_prop, draw_cx, float(paste_y), int(sw * 0.55), int(sh * 0.24), dimmed)
        if hand_prop != "none":
            _draw_hand_prop(
                canvas,
                d,
                hand_prop,
                (draw_cx + dir_sign * sw * 0.28, paste_y + sh * 0.52),
                body_h,
                dir_sign,
                dimmed,
                prop_sprites,
            )
        return draw_cx, float(paste_y), int(sw * 0.55)

    active_body = (
        outfit
        if outfit and outfit != "default" and outfit in _BODY_PALETTES
        else actor.body_preset
    )
    pal = dict(_BODY_PALETTES.get(active_body, _BODY_PALETTES["suit_male"]))
    if dimmed:
        for k in ("torso", "shirt", "accent", "pants", "sleeve", "shoe"):
            c = pal[k]
            pal[k] = (int(c[0] * 0.84), int(c[1] * 0.84), int(c[2] * 0.84), c[3])

    torso_h = body_h * 0.40
    leg_h = max(body_h * 0.22, body_h * 0.56 - crouch)
    hip_y = draw_foot_y - leg_h
    shoulder_y = hip_y - torso_h
    neck_y = shoulder_y - body_h * 0.05

    limb_w = max(14, int(body_h * 0.068))
    arm_w = max(12, int(body_h * 0.052))

    explicit_override = bool(
        outfit and outfit != "default" and outfit != actor.body_preset and outfit in _BODY_PALETTES
    )
    use_bone_rig = actor.has_bone_parts and (not explicit_override or actor.has_torso_variant(outfit))
    if use_bone_rig:
        base_f = 0.84 if dimmed else 1.0
        back_f = round(base_f * 0.88, 3)
        l_thigh = body_h * 0.27
        l_shin = body_h * 0.29
        l_upper = body_h * 0.215
        l_fore = body_h * 0.245
        stride = math.sin(walk_phase) * body_h * 0.14 if walk_phase else 0.0
        knee_bend = crouch * 0.85

        # Legs: far leg (+1) drawn behind near leg (-1)
        for sign, st, depth_f in ((1, stride, back_f), (-1, -stride, base_f)):
            hx = draw_cx + dir_sign * body_h * 0.018 + sign * dir_sign * body_h * 0.046
            hip_joint_y = hip_y + torso_h * 0.04
            ky = (hip_joint_y + draw_foot_y) * 0.5 + knee_bend * 0.15
            kx = hx + st * 0.5 + dir_sign * (knee_bend * 0.30 + abs(st) * 0.08)
            fx = hx + st
            fy = draw_foot_y
            thigh_part = actor.get_part("thigh", face_dir, dimmed_factor=depth_f)
            if thigh_part is not None:
                _paste_bone_sprite(canvas, thigh_part, (hx, hip_joint_y), (kx, ky), l_thigh)
            else:
                _draw_thick_limb(d, (hx, hip_joint_y), (kx, ky), limb_w, _scale_rgba(pal["pants"], depth_f))
            shin_part = actor.get_part("shin", face_dir, dimmed_factor=depth_f)
            if shin_part is not None:
                _paste_bone_sprite(canvas, shin_part, (kx, ky), (fx, fy), l_shin)
            else:
                _draw_thick_limb(d, (kx, ky), (fx, fy - 4), max(11, limb_w - 2), _scale_rgba(pal["pants"], depth_f))
                shoe_l = max(16, int(body_h * 0.07))
                d.ellipse(
                    (
                        int(fx - shoe_l * 0.45),
                        int(fy - 12),
                        int(fx + shoe_l * 0.75 * dir_sign + (shoe_l * 0.45 if dir_sign < 0 else 0)),
                        int(fy + 5),
                    ),
                    fill=_scale_rgba(pal["shoe"], depth_f),
                    outline=_INK,
                    width=2,
                )

        # Far arm (drawn behind torso)
        sh_far = (draw_cx + dir_sign * body_h * 0.105, shoulder_y + torso_h * 0.135)
        deg1_far = -math.sin(walk_phase) * 26.0 if walk_phase else 10.0
        el_far, ha_far = _arm_joint_targets(sh_far, deg1_far, deg1_far + 6.0, dir_sign, l_upper, l_fore)
        upper_far = actor.get_part("upper_arm", face_dir, dimmed_factor=back_f)
        fore_far = actor.get_part("forearm", face_dir, dimmed_factor=back_f)
        if upper_far is not None:
            _paste_bone_sprite(canvas, upper_far, sh_far, el_far, l_upper)
        else:
            _draw_thick_limb(d, sh_far, el_far, arm_w, _scale_rgba(pal["sleeve"], back_f))
        if fore_far is not None:
            _paste_bone_sprite(canvas, fore_far, el_far, ha_far, l_fore)
        else:
            _draw_thick_limb(d, el_far, ha_far, arm_w - 2, _scale_rgba(_SKIN_TONE, back_f))

        # Seat neck & head onto the actual torso collar centerline
        resized_t = actor.get_rendered_torso(
            outfit if explicit_override else "default",
            face_dir,
            dimmed_factor=base_f,
            body_h=body_h,
            torso_h=torso_h,
            leg_h=leg_h,
        )
        collar_dx = actor.get_alpha_band_offset_x(resized_t, 0.02, 0.14) if resized_t is not None else 0.0
        nk_r = max(6, int(body_h * 0.022))
        nb_cx = draw_cx + collar_dx
        d.rectangle(
            (int(nb_cx - nk_r), int(shoulder_y - body_h * 0.03), int(nb_cx + nk_r), int(shoulder_y + torso_h * 0.10)),
            fill=_dim_col(_SKIN_TONE, dimmed),
        )
        if resized_t is not None:
            _composite_clipped(
                canvas,
                resized_t,
                int(round(draw_cx - resized_t.width * 0.5)),
                int(round(shoulder_y - torso_h * 0.06)),
            )
        else:
            tw_top = body_h * 0.165
            tw_bot = body_h * (0.25 if pal["skirt"] else 0.145)
            d.polygon(
                [
                    (int(draw_cx - tw_top), int(shoulder_y)),
                    (int(draw_cx + tw_top), int(shoulder_y)),
                    (int(draw_cx + tw_bot), int(hip_y + (26 if pal["skirt"] else 8))),
                    (int(draw_cx - tw_bot), int(hip_y + (26 if pal["skirt"] else 8))),
                ],
                fill=pal["torso"],
                outline=_INK,
                width=3,
            )

        # Head seated cleanly onto collar (donghua cel faces already depict expressive mouths)
        seat_y = shoulder_y - body_h * 0.024
        head_cx_eff = draw_cx
        head_top = seat_y - (head_img.height * 0.76 if head_img else actor.head_w * 0.76)
        if head_img is not None:
            hw, hh = head_img.size
            neck_dx = actor.get_alpha_band_offset_x(head_img, 0.85, 0.98)
            shift_x = max(-hw * 0.14, min(hw * 0.14, collar_dx - neck_dx))
            head_cx_eff = draw_cx + shift_x
            rot = head_img.rotate(head_tilt, resample=Image.Resampling.BICUBIC, expand=True) if abs(head_tilt) > 0.8 else head_img
            rw, rh = rot.size
            hx = int(round(head_cx_eff - rw / 2))
            hy = int(round(seat_y - hh * 0.76 - (rh - hh) / 2))
            _composite_clipped(canvas, rot, hx, hy)
            actual_head_w = hw
            head_top = float(hy)
            actual_head_h = rh
        else:
            actual_head_w = actor.head_w
            actual_head_h = int(actor.head_w * 0.9)

        if head_prop in _HEAD_PROPS:
            _draw_head_prop(d, head_prop, head_cx_eff, head_top, actual_head_w, actual_head_h, dimmed)

        # Near expressive arm (drawn in front of torso)
        sh_near = (draw_cx - dir_sign * body_h * 0.118, shoulder_y + torso_h * 0.135)
        deg1_n, deg2_n = _near_arm_fk_angles(arm_pose, hand_prop, rel_sec, local_phase, walk_phase)
        el_near, ha_near = _arm_joint_targets(sh_near, deg1_n, deg2_n, dir_sign, l_upper, l_fore)
        upper_near = actor.get_part("upper_arm", face_dir, dimmed_factor=base_f)
        fore_near = actor.get_part("forearm", face_dir, dimmed_factor=base_f)
        if upper_near is not None:
            _paste_bone_sprite(canvas, upper_near, sh_near, el_near, l_upper)
        else:
            _draw_thick_limb(d, sh_near, el_near, arm_w, pal["sleeve"])
        if fore_near is not None:
            _paste_bone_sprite(canvas, fore_near, el_near, ha_near, l_fore)
        else:
            _draw_thick_limb(d, el_near, ha_near, arm_w - 1, _SKIN_TONE)

        if hand_prop != "none":
            _draw_hand_prop(canvas, d, hand_prop, ha_near, body_h, dir_sign, dimmed, prop_sprites)

        return head_cx_eff, float(head_top), actual_head_w

    # Procedural articulated polygon legs (fallback when no bone sprites uploaded)
    stride = math.sin(walk_phase) * body_h * 0.14 if walk_phase else 0.0
    knee_bend = crouch * 0.85
    for sign, st in ((-1, -stride), (1, stride)):
        hx = draw_cx + sign * body_h * 0.075
        kx = hx + st * 0.5 + sign * (knee_bend * 0.35 * dir_sign)
        ky = (hip_y + draw_foot_y) * 0.5 + knee_bend * 0.15
        fx = draw_cx + sign * body_h * 0.095 + st
        fy = draw_foot_y
        _draw_thick_limb(d, (hx, hip_y), (kx, ky), limb_w, pal["pants"])
        _draw_thick_limb(d, (kx, ky), (fx, fy - 4), max(11, limb_w - 2), pal["pants"])
        # Shoe oval
        shoe_l = max(16, int(body_h * 0.07))
        d.ellipse(
            (int(fx - shoe_l * 0.45), int(fy - 12), int(fx + shoe_l * 0.75 * dir_sign + (shoe_l * 0.45 if dir_sign < 0 else 0)), int(fy + 5)),
            fill=pal["shoe"],
            outline=_INK,
            width=2,
        )

    # Back arm (drawn behind torso)
    sh_back_x = draw_cx - dir_sign * body_h * 0.12
    sh_back_y = shoulder_y + 12
    back_swing = -math.sin(walk_phase) * 32.0 if walk_phase else 0.0
    el_back = (sh_back_x - dir_sign * 14 + back_swing * 0.4, sh_back_y + torso_h * 0.45)
    ha_back = (el_back[0] + dir_sign * 10 + back_swing, el_back[1] + torso_h * 0.34)
    _draw_thick_limb(d, (sh_back_x, sh_back_y), el_back, arm_w, pal["sleeve"])
    _draw_thick_limb(d, el_back, ha_back, arm_w - 2, _SKIN_TONE)

    # Torso silhouette
    tw_top = body_h * 0.165
    tw_bot = body_h * (0.25 if pal["skirt"] else 0.145)
    torso_poly = [
        (int(draw_cx - tw_top), int(shoulder_y)),
        (int(draw_cx + tw_top), int(shoulder_y)),
        (int(draw_cx + tw_bot), int(hip_y + (26 if pal["skirt"] else 8))),
        (int(draw_cx - tw_bot), int(hip_y + (26 if pal["skirt"] else 8))),
    ]
    d.polygon(torso_poly, fill=pal["torso"], outline=_INK, width=3)

    if active_body == "prison_stripes":
        for frac in (0.28, 0.54, 0.80):
            sy_line = int(shoulder_y + torso_h * frac)
            span_w = tw_top + (tw_bot - tw_top) * frac - 4
            d.line((int(draw_cx - span_w), sy_line, int(draw_cx + span_w), sy_line), fill=pal["accent"], width=max(5, int(torso_h * 0.08)))
        tag_x = int(draw_cx - tw_top * 0.55)
        tag_y = int(shoulder_y + torso_h * 0.22)
        d.rectangle((tag_x, tag_y, tag_x + max(18, int(tw_top * 0.5)), tag_y + max(10, int(torso_h * 0.14))), fill=pal["shirt"], outline=_INK, width=1)
    elif active_body == "delivery_apron":
        ap_w = tw_top * 0.74
        ap_bot = tw_bot * 0.78
        d.polygon(
            [
                (int(draw_cx - ap_w), int(shoulder_y + torso_h * 0.22)),
                (int(draw_cx + ap_w), int(shoulder_y + torso_h * 0.22)),
                (int(draw_cx + ap_bot), int(hip_y + 6)),
                (int(draw_cx - ap_bot), int(hip_y + 6)),
            ],
            fill=pal["accent"],
            outline=_INK,
            width=2,
        )
        d.line((int(draw_cx - tw_top * 0.9), int(shoulder_y + torso_h * 0.62), int(draw_cx + tw_top * 0.9), int(shoulder_y + torso_h * 0.62)), fill=_INK, width=3)
    elif active_body == "gown_luxury":
        belt_y = int(shoulder_y + torso_h * 0.66)
        d.line((int(draw_cx - tw_top * 0.9), belt_y, int(draw_cx + tw_top * 0.9), belt_y), fill=pal["accent"], width=max(5, int(torso_h * 0.08)))
        px, py = int(draw_cx), int(shoulder_y + torso_h * 0.28)
        d.polygon([(px, py - 6), (px + 6, py), (px, py + 7), (px - 6, py)], fill=pal["accent"], outline=_INK, width=1)
    elif active_body == "ancient_robe":
        sash_y = int(shoulder_y + torso_h * 0.62)
        d.rectangle((int(draw_cx - tw_top * 0.95), sash_y - 4, int(draw_cx + tw_top * 0.95), sash_y + 5), fill=pal["accent"], outline=_INK, width=2)
        d.line((int(draw_cx - tw_top * 0.35), int(shoulder_y), int(draw_cx + tw_top * 0.35), int(shoulder_y + torso_h * 0.56)), fill=_INK, width=3)

    # Shirt V collar + optional tie
    collar_pts = [
        (int(draw_cx - tw_top * 0.38), int(shoulder_y)),
        (int(draw_cx + tw_top * 0.38), int(shoulder_y)),
        (int(draw_cx + dir_sign * 5), int(shoulder_y + torso_h * 0.36)),
    ]
    d.polygon(collar_pts, fill=pal["shirt"], outline=_INK, width=2)
    if pal["tie"]:
        tx = int(draw_cx + dir_sign * 4)
        ty = int(shoulder_y + 8)
        d.polygon(
            [(tx - 5, ty), (tx + 5, ty), (tx + 8, ty + int(torso_h * 0.42)), (tx, ty + int(torso_h * 0.50)), (tx - 8, ty + int(torso_h * 0.42))],
            fill=pal["accent"],
            outline=_INK,
            width=2,
        )

    # Neck stem
    _draw_thick_limb(d, (draw_cx, shoulder_y + 2), (draw_cx, neck_y), max(12, int(body_h * 0.048)), _SKIN_TONE)

    # Head sprite attachment
    head_top = neck_y - (head_img.height * 0.88 if head_img else actor.head_w * 0.9)
    if head_img is not None:
        hw, hh = head_img.size
        rot = head_img.rotate(head_tilt, resample=Image.Resampling.BICUBIC, expand=True) if abs(head_tilt) > 0.8 else head_img
        rw, rh = rot.size
        hx = int(round(draw_cx - rw / 2))
        hy = int(round(neck_y - hh * 0.88 - (rh - hh) / 2))
        canvas.alpha_composite(rot, dest=(max(-rw, min(canvas.width, hx)), max(-rh, min(canvas.height, hy))))
        if mouth_level > 0 and not used_open_asset:
            _draw_mouth_overlay(d, draw_cx, hy + rh * 0.77, hw, mouth_level, face_dir)
        actual_head_w = hw
        head_top = float(hy)
        actual_head_h = rh
    else:
        actual_head_w = actor.head_w
        actual_head_h = int(actor.head_w * 0.9)

    if head_prop in _HEAD_PROPS:
        _draw_head_prop(d, head_prop, draw_cx, head_top, actual_head_w, actual_head_h, dimmed)

    # Front expressive arm (pointing, talking, prop-holding, or slap strike swing)
    sh_front_x = draw_cx + dir_sign * body_h * 0.11
    sh_front_y = shoulder_y + 12
    if arm_pose == "slap":
        # Fast wind-up (0..0.12s) -> snap across chest toward partner cheek (0.12..0.28s) -> follow through
        swing_t = min(1.0, max(0.0, rel_sec / 0.24))
        ang = math.radians(-110.0 + swing_t * 145.0)
        el_front = (sh_front_x - dir_sign * math.cos(ang) * body_h * 0.18, sh_front_y + math.sin(ang) * body_h * 0.14)
        ha_front = (sh_front_x + dir_sign * body_h * (0.15 + swing_t * 0.34), sh_front_y - 8)
    elif arm_pose == "point":
        el_front = (sh_front_x + dir_sign * body_h * 0.18, sh_front_y - 4)
        ha_front = (sh_front_x + dir_sign * body_h * 0.38, sh_front_y - 8 + math.sin(local_phase * 8.0) * 5.0)
    elif arm_pose == "angry":
        el_front = (sh_front_x + dir_sign * body_h * 0.14, sh_front_y - 26)
        ha_front = (sh_front_x + dir_sign * body_h * 0.22, sh_front_y - 54 + math.sin(local_phase * 14.0) * 7.0)
    elif arm_pose == "beg":
        el_front = (sh_front_x + dir_sign * body_h * 0.14, sh_front_y + 10)
        ha_front = (sh_front_x + dir_sign * body_h * 0.26, sh_front_y - 12)
    elif arm_pose == "talk":
        amp = 5.0 if hand_prop != "none" else 14.0
        gesture = math.sin(local_phase * 8.0)
        el_front = (sh_front_x + dir_sign * body_h * 0.08, sh_front_y + torso_h * 0.32)
        ha_front = (el_front[0] + dir_sign * body_h * 0.18, el_front[1] - 18 + gesture * amp)
    elif arm_pose == "walk":
        swing = math.sin(walk_phase) * 32.0
        el_front = (sh_front_x + swing * 0.4, sh_front_y + torso_h * 0.42)
        ha_front = (el_front[0] + swing, el_front[1] + torso_h * 0.32)
    elif hand_prop != "none":
        # Keep prop held forward steadily between syllables so it never jerks down to the hip
        el_front = (sh_front_x + dir_sign * body_h * 0.09, sh_front_y + torso_h * 0.31)
        ha_front = (el_front[0] + dir_sign * body_h * 0.18, el_front[1] - 16)
    else:
        el_front = (sh_front_x + dir_sign * 8, sh_front_y + torso_h * 0.44)
        ha_front = (el_front[0] - dir_sign * 4, el_front[1] + torso_h * 0.34)

    _draw_thick_limb(d, (sh_front_x, sh_front_y), el_front, arm_w, pal["sleeve"])
    _draw_thick_limb(d, el_front, ha_front, arm_w - 1, _SKIN_TONE)

    if hand_prop != "none":
        _draw_hand_prop(canvas, d, hand_prop, ha_front, body_h, dir_sign, dimmed, prop_sprites)

    return draw_cx, float(head_top), actual_head_w


def _resolve_ffmpeg_encoder(ffmpeg_bin: str) -> list[str]:
    from studio.backend import hw_codec

    codecs, _ = hw_codec.get_video_codec_capabilities(ffmpeg_bin, wait=False)
    for hw in ("h264_amf", "h264_nvenc", "h264_qsv", "h264_videotoolbox"):
        if hw in codecs:
            if hw == "h264_amf":
                return ["-c:v", "h264_amf", "-preset", "balanced"]
            return ["-c:v", hw]
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]


def render_puppet_2d_slot(
    *,
    tl: dict[str, Any],
    slot: dict[str, Any],
    ingredients: list[dict[str, Any]],
    timeline_id: str,
    dest_path: Path,
    cancel_event: threading.Event,
    auto_synthesize_tts: bool = True,
) -> dict[str, Any]:
    """Render one Scene Node as a 2D articulated puppet video MP4 paired with multi-voice WAV + Foley SFX."""
    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin:
        raise StudioHttpError(500, "Thiếu FFmpeg để dựng Hoạt hình 2D", "FFMPEG_MISSING")

    aspect = str(tl.get("aspect") or "9:16").strip()
    stage_w, stage_h = _STAGE_SIZES.get(aspect, (720, 1280))
    media_dir = (continuity.timeline_dir(timeline_id) / "media").resolve()

    slot_index = int(slot.get("slot_index") or 1)
    stage_lines = stage_compiler.ensure_slot_stage_lines(slot, ingredients)
    chars_by_tag = {
        str(ing.get("tag") or "").strip().lower(): ing
        for ing in ingredients
        if ing.get("kind") == "character" and ing.get("tag")
    }

    default_voice = str(tl.get("flow_voice_name") or "vi-VN-HoaiMyNeural-Female").strip()
    audio_info = prepare_stage_slot_audio(
        timeline_id=timeline_id,
        slot_index=slot_index,
        stage_lines=stage_lines,
        chars_by_tag=chars_by_tag,
        default_voice=default_voice,
        default_rate=1.02,
        media_dir=media_dir,
        allow_synth=auto_synthesize_tts,
    )

    body_h = int(stage_h * (0.31 if aspect == "9:16" else 0.46))
    foot_y = float(stage_h * (0.76 if aspect == "9:16" else 0.80))
    head_w = max(84, int(round(body_h * 0.34)))

    # Collect active on-stage characters preserving side preference
    cast_sides: dict[str, str] = {}
    side_slots = ("left", "right", "center")
    for ln in stage_lines:
        spk = str(ln.get("speaker") or "narrator")
        if spk == "narrator":
            continue
        if spk not in cast_sides and len(cast_sides) < 3:
            req_side = str(ln.get("side") or "")
            if req_side in side_slots and req_side not in cast_sides.values():
                cast_sides[spk] = req_side
            else:
                cast_sides[spk] = next((s for s in side_slots if s not in cast_sides.values()), "center")

    # Fallback: if purely narrated line without dialogue speaker, still place primary @character tag from slot if any
    if not cast_sides:
        for tag in slot.get("ingredient_tags") or []:
            clean_t = str(tag or "").strip().lstrip("@").lower()
            if clean_t in chars_by_tag:
                cast_sides[clean_t] = "center"
                break

    actors: dict[str, _ActorAssets] = {
        tag: _ActorAssets(tag, chars_by_tag.get(tag), head_w, body_h)
        for tag in cast_sides
    }

    needed_props = {
        str(ln.get("prop") or "none").strip().lstrip("@").lower()
        for ln in stage_lines
    } - {"", "none"}
    prop_sprites: dict[tuple[str, str], Image.Image] = {}
    prop_target_w = max(34, int(round(body_h * 0.19)))
    for ing in ingredients:
        if ing.get("kind") != "product":
            continue
        ptag = str(ing.get("tag") or "").strip().lower()
        if ptag not in needed_props or not ing.get("reference_assets"):
            continue
        try:
            _, _, ppath = project_store.resolve_ingredient_asset_file(ing["id"])
            p_raw, _ = _prepare_head_rgba(ppath, prop_target_w)
            p_facing = str((ing.get("puppet_rig") or {}).get("facing") or "right").strip().lower()
            p_right = ImageOps.mirror(p_raw) if p_facing == "left" else p_raw
            prop_sprites[(ptag, "right")] = p_right
            prop_sprites[(ptag, "left")] = ImageOps.mirror(p_right)
        except Exception:
            continue

    has_any_gloom = any(ln.get("vfx") == "dark_gloom" for ln in stage_lines)
    base_bg = _build_stage_backdrop(stage_w, stage_h, slot, ingredients, has_any_gloom)
    line_windows = audio_info["line_windows"]
    total_frames = int(audio_info["total_frames"])

    base_x_map = {
        "left": stage_w * (0.28 if len(cast_sides) >= 2 else 0.50),
        "right": stage_w * 0.72,
        "center": stage_w * 0.50,
    }

    def _initial_actor_state() -> (
        tuple[dict[str, str], dict[str, str], dict[str, str], dict[str, bool]]
    ):
        emos = {tag: "neutral" for tag in cast_sides}
        outfits: dict[str, str] = {}
        heads: dict[str, str] = {}
        entered: dict[str, bool] = {}
        for tag in cast_sides:
            first_ln = next((ln for ln in line_windows if ln.get("speaker") == tag), None)
            init_out = str((first_ln or {}).get("outfit") or "default")
            outfits[tag] = (
                init_out
                if init_out != "default" and init_out in _BODY_PALETTES
                else actors[tag].body_preset
            )
            init_prop = str((first_ln or {}).get("prop") or "none")
            heads[tag] = init_prop if init_prop in _HEAD_PROPS else "none"
            first_action = str((first_ln or {}).get("action") or "idle")
            entered[tag] = first_action not in {"enter_left", "enter_right"}
        return emos, outfits, heads, entered

    char_emotions, char_outfits, char_head_props, char_entered = _initial_actor_state()

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = dest_path.with_name(f".{dest_path.stem}.tmp{dest_path.suffix}")
    sfx_wav_path: Path = audio_info["sfx_wav_path"]

    enc_args = _resolve_ffmpeg_encoder(ffmpeg_bin)
    ffmpeg_cmd_candidates = [enc_args]
    if enc_args[1] != "libx264":
        ffmpeg_cmd_candidates.append(["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"])

    frame_cache: dict[tuple[Any, ...], bytes] = {}
    last_window_idx = -1

    def _active_window_for_frame(f_idx: int) -> tuple[int, dict[str, Any]]:
        nonlocal last_window_idx
        for i in range(max(0, last_window_idx), len(line_windows)):
            w = line_windows[i]
            if w["start_frame"] <= f_idx < w["end_frame"]:
                if i != last_window_idx:
                    last_window_idx = i
                    spk = str(w.get("speaker") or "narrator")
                    if spk != "narrator":
                        char_emotions[spk] = str(w.get("emotion") or "neutral")
                        char_entered[spk] = True
                        w_outfit = str(w.get("outfit") or "default")
                        if w_outfit != "default" and w_outfit in _BODY_PALETTES:
                            char_outfits[spk] = w_outfit
                        w_prop = str(w.get("prop") or "none")
                        if w_prop in _HEAD_PROPS:
                            char_head_props[spk] = w_prop
                return i, w
        return len(line_windows) - 1, line_windows[-1]

    def _build_frame_bytes(f_idx: int) -> bytes:
        w_idx, win = _active_window_for_frame(f_idx)
        rel_f = max(0, f_idx - int(win["start_frame"]))
        rel_sec = rel_f / _FPS
        speak_end_rel = max(1, int(win["speak_end_frame"]) - int(win["start_frame"]))
        mouth_seq: list[int] = win["mouth_levels"]
        mouth_lv = mouth_seq[rel_f] if rel_f < len(mouth_seq) else 0
        speaker = str(win.get("speaker") or "narrator")
        action = str(win.get("action") or "idle")
        vfx = str(win.get("vfx") or "none")
        camera = str(win.get("camera") or "wide")

        is_kinetic = action in {
            "slap_strike",
            "enter_left",
            "enter_right",
            "exit_left",
            "exit_right",
            "jump_angry",
            "tremble",
            "step_forward",
            "step_back",
        }
        pose_tick = f_idx if (is_kinetic or camera == "impact_shake" or vfx in {"sweat_drop", "question_marks", "shock_lines"}) else (f_idx // 3)
        if mouth_lv == 0 and not is_kinetic and rel_f >= speak_end_rel and camera != "impact_shake":
            pose_tick = (f_idx // 6)

        cache_key = (w_idx, mouth_lv, pose_tick)
        cached_bytes = frame_cache.get(cache_key)
        if cached_bytes is not None:
            return cached_bytes

        canvas = base_bg.copy()
        ordered_cast = sorted(
            cast_sides.keys(),
            key=lambda t: (1 if t == speaker else 0),
        )
        head_anchors: dict[str, tuple[float, float, int]] = {}
        partner_tag = next((t for t in cast_sides if t != speaker), "")

        for tag in ordered_cast:
            if not char_entered.get(tag, True) and tag != speaker:
                continue
            side = cast_sides[tag]
            cx = base_x_map[side]
            # Face inward toward partner or center
            face_dir = "right" if side == "left" else ("left" if side == "right" else "right")
            is_actor_speaking = tag == speaker and mouth_lv > 0
            c_act = action if tag == speaker else "idle"
            c_emo = char_emotions.get(tag, "neutral")
            c_mouth = mouth_lv if tag == speaker else 0
            dimmed = camera == "focus_speaker" and speaker != "narrator" and tag != speaker

            # Smooth horizontal choreography for entrances, exits, lunges, and slaps
            if tag == speaker:
                prog = min(1.0, rel_sec / 0.45)
                if c_act == "enter_left":
                    cx = (-stage_w * 0.2) * (1.0 - prog) + base_x_map[side] * prog
                elif c_act == "enter_right":
                    cx = (stage_w * 1.2) * (1.0 - prog) + base_x_map[side] * prog
                elif c_act == "exit_left":
                    cx = base_x_map[side] * (1.0 - prog) + (-stage_w * 0.25) * prog
                elif c_act == "exit_right":
                    cx = base_x_map[side] * (1.0 - prog) + (stage_w * 1.25) * prog
                elif c_act == "step_forward" and partner_tag:
                    shift = 55.0 if base_x_map[cast_sides[partner_tag]] > cx else -55.0
                    cx += shift * math.sin(min(1.0, rel_sec / 0.5) * math.pi * 0.5)
                elif c_act == "step_back" and partner_tag:
                    shift = -48.0 if base_x_map[cast_sides[partner_tag]] > cx else 48.0
                    cx += shift * min(1.0, rel_sec / 0.35)
                elif c_act == "slap_strike" and partner_tag:
                    px = base_x_map[cast_sides[partner_tag]]
                    face_dir = "right" if px >= cx else "left"
                    target_cx = px + (-stage_w * 0.16 if px >= cx else stage_w * 0.16)
                    if rel_sec < 0.24:
                        k = rel_sec / 0.24
                        cx = cx + (target_cx - cx) * k
                    elif rel_sec < 0.55:
                        k = 1.0 - ((rel_sec - 0.24) / 0.31)
                        cx = cx + (target_cx - cx) * max(0.0, k)

            hit_recoil = 0.0
            if tag == partner_tag and action == "slap_strike" and 0.20 <= rel_sec <= 0.65:
                hit_recoil = max(0.0, 1.0 - (rel_sec - 0.20) / 0.45)
                c_emo = "shock"

            win_prop = str(win.get("prop") or "none")
            c_hand_prop = (
                win_prop
                if (tag == speaker and win_prop != "none" and win_prop not in _HEAD_PROPS)
                else "none"
            )
            h_cx, h_top, h_w = _draw_puppet_actor(
                canvas,
                actors[tag],
                cx=cx,
                foot_y=foot_y,
                face_dir=face_dir,
                emotion=c_emo,
                mouth_level=c_mouth,
                action=c_act if is_actor_speaking or c_act != "talk" else "idle",
                dimmed=dimmed,
                body_h=body_h,
                rel_sec=rel_sec,
                local_phase=f_idx / _FPS,
                hit_recoil=hit_recoil,
                outfit=char_outfits.get(tag, actors[tag].body_preset),
                hand_prop=c_hand_prop,
                head_prop=char_head_props.get(tag, "none"),
                prop_sprites=prop_sprites,
            )
            head_anchors[tag] = (h_cx, h_top, h_w)

        # Comic VFX layer anchored to speaker or struck partner (composited cleanly for partial alpha)
        if vfx != "none":
            vfx_tag = partner_tag if (vfx == "slap_mark" and partner_tag in head_anchors) else speaker
            anchor = head_anchors.get(vfx_tag) or next(iter(head_anchors.values()), (stage_w / 2, stage_h * 0.35, head_w))
            show_vfx = vfx != "slap_mark" or rel_sec >= 0.20
            if show_vfx:
                fx_layer = Image.new("RGBA", (stage_w, stage_h), (0, 0, 0, 0))
                _draw_vfx_overlay(
                    ImageDraw.Draw(fx_layer),
                    vfx,
                    anchor[0],
                    anchor[1],
                    anchor[2],
                    stage_w,
                    stage_h,
                    f_idx / _FPS,
                    impact_pos=(anchor[0], anchor[1] + anchor[2] * 0.55),
                )
                canvas.alpha_composite(fx_layer)

        # Virtual camera zoom & impact shake
        zoom = 1.0
        target_x, target_y = stage_w * 0.5, stage_h * 0.46
        if camera == "focus_speaker" and speaker in head_anchors:
            zoom = 1.08
            target_x = head_anchors[speaker][0]
            target_y = stage_h * 0.47
        elif camera == "close_reaction":
            target_tag = partner_tag if action == "slap_strike" and partner_tag in head_anchors else speaker
            if target_tag in head_anchors:
                zoom = 1.15
                target_x = head_anchors[target_tag][0]
                target_y = head_anchors[target_tag][1] + head_anchors[target_tag][2] * 0.8
        elif camera == "impact_shake" and rel_sec < 0.65:
            amp = max(0.0, 1.0 - rel_sec / 0.65)
            zoom = 1.06
            target_x = stage_w * 0.5 + math.sin(rel_sec * 65.0) * 18.0 * amp
            target_y = stage_h * 0.46 + math.cos(rel_sec * 52.0) * 14.0 * amp

        if zoom > 1.005 or abs(target_x - stage_w * 0.5) > 2.0:
            crop_w = int(round(stage_w / zoom))
            crop_h = int(round(stage_h / zoom))
            x1 = max(0, min(stage_w - crop_w, int(round(target_x - crop_w / 2))))
            y1 = max(0, min(stage_h - crop_h, int(round(target_y - crop_h / 2))))
            canvas = canvas.crop((x1, y1, x1 + crop_w, y1 + crop_h)).resize(
                (stage_w, stage_h), Image.Resampling.BILINEAR
            )

        out_bytes = canvas.convert("RGB").tobytes()
        if len(frame_cache) > 120:
            frame_cache.clear()
        frame_cache[cache_key] = out_bytes
        return out_bytes

    last_err = ""
    rendered_ok = False
    try:
        for active_enc in ffmpeg_cmd_candidates:
            if cancel_event.is_set():
                raise StudioHttpError(499, "Đã hủy tạo video 2D", "CANCELLED")
            with contextlib.suppress(OSError):
                tmp_out.unlink(missing_ok=True)
            last_window_idx = -1
            frame_cache.clear()
            char_emotions, char_outfits, char_head_props, char_entered = _initial_actor_state()
            cmd = [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-s",
                f"{stage_w}x{stage_h}",
                "-r",
                str(_FPS),
                "-i",
                "pipe:0",
                "-i",
                str(sfx_wav_path),
                *active_enc,
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "160k",
                "-shortest",
                "-movflags",
                "+faststart",
                str(tmp_out),
            ]
            popen_kw = {
                k: v
                for k, v in continuity.subprocess_hidden_kwargs().items()
                if k in {"creationflags", "startupinfo"}
            }
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                **popen_kw,
            )
            broken = False
            try:
                assert proc.stdin is not None
                for f_idx in range(total_frames):
                    if f_idx % 15 == 0 and cancel_event.is_set():
                        proc.kill()
                        proc.wait(timeout=5)
                        raise StudioHttpError(499, "Đã hủy tạo video 2D", "CANCELLED")
                    proc.stdin.write(_build_frame_bytes(f_idx))
                proc.stdin.close()
                proc.stdin = None
                _, err_bytes = proc.communicate(timeout=max(60, total_frames // 3))
            except BrokenPipeError:
                _, err_bytes = proc.communicate(timeout=15)
                broken = True
            except StudioHttpError:
                with contextlib.suppress(OSError):
                    tmp_out.unlink(missing_ok=True)
                raise
            except Exception as exc:
                proc.kill()
                proc.wait(timeout=5)
                last_err = str(exc)
                continue

            if not broken and proc.returncode == 0 and tmp_out.is_file() and tmp_out.stat().st_size > 0:
                rendered_ok = True
                break
            err_text = (
                err_bytes.decode("utf-8", errors="replace")
                if isinstance(err_bytes, (bytes, bytearray))
                else str(err_bytes or "")
            )
            last_err = err_text.strip()[:280]
    finally:
        with contextlib.suppress(OSError):
            sfx_wav_path.unlink(missing_ok=True)

    if not rendered_ok:
        with contextlib.suppress(OSError):
            tmp_out.unlink(missing_ok=True)
        raise StudioHttpError(
            500, f"Không thể xuất cảnh Hoạt hình 2D: {last_err}", "PUPPET_2D_RENDER_FAILED"
        )

    tmp_out.replace(dest_path)
    vo_joined = " ".join(ln["text"] for ln in stage_lines if ln.get("text"))[:3900]
    dur_sec = float(audio_info["duration_sec"])
    return {
        "duration_sec": dur_sec,
        "cost_meta": {
            "media_kind": "video",
            "model_id": "puppet_2d",
            "input_tokens": 0,
            "output_tokens": 0,
            "video_tokens": 0,
            "thought_tokens": 0,
            "duration_sec": round(dur_sec, 2),
            "cost_usd": 0.0,
            "pricing_source": "local_2d",
        },
        "slot_patch": {
            "stage_lines": stage_lines,
            "stage_vo_file": audio_info["vo_filename"],
            "line_timings": audio_info["line_timings"],
            "tts_duration_sec": round(dur_sec, 2),
            "recommended_flow_seconds": max(5, min(180, int(round(dur_sec)))),
            "clip_volume": 0.0,
            "panel_motion": "none",
            **({"voiceover_vi": vo_joined} if vo_joined else {}),
        },
    }
