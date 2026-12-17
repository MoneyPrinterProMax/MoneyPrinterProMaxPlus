import { Activity, ExternalLink, KeyRound, RotateCcw, Save, Search } from "lucide-react";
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

const OAUTH_PROVIDER_IDS = new Set(["openai_chatgpt", "openai_codex", "kimi_code"]);

export function LlmProviderForm({
  providers,
  settings,
  chatGptOAuthSupported = true,
  onSaved,
}: LlmProviderFormProps) {
  const appSection = settings?.sections.app ?? {};
  const appSecrets = settings?.secrets.app ?? {};

  const [draft, setDraft] = useState<Record<string, unknown>>(appSection);
  const [searchQuery, setSearchQuery] = useState("");
  const [saveBusy, setSaveBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [pingStatus, setPingStatus] = useState<{ ok: boolean; text: string } | null>(null);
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

  const savedActiveId = String(appSection.llm_provider ?? "moonshot").toLowerCase();
  const savedSpec = useMemo(
    () => providers.find((item) => item.provider_id === savedActiveId) ?? providers[0],
    [providers, savedActiveId],
  );
  const savedModel = String(
    appSection[`${savedActiveId}_model_name`] ?? savedSpec?.default_model ?? "",
  ).trim();

  const selectedId = String(draft.llm_provider ?? savedActiveId).toLowerCase();
  const selectedSpec = useMemo(
    () => providers.find((item) => item.provider_id === selectedId) ?? providers[0],
    [providers, selectedId],
  );

  const dirtyPatch = useMemo(() => buildDirtySectionPatch(draft, appSection), [draft, appSection]);
  const isDirty = Object.keys(dirtyPatch).length > 0;

  const filteredProviders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return providers;
    return providers.filter(
      (item) =>
        item.default_label.toLowerCase().includes(q) ||
        item.provider_id.toLowerCase().includes(q) ||
        item.adapter.toLowerCase().includes(q) ||
        item.default_model.toLowerCase().includes(q),
    );
  }, [providers, searchQuery]);

  const apiKeyKey = `${selectedId}_api_key`;
  const modelKey = `${selectedId}_model_name`;
  const baseUrlKey = `${selectedId}_base_url`;
  const keyMeta = appSecrets[apiKeyKey];

  const isOAuthProvider = OAUTH_PROVIDER_IDS.has(selectedId);
  const oauthBlockedRemote = selectedId === "openai_chatgpt" && !chatGptOAuthSupported;

  function isProviderOAuthAuthorized(providerId: string): boolean {
    if (providerId === "openai_chatgpt") return Boolean(oauth?.openai_chatgpt.authorized);
    if (providerId === "openai_codex") return Boolean(oauth?.openai_codex.authorized);
    if (providerId === "kimi_code") return Boolean(oauth?.kimi_code.authorized);
    return false;
  }

  const oauthAuthorized = isProviderOAuthAuthorized(selectedId);

  function handleSelectProvider(providerId: string) {
    setDraft((prev) => ({ ...prev, llm_provider: providerId }));
    setPingStatus(null);
  }

  function handleReset() {
    setDraft(appSection);
    setPingStatus(null);
  }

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
    setPingStatus(null);
    try {
      const res = await testLlmConnection();
      const summary = res.ok
        ? `${res.provider} (${res.model}) kết nối tốt · ${res.latency_ms} ms`
        : res.message;
      setPingStatus({ ok: res.ok, text: summary });
      if (res.ok) {
        toast.success(summary);
      } else {
        toast.error(res.message);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Kiểm tra kết nối thất bại";
      setPingStatus({ ok: false, text: message });
      toast.error(message);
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
      const targetUrl = started.authorize_url ?? started.verification_uri;
      if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
        window.open(targetUrl, "_blank", "noopener,noreferrer");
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

  const activeBadgeText = `Đang dùng: ${savedSpec?.default_label ?? savedActiveId}${savedModel ? ` · ${savedModel}` : ""}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="m-0 text-sm font-semibold tracking-[-0.01em] text-foreground">
            {VI.llmTab}
          </h2>
          <AppBadge
            size="sm"
            variant="neutral"
            label={activeBadgeText}
            className="max-w-xs truncate"
          />
          {isDirty && <AppBadge size="sm" variant="warning" label="Chưa lưu" />}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isDirty && (
            <AppButton
              size="sm"
              variant="ghost"
              iconLeft={<RotateCcw className="size-3.5" />}
              onClick={handleReset}
            >
              Hoàn tác
            </AppButton>
          )}
          {selectedSpec?.api_key_url && /^https?:\/\//i.test(selectedSpec.api_key_url) && (
            <AppButton
              size="sm"
              variant="ghost"
              href={selectedSpec.api_key_url}
              target="_blank"
              rel="noopener noreferrer"
              iconRight={<ExternalLink className="size-3.5" />}
            >
              Lấy khóa API
            </AppButton>
          )}
          <AppButton
            size="sm"
            variant="outline"
            iconLeft={<Activity className="size-3.5" />}
            loading={testBusy}
            onClick={() => void handleTest()}
          >
            {VI.testLlmBtn}
          </AppButton>
          <AppButton
            size="sm"
            variant="primary"
            iconLeft={<Save className="size-3.5" />}
            loading={saveBusy}
            onClick={() => void handleSave()}
          >
            {VI.saveSettingsBtn}
          </AppButton>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[256px_minmax(0,1fr)] md:overflow-hidden lg:grid-cols-[310px_minmax(0,1fr)]">
        <aside className="flex flex-col gap-2.5 border-b border-border bg-card/40 p-3 md:min-h-0 md:border-r md:border-b-0">
          <div className="flex items-center justify-between gap-2 px-1">
            <h3 className="m-0 text-xs font-semibold text-foreground">Danh bạ nhà cung cấp</h3>
            <span className="tabular-nums text-[11px] text-muted-foreground">
              {providers.length}
            </span>
          </div>

          <div className="ui-transition flex h-10 items-center gap-2 rounded-[8px] border border-input bg-input-bg px-2.5 text-base focus-within:border-ring md:h-9 md:text-[13px]">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="search"
              aria-label="Tìm nhà cung cấp"
              placeholder="Tìm nhà cung cấp..."
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              className="min-w-0 flex-1 bg-transparent text-base text-foreground placeholder:text-muted-foreground focus:outline-none md:text-[13px]"
            />
          </div>

          <div className="flex flex-col gap-1 md:flex-1 md:overflow-y-auto">
            {filteredProviders.length === 0 ? (
              <p className="m-0 px-2 py-3 text-xs text-muted-foreground">
                Không tìm thấy nhà cung cấp phù hợp
              </p>
            ) : (
              filteredProviders.map((item) => {
                const selected = item.provider_id === selectedId;
                const isSavedActive = item.provider_id === savedActiveId;
                const itemOAuth = OAUTH_PROVIDER_IDS.has(item.provider_id);
                const itemAuthorized = isProviderOAuthAuthorized(item.provider_id);
                const draftKey = String(draft[`${item.provider_id}_api_key`] ?? "");
                const hasApiKey =
                  Boolean(appSecrets[`${item.provider_id}_api_key`]?.configured) ||
                  (Boolean(draftKey.trim()) && draftKey !== MASK_SENTINEL);
                const isLocal = item.provider_id === "ollama";
                const ready = itemAuthorized || hasApiKey || isLocal;

                const statusBadge = isSavedActive
                  ? { label: "Đang dùng", variant: "default" as const }
                  : itemAuthorized
                    ? { label: "Đã nối", variant: "success" as const }
                    : hasApiKey
                      ? { label: "Có khóa", variant: "success" as const }
                      : itemOAuth
                        ? { label: "OAuth", variant: "outline" as const }
                        : isLocal
                          ? { label: "Local", variant: "neutral" as const }
                          : null;

                return (
                  <button
                    key={item.provider_id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => handleSelectProvider(item.provider_id)}
                    className={[
                      "ui-transition flex min-h-9 w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px]",
                      selected
                        ? "bg-accent-soft font-semibold text-accent-fg"
                        : "font-medium text-foreground hover:bg-secondary",
                    ].join(" ")}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={[
                          "size-1.5 shrink-0 rounded-full",
                          ready ? "bg-success" : "bg-muted-foreground/40",
                        ].join(" ")}
                      />
                      <span className="truncate">{item.default_label}</span>
                    </span>
                    {statusBadge && (
                      <AppBadge
                        size="sm"
                        variant={statusBadge.variant}
                        label={statusBadge.label}
                        className="shrink-0"
                      />
                    )}
                  </button>
                );
              })
            )}
          </div>
        </aside>

        <div className="p-4 sm:p-5 md:min-h-0 md:overflow-y-auto">
          {selectedSpec ? (
            <div className="flex max-w-4xl flex-col gap-4">
              <AppCard
                title={`Cấu hình: ${selectedSpec.default_label}`}
                subtitle={`${selectedSpec.adapter}${selectedSpec.default_model ? ` · ${selectedSpec.default_model}` : ""}`}
                actions={
                  selectedId !== savedActiveId ? (
                    <AppBadge size="sm" variant="default" label="Chờ lưu làm mặc định" />
                  ) : (
                    <AppBadge size="sm" variant="success" label="Mặc định hiện tại" />
                  )
                }
              >
                <div className="flex flex-col gap-4">
                  <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                    {selectedSpec.endpoints.length > 0 && (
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

                    {selectedSpec.requires_model_name && (
                      <AppInput
                        label="Tên mô hình"
                        placeholder={selectedSpec.default_model}
                        value={String(draft[modelKey] ?? "")}
                        onChange={(next) => setDraft((prev) => ({ ...prev, [modelKey]: next }))}
                      />
                    )}

                    {selectedSpec.show_api_key && (
                      <AppInput
                        type="password"
                        label="Khóa API"
                        labelAction={
                          keyMeta?.configured ? (
                            <AppBadge size="sm" variant="success" label={keyMeta.masked} />
                          ) : undefined
                        }
                        revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
                        placeholder={keyMeta?.configured ? MASKED_PLACEHOLDER : "sk-..."}
                        value={
                          String(draft[apiKeyKey] ?? "") === MASK_SENTINEL
                            ? ""
                            : String(draft[apiKeyKey] ?? "")
                        }
                        onChange={(next) => setDraft((prev) => ({ ...prev, [apiKeyKey]: next }))}
                      />
                    )}

                    {selectedSpec.show_base_url && (
                      <AppInput
                        label="Đường dẫn API"
                        placeholder={selectedSpec.default_base_url}
                        value={String(draft[baseUrlKey] ?? "")}
                        onChange={(next) => setDraft((prev) => ({ ...prev, [baseUrlKey]: next }))}
                      />
                    )}

                    {(selectedSpec.extra_fields ?? []).map((field) => {
                      const fullKey = `${selectedId}_${field.config_suffix}`;
                      const secretMeta = appSecrets[fullKey];
                      const rawVal = String(draft[fullKey] ?? "");
                      return (
                        <AppInput
                          key={fullKey}
                          type={field.secret ? "password" : "text"}
                          label={field.label_key}
                          labelAction={
                            field.secret && secretMeta?.configured ? (
                              <AppBadge size="sm" variant="success" label={secretMeta.masked} />
                            ) : undefined
                          }
                          revealToggleLabel={
                            field.secret ? { show: VI.showSecret, hide: VI.hideSecret } : undefined
                          }
                          placeholder={
                            field.secret && secretMeta?.configured
                              ? MASKED_PLACEHOLDER
                              : field.default_value
                          }
                          value={rawVal === MASK_SENTINEL ? "" : rawVal}
                          onChange={(next) => setDraft((prev) => ({ ...prev, [fullKey]: next }))}
                        />
                      );
                    })}
                  </div>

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
                          onClick={() => void handleOAuthStart(selectedId)}
                        >
                          Đăng nhập OAuth
                        </AppButton>
                        {oauthFlow?.provider === selectedId && (
                          <AppButton
                            size="sm"
                            variant="primary"
                            onClick={() => void handleOAuthPoll()}
                          >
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
                                  err instanceof Error
                                    ? err.message
                                    : "Không thể ngắt kết nối OAuth",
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

                  {pingStatus && (
                    <div
                      role="status"
                      className={[
                        "flex items-center gap-2 rounded-[8px] border px-3 py-2 text-xs font-medium",
                        pingStatus.ok
                          ? "border-emerald-500/30 bg-success-soft text-success-fg"
                          : "border-destructive/30 bg-destructive-soft text-destructive-fg",
                      ].join(" ")}
                    >
                      <Activity className="size-3.5 shrink-0" />
                      <span>{pingStatus.text}</span>
                    </div>
                  )}
                </div>
              </AppCard>
            </div>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">Đang tải danh sách nhà cung cấp...</p>
          )}
        </div>
      </div>
    </div>
  );
}
