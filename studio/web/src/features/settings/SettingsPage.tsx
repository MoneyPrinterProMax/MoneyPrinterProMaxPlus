import { useQuery } from "@tanstack/react-query";
import {
  Bell,
  Blocks,
  Bot,
  Cpu,
  Globe,
  HardDrive,
  Mic,
  Moon,
  Share2,
  ShieldCheck,
  Sun,
} from "lucide-react";
import type { ReactNode } from "react";
import { AppBadge, type AppBadgeVariant } from "../../components/ui/AppBadge";
import { AppTabs } from "../../components/ui/AppTabs";
import {
  type BootstrapInfo,
  type CatalogsResponse,
  fetchCustomProviders,
  fetchMcpStatus,
  fetchSettings,
  fetchSocialAccounts,
  type SettingsResponse,
} from "../../shared/api";
import { VI } from "../../shared/i18n";
import { type BackendInfo, DEFAULT_LOCAL_BACKEND_URL, isTauriRuntime } from "../../shared/tauri";
import { SecurityMfaForm } from "../auth/SecurityMfaForm";
import { CustomProvidersForm } from "./CustomProvidersForm";
import { LlmProviderForm } from "./LlmProviderForm";
import { McpAgentCard } from "./McpAgentCard";
import { ModulesSettingsForm } from "./ModulesSettingsForm";
import { PushNotificationsForm } from "./PushNotificationsForm";
import { SocialAccountsForm } from "./SocialAccountsForm";
import { StorageSystemForm } from "./StorageSystemForm";
import { TtsProviderForm } from "./TtsProviderForm";

export type SettingsSection =
  | "llm"
  | "tts"
  | "providers"
  | "modules"
  | "social"
  | "notifications"
  | "mcp"
  | "security"
  | "system";

interface SettingsPageProps {
  serverId?: string;
  section?: SettingsSection;
  onSectionChange?: (next: SettingsSection) => void;
  catalogs?: CatalogsResponse;
  bootstrap?: BootstrapInfo;
  backendInfo?: BackendInfo;
  theme: "dark" | "light";
  onThemeChange: (next: "dark" | "light") => void;
  onSettingsChanged: () => void;
  onOpenConnection?: () => void;
  onDisconnectRemote?: () => void;
  securityMandatoryReason?: "CHANGE_PASSWORD_REQUIRED" | "SETUP_2FA_REQUIRED" | null;
  onSecurityUpdated?: () => void;
  onOpenAnalytics?: () => void;
}

const MATERIAL_SECRET_KEYS = ["pexels_api_keys", "pixabay_api_keys", "coverr_api_keys"] as const;

const TTS_ENGINE_SECTIONS = [
  "azure",
  "siliconflow",
  "minimax_tts",
  "elevenlabs",
  "fish_audio",
  "kokoro",
  "chatterbox",
  "voxcpm",
] as const;

function countConfiguredMediaKeys(settings?: SettingsResponse): number {
  if (!settings) return 0;
  let count = 0;
  for (const key of MATERIAL_SECRET_KEYS) {
    if (settings.secrets.app?.[key]?.configured) count += 1;
  }
  for (const sec of TTS_ENGINE_SECTIONS) {
    const secSecrets = settings.secrets[sec] ?? {};
    const hasSecret = Object.values(secSecrets).some((meta) => meta?.configured);
    const baseUrl = String(settings.sections[sec]?.base_url ?? "").trim();
    if (hasSecret || baseUrl) count += 1;
  }
  return count;
}

function shortCodecTag(rawCodec?: string): string {
  const codec = (rawCodec || "").toLowerCase();
  if (codec.includes("amf")) return "AMF";
  if (codec.includes("nvenc")) return "NVENC";
  if (codec.includes("qsv")) return "QSV";
  if (codec.includes("videotoolbox")) return "VT";
  if (codec.includes("_mf")) return "MF";
  return "CPU";
}

export function SettingsPage({
  serverId = "local",
  section = "llm",
  onSectionChange,
  catalogs,
  bootstrap,
  backendInfo,
  theme,
  onThemeChange,
  onSettingsChanged,
  onOpenConnection,
  onDisconnectRemote,
  securityMandatoryReason,
  onSecurityUpdated,
  onOpenAnalytics,
}: SettingsPageProps) {
  const isDesktop = isTauriRuntime();
  const isRemote = backendInfo?.isRemote ?? bootstrap?.remote_mode ?? false;
  const chatGptOAuthSupported =
    !isRemote && (bootstrap?.capabilities?.chatgpt_oauth_supported ?? true);
  const httpOrigin =
    (backendInfo?.baseUrl ? backendInfo.baseUrl.replace(/\/+$/, "") : "") ||
    DEFAULT_LOCAL_BACKEND_URL;

  const settingsQuery = useQuery({
    queryKey: ["studio-settings", serverId],
    queryFn: fetchSettings,
  });

  const socialQuery = useQuery({
    queryKey: ["social-accounts", serverId],
    queryFn: fetchSocialAccounts,
  });

  const mcpStatusQuery = useQuery({
    queryKey: ["studio-mcp-status", httpOrigin],
    queryFn: fetchMcpStatus,
    refetchInterval: 5_000,
    retry: 1,
  });

  const customProvidersQuery = useQuery({
    queryKey: ["studio-custom-providers", ""],
    queryFn: () => fetchCustomProviders("").catch(() => ({ providers: [] })),
    retry: false,
  });

  function handleSaved() {
    void settingsQuery.refetch();
    onSettingsChanged();
  }

  const activeProviderId = String(
    settingsQuery.data?.sections.app?.llm_provider ?? bootstrap?.active_llm_provider ?? "moonshot",
  ).toLowerCase();
  const activeProviderSpec = catalogs?.llm_providers.find(
    (item) => item.provider_id === activeProviderId,
  );
  const llmPill = activeProviderSpec?.default_label || activeProviderId || "AI";

  const mediaCount = countConfiguredMediaKeys(settingsQuery.data);
  const ttsPill = mediaCount > 0 ? `${mediaCount} khóa` : "Edge";

  const ytConnected = Boolean(socialQuery.data?.youtube.connected);
  const fbConnected = Boolean(socialQuery.data?.facebook.connected);
  const socialPill =
    ytConnected && fbConnected ? "YT · FB" : ytConnected ? "YT" : fbConnected ? "FB" : "0/2";

  const mcpConnected = mcpStatusQuery.data?.connected_count ?? 0;
  const mcpReady = mcpStatusQuery.data?.server_ready;
  const mcpPill = mcpConnected > 0 ? String(mcpConnected) : mcpReady ? "Sẵn" : "Tắt";
  const customProviderCount =
    customProvidersQuery.data?.providers?.length ?? bootstrap?.custom_provider_count ?? 0;

  const museModule = bootstrap?.modules?.muse2api;
  const wsModule = bootstrap?.modules?.wavespeed;
  const anyQuotaOrCreditExhausted = Boolean(
    museModule?.quota_exhausted || wsModule?.credit_exhausted,
  );
  const modulesReadyCount = Number(Boolean(museModule?.ready)) + Number(Boolean(wsModule?.ready));
  const modulesAllDisabled =
    Boolean(museModule || wsModule) && museModule?.enabled === false && wsModule?.enabled === false;
  const modulesAllDotReady =
    modulesReadyCount > 0 &&
    !anyQuotaOrCreditExhausted &&
    !museModule?.update_available &&
    (wsModule?.enabled === false || Boolean(wsModule?.ready)) &&
    (museModule?.enabled === false || Boolean(museModule?.ready));

  const modulesPill = anyQuotaOrCreditExhausted
    ? "Hết quota"
    : museModule?.update_available
      ? "Bản mới"
      : modulesAllDisabled
        ? "Tắt"
        : modulesReadyCount >= 2
          ? "2 sẵn"
          : modulesReadyCount === 1
            ? "Sẵn"
            : "Chờ";
  const modulesBadgeVariant: AppBadgeVariant = anyQuotaOrCreditExhausted
    ? "danger"
    : museModule?.update_available
      ? "warning"
      : modulesAllDisabled
        ? "neutral"
        : modulesReadyCount > 0
          ? "success"
          : "neutral";

  const systemCodec = shortCodecTag(
    bootstrap?.video_codec_effective ||
      String(settingsQuery.data?.sections.app?.video_codec ?? "libx264"),
  );

  const navSections: Array<{
    key: SettingsSection;
    label: string;
    icon: ReactNode;
    badge: string;
    badgeVariant: AppBadgeVariant;
    dot?: boolean;
  }> = [
    {
      key: "llm",
      label: VI.llmTab,
      icon: <Cpu className="size-3.5 shrink-0" />,
      badge: llmPill,
      badgeVariant: "neutral",
    },
    {
      key: "tts",
      label: VI.ttsTab,
      icon: <Mic className="size-3.5 shrink-0" />,
      badge: ttsPill,
      badgeVariant: mediaCount > 0 ? "success" : "neutral",
    },
    {
      key: "providers",
      label: VI.customProvidersTitle,
      icon: <Globe className="size-3.5 shrink-0" />,
      badge: String(customProviderCount),
      badgeVariant: customProviderCount > 0 ? "success" : "neutral",
    },
    {
      key: "modules",
      label: "Module",
      icon: <Blocks className="size-3.5 shrink-0" />,
      badge: modulesPill,
      badgeVariant: modulesBadgeVariant,
      dot: modulesAllDotReady,
    },
    {
      key: "social",
      label: VI.socialTab,
      icon: <Share2 className="size-3.5 shrink-0" />,
      badge: socialPill,
      badgeVariant: ytConnected || fbConnected ? "success" : "neutral",
      dot: ytConnected || fbConnected,
    },
    {
      key: "notifications",
      label: "Thông báo",
      icon: <Bell className="size-3.5 shrink-0" />,
      badge: isDesktop ? "Windows" : "Push",
      badgeVariant: "neutral",
    },
    {
      key: "mcp",
      label: VI.mcpTab,
      icon: <Bot className="size-3.5 shrink-0" />,
      badge: mcpPill,
      badgeVariant: mcpConnected > 0 ? "success" : "neutral",
      dot: mcpConnected > 0,
    },
    {
      key: "security",
      label: VI.securityMfaTitle,
      icon: <ShieldCheck className="size-3.5 shrink-0" />,
      badge: bootstrap?.auth_enabled ? "2FA" : "Mở",
      badgeVariant: bootstrap?.auth_enabled ? "success" : "neutral",
    },
    {
      key: "system",
      label: VI.systemTab,
      icon: <HardDrive className="size-3.5 shrink-0" />,
      badge: systemCodec,
      badgeVariant: systemCodec !== "CPU" ? "default" : "neutral",
    },
  ];

  const themeToggle = (
    <fieldset
      aria-label={VI.themeLabel}
      className="m-0 inline-flex items-center rounded-[8px] border border-border bg-muted p-0.5"
    >
      {(
        [
          {
            key: "dark",
            shortLabel: "Tối",
            title: VI.themeDark,
            icon: <Moon className="size-3" />,
          },
          {
            key: "light",
            shortLabel: "Sáng",
            title: VI.themeLight,
            icon: <Sun className="size-3" />,
          },
        ] as const
      ).map((opt) => {
        const active = theme === opt.key;
        return (
          <button
            key={opt.key}
            type="button"
            title={opt.title}
            aria-label={opt.title}
            aria-pressed={active}
            onClick={() => onThemeChange(opt.key)}
            className={[
              "ui-transition inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-[6px] px-2 text-xs whitespace-nowrap md:h-6",
              active
                ? "border border-border bg-card font-semibold text-foreground"
                : "border border-transparent font-medium text-muted-foreground hover:text-foreground",
            ].join(" ")}
          >
            {opt.icon}
            <span>{opt.shortLabel}</span>
          </button>
        );
      })}
    </fieldset>
  );

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col md:flex-row">
      {/* Mobile Header + Horizontal Section Tabs */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-card px-3 pt-2 md:hidden">
        <div className="flex items-center justify-between gap-2">
          <h1 className="m-0 text-page font-semibold tracking-[-0.015em] text-foreground">
            {VI.tabSettings}
          </h1>
          <div className="w-28 shrink-0">{themeToggle}</div>
        </div>
        <AppTabs
          variant="underline"
          value={section}
          onChange={(next) => onSectionChange?.(next)}
          items={navSections.map((item) => ({ key: item.key, label: item.label }))}
        />
      </div>

      {/* Desktop Left Docked Rail */}
      <aside className="hidden w-[200px] shrink-0 flex-col justify-between border-r border-border bg-card md:flex lg:w-[216px]">
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-10 shrink-0 items-center border-b border-border px-3">
            <h1 className="m-0 text-page font-semibold tracking-[-0.015em] text-foreground">
              {VI.tabSettings}
            </h1>
          </div>

          <nav
            aria-label="Mục cài đặt"
            className="flex flex-1 flex-col gap-0.5 overflow-y-auto p-1.5"
          >
            {navSections.map((item) => {
              const active = section === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => onSectionChange?.(item.key)}
                  className={[
                    "ui-transition flex h-8 w-full items-center justify-between gap-1.5 rounded-[6px] px-2 text-left text-xs",
                    active
                      ? "bg-accent-soft font-semibold text-accent-fg"
                      : "font-medium text-muted-foreground hover:bg-secondary hover:text-foreground",
                  ].join(" ")}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    {item.icon}
                    <span className="truncate">{item.label}</span>
                  </span>
                  <AppBadge
                    size="sm"
                    variant={active ? "default" : item.badgeVariant}
                    className="max-w-[96px] shrink-0"
                  >
                    {item.dot && (
                      <span
                        aria-hidden="true"
                        className="size-1.5 shrink-0 rounded-full bg-success"
                      />
                    )}
                    <span className="truncate">{item.badge}</span>
                  </AppBadge>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border p-2.5">
          <span className="text-[11px] font-medium text-muted-foreground">{VI.themeLabel}</span>
          <div className="w-[108px] shrink-0">{themeToggle}</div>
        </div>
      </aside>

      {/* Main Docked Section Surface */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {section === "llm" && (
          <LlmProviderForm
            providers={catalogs?.llm_providers ?? []}
            settings={settingsQuery.data}
            chatGptOAuthSupported={chatGptOAuthSupported}
            onSaved={handleSaved}
          />
        )}
        {section === "tts" && (
          <TtsProviderForm settings={settingsQuery.data} onSaved={handleSaved} />
        )}
        {section === "providers" && (
          <CustomProvidersForm serverKey={serverId} onSaved={handleSaved} />
        )}
        {section === "modules" && (
          <ModulesSettingsForm serverKey={serverId} onSaved={onSettingsChanged} />
        )}
        {section === "social" && (
          <SocialAccountsForm
            serverId={serverId}
            backendInfo={backendInfo}
            onOpenAnalytics={onOpenAnalytics}
          />
        )}
        {section === "notifications" && <PushNotificationsForm serverKey={serverId} />}
        {section === "mcp" && <McpAgentCard bootstrap={bootstrap} backendInfo={backendInfo} />}
        {section === "security" && (
          <div className="flex-1 overflow-y-auto p-3.5 sm:p-4">
            <SecurityMfaForm
              mandatoryReason={securityMandatoryReason}
              onSecurityUpdated={onSecurityUpdated}
            />
          </div>
        )}
        {section === "system" && (
          <StorageSystemForm
            settings={settingsQuery.data}
            bootstrap={bootstrap}
            backendInfo={backendInfo}
            onOpenConnection={onOpenConnection}
            onDisconnectRemote={onDisconnectRemote}
            onSaved={handleSaved}
          />
        )}
      </div>
    </div>
  );
}
