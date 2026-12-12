/* eslint-disable @next/next/no-img-element */
"use client";

import { memo } from "react";
import type { PlaylistItem } from "@/lib/types";
import { useStore } from "@/lib/store";
import { useShallow } from "zustand/react/shallow";
import { formatTime } from "@/lib/utils";
import { LivePosition } from "./LivePosition";
import {
  Trash2,
  GripVertical,
  PlayCircle,
  Shuffle,
  ListX,
  CornerDownRight,
  Clock3,
} from "lucide-react";
import { Reorder } from "motion/react";
import { MediaComposer } from "./MediaComposer";

function ItemDetails({
  item,
  active,
  onPlay,
}: {
  item: PlaylistItem;
  active: boolean;
  onPlay: (id: string) => void;
}) {
  function details(position: number) {
    return (
      <>
        <div
          className="group min-w-0 flex-1 cursor-pointer px-3"
          onClick={() => onPlay(item.id)}
        >
          <p
            className={`mb-1 truncate text-sm font-bold tracking-wide uppercase transition-colors ${
              active
                ? "text-theme-accent drop-shadow-sm"
                : "text-theme-text group-hover:text-theme-accent"
            }`}
          >
            {item.title}
          </p>
          <p className="text-theme-muted mb-1 flex flex-wrap items-center space-x-1.5 truncate text-[11px] font-bold tracking-widest uppercase">
            <span className="text-theme-text/70">{item.provider}</span>
            <span className="border-theme-border/50 mx-1 h-3 border-l-2 opacity-30" />
            <span>BY // {item.addedBy}</span>
            {item.duration > 0 && (
              <>
                <span className="border-theme-border/50 mx-1 h-3 border-l-2 opacity-30" />
                <span className="text-theme-accent/80">
                  {formatTime(position)} / {formatTime(item.duration)}
                </span>
              </>
            )}
          </p>
        </div>
        {position > 0 && item.duration > 0 && (
          <div className="bg-theme-border/30 rounded-b-theme absolute right-0 bottom-0 left-0 h-[3px] overflow-hidden">
            <div
              role="progressbar"
              aria-label={item.title}
              aria-valuenow={Math.min(position, item.duration)}
              aria-valuemax={item.duration}
              className={`h-full transition-all duration-1000 ${
                active
                  ? "bg-theme-accent shadow-[0_0_8px_var(--color-theme-accent)]"
                  : "bg-theme-muted/50"
              }`}
              style={{
                width: `${Math.min((position / item.duration) * 100, 100)}%`,
              }}
            />
          </div>
        )}
      </>
    );
  }

  return active && item.duration > 0 ? (
    <LivePosition duration={item.duration}>{details}</LivePosition>
  ) : (
    details(item.lastPosition || 0)
  );
}

export default memo(function Playlist() {
  const { playlist, currentMediaId, role, sendCommand } = useStore(
    useShallow((s) => ({
      playlist: s.room?.playlist,
      currentMediaId: s.room?.currentMediaId,
      role: s.participantId
        ? s.room?.participants[s.participantId]?.role
        : undefined,
      sendCommand: s.sendCommand,
    })),
  );

  if (!playlist) return null;

  const canAdd = Boolean(role);
  const canEdit = role === "owner" || role === "moderator";
  const hasCurrentMedia = playlist.some((item) => item.id === currentMediaId);

  const manage = (type: string, payload = {}) => {
    if (canEdit) sendCommand(type, payload);
  };

  return (
    <div className="flex h-full flex-col bg-transparent">
      {canAdd && hasCurrentMedia && (
        <div className="border-theme-border/30 bg-theme-bg/50 shrink-0 space-y-3 border-b p-4 backdrop-blur-md">
          <MediaComposer
            sendCommand={sendCommand}
            canSubmit={canAdd}
            allowAddNext={canEdit}
            compact
          />
          {canEdit && playlist.length > 1 && (
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                title="Shuffle playlist"
                onClick={() => manage("shuffle_playlist")}
                className="text-theme-muted hover:text-theme-accent hover:border-theme-accent rounded-theme border-theme-border/40 ring-theme-accent flex h-9 items-center gap-2 border px-3 text-[10px] font-bold tracking-widest uppercase transition-all outline-none focus-visible:ring-2"
              >
                <Shuffle className="h-4 w-4" />
                <span>Shuffle</span>
              </button>
              <button
                type="button"
                title="Clear playlist"
                onClick={() => {
                  if (window.confirm("Clear the entire playlist?"))
                    manage("clear_playlist");
                }}
                className="text-theme-muted hover:text-theme-danger hover:border-theme-danger rounded-theme border-theme-border/40 ring-theme-danger flex h-9 items-center gap-2 border px-3 text-[10px] font-bold tracking-widest uppercase transition-all outline-none focus-visible:ring-2"
              >
                <ListX className="h-4 w-4" />
                <span>Clear</span>
              </button>
            </div>
          )}
        </div>
      )}

      <div className="scrollbar-thin scrollbar-thumb-zinc-700/50 scrollbar-track-transparent flex-1 overflow-y-auto p-3">
        {playlist.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center space-y-4 text-zinc-600">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-white/5 bg-white/5">
              <PlayCircle className="h-8 w-8 text-zinc-600" />
            </div>
            <p className="text-sm font-light">Playlist is empty</p>
          </div>
        ) : (
          <Reorder.Group
            axis="y"
            values={playlist}
            onReorder={(items: PlaylistItem[]) =>
              manage("reorder_playlist", {
                playlist: items.map(({ id }) => ({ id })),
              })
            }
            className="space-y-2.5"
          >
            {playlist.map((item) => (
              <Reorder.Item
                key={item.id}
                value={item}
                layout
                initial={{ opacity: 0, scale: 0.95, y: -10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, x: -20 }}
                transition={{ duration: 0.2, ease: "easeOut" }}
                className={`rounded-theme relative flex items-center border-2 p-2.5 transition-all ${
                  currentMediaId === item.id
                    ? "bg-theme-accent/20 border-theme-accent shadow-theme"
                    : "bg-theme-bg/40 border-theme-border/30 hover:border-theme-accent hover:bg-theme-bg/60"
                }`}
              >
                {canEdit && (
                  <div className="text-theme-muted hover:text-theme-accent shrink-0 cursor-grab p-1.5 transition-colors active:cursor-grabbing">
                    <GripVertical className="h-4 w-4" />
                  </div>
                )}

                {item.thumbnail ? (
                  <img
                    src={item.thumbnail}
                    alt=""
                    className="border-theme-border/30 ml-1 h-10 w-16 shrink-0 rounded border object-cover shadow-sm"
                  />
                ) : (
                  <div className="bg-theme-bg/50 border-theme-border/30 ml-1 flex h-10 w-16 shrink-0 items-center justify-center rounded border shadow-inner">
                    <PlayCircle className="text-theme-muted h-5 w-5 opacity-50" />
                  </div>
                )}

                <ItemDetails
                  item={item}
                  active={item.id === currentMediaId}
                  onPlay={(itemId) => manage("set_media", { itemId })}
                />

                {canEdit && (
                  <div className="z-10 flex shrink-0 items-center gap-1">
                    {item.id !== currentMediaId && (
                      <button
                        type="button"
                        onClick={() =>
                          manage("set_next_item", { itemId: item.id })
                        }
                        aria-label={`Set ${item.title} as next`}
                        className="hover:text-theme-accent hover:bg-theme-accent/10 rounded-theme ring-theme-accent p-2 opacity-60 transition-all outline-none hover:opacity-100 focus-visible:ring-2"
                        title={`Set as next: ${item.title}`}
                      >
                        <CornerDownRight className="h-4 w-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        manage("toggle_item_temporary", { itemId: item.id })
                      }
                      aria-label={
                        item.isTemporary
                          ? `Keep ${item.title} after play`
                          : `Mark ${item.title} temporary`
                      }
                      className={`rounded-theme ring-theme-accent p-2 opacity-60 transition-all outline-none hover:opacity-100 focus-visible:ring-2 ${
                        item.isTemporary
                          ? "text-theme-accent bg-theme-accent/10"
                          : "hover:text-theme-accent hover:bg-theme-accent/10"
                      }`}
                      title={
                        item.isTemporary
                          ? `Keep after play: ${item.title}`
                          : `Mark temporary: ${item.title}`
                      }
                    >
                      <Clock3 className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => manage("remove_item", { itemId: item.id })}
                      aria-label={`Remove ${item.title}`}
                      className="hover:text-theme-danger hover:bg-theme-danger/10 rounded-theme ring-theme-danger p-2 opacity-50 transition-all outline-none hover:opacity-100 focus-visible:ring-2"
                      title="Remove"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </Reorder.Item>
            ))}
          </Reorder.Group>
        )}
      </div>
    </div>
  );
});
