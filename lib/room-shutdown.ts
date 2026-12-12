const inflight = new Set<Promise<unknown>>();
let draining = false;

export function assertAcceptingMutations() {
  if (draining) throw new Error("Room server is shutting down");
}

export function guardMutation<A extends unknown[], R>(
  operation: (...args: A) => Promise<R>,
) {
  return async (...args: A): Promise<R> => {
    assertAcceptingMutations();
    const pending = operation(...args);
    inflight.add(pending);
    try {
      return await pending;
    } finally {
      inflight.delete(pending);
    }
  };
}

export async function stopRoomMutations() {
  draining = true;
  await Promise.allSettled(inflight);
}
