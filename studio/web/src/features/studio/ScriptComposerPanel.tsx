import { Sparkles, Tags, X } from "lucide-react";
import { useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import {
  generateSocialMetadata,
  generateVideoScript,
  generateVideoTerms,
  type TaskVideoPayload,
} from "../../shared/api";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { normalizeTermsList } from "./utils/videoParamsDraft";

interface ScriptComposerPanelProps {
  locale: Locale;
  params: TaskVideoPayload;
  onChange: (patch: Partial<TaskVideoPayload>) => void;
}

const LANGUAGE_OPTIONS = [
  { label: "Auto", value: "" },
  { label: "Tiếng Việt (vi)", value: "vi" },
  { label: "English (en)", value: "en" },
  { label: "中文 (zh-CN)", value: "zh-CN" },
  { label: "日本語 (ja)", value: "ja" },
  { label: "한국어 (ko)", value: "ko" },
];

export function ScriptComposerPanel({ locale, params, onChange }: ScriptComposerPanelProps) {
  const t = MESSAGES[locale];
  const [termInput, setTermInput] = useState("");
  const [scriptBusy, setScriptBusy] = useState(false);
  const [termsBusy, setTermsBusy] = useState(false);
  const [socialBusy, setSocialBusy] = useState(false);
  const [socialOpen, setSocialOpen] = useState(false);
  const [socialPlatform, setSocialPlatform] = useState("tiktok");
  const [socialResult, setSocialResult] = useState<{
    title: string;
    caption: string;
    hashtags: string[];
  } | null>(null);

  const terms = normalizeTermsList(params.video_terms);

  async function handleGenerateScript() {
    if (!params.video_subject.trim()) {
      toast.error(locale === "vi" ? "Nhập chủ đề trước khi sinh" : "Enter a topic first");
      return;
    }
    setScriptBusy(true);
    try {
      const res = await generateVideoScript({
        video_subject: params.video_subject.trim(),
        video_language: params.video_language,
        paragraph_number: params.paragraph_number,
        video_script_prompt: params.video_script_prompt,
        custom_system_prompt: params.custom_system_prompt,
      });
      onChange({ video_script: res.video_script });
      if (res.video_script.trim()) {
        const kw = await generateVideoTerms({
          video_subject: params.video_subject.trim(),
          video_script: res.video_script,
          amount: 5,
          match_materials_to_script: params.match_materials_to_script,
        });
        onChange({ video_terms: kw.video_terms });
      }
      toast.success(
        locale === "vi" ? "Đã sinh kịch bản và từ khóa" : "Script and keywords generated",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed");
    } finally {
      setScriptBusy(false);
    }
  }

  async function handleGenerateTerms() {
    if (!params.video_script.trim() && !params.video_subject.trim()) {
      toast.error(locale === "vi" ? "Cần chủ đề hoặc kịch bản" : "Need topic or script");
      return;
    }
    setTermsBusy(true);
    try {
      const res = await generateVideoTerms({
        video_subject: params.video_subject.trim() || "video",
        video_script: params.video_script.trim() || params.video_subject.trim(),
        amount: 5,
        match_materials_to_script: params.match_materials_to_script,
      });
      onChange({ video_terms: res.video_terms });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed");
    } finally {
      setTermsBusy(false);
    }
  }

  async function handleGenerateSocial() {
    setSocialBusy(true);
    try {
      const res = await generateSocialMetadata({
        video_subject: params.video_subject.trim() || "Short video",
        video_script: params.video_script,
        language: params.video_language || "auto",
        platform: socialPlatform,
      });
      setSocialResult(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed");
    } finally {
      setSocialBusy(false);
    }
  }

  function addTerm() {
    const clean = termInput.trim();
    if (!clean || terms.includes(clean)) {
      setTermInput("");
      return;
    }
    onChange({ video_terms: [...terms, clean] });
    setTermInput("");
  }

  function removeTerm(target: string) {
    onChange({ video_terms: terms.filter((item) => item !== target) });
  }

  return (
    <AppCard title={`1. ${t.colScriptTitle}`}>
      <div className="flex flex-col gap-3">
        <AppInput
          label={t.subjectLabel}
          placeholder={t.subjectPlaceholder}
          value={params.video_subject}
          onChange={(next) => onChange({ video_subject: next })}
        />

        <div className="grid grid-cols-2 gap-2">
          <AppInput
            type="number"
            label={t.paragraphsLabel}
            min={1}
            max={10}
            value={String(params.paragraph_number)}
            onChange={(next) => {
              const num = Number.parseInt(next, 10);
              onChange({
                paragraph_number: Number.isFinite(num) ? Math.min(10, Math.max(1, num)) : 1,
              });
            }}
          />
          <AppDropdown
            label={t.languageLabel}
            searchable={false}
            options={LANGUAGE_OPTIONS}
            value={params.video_language}
            onChange={(next) => onChange({ video_language: next ?? "" })}
          />
        </div>

        <div className="flex flex-wrap gap-2">
          <AppButton
            variant="primary"
            iconLeft={<Sparkles className="size-3.5" />}
            loading={scriptBusy}
            onClick={handleGenerateScript}
            className="flex-1"
          >
            {t.genScriptBtn}
          </AppButton>
          <AppButton
            variant="outline"
            iconLeft={<Tags className="size-3.5" />}
            loading={termsBusy}
            onClick={handleGenerateTerms}
          >
            {t.genTermsBtn}
          </AppButton>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="mppm-script-box" className="text-xs font-bold text-foreground">
            {t.scriptLabel}
          </label>
          <textarea
            id="mppm-script-box"
            rows={7}
            value={params.video_script}
            onChange={(event) => onChange({ video_script: event.target.value })}
            className="w-full resize-y rounded-[3px] border-[1.5px] border-input bg-background p-2.5 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <AppInput
            label={t.termsLabel}
            placeholder={t.termsPlaceholder}
            value={termInput}
            onChange={setTermInput}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                addTerm();
              }
            }}
          />
          {terms.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {terms.map((term) => (
                <span
                  key={term}
                  className="inline-flex items-center gap-1 rounded-[2px] border border-border-strong bg-secondary px-2 py-0.5 text-[11px] font-semibold text-secondary-foreground"
                >
                  <span>{term}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${term}`}
                    onClick={() => removeTerm(term)}
                    className="rounded-[2px] text-muted-foreground hover:text-destructive"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="border-t border-border pt-2">
          <button
            type="button"
            aria-expanded={socialOpen}
            onClick={() => setSocialOpen((prev) => !prev)}
            className="flex w-full items-center justify-between text-left text-xs font-bold text-foreground hover:text-sign-yellow"
          >
            <span>{t.socialTitle}</span>
            <span>{socialOpen ? "-" : "+"}</span>
          </button>
          {socialOpen && (
            <div className="mt-2 flex flex-col gap-2">
              <div className="flex items-end gap-2">
                <div className="flex-1">
                  <AppDropdown
                    searchable={false}
                    options={[
                      { label: "TikTok", value: "tiktok" },
                      { label: "YouTube Shorts", value: "youtube_shorts" },
                      { label: "Instagram Reels", value: "instagram_reels" },
                    ]}
                    value={socialPlatform}
                    onChange={(next) => setSocialPlatform(next ?? "tiktok")}
                  />
                </div>
                <AppButton variant="secondary" loading={socialBusy} onClick={handleGenerateSocial}>
                  {t.genSocialBtn}
                </AppButton>
              </div>
              {socialResult && (
                <div className="rounded-[3px] border border-border bg-muted p-2 text-xs">
                  <p className="m-0 font-bold text-foreground">{socialResult.title}</p>
                  <p className="m-0 mt-1 text-muted-foreground">{socialResult.caption}</p>
                  <p className="m-0 mt-1 font-semibold text-sign-yellow">
                    {socialResult.hashtags.join(" ")}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </AppCard>
  );
}
