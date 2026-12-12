import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MediaComposer } from "@/components/MediaComposer";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps only the current query's results when responses arrive out of order", async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<Response>();
  const results = (title: string) =>
    Response.json({ videos: [{ title, url: "https://youtu.be/example" }] });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(results("New song")),
  );
  render(<MediaComposer canSubmit sendCommand={vi.fn()} />);
  const input = screen.getByRole("textbox");
  for (const value of ["old", "new"]) {
    fireEvent.change(input, { target: { value } });
    await act(() => vi.advanceTimersByTimeAsync(600));
  }
  expect(screen.getByText("New song")).toBeInTheDocument();
  await act(async () => pending.resolve(results("Old song")));
  expect(screen.queryByText("Old song")).not.toBeInTheDocument();
  expect(screen.getByText("New song")).toBeInTheDocument();

  fireEvent.change(input, { target: { value: "third" } });
  expect(screen.queryByText("New song")).not.toBeInTheDocument();
});
