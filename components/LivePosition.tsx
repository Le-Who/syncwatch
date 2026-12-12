"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useStore } from "@/lib/store";

interface LivePositionProps {
  duration: number;
  children: (position: number) => ReactNode;
}

export function LivePosition({ duration, children }: LivePositionProps) {
  const playback = useStore((state) => state.room?.playback);
  const offset = useStore((state) => state.serverClockOffset);
  const playing = playback?.status === "playing";
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!playing) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [playing]);

  if (!playback) return null;
  const elapsed = playing
    ? Math.max(0, now + offset - playback.baseTimestamp) / 1000
    : 0;
  const position = playback.basePosition + elapsed * playback.rate;
  return children(Math.max(0, Math.min(position, duration)));
}
