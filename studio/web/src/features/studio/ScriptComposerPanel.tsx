import { ChevronDown, Sparkles, Tags, X } from "lucide-react";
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
import { VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { normalizeTermsList } from "./utils/videoParamsDraft";

interface ScriptComposerPanelProps {
  params: TaskVideoPayload;
  onChange: (patch: Partial<TaskVideoPayload>) => void;
}

export function ScriptComposerPanel({ params, onChange }: ScriptComposerPanelProps) {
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
      toast.error("Vui lòng nhập chủ đề trước khi sinh kịch bản");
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
      toast.success("Đã sinh kịch bản và từ khóa");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể sinh kịch bản");
    } finally {
      setScriptBusy(false);
    }
  }

  async function handleGenerateTerms() {
    if (!params.video_script.trim() && !params.video_subject.trim()) {
      toast.error("Cần nhập chủ đề hoặc kịch bản");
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
      toast.error(err instanceof Error ? err.message : "Không thể sinh từ khóa");
    } finally {
      setTermsBusy(false);
    }
  }

  async function handleGenerateSocial() {
    setSocialBusy(true);
    try {
      const res = await generateSocialMetadata({
        video_subject: params.video_subject.trim() || "Video ngắn",
        video_script: params.video_script,
        language: params.video_language || "auto",
        platform: socialPlatform,
      });
      setSocialResult(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tạo mô tả");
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
    <AppCard title={VI.contentTitle}>
      <div className="flex flex-col gap-4">
        <AppInput
          label={VI.subjectLabel}
          placeholder={VI.subjectPlaceholder}
          value={params.video_subject}
          onChange={(next) => onChange({ video_subject: next })}
        />

        <div className="flex flex-wrap gap-2">
          <AppButton
            variant="secondary"
            iconLeft={<Sparkles className="size-3.5 text-accent-fg" />}
            loading={scriptBusy}
            onClick={handleGenerateScript}
          >
            {VI.genScriptBtn}
          </AppButton>
          <AppButton
            variant="outline"
            iconLeft={<Tags className="size-3.5" />}
            loading={termsBusy}
            onClick={handleGenerateTerms}
          >
            {VI.genTermsBtn}
          </AppButton>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="mppm-script-box" className="text-[13px] font-medium text-foreground">
            {VI.scriptLabel}
          </label>
          <textarea
            id="mppm-script-box"
            rows={6}
            placeholder={VI.scriptPlaceholder}
            value={params.video_script}
            onChange={(event) => onChange({ video_script: event.target.value })}
            className="ui-transition w-full resize-y rounded-[8px] border border-input bg-input-bg p-3 text-[13px] leading-relaxed text-foreground placeholder:text-muted-foreground hover:border-input-hover focus:border-ring focus:outline-none"
          />
        </div>

        <div className="flex flex-col gap-2">
          <AppInput
            label={VI.termsLabel}
            placeholder={VI.termsPlaceholder}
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
                  className="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-1 text-xs font-medium text-secondary-foreground"
                >
                  <span>{term}</span>
                  <button
                    type="button"
                    aria-label={`Xóa từ khóa ${term}`}
                    onClick={() => removeTerm(term)}
                    className="rounded-full p-0.5 text-muted-foreground hover:text-destructive"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={socialOpen}
            onClick={() => setSocialOpen((prev) => !prev)}
            className="flex w-full items-center justify-between text-left text-[13px] font-medium text-foreground hover:text-accent-fg"
          >
            <span>{VI.socialTitle}</span>
            <ChevronDown
              className={`size-4 text-muted-foreground transition-transform ${socialOpen ? "rotate-180" : ""}`}
            />
          </button>
          {socialOpen && (
            <div className="mt-3 flex flex-col gap-2.5">
              <div className="flex items-end gap-2">
                <div className="flex-1">
                  <AppDropdown
                    searchable={false}
                    options={[
                      { label: "TikTok", value: "tiktok" },
                      { label: "YouTube Shorts", value: "youtube_shorts" },
                      { label: "Facebook Reels", value: "facebook_reels" },
                      { label: "Instagram Reels", value: "instagram_reels" },
                    ]}
                    value={socialPlatform}
                    onChange={(next) => setSocialPlatform(next ?? "tiktok")}
                  />
                </div>
                <AppButton variant="secondary" loading={socialBusy} onClick={handleGenerateSocial}>
                  {VI.genSocialBtn}
                </AppButton>
              </div>
              {socialResult && (
                <div className="rounded-[10px] border border-border bg-muted p-3 text-xs leading-relaxed">
                  <p className="m-0 font-semibold text-foreground">{socialResult.title}</p>
                  <p className="m-0 mt-1 text-muted-foreground">{socialResult.caption}</p>
                  <p className="m-0 mt-1.5 font-medium text-accent-fg">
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
