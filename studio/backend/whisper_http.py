"""HTTP Whisper subtitle adapter for whisper.cpp Vulkan server and OpenAI-compatible APIs."""

from __future__ import annotations

import mimetypes
import os
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import requests
from loguru import logger

from app.config import config
from app.utils import utils

_FALSY = frozenset({"0", "false", "no", "off"})
_TRUTHY = frozenset({"1", "true", "yes", "on"})

_cpu_model_lock = threading.Lock()
_cpu_model_cache: dict[tuple[str, str, str], Any] = {}


@dataclass
class WordSpan:
    """Word timestamp record matching faster-whisper's Word attribute contract."""

    word: str
    start: float
    end: float


@dataclass
class SegmentSpan:
    """Segment timestamp record matching faster-whisper's Segment attribute contract."""

    text: str
    start: float
    end: float
    words: list[WordSpan] | None = None


@dataclass
class TranscriptInfo:
    """Transcription language metadata matching faster-whisper's TranscriptionInfo."""

    language: str
    language_probability: float


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if not raw:
        return default
    if raw in _FALSY:
        return False
    if raw in _TRUTHY:
        return True
    return default


def _validate_whisper_url(raw_url: str) -> str | None:
    candidate = raw_url.strip()
    if not candidate:
        return None
    try:
        parsed = urlsplit(candidate)
        scheme = parsed.scheme.lower()
        host = parsed.hostname
        port = parsed.port
    except ValueError:
        return None
    if scheme not in {"http", "https"} or not host:
        return None
    _ = port
    return candidate


def _sanitize_endpoint(url: str) -> str:
    try:
        parsed = urlsplit(url)
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        return ""
    if not scheme or not host:
        return ""
    if ":" in host:
        host = f"[{host}]"
    if port is not None:
        return f"{scheme}://{host}:{port}"
    return f"{scheme}://{host}"


def _read_timeout_seconds() -> float:
    raw = os.environ.get("STUDIO_WHISPER_TIMEOUT", "").strip()
    if not raw:
        return 600.0
    try:
        value = float(raw)
    except ValueError:
        return 600.0
    return max(5.0, value)


def _should_convert_wav(url: str) -> bool:
    raw = os.environ.get("STUDIO_WHISPER_CONVERT_WAV", "").strip().lower()
    if raw in _TRUTHY:
        return True
    if raw in _FALSY:
        return False
    try:
        path = urlsplit(url).path.rstrip("/").lower()
    except ValueError:
        return False
    return path.endswith("/inference")


def _safe_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _parse_segment_words(raw_words: Any) -> list[WordSpan] | None:
    if not isinstance(raw_words, list) or not raw_words:
        return None
    words: list[WordSpan] = []
    for item in raw_words:
        if not isinstance(item, dict):
            continue
        text = item.get("word")
        if text is None:
            text = item.get("text")
        if not isinstance(text, str) or not text:
            continue
        words.append(
            WordSpan(
                word=text,
                start=_safe_float(item.get("start"), 0.0),
                end=_safe_float(item.get("end"), 0.0),
            )
        )
    return words or None


def _bucket_top_level_words(
    segments: list[SegmentSpan], raw_words: list[Any], full_text: str
) -> list[SegmentSpan]:
    parsed_words: list[WordSpan] = []
    for item in raw_words:
        if not isinstance(item, dict):
            continue
        text = item.get("word")
        if text is None:
            text = item.get("text")
        if not isinstance(text, str) or not text:
            continue
        parsed_words.append(
            WordSpan(
                word=text,
                start=_safe_float(item.get("start"), 0.0),
                end=_safe_float(item.get("end"), 0.0),
            )
        )
    if not parsed_words:
        return segments

    if not segments:
        start = parsed_words[0].start
        end = parsed_words[-1].end
        synthetic_words: list[WordSpan] = []
        for idx, word in enumerate(parsed_words):
            token = (
                word.word
                if idx == 0 or word.word[0].isspace()
                else f" {word.word}"
            )
            synthetic_words.append(
                WordSpan(word=token, start=word.start, end=word.end)
            )
        text = full_text or "".join(w.word for w in synthetic_words).strip()
        return [SegmentSpan(text=text, start=start, end=end, words=synthetic_words)]

    buckets: list[list[WordSpan]] = [[] for _ in segments]
    for word in parsed_words:
        midpoint = (word.start + word.end) / 2.0
        target_idx = -1
        for idx, seg in enumerate(segments):
            if seg.start <= midpoint <= seg.end:
                target_idx = idx
                break
        if target_idx < 0:
            target_idx = min(
                range(len(segments)),
                key=lambda idx: min(
                    abs(midpoint - segments[idx].start),
                    abs(midpoint - segments[idx].end),
                ),
            )
        buckets[target_idx].append(word)

    for idx, seg in enumerate(segments):
        bucket = buckets[idx]
        if not bucket:
            continue
        normalized: list[WordSpan] = []
        for w_idx, word in enumerate(bucket):
            token = (
                word.word
                if w_idx == 0 or word.word[0].isspace()
                else f" {word.word}"
            )
            normalized.append(WordSpan(word=token, start=word.start, end=word.end))
        seg.words = normalized

    return segments


def parse_verbose_json(
    payload: dict[str, Any],
) -> tuple[list[SegmentSpan], TranscriptInfo]:
    """Parse whisper.cpp /inference or OpenAI /v1/audio/transcriptions verbose JSON."""
    if not isinstance(payload, dict):
        raise ValueError("Whisper response JSON must be an object")

    language = str(payload.get("language") or "unknown").strip() or "unknown"
    language_probability = _safe_float(payload.get("language_probability"), 1.0)
    info = TranscriptInfo(
        language=language, language_probability=language_probability
    )

    segments: list[SegmentSpan] = []
    raw_segments = payload.get("segments")
    if isinstance(raw_segments, list):
        for seg in raw_segments:
            if not isinstance(seg, dict):
                continue
            text = str(seg.get("text") or "")
            start = _safe_float(seg.get("start"), 0.0)
            end = _safe_float(seg.get("end"), start)
            words = _parse_segment_words(seg.get("words"))
            segments.append(
                SegmentSpan(text=text, start=start, end=end, words=words)
            )

    raw_top_words = payload.get("words")
    if isinstance(raw_top_words, list) and raw_top_words and not any(
        seg.words for seg in segments
    ):
        full_text = str(payload.get("text") or "").strip()
        segments = _bucket_top_level_words(segments, raw_top_words, full_text)
    elif not segments:
        full_text = str(payload.get("text") or "").strip()
        if full_text:
            duration = _safe_float(payload.get("duration"), 0.0)
            segments.append(
                SegmentSpan(text=full_text, start=0.0, end=duration, words=None)
            )

    return segments, info


def _get_cpu_fallback_model() -> Any:
    from faster_whisper import WhisperModel

    whisper_cfg = config.snapshot_config_with_pending(config.whisper)
    model_size = str(whisper_cfg.get("model_size") or "large-v3")
    device = str(whisper_cfg.get("device") or "cpu")
    compute_type = str(whisper_cfg.get("compute_type") or "int8")

    local_dir = Path(utils.root_dir()) / "models" / f"whisper-{model_size}"
    model_path = (
        str(local_dir)
        if local_dir.is_dir() and (local_dir / "model.bin").is_file()
        else model_size
    )

    cache_key = (model_path, device, compute_type)
    with _cpu_model_lock:
        cached = _cpu_model_cache.get(cache_key)
        if cached is not None:
            return cached
        instance = WhisperModel(
            model_size_or_path=model_path, device=device, compute_type=compute_type
        )
        _cpu_model_cache[cache_key] = instance
        return instance


class HttpWhisperModel:
    """Drop-in replacement for faster_whisper.WhisperModel backed by HTTP transcription."""

    def __init__(
        self,
        url: str,
        *,
        api_key: str = "",
        model_name: str = "",
        language: str = "",
        timeout: float = 600.0,
        fallback_cpu: bool = True,
        convert_wav: bool = False,
    ) -> None:
        self.url = url
        self.api_key = api_key
        self.model_name = model_name
        self.language = language
        self.timeout = max(5.0, float(timeout))
        self.fallback_cpu = fallback_cpu
        self.convert_wav = convert_wav

    def _prepare_upload_file(
        self, audio_file: str, tmp_dir: str
    ) -> tuple[str, str]:
        src = Path(audio_file)
        if not self.convert_wav or src.suffix.lower() == ".wav":
            return str(src), src.name or "audio.wav"

        ffmpeg_bin = utils.get_ffmpeg_binary()
        wav_path = str(Path(tmp_dir) / "input_16k.wav")
        result = subprocess.run(
            [
                ffmpeg_bin,
                "-y",
                "-i",
                str(src),
                "-ar",
                "16000",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                wav_path,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=120,
        )
        if result.returncode != 0 or not Path(wav_path).is_file():
            detail = (result.stderr or result.stdout or "").strip()
            raise RuntimeError(
                f"Failed to convert audio to 16kHz WAV for Whisper HTTP: {detail}"
            )
        return wav_path, "audio.wav"

    def _post_transcription(
        self,
        audio_file: str,
        *,
        word_timestamps: bool,
        initial_prompt: str | None,
    ) -> dict[str, Any]:
        fields: list[tuple[str, str]] = [
            ("response_format", "verbose_json"),
            ("temperature", "0.0"),
        ]
        if self.model_name:
            fields.append(("model", self.model_name))
        if self.language and self.language.lower() != "auto":
            fields.append(("language", self.language))
        if initial_prompt:
            fields.append(("prompt", initial_prompt))

        path_lower = urlsplit(self.url).path.lower()
        if "/transcriptions" in path_lower and word_timestamps:
            fields.append(("timestamp_granularities[]", "segment"))
            fields.append(("timestamp_granularities[]", "word"))

        headers: dict[str, str] = {}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        with tempfile.TemporaryDirectory(prefix="mppm-whisper-http-") as tmp_dir:
            upload_path, upload_name = self._prepare_upload_file(audio_file, tmp_dir)
            mime_type = mimetypes.guess_type(upload_name)[0] or "application/octet-stream"
            with open(upload_path, "rb") as audio_handle:
                response = requests.post(
                    self.url,
                    files={"file": (upload_name, audio_handle, mime_type)},
                    data=fields,
                    headers=headers,
                    timeout=self.timeout,
                )

        if not (200 <= response.status_code < 300):
            raise RuntimeError(
                f"Whisper HTTP returned {response.status_code}: {response.text[:300]}"
            )
        payload = response.json()
        if not isinstance(payload, dict):
            raise ValueError("Whisper HTTP returned non-object JSON")
        return payload

    def transcribe(
        self,
        audio_file: str,
        *,
        beam_size: int = 5,
        word_timestamps: bool = True,
        vad_filter: bool = True,
        vad_parameters: dict[str, Any] | None = None,
        initial_prompt: str | None = None,
        **kwargs: Any,
    ) -> tuple[list[SegmentSpan], TranscriptInfo]:
        try:
            payload = self._post_transcription(
                audio_file,
                word_timestamps=word_timestamps,
                initial_prompt=initial_prompt,
            )
            return parse_verbose_json(payload)
        except (requests.RequestException, OSError, ValueError, RuntimeError) as exc:
            if not self.fallback_cpu:
                raise RuntimeError(
                    f"Whisper HTTP transcription failed ({_sanitize_endpoint(self.url)}): {exc}"
                ) from exc
            logger.warning(
                f"Whisper HTTP transcription failed ({_sanitize_endpoint(self.url)}), "
                f"falling back to local faster-whisper: {exc}"
            )
            cpu_model = _get_cpu_fallback_model()
            return cpu_model.transcribe(
                audio_file,
                beam_size=beam_size,
                word_timestamps=word_timestamps,
                vad_filter=vad_filter,
                vad_parameters=vad_parameters,
                **(
                    {"initial_prompt": initial_prompt}
                    if initial_prompt is not None
                    else {}
                ),
                **kwargs,
            )


def get_whisper_status() -> dict[str, Any]:
    """Describe active Whisper backend and sanitized HTTP endpoint for bootstrap telemetry."""
    url = _validate_whisper_url(os.environ.get("STUDIO_WHISPER_URL", ""))
    fallback_cpu = _parse_bool_env("STUDIO_WHISPER_FALLBACK_CPU", True)
    if not url:
        return {
            "backend": "faster-whisper",
            "endpoint": "",
            "fallback_cpu": fallback_cpu,
        }
    return {
        "backend": "http",
        "endpoint": _sanitize_endpoint(url),
        "fallback_cpu": fallback_cpu,
    }


def install() -> bool:
    """Attach HttpWhisperModel to app.services.subtitle.model when STUDIO_WHISPER_URL is set."""
    url = _validate_whisper_url(os.environ.get("STUDIO_WHISPER_URL", ""))
    if not url:
        return False

    from app.services import subtitle

    subtitle.model = HttpWhisperModel(
        url=url,
        api_key=os.environ.get("STUDIO_WHISPER_API_KEY", "").strip(),
        model_name=os.environ.get("STUDIO_WHISPER_MODEL", "").strip(),
        language=os.environ.get("STUDIO_WHISPER_LANGUAGE", "").strip(),
        timeout=_read_timeout_seconds(),
        fallback_cpu=_parse_bool_env("STUDIO_WHISPER_FALLBACK_CPU", True),
        convert_wav=_should_convert_wav(url),
    )
    return True
