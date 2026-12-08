import { Activity, ExternalLink, KeyRound, Save } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppCard } from "../../components/ui/AppCard";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import {
  disconnectOAuth,
  fetchOAuthStatus,
  type LlmProviderSpec,
  type OAuthStatusResponse,
  patchSettings,
  pollOAuthFlow,
  type SettingsResponse,
  startOAuthFlow,
  testLlmConnection,
} from "../../shared/api";
import { type Locale, MESSAGES } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { buildDirtySectionPatch, MASK_SENTINEL } from "./utils/settingsMask";

interface LlmProviderFormProps {
  locale: Locale;
  providers: LlmProviderSpec[];
  settings?: SettingsResponse;
  onSaved: () => void;
}

export function LlmProviderForm({ locale, providers, settings, onSaved }: LlmProviderFormProps) {
  const t = MESSAGES[locale];
  const appSection = settings?.sections.app ?? {};
  const appSecrets = settings?.secrets.app ?? {};

  const [draft, setDraft] = useState<Record<string, unknown>>(appSection);
  const [saveBusy, setSaveBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [oauth, setOauth] = useState<OAuthStatusResponse | null>(null);
  const [oauthFlow, setOauthFlow] = useState<{
    provider: string;
    flowId: string;
    code?: string;
    url?: string;
  } | null>(null);

  useEffect(() => {
    setDraft(settings?.sections.app ?? {});
  }, [settings]);

  useEffect(() => {
    void fetchOAuthStatus()
      .then(setOauth)
      .catch(() => {});
  }, []);

  const selectedId = String(draft.llm_provider ?? "moonshot").toLowerCase();
  const selectedSpec = useMemo(
    () => providers.find((item) => item.provider_id === selectedId) ?? providers[0],
    [providers, selectedId],
  );

  const apiKeyKey = `${selectedId}_api_key`;
  const modelKey = `${selectedId}_model_name`;
  const baseUrlKey = `${selectedId}_base_url`;
  const keyMeta = appSecrets[apiKeyKey];

  const isOAuthProvider =
    selectedId === "openai_chatgpt" || selectedId === "openai_codex" || selectedId === "kimi_code";

  const oauthAuthorized =
    selectedId === "openai_chatgpt"
      ? oauth?.openai_chatgpt.authorized
      : selectedId === "openai_codex"
        ? oauth?.openai_codex.authorized
        : selectedId === "kimi_code"
          ? oauth?.kimi_code.authorized
          : false;

  async function handleSave(): Promise<boolean> {
    const dirty = buildDirtySectionPatch(draft, appSection);
    if (Object.keys(dirty).length === 0) return true;
    setSaveBusy(true);
    try {
      await patchSettings({ app: dirty });
      onSaved();
      toast.success(locale === "vi" ? "Đã lưu cấu hình LLM" : "LLM settings saved");
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed");
      return false;
    } finally {
      setSaveBusy(false);
    }
  }

  async function handleTest() {
    const saved = await handleSave();
    if (!saved) return;
    setTestBusy(true);
    try {
      const res = await testLlmConnection();
      if (res.ok) {
        toast.success(`${res.provider} (${res.model}) OK - ${res.latency_ms} ms`);
      } else {
        toast.error(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Test failed");
    } finally {
      setTestBusy(false);
    }
  }

  async function handleOAuthStart(provider: string) {
    try {
      const started = await startOAuthFlow(provider);
      setOauthFlow({
        provider,
        flowId: started.flow_id,
        code: started.user_code,
        url: started.authorize_url ?? started.verification_uri,
      });
      if (started.authorize_url || started.verification_uri) {
        window.open(started.authorize_url ?? started.verification_uri, "_blank", "noopener");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "OAuth error");
    }
  }

  async function handleOAuthPoll() {
    if (!oauthFlow) return;
    try {
      const res = await pollOAuthFlow(oauthFlow.provider, oauthFlow.flowId);
      if (res.authorized) {
        toast.success(locale === "vi" ? "Đăng nhập OAuth thành công" : "OAuth connected");
        setOauthFlow(null);
        setOauth(await fetchOAuthStatus());
      } else {
        toast.info(
          locale === "vi" ? "Đang chờ xác nhận từ trình duyệt" : "Waiting for authorization",
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "OAuth failed");
    }
  }

  return (
    <AppCard
      title={t.llmTab}
      actions={
        selectedSpec?.api_key_url ? (
          <AppButton
            size="sm"
            variant="ghost"
            href={selectedSpec.api_key_url}
            target="_blank"
            iconRight={<ExternalLink className="size-3.5" />}
          >
            API Portal
          </AppButton>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3">
        <AppDropdown
          label="LLM Provider"
          options={providers.map((item) => ({
            value: item.provider_id,
            label: item.default_label,
            description: `${item.adapter}${item.default_model ? ` · ${item.default_model}` : ""}`,
          }))}
          value={selectedId}
          onChange={(next) => setDraft((prev) => ({ ...prev, llm_provider: next ?? "moonshot" }))}
        />

        {selectedSpec && selectedSpec.endpoints.length > 0 && (
          <AppDropdown
            label="Endpoint"
            searchable={false}
            options={selectedSpec.endpoints.map((ep) => ({
              value: ep.base_url,
              label: ep.default_label,
              description: ep.base_url,
            }))}
            value={String(draft[baseUrlKey] || selectedSpec.default_base_url)}
            onChange={(next) => {
              if (next) setDraft((prev) => ({ ...prev, [baseUrlKey]: next }));
            }}
          />
        )}

        {selectedSpec?.show_api_key && (
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-foreground">API Key</span>
              {keyMeta?.configured && (
                <AppBadge size="sm" variant="success" label={keyMeta.masked} />
              )}
            </div>
            <AppInput
              type="password"
              revealToggleLabel={{ show: t.showSecret, hide: t.hideSecret }}
              placeholder={keyMeta?.configured ? MASK_SENTINEL : "sk-..."}
              value={
                String(draft[apiKeyKey] ?? "") === MASK_SENTINEL
                  ? ""
                  : String(draft[apiKeyKey] ?? "")
              }
              onChange={(next) => setDraft((prev) => ({ ...prev, [apiKeyKey]: next }))}
            />
          </div>
        )}

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {selectedSpec?.requires_model_name && (
            <AppInput
              label="Model"
              placeholder={selectedSpec.default_model}
              value={String(draft[modelKey] ?? "")}
              onChange={(next) => setDraft((prev) => ({ ...prev, [modelKey]: next }))}
            />
          )}
          {selectedSpec?.show_base_url && (
            <AppInput
              label="Base URL"
              placeholder={selectedSpec.default_base_url}
              value={String(draft[baseUrlKey] ?? "")}
              onChange={(next) => setDraft((prev) => ({ ...prev, [baseUrlKey]: next }))}
            />
          )}
        </div>

        {(selectedSpec?.extra_fields ?? []).map((field) => {
          const fullKey = `${selectedId}_${field.config_suffix}`;
          const secretMeta = appSecrets[fullKey];
          const rawVal = String(draft[fullKey] ?? "");
          return (
            <div key={fullKey} className="flex flex-col gap-1">
              {field.secret && secretMeta?.configured && (
                <AppBadge size="sm" variant="success" label={secretMeta.masked} />
              )}
              <AppInput
                type={field.secret ? "password" : "text"}
                revealToggleLabel={
                  field.secret ? { show: t.showSecret, hide: t.hideSecret } : undefined
                }
                label={field.label_key}
                placeholder={field.default_value}
                value={rawVal === MASK_SENTINEL ? "" : rawVal}
                onChange={(next) => setDraft((prev) => ({ ...prev, [fullKey]: next }))}
              />
            </div>
          );
        })}

        {isOAuthProvider && (
          <div className="rounded-[3px] border border-border bg-muted p-2.5 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-bold">
                <KeyRound className="size-3.5" />
                <span>OAuth</span>
              </span>
              <AppBadge
                size="sm"
                variant={oauthAuthorized ? "success" : "neutral"}
                label={oauthAuthorized ? "CONNECTED" : "OFFLINE"}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <AppButton size="sm" variant="outline" onClick={() => handleOAuthStart(selectedId)}>
                {locale === "vi" ? "Đăng nhập OAuth" : "Sign in"}
              </AppButton>
              {oauthFlow?.provider === selectedId && (
                <AppButton size="sm" variant="primary" onClick={handleOAuthPoll}>
                  {locale === "vi" ? "Kiểm tra đăng nhập" : "Check status"}
                </AppButton>
              )}
              {oauthAuthorized && (
                <AppButton
                  size="sm"
                  variant="danger"
                  onClick={async () => {
                    await disconnectOAuth(selectedId);
                    setOauth(await fetchOAuthStatus());
                  }}
                >
                  {locale === "vi" ? "Ngắt kết nối" : "Disconnect"}
                </AppButton>
              )}
            </div>
            {oauthFlow?.provider === selectedId && oauthFlow.code && (
              <p className="m-0 font-mono text-xs font-bold text-sign-yellow">
                Code: {oauthFlow.code}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          <AppButton
            variant="primary"
            iconLeft={<Save className="size-3.5" />}
            loading={saveBusy}
            onClick={handleSave}
          >
            {t.saveSettingsBtn}
          </AppButton>
          <AppButton
            variant="outline"
            iconLeft={<Activity className="size-3.5" />}
            loading={testBusy}
            onClick={handleTest}
          >
            {t.testLlmBtn}
          </AppButton>
        </div>
      </div>
    </AppCard>
  );
}
