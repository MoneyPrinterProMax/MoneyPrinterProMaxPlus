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
import { MASKED_PLACEHOLDER, VI } from "../../shared/i18n";
import { toast } from "../../shared/toastStore";
import { buildDirtySectionPatch, MASK_SENTINEL } from "./utils/settingsMask";

interface LlmProviderFormProps {
  providers: LlmProviderSpec[];
  settings?: SettingsResponse;
  chatGptOAuthSupported?: boolean;
  onSaved: () => void;
}

export function LlmProviderForm({
  providers,
  settings,
  chatGptOAuthSupported = true,
  onSaved,
}: LlmProviderFormProps) {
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
  const oauthBlockedRemote = selectedId === "openai_chatgpt" && !chatGptOAuthSupported;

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
      toast.success("Đã lưu cấu hình mô hình AI");
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình thất bại");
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
        toast.success(`${res.provider} (${res.model}) kết nối tốt - ${res.latency_ms} ms`);
      } else {
        toast.error(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kiểm tra kết nối thất bại");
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
      toast.error(err instanceof Error ? err.message : "Không thể khởi tạo OAuth");
    }
  }

  async function handleOAuthPoll() {
    if (!oauthFlow) return;
    try {
      const res = await pollOAuthFlow(oauthFlow.provider, oauthFlow.flowId);
      if (res.authorized) {
        toast.success("Đăng nhập OAuth thành công");
        setOauthFlow(null);
        setOauth(await fetchOAuthStatus());
      } else {
        toast.info("Đang chờ xác nhận từ trình duyệt");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Đăng nhập OAuth thất bại");
    }
  }

  return (
    <AppCard
      title={VI.llmTab}
      actions={
        selectedSpec?.api_key_url ? (
          <AppButton
            size="sm"
            variant="ghost"
            href={selectedSpec.api_key_url}
            target="_blank"
            iconRight={<ExternalLink className="size-3.5" />}
          >
            Lấy khóa API
          </AppButton>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        <AppDropdown
          label="Nhà cung cấp AI"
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
            label="Máy chủ kết nối"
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
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-medium text-foreground">Khóa API</span>
              {keyMeta?.configured && (
                <AppBadge size="sm" variant="success" label={keyMeta.masked} />
              )}
            </div>
            <AppInput
              type="password"
              revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
              placeholder={keyMeta?.configured ? MASKED_PLACEHOLDER : "sk-..."}
              value={
                String(draft[apiKeyKey] ?? "") === MASK_SENTINEL
                  ? ""
                  : String(draft[apiKeyKey] ?? "")
              }
              onChange={(next) => setDraft((prev) => ({ ...prev, [apiKeyKey]: next }))}
            />
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {selectedSpec?.requires_model_name && (
            <AppInput
              label="Tên mô hình"
              placeholder={selectedSpec.default_model}
              value={String(draft[modelKey] ?? "")}
              onChange={(next) => setDraft((prev) => ({ ...prev, [modelKey]: next }))}
            />
          )}
          {selectedSpec?.show_base_url && (
            <AppInput
              label="Đường dẫn API"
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
            <div key={fullKey} className="flex flex-col gap-1.5">
              {field.secret && secretMeta?.configured && (
                <div className="flex justify-end">
                  <AppBadge size="sm" variant="success" label={secretMeta.masked} />
                </div>
              )}
              <AppInput
                type={field.secret ? "password" : "text"}
                revealToggleLabel={
                  field.secret ? { show: VI.showSecret, hide: VI.hideSecret } : undefined
                }
                label={field.label_key}
                placeholder={
                  field.secret && secretMeta?.configured ? MASKED_PLACEHOLDER : field.default_value
                }
                value={rawVal === MASK_SENTINEL ? "" : rawVal}
                onChange={(next) => setDraft((prev) => ({ ...prev, [fullKey]: next }))}
              />
            </div>
          );
        })}

        {isOAuthProvider && (
          <div className="flex flex-col gap-2.5 rounded-[10px] border border-border bg-muted p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-[13px] font-medium text-foreground">
                <KeyRound className="size-4 text-muted-foreground" />
                <span>Xác thực OAuth</span>
              </span>
              <AppBadge
                size="sm"
                variant={oauthAuthorized ? "success" : "neutral"}
                label={oauthAuthorized ? "Đã kết nối" : "Chưa kết nối"}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <AppButton
                size="sm"
                variant="outline"
                disabled={oauthBlockedRemote}
                onClick={() => handleOAuthStart(selectedId)}
              >
                Đăng nhập OAuth
              </AppButton>
              {oauthFlow?.provider === selectedId && (
                <AppButton size="sm" variant="primary" onClick={handleOAuthPoll}>
                  Kiểm tra trạng thái
                </AppButton>
              )}
              {oauthAuthorized && (
                <AppButton
                  size="sm"
                  variant="danger"
                  onClick={async () => {
                    try {
                      await disconnectOAuth(selectedId);
                      setOauth(await fetchOAuthStatus());
                    } catch (err) {
                      toast.error(
                        err instanceof Error ? err.message : "Không thể ngắt kết nối OAuth",
                      );
                    }
                  }}
                >
                  Ngắt kết nối
                </AppButton>
              )}
            </div>
            {oauthBlockedRemote && (
              <p className="m-0 text-xs text-muted-foreground">
                Cần đăng nhập trực tiếp trên máy chủ; hãy dùng Codex hoặc Kimi Code.
              </p>
            )}
            {oauthFlow?.provider === selectedId && oauthFlow.code && (
              <p className="m-0 font-mono text-xs font-semibold text-accent-fg">
                Mã xác nhận: {oauthFlow.code}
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
            {VI.saveSettingsBtn}
          </AppButton>
          <AppButton
            variant="outline"
            iconLeft={<Activity className="size-3.5" />}
            loading={testBusy}
            onClick={handleTest}
          >
            {VI.testLlmBtn}
          </AppButton>
        </div>
      </div>
    </AppCard>
  );
}
