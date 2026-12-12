import type { PlaylistItem, RoomState } from "./types";

export function queueAfterCurrent(
  room: RoomState,
  index: number,
  advance: boolean,
) {
  const { playlist, settings } = room;
  const current = playlist[index];
  const eligible = current.isTemporary
    ? playlist.filter((item) => item.id !== current.id)
    : playlist;
  const played = new Set(room.shufflePlayedIds);
  if (current.isTemporary) played.delete(current.id);
  else played.add(current.id);

  let choices: PlaylistItem[] = [];
  if (advance) {
    const pinned =
      room.nextMediaId && eligible.find((item) => item.id === room.nextMediaId);
    if (pinned) {
      choices = [pinned];
    } else if (settings.shuffle) {
      choices = eligible.filter((item) => !played.has(item.id));
      if (!choices.length && settings.looping) {
        played.clear();
        choices = eligible.filter((item) => item.id !== current.id);
        if (!choices.length) choices = eligible;
      }
    } else {
      const next =
        playlist[index + 1] ?? (settings.looping ? eligible[0] : undefined);
      if (next) choices = [next];
    }
  }
  return { eligible, played, choices };
}
