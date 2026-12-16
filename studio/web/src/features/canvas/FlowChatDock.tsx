import { Loader2, PanelLeftClose, Send, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import type {
  StudioIngredient,
  StudioProject,
  TimelineFlowChatMessage,
  TimelineFlowSlot,
  TimelineSequence,
} from "../../shared/api";
import type { BackendInfo } from "../../shared/tauri";
import { FlowIngredientPicker } from "./FlowIngredientPicker";

interface FlowChatDockProps {
  project: StudioProject | null;
  timeline: TimelineSequence;
  ingredients: StudioIngredient[];
  selectedIngredientIds: string[];
  backendInfo: BackendInfo | null;
  busy: boolean;
  onChangeIngredientIds: (nextIds: string[]) => void;
  onCreateIngredient?: () => void;
  onOpenIngredients?: () => void;
  onSendMessage: (message: string, autoSpawn: boolean) => Promise<void>;
  onSpawnProposedSlots: (ideaSummary: string, slots: TimelineFlowSlot[]) => Promise<void>;
  onCollapse?: () => void;
}

export function FlowChatDock({
  project,
  timeline,
  ingredients,
  selectedIngredientIds,
  backendInfo,
  busy,
  onChangeIngredientIds,
  onCreateIngredient,
  onOpenIngredients,
  onSendMessage,
  onSpawnProposedSlots,
  onCollapse,
}: FlowChatDockProps) {
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const messages: TimelineFlowChatMessage[] = timeline.flow_chat_messages ?? [];
  const resolutionLabel = (timeline.resolution ?? project?.resolution ?? "1080p").toUpperCase();
  const targetDuration = timeline.target_duration_sec ?? project?.target_duration_sec ?? 60;

  const messageCount = messages.length;
  useEffect(() => {
    const el = scrollRef.current;
    if (el && messageCount > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messageCount]);

  async function handleSubmit(autoSpawn: boolean) {
    const trimmed = input.trim();
    if (!trimmed || busy) return;
    setInput("");
    await onSendMessage(trimmed, autoSpawn);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-card">
      <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <AppBadge size="sm" variant="outline" label={timeline.aspect} />
          <AppBadge size="sm" variant="outline" label={resolutionLabel} />
          <AppBadge size="sm" variant="neutral" label={`~${targetDuration}s`} />
        </div>
        {onCollapse && (
          <button
            type="button"
            aria-label="Thu gọn khung ý tưởng"
            title="Thu gọn"
            onClick={onCollapse}
            className="ui-transition hidden size-7 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground md:inline-flex"
          >
            <PanelLeftClose className="size-3.5" />
          </button>
        )}
      </div>

      {/* Ingredient Attachment Bar */}
      <div className="shrink-0 border-b border-border bg-muted/40 px-3 py-2">
        <FlowIngredientPicker
          ingredients={ingredients}
          selectedIds={selectedIngredientIds}
          projectId={project?.id}
          backendInfo={backendInfo}
          onChange={onChangeIngredientIds}
          onCreateIngredient={onCreateIngredient}
          onOpenIngredients={onOpenIngredients}
        />
      </div>

      {messages.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
          <textarea
            rows={4}
            name="flow-idea"
            autoComplete="off"
            aria-label="Ý tưởng video"
            placeholder="Mô tả ý tưởng video (vd: Dọn nhà hoang tua nhanh 6 cảnh)…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit(true);
              }
            }}
            className="ui-transition w-full resize-none rounded-[8px] border border-input bg-input-bg p-2.5 text-base text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:text-[13px]"
          />

          <AppButton
            size="sm"
            variant="primary"
            fullWidth
            loading={busy}
            disabled={!input.trim()}
            iconLeft={<Sparkles className="size-3.5" />}
            onClick={() => void handleSubmit(true)}
          >
            Sinh sơ đồ cảnh
          </AppButton>

          <AppButton
            size="sm"
            variant="outline"
            fullWidth
            disabled={busy || !input.trim()}
            iconLeft={<Send className="size-3.5" />}
            onClick={() => void handleSubmit(false)}
          >
            Lên kịch bản nháp
          </AppButton>

          {busy && (
            <div className="flex items-center gap-2 rounded-[10px] border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>Đang lên cảnh…</span>
            </div>
          )}
        </div>
      ) : (
        <>
          <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={[
                  "flex flex-col gap-2 rounded-[10px] px-3 py-2.5 text-xs leading-relaxed",
                  msg.role === "user"
                    ? "ml-6 border border-primary/30 bg-accent-soft text-foreground"
                    : "mr-2 border border-border bg-muted/60 text-foreground",
                ].join(" ")}
              >
                <div className="whitespace-pre-wrap">{msg.content}</div>
                {msg.role === "assistant" &&
                  msg.proposed_slots &&
                  msg.proposed_slots.length > 0 && (
                    <div className="flex flex-col gap-2 border-t border-border pt-2">
                      <div className="flex flex-col gap-1">
                        {msg.proposed_slots.map((slot) => (
                          <div
                            key={`${msg.id}-${slot.slot_index}`}
                            className="flex items-center justify-between gap-2 rounded-[6px] bg-card px-2 py-1 text-[11px]"
                          >
                            <span className="truncate font-medium text-foreground">
                              S{String(slot.slot_index).padStart(2, "0")} · {slot.title_vi}
                            </span>
                            <span className="shrink-0 tabular-nums text-muted-foreground">
                              {slot.recommended_flow_seconds}s
                            </span>
                          </div>
                        ))}
                      </div>
                      <AppButton
                        size="sm"
                        variant="primary"
                        fullWidth
                        disabled={busy}
                        iconLeft={<Sparkles className="size-3.5" />}
                        onClick={() =>
                          void onSpawnProposedSlots(
                            msg.idea_summary || timeline.flow_idea || msg.content,
                            msg.proposed_slots,
                          )
                        }
                      >
                        Sinh {msg.proposed_slots.length} cảnh
                      </AppButton>
                    </div>
                  )}
              </div>
            ))}

            {busy && (
              <div className="flex items-center gap-2 rounded-[10px] border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                <span>Đang lên cảnh…</span>
              </div>
            )}
          </div>

          <div className="flex shrink-0 flex-col gap-2 border-t border-border bg-card p-3">
            <textarea
              rows={3}
              name="flow-idea-followup"
              autoComplete="off"
              aria-label="Ý tưởng video"
              placeholder="Nhập chỉnh sửa hoặc ý tưởng mới…"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit(false);
                }
              }}
              className="ui-transition w-full resize-none rounded-[8px] border border-input bg-input-bg p-2.5 text-base text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none md:text-[13px]"
            />
            <div className="flex items-center justify-between gap-2">
              <AppButton
                size="sm"
                variant="outline"
                disabled={busy || !input.trim()}
                iconLeft={<Sparkles className="size-3.5" />}
                onClick={() => void handleSubmit(true)}
              >
                Sinh cảnh
              </AppButton>
              <AppButton
                size="sm"
                variant="primary"
                loading={busy}
                disabled={!input.trim()}
                iconLeft={<Send className="size-3.5" />}
                onClick={() => void handleSubmit(false)}
              >
                Gửi
              </AppButton>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
