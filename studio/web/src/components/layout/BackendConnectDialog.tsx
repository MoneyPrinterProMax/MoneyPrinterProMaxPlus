import { Pencil, Plus, Server, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { probeBackendConnection } from "../../shared/api";
import { VI } from "../../shared/i18n";
import {
  isLoopbackBackendUrl,
  LOCAL_SERVER_ID,
  loadServerProfiles,
  removeServerProfile,
  type ServerProfile,
  selectServerProfile,
  upsertServerProfile,
} from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { AppBadge } from "../ui/AppBadge";
import { AppButton } from "../ui/AppButton";
import { AppDialog } from "../ui/AppDialog";
import { AppInput } from "../ui/AppInput";

interface BackendConnectDialogProps {
  open: boolean;
  onClose: () => void;
  onConnected: () => void;
}

export function BackendConnectDialog({ open, onClose, onConnected }: BackendConnectDialogProps) {
  const [profiles, setProfiles] = useState<ServerProfile[]>([]);
  const [activeId, setActiveId] = useState(LOCAL_SERVER_ID);
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const state = loadServerProfiles();
    setProfiles(state.profiles);
    setActiveId(state.activeId);
    setEditingId(null);
    setName("");
    setUrl("");
    setToken("");
    setError("");
    setFormOpen(state.profiles.length <= 1);
  }, [open]);

  function startAdd() {
    setEditingId(null);
    setName("");
    setUrl("");
    setToken("");
    setError("");
    setFormOpen(true);
  }

  function startEdit(profile: ServerProfile) {
    setEditingId(profile.id);
    setName(profile.name);
    setUrl(profile.baseUrl);
    setToken(profile.token);
    setError("");
    setFormOpen(true);
  }

  async function handleSelectProfile(profile: ServerProfile) {
    setError("");
    setBusyId(profile.id);
    try {
      await probeBackendConnection(profile.baseUrl, profile.token);
      selectServerProfile(profile.id);
      toast.success("Đã chuyển máy chủ");
      onConnected();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể kết nối máy chủ");
    } finally {
      setBusyId(null);
    }
  }

  function handleRemoveProfile(profile: ServerProfile) {
    const wasActive = profile.id === activeId;
    const next = removeServerProfile(profile.id);
    setProfiles(next.profiles);
    setActiveId(next.activeId);
    if (editingId === profile.id) {
      setEditingId(null);
      setFormOpen(next.profiles.length <= 1);
    }
    if (wasActive) {
      onConnected();
    }
  }

  async function handleSaveAndConnect(event?: React.FormEvent) {
    event?.preventDefault();
    setError("");
    setBusyId("form");
    try {
      const boot = await probeBackendConnection(url, token);
      const fallbackHost = (() => {
        try {
          return new URL(url.trim()).hostname;
        } catch {
          return "";
        }
      })();
      const finalName =
        name.trim() ||
        boot.machine?.hostname ||
        (isLoopbackBackendUrl(url) ? VI.localServerName : fallbackHost);
      upsertServerProfile(
        {
          id: editingId ?? undefined,
          name: finalName,
          baseUrl: url,
          token,
        },
        true,
      );
      toast.success("Đã kết nối máy chủ");
      onConnected();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể kết nối máy chủ");
    } finally {
      setBusyId(null);
    }
  }

  const busy = busyId !== null;

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="md"
      title={VI.serverDialogTitle}
      footer={
        <>
          <AppButton variant="secondary" disabled={busy} onClick={onClose}>
            {VI.closeLabel}
          </AppButton>
          {formOpen ? (
            <AppButton
              variant="primary"
              loading={busyId === "form"}
              disabled={busy && busyId !== "form"}
              onClick={() => void handleSaveAndConnect()}
            >
              {VI.serverSaveConnectBtn}
            </AppButton>
          ) : (
            <AppButton
              variant="outline"
              disabled={busy}
              iconLeft={<Plus className="size-3.5" />}
              onClick={startAdd}
            >
              {VI.serverAddBtn}
            </AppButton>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          {profiles.map((profile) => {
            const isActive = profile.id === activeId;
            const isLocal = isLoopbackBackendUrl(profile.baseUrl);
            const rowBusy = busyId === profile.id;
            return (
              <div
                key={profile.id}
                className={[
                  "flex flex-wrap items-center justify-between gap-3 rounded-[10px] border p-3",
                  isActive ? "border-primary/40 bg-accent-soft/40" : "border-border bg-muted",
                ].join(" ")}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Server className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate text-sm font-semibold text-foreground">
                      {profile.name}
                    </span>
                    <AppBadge
                      size="sm"
                      variant="neutral"
                      label={isLocal ? VI.serverLocalBadge : VI.serverRemoteBadge}
                    />
                    {isActive && (
                      <AppBadge size="sm" variant="success" label={VI.serverActiveBadge} />
                    )}
                  </div>
                  <p className="m-0 mt-1 truncate font-mono text-xs text-muted-foreground">
                    {profile.baseUrl}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <AppButton
                    size="sm"
                    variant={isActive ? "outline" : "primary"}
                    loading={rowBusy}
                    disabled={busy && !rowBusy}
                    onClick={() => void handleSelectProfile(profile)}
                  >
                    {isActive ? VI.serverReconnectBtn : VI.serverUseBtn}
                  </AppButton>
                  <AppButton
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={VI.serverEditBtn}
                    iconLeft={<Pencil className="size-3.5" />}
                    onClick={() => startEdit(profile)}
                  />
                  {profile.id !== LOCAL_SERVER_ID && (
                    <AppButton
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label={VI.deleteBtn}
                      iconLeft={<Trash2 className="size-3.5 text-destructive" />}
                      onClick={() => handleRemoveProfile(profile)}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {formOpen && (
          <form
            className="flex flex-col gap-3 rounded-[10px] border border-border bg-card p-3.5"
            onSubmit={(event) => void handleSaveAndConnect(event)}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                {editingId ? VI.serverEditBtn : VI.serverAddBtn}
              </span>
              {profiles.length > 1 && (
                <AppButton size="sm" variant="ghost" onClick={() => setFormOpen(false)}>
                  {VI.cancelBtn}
                </AppButton>
              )}
            </div>
            <AppInput
              label={VI.serverNameLabel}
              placeholder="RX 6600"
              value={name}
              onChange={setName}
            />
            <AppInput
              type="url"
              label={VI.remoteUrlLabel}
              placeholder="https://render-pc.tailnet.ts.net"
              value={url}
              onChange={setUrl}
              required
            />
            <AppInput
              type="password"
              label={VI.remoteTokenLabel}
              revealToggleLabel={{ show: VI.showSecret, hide: VI.hideSecret }}
              value={token}
              onChange={setToken}
            />
            <button type="submit" className="hidden" tabIndex={-1} />
          </form>
        )}

        {error && (
          <p role="alert" className="m-0 text-xs font-medium text-destructive">
            {error}
          </p>
        )}
      </div>
    </AppDialog>
  );
}
