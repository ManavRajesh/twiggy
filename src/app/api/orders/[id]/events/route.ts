import { requireUser } from "@/core/auth/service";
import { isTerminalStatus } from "@/core/commerce/lifecycle";
import { getOrder, toOrderEvent } from "@/core/commerce/orders";
import { getDb } from "@/db";
import { handleRouteError } from "../../../_lib/http";

export const dynamic = "force-dynamic";

const MAX_SLEEP_MS = 5000;
const MIN_SLEEP_MS = 20;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function formatSseEvent(eventName: string, data: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const db = getDb();
    const user = await requireUser(request, db);
    const { id } = await context.params;

    // Verify ownership before opening the stream.
    const initialOrder = await getOrder(db, user.id, id);
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const closeStream = () => {
          if (!closed) {
            closed = true;
            try {
              controller.close();
            } catch {
              // Stream may already be closed by consumer disconnect.
            }
          }
        };

        const sendStatus = (order: typeof initialOrder) => {
          if (closed || request.signal.aborted) return;
          const payload = toOrderEvent(order);
          controller.enqueue(
            encoder.encode(formatSseEvent("status", payload)),
          );
        };

        try {
          let current = initialOrder;
          let lastStatus = current.status;
          sendStatus(current);

          if (isTerminalStatus(current.status)) {
            closeStream();
            return;
          }

          while (!request.signal.aborted && !closed) {
            const nextMs = current.next_transition_at
              ? new Date(current.next_transition_at).getTime() - Date.now()
              : MAX_SLEEP_MS;
            const waitMs = Math.max(
              MIN_SLEEP_MS,
              Math.min(nextMs + 25, MAX_SLEEP_MS),
            );

            await sleepWithAbort(waitMs, request.signal);
            if (request.signal.aborted || closed) {
              break;
            }

            current = await getOrder(db, user.id, id);
            if (current.status !== lastStatus) {
              lastStatus = current.status;
              sendStatus(current);
            }

            if (isTerminalStatus(current.status)) {
              break;
            }
          }
        } catch (err) {
          if (!closed && !request.signal.aborted) {
            controller.enqueue(
              encoder.encode(
                formatSseEvent("error", {
                  message:
                    err instanceof Error ? err.message : "Order stream error",
                }),
              ),
            );
          }
        } finally {
          closeStream();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
