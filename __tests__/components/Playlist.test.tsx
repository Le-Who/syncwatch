import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import Playlist from "../../components/Playlist";
import { useStore } from "../../lib/store";
import ReactPlayer from "react-player";
import { normalizeRoomState } from "../../lib/types";
import { reduceCanonicalRoomEvent } from "../../lib/room-event-reducer";

const renderRow = vi.hoisted(() => vi.fn());
const drag = vi.hoisted(() => ({
  reorder: vi.fn() as (items: unknown[]) => void,
}));

vi.mock("react-player", () => ({
  default: {
    canPlay: vi.fn((url) => {
      return url.includes("youtube.com") || url.includes(".mp4");
    }),
  },
}));

vi.mock("motion/react", () => {
  return {
    motion: {
      div: ({ children, className, ...props }: any) => (
        <div className={className} {...props}>
          {children}
        </div>
      ),
    },
    Reorder: {
      Group: ({ children, className, onReorder }: any) => {
        drag.reorder = onReorder;
        return <ul className={className}>{children}</ul>;
      },
      Item: ({ children, className }: any) => {
        renderRow();
        return <li className={className}>{children}</li>;
      },
    },
  };
});

global.fetch = vi.fn();

describe("Playlist Component (Unit Tests)", () => {
  const mockSendCommand = vi.fn();

  function seed(count = 1, role: "owner" | "viewer" = "owner") {
    const room = normalizeRoomState({
      currentMediaId: "vid-1",
      participants: { "user-1": { role } },
      playlist: Array.from({ length: count }, (_, index) => ({
        id: `vid-${index + 1}`,
        title: `Test Video ${index + 1}`,
        provider: "YouTube",
        url: `https://youtube.com/watch?v=${index + 1}`,
        duration: 100,
        addedBy: "OwnerUser",
      })),
      playback: {
        status: "playing",
        basePosition: 10,
        baseTimestamp: Date.now(),
        rate: 1,
      },
    });
    useStore.setState({
      room,
      serverClockOffset: 0,
      participantId: "user-1",
      sendCommand: mockSendCommand,
    });
    return room;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    seed();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends the entire 500-item order within the command budget", () => {
    const { playlist } = seed(2);
    render(<Playlist />);
    const items = Array.from({ length: 500 }, () => ({
      ...playlist[0],
      id: crypto.randomUUID(),
    }));
    drag.reorder(items);
    expect(mockSendCommand).toHaveBeenCalledOnce();
    const [type, payload] = mockSendCommand.mock.calls[0];
    const envelope = {
      roomId: "watch",
      nonce: crypto.randomUUID(),
      clientSequence: 1,
      command: { type, payload },
    };
    expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThan(50_000);
    expect(type).toBe("reorder_playlist");
    expect(payload.playlist).toEqual(items.map(({ id }) => ({ id })));
  });

  it("keeps queue rows mounted without rerendering them for compact playback", () => {
    vi.useFakeTimers();
    const initial = seed(8, "viewer");
    function Room() {
      useStore((state) => state.room);
      return <Playlist />;
    }
    render(<Room />);
    expect(renderRow).toHaveBeenCalledTimes(initial.playlist.length);
    renderRow.mockClear();
    for (let i = 1; i <= 5; i++) {
      const room = useStore.getState().room!;
      const next = reduceCanonicalRoomEvent(
        { room, deliveryVersion: i },
        {
          type: "playback_updated",
          playback: {
            ...room.playback,
            mediaItemId: room.currentMediaId,
            sequence: room.sequence + 1,
            basePosition: 10 + i,
          },
          serverTime: Date.now(),
        },
      );
      act(() => useStore.setState({ room: next.room }));
    }
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByText("0:15 / 1:40")).toBeInTheDocument();
    expect(renderRow.mock.calls.length).toBe(0);
    act(() =>
      useStore.setState({ room: { ...initial, currentMediaId: "vid-2" } }),
    );
    expect(screen.getByText("Test Video 2").closest("li")).toHaveTextContent(
      "0:10 / 1:40",
    );
  });

  it("keeps the position label and bar on server time across clock corrections and pause", () => {
    vi.useFakeTimers();
    const room = seed();
    useStore.setState({ serverClockOffset: 5_000 });
    render(<Playlist />);
    const check = (seconds: number) => {
      expect(screen.getByText(`0:${seconds} / 1:40`)).toBeInTheDocument();
      expect(screen.getByRole("progressbar")).toHaveStyle({
        width: `${seconds}%`,
      });
    };
    check(15);
    act(() => vi.advanceTimersByTime(2_000));
    check(17);
    act(() => useStore.setState({ serverClockOffset: -5_000 }));
    check(10);
    act(() =>
      useStore.setState({
        room: {
          ...room,
          playback: { ...room.playback, status: "paused", basePosition: 20 },
        },
      }),
    );
    act(() => vi.advanceTimersByTime(8_000));
    check(20);
  });

  it("TC-UI-01: Renders the playlist and allows Owner to see 'Remove' and 'Input' elements", () => {
    render(<Playlist />);

    expect(
      screen.getByPlaceholderText(/YouTube URL or search/i),
    ).toBeInTheDocument();

    expect(screen.getByText("Test Video 1")).toBeInTheDocument();

    const removeBtn = screen.getByTitle("Remove");
    expect(removeBtn).toBeInTheDocument();
  });

  it("TC-UI-02: Allows viewers to add media but hides queue management controls", () => {
    seed(1, "viewer");

    render(<Playlist />);

    expect(
      screen.getByPlaceholderText(/YouTube URL or search/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /add next/i }),
    ).not.toBeInTheDocument();

    expect(screen.queryByTitle("Remove")).not.toBeInTheDocument();

    expect(screen.getByText("Test Video 1")).toBeInTheDocument();
  });

  it("TC-UI-03: Calls 'remove_item' command when trash icon is clicked", () => {
    render(<Playlist />);

    const removeBtn = screen.getByTitle("Remove");
    fireEvent.click(removeBtn);

    expect(mockSendCommand).toHaveBeenCalledWith("remove_item", {
      itemId: "vid-1",
    });
  });

  it("TC-UI-04: Submits a valid direct URL to 'add_item'", async () => {
    (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      {
        ok: true,
        json: async () => ({
          title: "Mocked Metadata Title",
          thumbnail: "http://thumb.jpg",
        }),
      },
    );

    render(<Playlist />);

    const input = screen.getByPlaceholderText(/YouTube URL or search/i);
    fireEvent.change(input, {
      target: { value: "https://example.com/video.mp4" },
    });

    const form = input.closest("form");
    expect(form).toBeInTheDocument();

    fireEvent.submit(form!);

    await waitFor(() => {
      expect(mockSendCommand).toHaveBeenCalledWith(
        "add_item",
        expect.objectContaining({
          url: "https://example.com/video.mp4",
          provider: "direct",
          title: "Mocked Metadata Title",
          insertMode: "end",
        }),
      );
    });
  });

  it("TC-UI-06: Adds media directly after current item when Add next is selected", async () => {
    (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      {
        ok: true,
        json: async () => ({
          title: "Next Metadata Title",
        }),
      },
    );

    render(<Playlist />);

    fireEvent.click(screen.getByRole("button", { name: /add next/i }));
    const input = screen.getByPlaceholderText(/YouTube URL or search/i);
    fireEvent.change(input, {
      target: { value: "https://example.com/next.mp4" },
    });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(mockSendCommand).toHaveBeenCalledWith(
        "add_item",
        expect.objectContaining({
          url: "https://example.com/next.mp4",
          insertMode: "next",
        }),
      );
    });
  });

  it("TC-UI-07: Sends queue management commands from playlist controls", () => {
    seed(2);
    vi.spyOn(window, "confirm").mockReturnValue(true);

    render(<Playlist />);

    fireEvent.click(screen.getByTitle("Set as next: Test Video 2"));
    expect(mockSendCommand).toHaveBeenCalledWith("set_next_item", {
      itemId: "vid-2",
    });

    fireEvent.click(screen.getByTitle("Mark temporary: Test Video 2"));
    expect(mockSendCommand).toHaveBeenCalledWith("toggle_item_temporary", {
      itemId: "vid-2",
    });

    fireEvent.click(screen.getByTitle("Shuffle playlist"));
    expect(mockSendCommand).toHaveBeenCalledWith("shuffle_playlist", {});

    fireEvent.click(screen.getByTitle("Clear playlist"));
    expect(mockSendCommand).toHaveBeenCalledWith("clear_playlist", {});
  });

  it("TC-UI-05: Shows an error when unsupported URLs are added", async () => {
    (ReactPlayer.canPlay as any).mockReturnValueOnce(false);

    render(<Playlist />);
    const input = screen.getByPlaceholderText(/YouTube URL or search/i);

    fireEvent.change(input, {
      target: { value: "https://unsupported.com/bad" },
    });

    const form = input.closest("form");
    fireEvent.submit(form!);

    await waitFor(() => {
      expect(
        screen.getByText("This URL is not supported by the player."),
      ).toBeInTheDocument();
    });

    expect(mockSendCommand).not.toHaveBeenCalled();
  });
});
