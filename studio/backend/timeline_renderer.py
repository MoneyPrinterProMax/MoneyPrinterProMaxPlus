"""FFmpeg multi-track Timeline compiler with true xfade transitions, GPU encoding, and Continuity Gate."""

from __future__ import annotations

import contextlib
import math
import shutil
import subprocess
import threading
import uuid
import wave
from pathlib import Path
from typing import Any

import numpy as np
from PIL import ImageFont

from app.services import state as sm
from app.utils import utils
from studio.backend import (
    continuity,
    export_bundle,
    hw_codec,
    project_store,
    r2_storage,
    social_publishers,
    stage_2d,
    timeline_store,
)
from studio.backend.errors import StudioHttpError
from studio.backend.log_buffer import log_buffer

_ASPECT_SIZES: dict[str, dict[str, tuple[int, int]]] = {
    "720p": {"9:16": (720, 1280), "16:9": (1280, 720), "1:1": (720, 720)},
    "1080p": {"9:16": (1080, 1920), "16:9": (1920, 1080), "1:1": (1080, 1080)},
    "4k": {"9:16": (2160, 3840), "16:9": (3840, 2160), "1:1": (2160, 2160)},
    "final": {"9:16": (1080, 1920), "16:9": (1920, 1080), "1:1": (1080, 1080)},
    "preview": {"9:16": (540, 960), "16:9": (960, 540), "1:1": (540, 540)},
}


def _css_hex_to_ass(color_hex: str, default: str = "&H00FFFFFF") -> str:
    cleaned = str(color_hex or "").strip().lstrip("#")
    if len(cleaned) == 3:
        cleaned = "".join(ch * 2 for ch in cleaned)
    if len(cleaned) != 6 or any(ch not in "0123456789abcdefABCDEF" for ch in cleaned):
        return default
    rr, gg, bb = cleaned[0:2], cleaned[2:4], cleaned[4:6]
    return f"&H00{bb.upper()}{gg.upper()}{rr.upper()}"


def _format_ass_time(seconds: float) -> str:
    total_cs = max(0, int(round(seconds * 100)))
    hrs = total_cs // 360000
    mins = (total_cs % 360000) // 6000
    secs = (total_cs % 6000) // 100
    cs = total_cs % 100
    return f"{hrs}:{mins:02d}:{secs:02d}.{cs:02d}"


_SPANISH_SHORT_BREAK_WORDS = frozenset(
    {
        "y",
        "e",
        "o",
        "u",
        "a",
        "de",
        "del",
        "al",
        "en",
        "el",
        "la",
        "lo",
        "los",
        "las",
        "un",
        "una",
        "ni",
        "no",
        "si",
        "su",
        "mi",
        "tu",
        "me",
        "te",
        "se",
        "le",
        "que",
        "con",
        "por",
        "para",
        "sin",
    }
)


def _split_subtitle_bursts(text: str, start_sec: float, end_sec: float) -> list[tuple[str, float, float]]:
    """Split a long dialogue line into timed 2-4 word bursts for readable vertical captions."""
    clean = " ".join(str(text or "").replace("\r\n", " ").replace("\n", " ").split())
    if not clean:
        return []
    total_dur = max(0.2, float(end_sec) - float(start_sec))
    words = clean.split()
    if total_dur < 1.2 or len(words) <= 4:
        return [(clean, round(float(start_sec), 3), round(float(end_sec), 3))]

    bursts: list[str] = []
    cur: list[str] = []
    for w in words:
        candidate = " ".join([*cur, w])
        plain_w = w.lower().strip(",;:.!?…¿¡\"'()")
        should_break_before = bool(cur) and (
            len(cur) >= 4
            or len(candidate) > 24
            or (len(cur) >= 3 and plain_w in _SPANISH_SHORT_BREAK_WORDS and w[-1] not in ".!?…")
        )
        if should_break_before:
            bursts.append(" ".join(cur))
            cur = [w]
        else:
            cur.append(w)
        if cur and cur[-1][-1] in ".!?…":
            bursts.append(" ".join(cur))
            cur = []
        elif len(cur) >= 2 and cur[-1][-1] in ",;:":
            bursts.append(" ".join(cur))
            cur = []
    if cur:
        bursts.append(" ".join(cur))

    weights = [
        max(2, len(b)) + (5 if b[-1] in ".!?…" else (3 if b[-1] in ",;:" else 0))
        for b in bursts
    ]
    total_wt = float(sum(weights) or len(bursts))
    durs = [total_dur * (wt / total_wt) for wt in weights]
    min_d = 0.35 if total_dur >= 0.35 * len(bursts) else total_dur / len(bursts)
    fixed = [False] * len(durs)
    for _ in range(len(durs)):
        deficit = 0.0
        surplus = 0.0
        for i, d in enumerate(durs):
            if not fixed[i] and d < min_d:
                deficit += min_d - d
                durs[i] = min_d
                fixed[i] = True
            elif not fixed[i]:
                surplus += max(0.0, d - min_d)
        if deficit <= 1e-6 or surplus <= 1e-6:
            break
        scale = max(0.0, (surplus - deficit) / surplus)
        for i in range(len(durs)):
            if not fixed[i]:
                durs[i] = min_d + (durs[i] - min_d) * scale

    out: list[tuple[str, float, float]] = []
    cur_t = float(start_sec)
    for idx, (b_txt, d) in enumerate(zip(bursts, durs, strict=True)):
        nxt_t = round(float(end_sec), 3) if idx == len(bursts) - 1 else round(cur_t + d, 3)
        out.append((b_txt, round(cur_t, 3), nxt_t))
        cur_t = nxt_t
    return out


def _prepare_ass_subtitles(
    timeline: dict[str, Any], task_dir: Path, width: int, height: int
) -> tuple[bool, str]:
    style = timeline.get("subtitle_style") or {}
    muted = bool((timeline.get("track_muted") or {}).get("t1", False))
    items = [t for t in (timeline.get("t1_items") or []) if str(t.get("text") or "").strip()]
    if not style.get("enabled", True) or muted or not items:
        return False, ""

    fonts_src_root = Path(utils.font_dir()).resolve()
    fonts_dest_dir = task_dir / "fonts"
    fonts_dest_dir.mkdir(parents=True, exist_ok=True)
    req_font = str(style.get("font_name") or "BeVietnamPro-Bold.ttf").replace("\\", "/")
    candidate = (fonts_src_root / req_font).resolve()
    if not candidate.is_relative_to(fonts_src_root) or not candidate.is_file():
        all_ttf = sorted(fonts_src_root.rglob("*.ttf"))
        candidate = all_ttf[0] if all_ttf else candidate

    font_family = "Arial"
    if candidate.is_file():
        copied_font = fonts_dest_dir / candidate.name
        shutil.copy2(candidate, copied_font)
        try:
            font_family = str(ImageFont.truetype(str(copied_font), 40).getname()[0] or candidate.stem)
        except Exception:
            font_family = candidate.stem

    scale_ratio = width / 1080.0
    font_size = max(18, int(round(float(style.get("font_size") or 58) * scale_ratio)))
    outline = max(1, int(round(float(style.get("stroke_width") or 4) * scale_ratio)))
    primary = _css_hex_to_ass(str(style.get("text_color") or "#FFFFFF"), "&H00FFFFFF")
    outline_col = _css_hex_to_ass(str(style.get("stroke_color") or "#000000"), "&H00000000")

    x_pct = float(style.get("x_pct") or 50.0)
    y_pct = float(style.get("y_pct") or 82.0)
    max_w_pct = float(style.get("max_width_pct") or 86.0)
    pos_x = int(round(width * x_pct / 100.0))
    pos_y = int(round(height * y_pct / 100.0))
    margin_lr = max(24, int(round(width * (100.0 - max_w_pct) / 200.0)))

    header = "\n".join(
        [
            "[Script Info]",
            "ScriptType: v4.00+",
            f"PlayResX: {width}",
            f"PlayResY: {height}",
            "WrapStyle: 1",
            "ScaledBorderAndShadow: yes",
            "",
            "[V4+ Styles]",
            (
                "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, "
                "OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, "
                "ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, "
                "MarginL, MarginR, MarginV, Encoding"
            ),
            (
                f"Style: Default,{font_family},{font_size},{primary},&H0000FFFF,{outline_col},"
                f"&H80000000,1,0,0,0,100,100,0,0,1,{outline},1,5,{margin_lr},{margin_lr},24,1"
            ),
            "",
            "[Events]",
            "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        ]
    )

    display_mode = str(style.get("display_mode") or "sentence").strip().lower()
    animation = str(style.get("animation") or "none").strip().lower()
    anim_tags = (
        "\\fscx85\\fscy85\\t(0,85,\\fscx106\\fscy106)\\t(85,165,\\fscx100\\fscy100)"
        if animation == "pop_spring"
        else ""
    )
    override_prefix = f"\\pos({pos_x},{pos_y}){anim_tags}"

    events: list[str] = []
    for item in items:
        s_sec = float(item["start_sec"])
        e_sec = float(item["end_sec"])
        raw_txt = str(item["text"])
        cues = (
            _split_subtitle_bursts(raw_txt, s_sec, e_sec)
            if display_mode == "word_by_word"
            else [(raw_txt, s_sec, e_sec)]
        )
        for cue_txt, cue_start, cue_end in cues:
            escaped = (
                cue_txt.replace("\r\n", " ")
                .replace("\n", "\\N")
                .replace("{", "(")
                .replace("}", ")")
            )
            start_str = _format_ass_time(cue_start)
            end_str = _format_ass_time(cue_end)
            events.append(f"Dialogue: 0,{start_str},{end_str},Default,,0,0,0,,{{{override_prefix}}}{escaped}")

    ass_path = task_dir / "captions.ass"
    ass_path.write_text(header + "\n" + "\n".join(events) + "\n", encoding="utf-8")
    return True, "ass=captions.ass:fontsdir=fonts"


def _build_color_filter(clip: dict[str, Any]) -> str:
    if not clip.get("auto_color_match"):
        return ""
    adj = clip.get("color_adjust") or {}
    brightness = max(-0.35, min(0.35, float(adj.get("brightness") or 0.0)))
    contrast = max(0.65, min(1.45, float(adj.get("contrast") or 1.0)))
    red_shift = max(-0.3, min(0.3, float(adj.get("red_shift") or 0.0)))
    blue_shift = max(-0.3, min(0.3, float(adj.get("blue_shift") or 0.0)))
    parts: list[str] = []
    if abs(brightness) > 0.005 or abs(contrast - 1.0) > 0.005:
        parts.append(f"eq=brightness={brightness:.3f}:contrast={contrast:.3f}")
    if abs(red_shift) > 0.005 or abs(blue_shift) > 0.005:
        parts.append(f"colorbalance=rm={red_shift:.3f}:gm=0:bm={blue_shift:.3f}")
    return ",".join(parts)


def _build_fit_filter(fit_mode: str, width: int, height: int) -> str:
    if fit_mode == "contain":
        return (
            f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black"
        )
    return f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}"


def _build_zoompan_filter(motion: str, frames: int, width: int, height: int) -> str:
    max_f = max(1, frames - 1)
    m = (motion or "none").lower()
    if m == "zoom_out":
        expr = f"z='max(1.15-0.15*on/{max_f},1.0)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'"
    elif m == "pan_up":
        expr = f"z='1.12':x='iw/2-(iw/zoom/2)':y='(ih-ih/zoom)*(1-on/{max_f})'"
    elif m == "pan_down":
        expr = f"z='1.12':x='iw/2-(iw/zoom/2)':y='(ih-ih/zoom)*(on/{max_f})'"
    elif m == "pan_left":
        expr = f"z='1.12':x='(iw-iw/zoom)*(1-on/{max_f})':y='ih/2-(ih/zoom/2)'"
    elif m == "pan_right":
        expr = f"z='1.12':x='(iw-iw/zoom)*(on/{max_f})':y='ih/2-(ih/zoom/2)'"
    elif m == "shake":
        expr = (
            f"z='min(1.10+0.06*on/{max_f},1.16)':"
            "x='iw/2-(iw/zoom/2)+iw*0.026*max(1-on/12,0)*sin(on*2.5)':"
            "y='ih/2-(ih/zoom/2)+ih*0.018*max(1-on/12,0)*cos(on*3.1)'"
        )
    else:
        expr = f"z='min(1.0+0.15*on/{max_f},1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'"
    return f"zoompan={expr}:d={frames}:fps=30:s={width}x{height}"


def _select_video_encoder_args(ffmpeg_bin: str) -> tuple[str, list[str]]:
    codecs, _ = hw_codec.get_video_codec_capabilities(ffmpeg_bin, wait=False)
    for hw in ("h264_amf", "h264_nvenc", "h264_qsv", "h264_videotoolbox"):
        if hw in codecs:
            if hw == "h264_amf":
                return hw, ["-c:v", "h264_amf", "-preset", "balanced"]
            return hw, ["-c:v", hw]
    return "libx264", ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]


def _merge_intervals(intervals: list[tuple[float, float]], max_count: int = 36) -> list[tuple[float, float]]:
    """Merge adjacent speech intervals so A2 ducking filter stays compact even for 60-minute episodes."""
    if not intervals:
        return []
    ordered = sorted((min(s, e), max(s, e)) for s, e in intervals)
    for gap_tol in (0.6, 1.5, 3.0, 6.0, 12.0, 30.0):
        merged: list[tuple[float, float]] = [ordered[0]]
        for start_s, end_s in ordered[1:]:
            prev_s, prev_e = merged[-1]
            if start_s <= prev_e + gap_tol:
                merged[-1] = (prev_s, max(prev_e, end_s))
            else:
                merged.append((start_s, end_s))
        if len(merged) <= max_count:
            return merged
    return merged[:max_count]


def _build_a1_master_wav(
    a1_entries: list[dict[str, Any]],
    *,
    timeline_id: str,
    total_dur: float,
    out_wav_path: Path,
) -> tuple[bool, list[tuple[float, float]]]:
    """Stream-mix many A1 clips into a single stereo WAV in 30s windows to keep RAM bounded."""
    resolved: list[tuple[Path, float, float, float, float]] = []
    intervals: list[tuple[float, float]] = []
    for beat in a1_entries:
        if not str(beat.get("filename") or "").strip():
            continue
        try:
            src_path, _ = continuity.resolve_clip_source_path(beat, timeline_id=timeline_id)
        except StudioHttpError:
            continue
        start_s = float(beat["start_sec"])
        dur_s = float(beat["duration"])
        trim_s = float(beat.get("trim_start") or 0.0)
        trim_e = max(trim_s + 0.1, float(beat.get("trim_end") or (trim_s + dur_s)))
        vol = float(beat.get("volume") or 1.0)
        clip_dur = trim_e - trim_s
        resolved.append((src_path, start_s, trim_s, clip_dur, vol))
        intervals.append((start_s, start_s + clip_dur))

    if not resolved:
        return False, []

    sr = 44100
    win_samples = sr * 30
    total_samples = max(sr, int(math.ceil(total_dur * sr)))
    decoded_cache: dict[str, np.ndarray] = {}

    with wave.open(str(out_wav_path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        for win_start_smp in range(0, total_samples, win_samples):
            win_len = min(win_samples, total_samples - win_start_smp)
            win_start_sec = win_start_smp / sr
            win_end_sec = (win_start_smp + win_len) / sr
            buf = np.zeros((win_len, 2), dtype=np.float32)

            for src_path, start_s, trim_s, clip_dur, vol in resolved:
                clip_end_sec = start_s + clip_dur
                if clip_end_sec <= win_start_sec or start_s >= win_end_sec:
                    continue
                key = str(src_path)
                pcm = decoded_cache.get(key)
                if pcm is None:
                    pcm = stage_2d.decode_audio_stereo_f32(src_path, sr)
                    if len(decoded_cache) > 16:
                        decoded_cache.clear()
                    decoded_cache[key] = pcm
                if len(pcm) == 0:
                    continue

                ov_start = max(start_s, win_start_sec)
                ov_end = min(clip_end_sec, win_end_sec)
                dst_offset = max(0, int(round((ov_start - win_start_sec) * sr)))
                src_offset = max(0, int(round((trim_s + (ov_start - start_s)) * sr)))
                count = int(round((ov_end - ov_start) * sr))
                avail = min(count, win_len - dst_offset, len(pcm) - src_offset)
                if avail > 0:
                    buf[dst_offset : dst_offset + avail] += pcm[src_offset : src_offset + avail] * vol

            clipped = np.clip(buf, -0.99, 0.99)
            wf.writeframes((clipped * 32767.0).astype("<i2").tobytes())

    return True, intervals


def _build_v1_filter_segment(
    *,
    v1_subset: list[dict[str, Any]],
    batch_start_sec: float,
    timeline_id: str,
    layout_by_id: dict[str, dict[str, Any]],
    track_muted: dict[str, Any],
    width: int,
    height: int,
    allow_leading_xfade: bool,
) -> tuple[list[str], list[str], str, list[str], float]:
    """Build inputs & filtergraph nodes for a slice of Track V1 clips."""
    inputs: list[str] = []
    filter_lines: list[str] = []
    v1_labels: list[str] = []
    v1_eff_durs: list[float] = []
    audio_labels: list[str] = []
    input_idx = 0

    for idx, clip in enumerate(v1_subset):
        src_path, _ = continuity.resolve_clip_source_path(clip, timeline_id=timeline_id)
        probed = continuity.probe_media_file(src_path)
        slot = layout_by_id[clip["id"]]
        eff_dur = float(slot["effective_duration"])
        speed = max(0.5, float(clip.get("speed") or 1.0))
        trim_start = float(clip.get("trim_start") or 0.0)
        trim_end = float(clip.get("trim_end") or (trim_start + eff_dur * speed))
        motion = str(clip.get("motion") or "none").lower()
        fit_filter = _build_fit_filter(str(clip.get("fit_mode") or "cover"), width, height)
        color_filter = _build_color_filter(clip)
        in_index = input_idx
        input_idx += 1

        if probed["is_image"]:
            if motion != "none":
                inputs.extend(["-i", str(src_path)])
                frames = max(2, int(round(eff_dur * 30)))
                chain = [
                    f"[{in_index}:v]{fit_filter}",
                    _build_zoompan_filter(motion, frames, width, height),
                ]
            else:
                inputs.extend(["-loop", "1", "-framerate", "30", "-t", f"{eff_dur:.3f}", "-i", str(src_path)])
                chain = [f"[{in_index}:v]{fit_filter}"]
        else:
            nat_dur = float(probed.get("duration") or 0.0)
            if nat_dur > 0:
                trim_end = min(trim_end, nat_dur)
                trim_start = min(max(0.0, trim_start), max(0.0, trim_end - 0.1))
                eff_dur = max(0.1, (trim_end - trim_start) / speed)
            inputs.extend(["-i", str(src_path)])
            chain = [
                f"[{in_index}:v]trim=start={trim_start:.3f}:end={trim_end:.3f}",
                "setpts=PTS-STARTPTS",
                f"setpts=PTS/{speed:.3f}" if abs(speed - 1.0) > 1e-3 else "",
                fit_filter,
            ]
            if probed["has_audio"] and not track_muted.get("v1") and float(clip.get("volume") or 0.0) > 0.0:
                delay_ms = max(0, int(round((float(slot["start_sec"]) - batch_start_sec) * 1000)))
                vol = float(clip["volume"])
                a_lbl = f"[av1_{idx}]"
                a_chain = [
                    f"[{in_index}:a]atrim=start={trim_start:.3f}:end={trim_end:.3f}",
                    "asetpts=PTS-STARTPTS",
                    f"atempo={speed:.3f}" if abs(speed - 1.0) > 1e-3 else "",
                    "aresample=44100",
                    "aformat=sample_fmts=fltp:channel_layouts=stereo",
                    f"volume={vol:.2f}",
                    f"adelay={delay_ms}:all=1",
                ]
                filter_lines.append(",".join(p for p in a_chain if p) + a_lbl)
                audio_labels.append(a_lbl)

        if color_filter:
            chain.append(color_filter)
        chain.append("fps=30,format=yuv420p,setsar=1,settb=1/30")
        v_lbl = f"[v1_{idx}]"
        filter_lines.append(",".join(p for p in chain if p) + v_lbl)
        v1_labels.append(v_lbl)
        v1_eff_durs.append(eff_dur)

    cur_video_lbl = v1_labels[0]
    cum_end_sec = v1_eff_durs[0]
    for idx in range(1, len(v1_labels)):
        clip = v1_subset[idx]
        slot = layout_by_id[clip["id"]]
        overlap = min(float(slot["overlap_in_sec"]), max(0.0, cum_end_sec - 0.05), max(0.0, v1_eff_durs[idx] - 0.05))
        next_lbl = f"[vxf_{idx}]"
        use_xf = (idx > 0 or allow_leading_xfade) and clip.get("transition_in") == "xfade" and overlap >= 0.05
        if use_xf:
            offset = max(0.05, cum_end_sec - overlap)
            filter_lines.append(
                f"{cur_video_lbl}{v1_labels[idx]}xfade=transition=fade:duration={overlap:.3f}:offset={offset:.3f},"
                f"fps=30,format=yuv420p,setsar=1,settb=1/30{next_lbl}"
            )
            cum_end_sec = offset + v1_eff_durs[idx]
        else:
            filter_lines.append(
                f"{cur_video_lbl}{v1_labels[idx]}concat=n=2:v=1:a=0,fps=30,format=yuv420p,setsar=1,settb=1/30{next_lbl}"
            )
            cum_end_sec += v1_eff_durs[idx]
        cur_video_lbl = next_lbl

    return inputs, filter_lines, cur_video_lbl, audio_labels, round(cum_end_sec, 3)


def _preassemble_chunked_v1(
    *,
    ffmpeg_bin: str,
    task_dir: Path,
    timeline_id: str,
    v1_clips: list[dict[str, Any]],
    layout_by_id: dict[str, dict[str, Any]],
    track_muted: dict[str, Any],
    width: int,
    height: int,
    enc_candidates: list[tuple[str, list[str]]],
) -> tuple[Path, list[Path]]:
    """Pre-render large (>16 clip) V1 timelines in 12-clip batches and concat via demuxer."""
    batch_paths: list[Path] = []
    temp_files: list[Path] = []
    chunk_spans: list[tuple[int, int]] = []
    cur_start = 0
    n_clips = len(v1_clips)
    while cur_start < n_clips:
        cand_end = min(n_clips, cur_start + 12)
        while cand_end < min(n_clips, cur_start + 16) and v1_clips[cand_end].get("transition_in") == "xfade":
            cand_end += 1
        chunk_spans.append((cur_start, cand_end))
        cur_start = cand_end

    for batch_idx, (start_idx, end_idx) in enumerate(chunk_spans):
        chunk = v1_clips[start_idx:end_idx]
        first_slot = layout_by_id[chunk[0]["id"]]
        batch_start = float(first_slot["start_sec"])
        inputs, fg_lines, v_lbl, a_lbls, batch_dur = _build_v1_filter_segment(
            v1_subset=chunk,
            batch_start_sec=batch_start,
            timeline_id=timeline_id,
            layout_by_id=layout_by_id,
            track_muted=track_muted,
            width=width,
            height=height,
            allow_leading_xfade=False,
        )
        fg_lines.append(f"{v_lbl}format=yuv420p[vb_out]")
        if a_lbls:
            fg_lines.append(
                f"{''.join(a_lbls)}amix=inputs={len(a_lbls)}:duration=longest:dropout_transition=0:normalize=0,"
                f"atrim=0:{batch_dur:.3f},asetpts=PTS-STARTPTS[ab_out]"
            )
        else:
            fg_lines.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{batch_dur:.3f}[ab_out]")

        fg_name = f"_v1_fg_{batch_idx:03d}.txt"
        fg_path = task_dir / fg_name
        fg_path.write_text(";\n".join(fg_lines), encoding="utf-8")
        temp_files.append(fg_path)

        batch_out = task_dir / f"_v1_batch_{batch_idx:03d}.mp4"
        temp_files.append(batch_out)
        fg_flag = _resolve_filter_script_flag(ffmpeg_bin)
        compact = ";".join(fg_lines)
        fg_arg = ["-filter_complex", compact] if len(compact) <= 18000 else [fg_flag, fg_name]

        ok = False
        last_err = ""
        for _, enc_args in enc_candidates:
            cmd = [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                *inputs,
                *fg_arg,
                "-map",
                "[vb_out]",
                "-map",
                "[ab_out]",
                *enc_args,
                "-c:a",
                "aac",
                "-b:a",
                "160k",
                "-t",
                f"{batch_dur:.3f}",
                batch_out.name,
            ]
            proc = subprocess.run(cmd, cwd=str(task_dir), timeout=900, **continuity.subprocess_hidden_kwargs())
            if proc.returncode == 0 and batch_out.is_file() and batch_out.stat().st_size > 0:
                ok = True
                break
            last_err = (proc.stderr or proc.stdout or "").strip()[:300]
        if not ok:
            _cleanup_paths(temp_files)
            raise StudioHttpError(500, f"Lỗi ghép phân đoạn V1: {last_err}", "TIMELINE_RENDER_FAILED")
        batch_paths.append(batch_out)

    concat_txt = task_dir / "_v1_concat.txt"
    concat_txt.write_text("\n".join(f"file '{p.name}'" for p in batch_paths) + "\n", encoding="utf-8")
    temp_files.append(concat_txt)

    joined_out = task_dir / "_v1_joined.mp4"
    temp_files.append(joined_out)
    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            concat_txt.name,
            "-c",
            "copy",
            joined_out.name,
        ],
        cwd=str(task_dir),
        timeout=300,
        **continuity.subprocess_hidden_kwargs(),
    )
    if proc.returncode != 0 or not joined_out.is_file():
        _cleanup_paths(temp_files)
        raise StudioHttpError(
            500,
            f"Lỗi nối lô V1: {(proc.stderr or proc.stdout or '')[:240]}",
            "TIMELINE_RENDER_FAILED",
        )
    return joined_out, temp_files


def _cleanup_paths(paths: list[Path]) -> None:
    """Remove temporary render artifacts safely on Windows."""
    for p in paths:
        with contextlib.suppress(OSError):
            p.unlink(missing_ok=True)


def _resolve_filter_script_flag(ffmpeg_bin: str) -> str:
    help_out = (
        subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-h", "long"],
            timeout=5,
            **continuity.subprocess_hidden_kwargs(),
        ).stdout
        or ""
    )
    return "-filter_complex_script" if "filter_complex_script" in help_out else "-/filter_complex"


def _execute_timeline_render(
    *,
    timeline_id: str,
    task_id: str,
    quality: str,
    audit_snapshot: dict[str, Any],
) -> dict[str, Any]:
    tl = timeline_store.get_timeline(timeline_id, run_audit=False)
    tl_dir = continuity.timeline_dir(timeline_id)
    task_dir = Path(utils.task_dir(task_id)).resolve()
    task_dir.mkdir(parents=True, exist_ok=True)
    out_filename = "final-1.mp4"
    out_path = task_dir / out_filename

    ffmpeg_bin = utils.get_ffmpeg_binary()
    if not ffmpeg_bin:
        raise StudioHttpError(500, "Thiếu FFmpeg để xuất video", "FFMPEG_MISSING")

    aspect = str(tl.get("aspect") or "9:16")
    res_key = "preview" if quality == "preview" else str(tl.get("resolution") or "1080p").lower()
    width, height = _ASPECT_SIZES.get(res_key, _ASPECT_SIZES["1080p"]).get(aspect, (1080, 1920))
    total_dur = max(0.5, float(tl.get("total_duration") or 0.5))
    layout_by_id = {entry["clip_id"]: entry for entry in (tl.get("v1_layout") or [])}
    track_muted = tl.get("track_muted") or {}

    codec_name, codec_args = _select_video_encoder_args(ffmpeg_bin)
    candidates = [(codec_name, codec_args)]
    if codec_name != "libx264":
        candidates.append(("libx264", ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]))

    inputs: list[str] = []
    input_idx = 0
    filter_lines: list[str] = []
    audio_labels: list[str] = []
    a1_intervals: list[tuple[float, float]] = []
    temp_cleanup: list[Path] = []
    last_err = ""
    rendered_ok = False
    try:
        v1_list = list(tl.get("v1_clips") or [])
        if len(v1_list) > 16:
            joined_v1, chunk_temps = _preassemble_chunked_v1(
                ffmpeg_bin=ffmpeg_bin,
                task_dir=task_dir,
                timeline_id=timeline_id,
                v1_clips=v1_list,
                layout_by_id=layout_by_id,
                track_muted=track_muted,
                width=width,
                height=height,
                enc_candidates=candidates,
            )
            temp_cleanup.extend(chunk_temps)
            inputs.extend(["-i", str(joined_v1)])
            input_idx += 1
            cur_video_lbl = "[0:v]"
            audio_labels.append("[0:a]")
        else:
            seg_inputs, seg_filters, seg_v_lbl, seg_a_lbls, _ = _build_v1_filter_segment(
                v1_subset=v1_list,
                batch_start_sec=0.0,
                timeline_id=timeline_id,
                layout_by_id=layout_by_id,
                track_muted=track_muted,
                width=width,
                height=height,
                allow_leading_xfade=False,
            )
            inputs.extend(seg_inputs)
            input_idx += len(v1_list)
            filter_lines.extend(seg_filters)
            cur_video_lbl = seg_v_lbl
            audio_labels.extend(seg_a_lbls)

        # 3. Track V2 Overlays (PIP / B-Roll)
        if not track_muted.get("v2"):
            for idx, ov in enumerate(tl.get("v2_clips") or []):
                try:
                    src_path, _ = continuity.resolve_clip_source_path(ov, timeline_id=timeline_id)
                except StudioHttpError:
                    continue
                probed = continuity.probe_media_file(src_path)
                start_s = float(ov["start_sec"])
                dur_s = float(ov["duration"])
                end_s = start_s + dur_s
                trim_s = float(ov.get("trim_start") or 0.0)
                ov_idx = input_idx
                input_idx += 1
                if probed["is_image"]:
                    inputs.extend(["-loop", "1", "-framerate", "30", "-t", f"{end_s + 0.1:.3f}", "-i", str(src_path)])
                    ov_chain = [f"[{ov_idx}:v]fps=30"]
                else:
                    inputs.extend(["-i", str(src_path)])
                    ov_chain = [
                        f"[{ov_idx}:v]trim=start={trim_s:.3f}:end={trim_s + dur_s:.3f}",
                        f"setpts=PTS-STARTPTS+{start_s:.3f}/TB",
                        "fps=30",
                    ]
                ov_w = max(32, (int(round(width * float(ov["width_pct"]) / 100.0)) // 2) * 2)
                ov_chain.append(f"scale={ov_w}:-2:force_original_aspect_ratio=decrease")
                opacity = float(ov.get("opacity") or 1.0)
                if opacity < 0.99:
                    ov_chain.append(f"format=rgba,colorchannelmixer=aa={opacity:.2f}")
                ov_stream = f"[v2_{idx}]"
                filter_lines.append(",".join(ov_chain) + ov_stream)

                cx = int(round(width * float(ov["x_pct"]) / 100.0))
                cy = int(round(height * float(ov["y_pct"]) / 100.0))
                composed_lbl = f"[vov_{idx}]"
                filter_lines.append(
                    f"{cur_video_lbl}{ov_stream}overlay=x={cx}-w/2:y={cy}-h/2:eof_action=pass:format=auto:"
                    f"enable='between(t,{start_s:.3f},{end_s:.3f})'{composed_lbl}"
                )
                cur_video_lbl = composed_lbl

        # 4. Track T1 Subtitles via libass + BT.709 color tagging
        has_ass, ass_expr = _prepare_ass_subtitles(tl, task_dir, width, height)
        final_video_chain = [cur_video_lbl]
        if has_ass:
            final_video_chain.append(ass_expr)
        final_video_chain.append(
            "scale=out_color_matrix=bt709:out_range=tv,"
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,"
            "format=yuv420p"
        )
        filter_lines.append(
            final_video_chain[0] + ",".join(final_video_chain[1:]) + "[v_out]"
            if len(final_video_chain) > 1
            else f"{cur_video_lbl}format=yuv420p[v_out]"
        )

        # 5. Track A1 Per-Beat Voiceover (streaming pre-mix when > 12 clips)
        a1_list = list(tl.get("a1_clips") or [])
        if not track_muted.get("a1") and a1_list:
            if len(a1_list) > 12:
                a1_wav = task_dir / "a1_master.wav"
                temp_cleanup.append(a1_wav)
                built_a1, pre_intervals = _build_a1_master_wav(
                    a1_list, timeline_id=timeline_id, total_dur=total_dur, out_wav_path=a1_wav
                )
                if built_a1:
                    a1_idx = input_idx
                    input_idx += 1
                    inputs.extend(["-i", str(a1_wav)])
                    audio_labels.append(f"[{a1_idx}:a]")
                    a1_intervals.extend(pre_intervals)
            else:
                for idx, beat in enumerate(a1_list):
                    if not str(beat.get("filename") or "").strip():
                        continue
                    try:
                        src_path, _ = continuity.resolve_clip_source_path(beat, timeline_id=timeline_id)
                    except StudioHttpError:
                        continue
                    a1_idx = input_idx
                    input_idx += 1
                    inputs.extend(["-i", str(src_path)])
                    start_s = float(beat["start_sec"])
                    dur_s = float(beat["duration"])
                    trim_s = float(beat.get("trim_start") or 0.0)
                    trim_e = max(trim_s + 0.1, float(beat.get("trim_end") or (trim_s + dur_s)))
                    vol = float(beat.get("volume") or 1.0)
                    delay_ms = int(round(start_s * 1000))
                    lbl = f"[a1_{idx}]"
                    filter_lines.append(
                        f"[{a1_idx}:a]atrim=start={trim_s:.3f}:end={trim_e:.3f},asetpts=PTS-STARTPTS,"
                        f"aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,"
                        f"volume={vol:.2f},adelay={delay_ms}:all=1{lbl}"
                    )
                    audio_labels.append(lbl)
                    a1_intervals.append((start_s, start_s + (trim_e - trim_s)))

        # 6. Track A2 BGM with Fade + Auto-Ducking under A1
        if not track_muted.get("a2"):
            merged_duck = _merge_intervals(a1_intervals, max_count=36)
            for idx, bgm in enumerate(tl.get("a2_clips") or []):
                if not str(bgm.get("filename") or "").strip():
                    continue
                try:
                    src_path, _ = continuity.resolve_clip_source_path(bgm, timeline_id=timeline_id)
                except StudioHttpError:
                    continue
                a2_idx = input_idx
                input_idx += 1
                start_s = float(bgm["start_sec"])
                play_dur = max(0.5, total_dur - start_s) if bgm.get("loop", True) else float(bgm["duration"])
                if bgm.get("loop", True):
                    inputs.extend(["-stream_loop", "-1", "-i", str(src_path)])
                else:
                    inputs.extend(["-i", str(src_path)])
                trim_s = float(bgm.get("trim_start") or 0.0)
                vol = float(bgm.get("volume") or 0.18)
                delay_ms = int(round(start_s * 1000))
                fade_in = min(float(bgm.get("fade_in") or 0.0), play_dur * 0.4)
                fade_out = min(float(bgm.get("fade_out") or 0.0), play_dur * 0.4)
                chain = [
                    f"[{a2_idx}:a]atrim=start={trim_s:.3f}:end={trim_s + play_dur:.3f}",
                    "asetpts=PTS-STARTPTS",
                    "aresample=44100",
                    "aformat=sample_fmts=fltp:channel_layouts=stereo",
                ]
                if fade_in > 0.05:
                    chain.append(f"afade=t=in:st=0:d={fade_in:.2f}")
                if fade_out > 0.05:
                    chain.append(f"afade=t=out:st={max(0.0, play_dur - fade_out):.2f}:d={fade_out:.2f}")
                chain.append(f"volume={vol:.3f}")
                chain.append(f"adelay={delay_ms}:all=1")
                if tl.get("auto_duck_bgm", True) and bgm.get("duck_under_voice", bool(bgm.get("loop", True))) and merged_duck:
                    between_expr = "+".join(f"between(t,{s:.2f},{e:.2f})" for s, e in merged_duck)
                    chain.append(f"volume=volume=0.35:enable='{between_expr}'")
                lbl = f"[a2_{idx}]"
                filter_lines.append(",".join(chain) + lbl)
                audio_labels.append(lbl)

        if audio_labels:
            joined = "".join(audio_labels)
            filter_lines.append(
                f"{joined}amix=inputs={len(audio_labels)}:duration=longest:dropout_transition=0:normalize=0,"
                f"atrim=0:{total_dur:.3f},asetpts=PTS-STARTPTS[a_out]"
            )
        else:
            filter_lines.append(f"anullsrc=r=44100:cl=stereo,atrim=0:{total_dur:.3f}[a_out]")

        compact_fg = ";".join(filter_lines)
        script_path = task_dir / "filtergraph.txt"
        script_path.write_text(";\n".join(filter_lines), encoding="utf-8")

        # Inline -filter_complex works uniformly across FFmpeg 4..8/nightly; use file arg only for huge graphs.
        if len(compact_fg) <= 18000:
            fg_args = ["-filter_complex", compact_fg]
        else:
            fg_args = [_resolve_filter_script_flag(ffmpeg_bin), "filtergraph.txt"]

        sm.state.update_task(task_id, state=4, progress=35)
        log_buffer.append(task_id, "INFO", f"Bắt đầu biên dịch Timeline ({width}x{height}, {len(tl['v1_clips'])} clip)")

        render_timeout = max(900, int(total_dur * 2.5))
        for attempt_codec, enc_args in candidates:
            cmd = [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                *inputs,
                *fg_args,
                "-map",
                "[v_out]",
                "-map",
                "[a_out]",
                *enc_args,
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-movflags",
                "+faststart",
                "-t",
                f"{total_dur:.3f}",
                out_filename,
            ]
            log_buffer.append(task_id, "INFO", f"Đang xuất bằng codec {attempt_codec}...")
            proc = subprocess.run(
                cmd,
                cwd=str(task_dir),
                timeout=render_timeout,
                **continuity.subprocess_hidden_kwargs(),
            )
            if proc.returncode == 0 and out_path.is_file() and out_path.stat().st_size > 0:
                rendered_ok = True
                break
            last_err = (proc.stderr or proc.stdout or "").strip()[:500]
            log_buffer.append(task_id, "WARNING", f"Codec {attempt_codec} thất bại: {last_err}")
    finally:
        _cleanup_paths(temp_cleanup)

    if not rendered_ok:
        sm.state.update_task(
            task_id,
            state=-1,
            progress=0,
            error=last_err or "FFmpeg timeline render failed",
            failed_stage="timeline_render",
        )
        raise StudioHttpError(500, f"Xuất Timeline thất bại: {last_err}", "TIMELINE_RENDER_FAILED")

    preview_name = ""
    if quality == "preview":
        media_dir = tl_dir / "media"
        media_dir.mkdir(parents=True, exist_ok=True)
        preview_name = f"preview_{uuid.uuid4().hex[:8]}.mp4"
        shutil.copy2(out_path, media_dir / preview_name)
        timeline_store.cleanup_old_timeline_previews(timeline_id, keep_filename=preview_name)

    if r2_storage.is_r2_enabled():
        r2_storage.upload_file(
            out_path,
            r2_storage.build_r2_key("task", task_id, out_filename),
            category="task",
            entity_id=task_id,
        )
        if preview_name and (tl_dir / "media" / preview_name).is_file():
            r2_storage.upload_file(
                tl_dir / "media" / preview_name,
                r2_storage.build_r2_key("timeline", timeline_id, preview_name, bucket="media"),
                category="timeline",
                entity_id=timeline_id,
            )

    thumb_path: Path | None = None
    size_bytes = 0
    duration_sec = 0.0
    if quality == "final":
        thumb_path = export_bundle.ensure_task_thumbnail(task_id, out_path, timeline_id=timeline_id)
        size_bytes = out_path.stat().st_size if out_path.is_file() else 0
        duration_sec = social_publishers.probe_video_stream(out_path)[2]

    timeline_store.record_timeline_render_result(
        timeline_id,
        task_id=task_id,
        quality=quality,
        preview_filename=preview_name,
        video_filename=out_filename,
        thumbnail_filename=thumb_path.name if thumb_path else "",
        size_bytes=size_bytes,
        duration_sec=duration_sec,
    )
    sm.state.update_task(
        task_id,
        state=1,
        progress=100,
        videos=[str(out_path)],
        combined_videos=[str(out_path)],
        thumbnail=str(thumb_path) if thumb_path else "",
        timeline_id=timeline_id,
    )
    log_buffer.append(task_id, "INFO", f"Hoàn tất xuất Timeline: {out_path}")
    return {
        "task_id": task_id,
        "timeline_id": timeline_id,
        "quality": quality,
        "overall_continuity_score": audit_snapshot["overall_score"],
        "video_path": str(out_path),
        "video_url": f"/tasks/{task_id}/{out_filename}",
        "thumbnail_url": f"/tasks/{task_id}/{thumb_path.name}" if thumb_path else "",
        "preview_url": (
            f"/api/studio/timelines/media/{timeline_id}/media/{preview_name}"
            if preview_name
            else f"/tasks/{task_id}/{out_filename}"
        ),
    }


def start_timeline_render(
    timeline_id: str,
    *,
    quality: str = "final",
    force_bypass_continuity: bool = False,
    wait: bool = False,
    task_id: str = "",
) -> dict[str, Any]:
    """Enforce Continuity Gate and queue/run FFmpeg multi-track Timeline render."""
    norm_quality = "preview" if str(quality).strip().lower() == "preview" else "final"
    tl = timeline_store.get_timeline(timeline_id, run_audit=True)
    if not tl.get("v1_clips"):
        raise StudioHttpError(400, "Timeline chưa có clip nào ở Track V1", "EMPTY_TIMELINE")

    audit = tl.get("continuity") or continuity.audit_timeline_continuity(tl)
    if tl.get("strict_continuity", True) and not audit.get("strict_gate_passed", True) and not force_bypass_continuity:
        bad = [
            f"{s['from_label']}->{s['to_label']} ({s['score']}/100)"
            for s in audit.get("seams") or []
            if s.get("status") == "broken"
        ]
        raise StudioHttpError(
            409,
            f"Chặn xuất video: Còn điểm nối bị đứt mạch ({', '.join(bad)}). Hãy tự cân màu, thêm xfade hoặc sửa clip bị lệch.",
            "CONTINUITY_GATE_BLOCKED",
        )

    task_id = (
        task_id.strip()
        if task_id.strip()
        else (
            f"tlprev-{timeline_id}-{uuid.uuid4().hex[:6]}"
            if norm_quality == "preview"
            else str(uuid.uuid4())
        )
    )
    sm.state.update_task(
        task_id,
        state=4,
        progress=10,
        params={
            "video_subject": f"{tl['name']}" + (" (Xem thử)" if norm_quality == "preview" else ""),
            "video_aspect": tl["aspect"],
        },
        generation_activity={"timeline_id": timeline_id, "quality": norm_quality},
    )
    project_store.link_task_to_project(
        task_id=task_id,
        project_id=tl["project_id"],
        params_snapshot={
            "video_subject": tl["name"],
            "video_aspect": tl["aspect"],
            "timeline_id": timeline_id,
        },
    )
    if norm_quality == "final":
        timeline_store.set_timeline_last_task(timeline_id, task_id)

    if wait:
        try:
            res = _execute_timeline_render(
                timeline_id=timeline_id,
                task_id=task_id,
                quality=norm_quality,
                audit_snapshot=audit,
            )
        except Exception as exc:
            msg = getattr(exc, "message", str(exc))
            sm.state.update_task(task_id, state=-1, progress=0, error=msg, failed_stage="timeline_render")
            log_buffer.append(task_id, "ERROR", f"Lỗi xuất Timeline: {msg}")
            raise
        return {"state": 1, "progress": 100, **res}

    def _worker() -> None:
        try:
            _execute_timeline_render(
                timeline_id=timeline_id,
                task_id=task_id,
                quality=norm_quality,
                audit_snapshot=audit,
            )
        except Exception as exc:
            msg = getattr(exc, "message", str(exc))
            sm.state.update_task(task_id, state=-1, progress=0, error=msg, failed_stage="timeline_render")
            log_buffer.append(task_id, "ERROR", f"Lỗi xuất Timeline: {msg}")

    thread = threading.Thread(target=_worker, name=f"tl-render-{task_id[:8]}", daemon=True)
    thread.start()
    return {
        "task_id": task_id,
        "timeline_id": timeline_id,
        "quality": norm_quality,
        "state": 4,
        "progress": 10,
        "overall_continuity_score": audit["overall_score"],
    }
