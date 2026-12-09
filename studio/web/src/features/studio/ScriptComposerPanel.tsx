import { ChevronDown, Sparkles, Tags, Wand2, X } from "lucide-react";
import { useState } from "react";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import {
  compileProjectPlan,
  generateSocialMetadata,
  generateVideoScript,
  generateVideoTerms,
  type StudioIngredient,
  type StudioProject,
  type TaskVideoPayload,
} from "../../shared/api";
import { INGREDIENT_KIND_VI, VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { replaceTagMentions } from "../projects/utils/ingredientMentions";
import { normalizeTermsList } from "./utils/videoParamsDraft";

interface ScriptComposerPanelProps {
  params: TaskVideoPayload;
  activeProject?: StudioProject | null;
  ingredients?: StudioIngredient[];
  selectedIngredientIds?: string[];
  onSelectIngredients?: (ids: string[]) => void;
  onChange: (patch: Partial<TaskVideoPayload>) => void;
}

export function ScriptComposerPanel({
  params,
  activeProject = null,
  ingredients = [],
  selectedIngredientIds = [],
  onSelectIngredients,
  onChange,
}: ScriptComposerPanelProps) {
  const [termInput, setTermInput] = useState("");
  const [scriptBusy, setScriptBusy] = useState(false);
  const [termsBusy, setTermsBusy] = useState(false);
  const [compileBusy, setCompileBusy] = useState(false);
  const [socialBusy, setSocialBusy] = useState(false);
  const [socialOpen, setSocialOpen] = useState(false);
  const [socialPlatform, setSocialPlatform] = useState("tiktok");
  const [socialResult, setSocialResult] = useState<{
    title: string;
    caption: string;
    hashtags: string[];
  } | null>(null);

  const terms = normalizeTermsList(params.video_terms);
  const visibleIngredients = ingredients.filter(
    (ing) => ing.scope === "global" || !activeProject || ing.project_id === activeProject.id,
  );
  const selectedIngredients = selectedIngredientIds
    .map((id) => visibleIngredients.find((ing) => ing.id === id))
    .filter((ing): ing is StudioIngredient => Boolean(ing));
  const attachOptions = visibleIngredients
    .filter((ing) => !selectedIngredientIds.includes(ing.id))
    .map((ing) => ({
      value: ing.id,
      label: `@${ing.tag} · ${ing.name}`,
      description: INGREDIENT_KIND_VI[ing.kind] ?? ing.kind,
    }));

  const atMentionMatch = /(?:^|\s)@([a-z0-9_]*)$/i.exec(params.video_script);
  const mentionQuery = atMentionMatch ? (atMentionMatch[1] ?? "").toLowerCase() : null;
  const mentionSuggestions =
    mentionQuery !== null
      ? visibleIngredients.filter(
          (ing) =>
            ing.tag.toLowerCase().includes(mentionQuery) ||
            ing.name.toLowerCase().includes(mentionQuery),
        )
      : [];

  function insertMentionTag(tag: string) {
    const cleanScript = params.video_script;
    if (atMentionMatch) {
      const prefix = cleanScript.slice(0, cleanScript.length - (atMentionMatch[1]?.length ?? 0));
      onChange({ video_script: `${prefix}${tag} ` });
    } else {
      const sep = cleanScript && !/\s$/.test(cleanScript) ? " " : "";
      onChange({ video_script: `${cleanScript}${sep}@${tag} ` });
    }
  }

  async function handleGenerateScript() {
    if (!params.video_subject.trim()) {
      toast.error("Vui lòng nhập chủ đề trước khi sinh kịch bản");
      return;
    }
    setScriptBusy(true);
    try {
      let subject = replaceTagMentions(params.video_subject.trim(), visibleIngredients);
      let scriptPrompt = params.video_script_prompt;
      let systemPrompt = params.custom_system_prompt;
      if (activeProject) {
        const compiled = await compileProjectPlan(activeProject.id, {
          video_subject: params.video_subject.trim(),
          ingredient_ids: selectedIngredientIds,
          amount: 5,
          video_script_prompt: params.video_script_prompt,
          custom_system_prompt: params.custom_system_prompt,
        });
        subject = compiled.clean_subject || subject;
        scriptPrompt = compiled.video_script_prompt;
        systemPrompt = compiled.custom_system_prompt;
      }

      const res = await generateVideoScript({
        video_subject: subject,
        video_language: params.video_language,
        paragraph_number: params.paragraph_number,
        video_script_prompt: scriptPrompt,
        custom_system_prompt: systemPrompt,
      });
      onChange({ video_script: res.video_script });
      if (res.video_script.trim()) {
        if (
          activeProject &&
          (selectedIngredientIds.length > 0 || activeProject.visual_style_prompt)
        ) {
          const compiledAfter = await compileProjectPlan(activeProject.id, {
            video_subject: subject,
            video_script: res.video_script,
            ingredient_ids: selectedIngredientIds,
            amount: 5,
          });
          onChange({
            video_script: res.video_script,
            video_terms: compiledAfter.video_terms,
            match_materials_to_script: true,
            video_concat_mode: "sequential",
          });
        } else {
          const kw = await generateVideoTerms({
            video_subject: subject,
            video_script: res.video_script,
            amount: 5,
            match_materials_to_script: params.match_materials_to_script,
          });
          onChange({ video_script: res.video_script, video_terms: kw.video_terms });
        }
      }
      toast.success("Đã sinh kịch bản và từ khóa");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể sinh kịch bản");
    } finally {
      setScriptBusy(false);
    }
  }

  async function handleCompileScenes() {
    if (!activeProject) return;
    if (!params.video_subject.trim() && !params.video_script.trim()) {
      toast.error("Cần nhập chủ đề hoặc kịch bản");
      return;
    }
    setCompileBusy(true);
    try {
      const res = await compileProjectPlan(activeProject.id, {
        video_subject: params.video_subject.trim(),
        video_script: params.video_script.trim(),
        ingredient_ids: selectedIngredientIds,
        amount: 6,
      });
      const patch: Partial<TaskVideoPayload> = {
        video_terms: res.video_terms,
        match_materials_to_script: true,
        video_concat_mode: "sequential",
      };
      if (res.suggested_voice_name) {
        patch.voice_name = res.suggested_voice_name;
      }
      if (res.suggested_bgm_file) {
        patch.bgm_type = "custom";
        patch.bgm_file = res.suggested_bgm_file;
      }
      if (res.suggested_local_materials.length > 0 && params.video_source === "local") {
        patch.video_materials = res.suggested_local_materials.map((file) => ({
          provider: "local",
          url: file,
          duration: 0,
        }));
      }
      onChange(patch);
      toast.success(`Đã biên dịch ${res.scenes.length} cảnh`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể biên dịch cảnh");
    } finally {
      setCompileBusy(false);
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
        {onSelectIngredients && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-foreground">Nguyên liệu gắn kèm</span>
              {attachOptions.length > 0 && (
                <div className="w-56">
                  <AppDropdown
                    size="sm"
                    placeholder="+ Gắn nguyên liệu"
                    options={attachOptions}
                    value={null}
                    onChange={(nextId) => {
                      if (nextId && !selectedIngredientIds.includes(nextId)) {
                        onSelectIngredients([...selectedIngredientIds, nextId]);
                      }
                    }}
                  />
                </div>
              )}
            </div>
            {selectedIngredients.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {selectedIngredients.map((ing) => (
                  <span
                    key={ing.id}
                    className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent-fg"
                  >
                    <button
                      type="button"
                      title="Chèn @tag vào lời đọc"
                      onClick={() => insertMentionTag(ing.tag)}
                      className="font-mono hover:underline"
                    >
                      @{ing.tag}
                    </button>
                    <span className="text-[11px] opacity-80">{ing.name}</span>
                    <button
                      type="button"
                      aria-label={`Bỏ gắn ${ing.name}`}
                      onClick={() =>
                        onSelectIngredients(selectedIngredientIds.filter((id) => id !== ing.id))
                      }
                      className="rounded-full p-0.5 hover:text-destructive"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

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
          {activeProject && (
            <AppButton
              variant="outline"
              iconLeft={<Wand2 className="size-3.5" />}
              loading={compileBusy}
              onClick={handleCompileScenes}
            >
              {VI.compileScenesBtn}
            </AppButton>
          )}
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
          {mentionSuggestions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-[8px] border border-border bg-muted px-2.5 py-1.5 text-xs">
              <span className="text-muted-foreground">Chèn nhanh:</span>
              {mentionSuggestions.slice(0, 6).map((ing) => (
                <button
                  key={ing.id}
                  type="button"
                  onClick={() => insertMentionTag(ing.tag)}
                  className="ui-transition rounded-full bg-accent-soft px-2 py-0.5 font-mono text-accent-fg hover:opacity-85"
                >
                  @{ing.tag}
                </button>
              ))}
            </div>
          )}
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
                  className="inline-flex max-w-full items-center gap-1.5 rounded-[10px] bg-secondary px-2.5 py-1 text-xs font-medium text-secondary-foreground"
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
