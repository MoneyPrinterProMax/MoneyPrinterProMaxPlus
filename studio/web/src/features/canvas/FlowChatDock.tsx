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

interface FlowChatDockProps {
  project: StudioProject | null;
  timeline: TimelineSequence;
  ingredients: StudioIngredient[];
  busy: boolean;
  onSendMessage: (message: string, autoSpawn: boolean) => Promise<void>;
  onSpawnProposedSlots: (ideaSummary: string, slots: TimelineFlowSlot[]) => Promise<void>;
  onCollapse?: () => void;
}

const STARTER_PROMPTS = [
  "Lên kịch bản ngắn 6 cảnh đúng phong cách dự án này",
  "Đề xuất 4 cảnh review mở đầu giữ chân 3 giây đầu",
  "Chia 8 cảnh tua nhanh biến đổi liên tục từ đầu đến cuối",
];

export function FlowChatDock({
  project,
  timeline,
  ingredients,
  busy,
  onSendMessage,
  onSpawnProposedSlots,
  onCollapse,
}: FlowChatDockProps) {
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const messages: TimelineFlowChatMessage[] = timeline.flow_chat_messages ?? [];
  const resolutionLabel = (timeline.resolution ?? project?.resolution ?? "1080p").toUpperCase();
  const targetDuration = timeline.target_duration_sec ?? project?.target_duration_sec ?? 60;

  const pinnedIds = new Set(project?.pinned_ingredient_ids ?? []);
  const relevantIngredients = ingredients.filter(
    (ing) => pinnedIds.has(ing.id) || (project && ing.project_id === project.id),
  );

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
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles className="size-3.5 shrink-0 text-primary" />
          <h2 className="m-0 truncate text-[13px] font-semibold text-foreground">Đạo diễn AI</h2>
        </div>
        {onCollapse && (
          <button
            type="button"
            aria-label="Thu gọn khung chat"
            title="Thu gọn chat"
            onClick={onCollapse}
            className="ui-transition hidden size-7 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground lg:inline-flex"
          >
            <PanelLeftClose className="size-3.5" />
          </button>
        )}
      </div>

      {/* Locked Project DNA strip */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-muted/40 px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          <AppBadge size="sm" variant="outline" label={timeline.aspect} />
          <AppBadge size="sm" variant="outline" label={resolutionLabel} />
          <AppBadge size="sm" variant="neutral" label={`~${targetDuration}s`} />
          {project?.description && (
            <span className="line-clamp-1 text-[11px] text-muted-foreground">
              {project.description}
            </span>
          )}
        </div>
        {relevantIngredients.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {relevantIngredients.slice(0, 6).map((ing) => (
              <span
                key={ing.id}
                className="rounded-full border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground"
              >
                @{ing.tag}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Chat message list */}
      <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
        {messages.length === 0 ? (
          <div className="flex flex-col gap-2.5 rounded-[10px] border border-border bg-muted/40 p-3">
            <p className="m-0 text-xs leading-relaxed text-muted-foreground">
              Trao đổi ý tưởng tập video mới với AI trước, chỉnh sửa từng cảnh xong bấm Sinh Node
              lên Canvas.
            </p>
            <div className="flex flex-col gap-1.5">
              {STARTER_PROMPTS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  disabled={busy}
                  onClick={() => void onSendMessage(starter, false)}
                  className="ui-transition rounded-[8px] border border-border bg-card px-2.5 py-2 text-left text-xs text-foreground hover:border-primary hover:bg-secondary"
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => (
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
              {msg.role === "assistant" && msg.proposed_slots && msg.proposed_slots.length > 0 && (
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
                    Sinh {msg.proposed_slots.length} Scene Node lên Canvas
                  </AppButton>
                </div>
              )}
            </div>
          ))
        )}

        {busy && (
          <div className="flex items-center gap-2 rounded-[10px] border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            <span>AI đang phân tích phân cảnh...</span>
          </div>
        )}
      </div>

      {/* Prompt Composer */}
      <div className="flex shrink-0 flex-col gap-2 border-t border-border bg-card p-3">
        <textarea
          rows={3}
          aria-label="Ý tưởng hoặc chỉnh sửa phân cảnh"
          placeholder="Nhập ý tưởng tập video mới, hoặc yêu cầu đổi cảnh..."
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit(false);
            }
          }}
          className="ui-transition w-full resize-none rounded-[8px] border border-input bg-input-bg p-2.5 text-[13px] text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none"
        />
        <div className="flex items-center justify-between gap-2">
          <AppButton
            size="sm"
            variant="outline"
            disabled={busy || !input.trim()}
            iconLeft={<Sparkles className="size-3.5" />}
            onClick={() => void handleSubmit(true)}
          >
            Sinh Node ngay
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
    </div>
  );
}
