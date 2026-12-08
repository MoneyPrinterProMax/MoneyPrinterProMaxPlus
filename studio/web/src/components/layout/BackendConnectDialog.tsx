import { useEffect, useState } from "react";
import { probeBackendConnection } from "../../shared/api";
import { VI } from "../../shared/i18n";
import { saveRemoteBackend } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { AppButton } from "../ui/AppButton";
import { AppDialog } from "../ui/AppDialog";
import { AppInput } from "../ui/AppInput";

interface BackendConnectDialogProps {
  open: boolean;
  initialUrl?: string;
  initialToken?: string;
  onClose: () => void;
  onConnected: () => void;
}

export function BackendConnectDialog({
  open,
  initialUrl = "",
  initialToken = "",
  onClose,
  onConnected,
}: BackendConnectDialogProps) {
  const [url, setUrl] = useState(initialUrl);
  const [token, setToken] = useState(initialToken);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setUrl(initialUrl);
    setToken(initialToken);
    setError("");
  }, [open, initialUrl, initialToken]);

  async function handleConnect(event?: React.FormEvent) {
    event?.preventDefault();
    setError("");
    setBusy(true);
    try {
      await probeBackendConnection(url, token);
      saveRemoteBackend(url, token);
      toast.success("Đã kết nối máy chủ");
      onConnected();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể kết nối máy chủ");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="sm"
      title={VI.remoteServerTitle}
      footer={
        <>
          <AppButton variant="secondary" disabled={busy} onClick={onClose}>
            {VI.cancelBtn}
          </AppButton>
          <AppButton variant="primary" loading={busy} onClick={() => void handleConnect()}>
            {VI.remoteConnectBtn}
          </AppButton>
        </>
      }
    >
      <form className="flex flex-col gap-3.5" onSubmit={(event) => void handleConnect(event)}>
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
        {error && (
          <p role="alert" className="m-0 text-xs font-medium text-destructive">
            {error}
          </p>
        )}
      </form>
    </AppDialog>
  );
}
