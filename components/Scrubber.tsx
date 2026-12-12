import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { formatTime } from "@/lib/utils";
import { PlayerMethods } from "@/lib/types";

interface ScrubberProps {
  playerRef: React.RefObject<PlayerMethods | null>;
  duration: number;
  canControl: boolean;
  onSeekStart: () => void;
  onSeekEnd: (percent: number) => void;
  onSeekCancel?: () => void;
}

export function Scrubber({
  playerRef,
  duration,
  canControl,
  onSeekStart,
  onSeekEnd,
  onSeekCancel,
}: ScrubberProps) {
  const progressBarRef = useRef<HTMLDivElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const timeDisplayRef = useRef<HTMLSpanElement>(null);
  const hoverBadgeRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const seekHandlersRef = useRef({ onSeekEnd, onSeekCancel });

  const [isScrubbing, setIsScrubbing] = useState(false);

  const scrubPercentRef = useRef<number>(0);

  useLayoutEffect(() => {
    seekHandlersRef.current = { onSeekEnd, onSeekCancel };
  });

  const cancelDrag = useCallback(() => {
    if (!dragCleanupRef.current) return;
    dragCleanupRef.current();
    setIsScrubbing(false);
    seekHandlersRef.current.onSeekCancel?.();
  }, []);

  useLayoutEffect(() => () => cancelDrag(), [canControl, duration, cancelDrag]);

  useEffect(() => {
    if (isScrubbing) return;

    let frame: number;
    let lastTime = -1;
    const updateProgress = () => {
      frame = requestAnimationFrame(updateProgress);
      const player = playerRef.current;
      const bar = progressBarRef.current;
      const label = timeDisplayRef.current;
      if (!player || !bar || !label) return;
      const time = player.getCurrentTime?.() ?? player.currentTime ?? 0;
      if (!Number.isFinite(time) || time === lastTime) return;

      const position = Math.max(0, Math.min(duration, time));
      bar.style.width = duration > 0 ? `${(position / duration) * 100}%` : "0%";
      if (Math.floor(time) !== Math.floor(lastTime)) {
        const formatted = formatTime(time);
        label.textContent = formatted;
        sliderRef.current?.setAttribute("aria-valuenow", String(position));
        sliderRef.current?.setAttribute(
          "aria-valuetext",
          `${formatted} of ${formatTime(duration)}`,
        );
      }
      lastTime = time;
    };

    updateProgress();
    return () => cancelAnimationFrame(frame);
  }, [playerRef, duration, isScrubbing]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canControl || duration <= 0) return;
    dragCleanupRef.current?.();
    e.currentTarget.focus();
    setIsScrubbing(true);
    onSeekStart();
    updateScrubPosition(e.clientX);

    document.addEventListener("pointermove", handlePointerMove);
    document.addEventListener("pointerup", handlePointerUp);
    document.addEventListener("pointercancel", cancelDrag);
    dragCleanupRef.current = () => {
      document.removeEventListener("pointermove", handlePointerMove);
      document.removeEventListener("pointerup", handlePointerUp);
      document.removeEventListener("pointercancel", cancelDrag);
      dragCleanupRef.current = null;
    };
  };

  const handlePointerMove = (e: PointerEvent) => {
    updateScrubPosition(e.clientX);
  };

  const handlePointerUp = () => {
    if (!dragCleanupRef.current) return;
    dragCleanupRef.current();
    setIsScrubbing(false);
    seekHandlersRef.current.onSeekEnd(scrubPercentRef.current);
  };

  const updateScrubPosition = (clientX: number) => {
    const rect = sliderRef.current?.getBoundingClientRect();
    if (!rect?.width) return;

    let percent = (clientX - rect.left) / rect.width;
    percent = Math.max(0, Math.min(1, percent));
    scrubPercentRef.current = percent;

    if (progressBarRef.current) {
      progressBarRef.current.style.width = `${percent * 100}%`;
    }
    if (timeDisplayRef.current) {
      timeDisplayRef.current.textContent = formatTime(
        Math.round(percent * duration),
      );
    }
  };

  const handlePointerMoveHover = (e: React.PointerEvent<HTMLDivElement>) => {
    if (duration === 0 || isScrubbing) {
      if (hoverBadgeRef.current) hoverBadgeRef.current.style.opacity = "0";
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    let percent = (e.clientX - rect.left) / rect.width;
    percent = Math.max(0, Math.min(1, percent));

    if (hoverBadgeRef.current) {
      hoverBadgeRef.current.style.opacity = "1";
      hoverBadgeRef.current.style.left = `${percent * 100}%`;
      hoverBadgeRef.current.innerText = formatTime(
        Math.round(percent * duration),
      );
    }
  };

  const handlePointerLeaveHover = () => {
    if (hoverBadgeRef.current && !isScrubbing) {
      hoverBadgeRef.current.style.opacity = "0";
    }
  };

  return (
    <div className="group/scrubber flex w-full items-center gap-4 select-none">
      <span
        ref={timeDisplayRef}
        className="text-theme-accent w-14 text-right text-xs font-bold"
      >
        0:00
      </span>

      <div
        id="progress-bar-container"
        ref={sliderRef}
        role="slider"
        aria-label="Playback position"
        aria-valuemin={0}
        aria-valuemax={duration}
        aria-valuenow={0}
        aria-disabled={!canControl || duration <= 0}
        tabIndex={canControl && duration > 0 ? 0 : -1}
        className="group focus-visible:outline-theme-accent relative flex flex-1 cursor-pointer items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-4"
        onKeyDown={(event) => {
          if (!canControl || duration <= 0) return;
          const current =
            playerRef.current?.getCurrentTime?.() ??
            playerRef.current?.currentTime ??
            0;
          const steps: Record<string, number> = {
            ArrowLeft: -5,
            ArrowDown: -5,
            ArrowRight: 5,
            ArrowUp: 5,
            PageDown: -10,
            PageUp: 10,
          };
          const target =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? duration
                : event.key in steps
                  ? current + steps[event.key]
                  : null;
          if (target === null) return;
          event.preventDefault();
          event.stopPropagation();
          onSeekStart();
          onSeekEnd(Math.max(0, Math.min(duration, target)) / duration);
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMoveHover}
        onPointerLeave={handlePointerLeaveHover}
      >
        <div className="bg-theme-bg/80 border-theme-border/50 group/timeline relative h-4 w-full cursor-pointer overflow-hidden rounded-full border shadow-inner transition-all hover:h-5">
          <div
            ref={progressBarRef}
            className="from-theme-accent/80 to-theme-accent absolute top-0 left-0 h-full rounded-r-full bg-linear-to-r shadow-[0_0_12px_var(--color-theme-accent)] transition-transform duration-75"
            style={{
              width: "0%",
              transition: isScrubbing ? "none" : "width 100ms linear",
            }}
          />
        </div>

        <div
          ref={hoverBadgeRef}
          className="rounded-theme border-theme-accent/40 bg-theme-bg/95 text-theme-accent pointer-events-none absolute -top-10 z-10 -translate-x-1/2 border px-3 py-1.5 text-xs font-bold whitespace-nowrap opacity-0 shadow-[0_0_15px_rgba(0,0,0,0.8)] backdrop-blur-md transition-opacity"
        />
      </div>

      <span className="text-theme-accent w-14 text-left text-xs font-bold">
        {formatTime(Math.round(duration))}
      </span>
    </div>
  );
}
