"use client";

import { DefaultChatTransport, type UIMessage } from "ai";
import { useChat } from "@ai-sdk/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";

type Profile = {
  address: string; city: string; diet: string;
  allergens: string[]; default_budget: number | null;
};
type Cart = {
  cart_id: string | null;
  restaurant: { id: string; name: string; city: string; is_open: boolean; flagged: boolean } | null;
  items: Array<{ dish_id: string; name: string; veg_type: string; spice_level: number; unit_price: number; qty: number; line_total: number }>;
  subtotal: number; eta_minutes: number;
};
type ToolRecord = {
  name: string; input: unknown; output_summary: string;
  duration_ms: number; is_error: boolean;
};
type Preview = {
  items: string[]; total: number; eta: number;
  address: string; expiresAt: number;
  reasons: string[]; summary: string;
};
type OrderEvent = {
  order_id: string; status: "PLACED"|"ACCEPTED"|"PREPARING"|"OUT_FOR_DELIVERY"|"DELIVERED"|"CANCELLED";
  remaining_eta_minutes: number; remaining_seconds: number;
  stage_timestamps: Record<string, string>;
};

const statuses = ["PLACED","ACCEPTED","PREPARING","OUT_FOR_DELIVERY","DELIVERED"] as const;
const suggestions = ["Something spicy under ₹300", "Veg dinner for two", "What's good in 30 minutes?"];
const cartToolNames = new Set(["add_to_cart","update_cart_item","clear_cart","place_order"]);

function textFromMessage(message: UIMessage) {
  return message.parts.filter(part => part.type === "text").map(part => part.text).join("");
}

function parsePreview(record: ToolRecord, address: string): Preview | null {
  if (record.name !== "preview_order" || record.is_error) return null;
  const text = record.output_summary;
  const totalMatch = text.match(/total ₹(\d+)/);
  const etaMatch = text.match(/ETA (\d+) min/);
  const beforeTotal = text.includes("): ") ? text.split("): ").slice(1).join("): ").split(" · total")[0] : "";
  const items = beforeTotal
    ? beforeTotal.split(" | ").map(item => item.replace(/^x\d+ · /, "").replace(/ · allergens.+$/, ""))
    : [];
  const reasons = [...text.matchAll(/(OVER_BUDGET|OVER_2000|OVER_REQUEST_CAP)/g)].map(match => match[1]!);
  return {
    items, total: totalMatch ? Number(totalMatch[1]) : 0,
    eta: etaMatch ? Number(etaMatch[1]) : 0,
    address, expiresAt: Date.now() + 5 * 60 * 1000,
    reasons, summary: text,
  };
}

function parsePlaced(record: ToolRecord) {
  if (record.name !== "place_order" || record.is_error) return null;
  const id = record.output_summary.match(/Order (\\S+) placed/)?.[1];
  const total = record.output_summary.match(/total ₹(\d+)/)?.[1];
  const eta = record.output_summary.match(/ETA (\d+) min/)?.[1];
  if (!id) return null;
  return { id, total: total ? Number(total) : 0, eta: eta ? Number(eta) : 0 };
}

function countdownText(expiresAt: number, now: number) {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function ToolTrace({ calls }: { calls: ToolRecord[] }) {
  const [open, setOpen] = useState(false);
  if (!calls.length) return null;
  return (
    <details className={`tool-trace ${open ? "open" : ""}`} open={open} onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
      <summary><span>{calls.length} tool call{calls.length === 1 ? "" : "s"}</span><span aria-hidden="true">{open ? "−" : "+"}</span></summary>
      <div className="tool-list">
        {calls.map((call, index) => (
          <div className={`tool-row ${call.is_error ? "error" : ""}`} key={`${call.name}-${index}`}>
            <div className="tool-row-head"><strong>{call.name}</strong><span>{call.duration_ms} ms</span></div>
            <div className="tool-one-line"><b>Input</b> {typeof call.input === "string" ? call.input : JSON.stringify(call.input).slice(0, 140)}</div>
            <div className="tool-one-line"><b>Output</b> {call.output_summary}</div>
          </div>
        ))}
      </div>
    </details>
  );
}

function CartPanel({ cart, sheetOpen, onClose, trackedOrderId }: { cart: Cart | null; sheetOpen: boolean; onClose: () => void; trackedOrderId: string | null }) {
  return (
    <aside className={`live-panel ${sheetOpen ? "sheet-open" : ""}`} aria-label="Live cart and order">
      <button className="sheet-close" onClick={onClose} aria-label="Close live panel">×</button>
      <div className="panel-heading"><div><span className="panel-kicker">Live</span><h2>Cart</h2></div><span className="live-dot" aria-label="Live updates">●</span></div>
      {!cart || cart.items.length === 0 ? (
        <div className="empty-cart"><div className="empty-cart-icon">○</div><h3>Your cart is waiting</h3><p>Ask Genie for something good.</p></div>
      ) : (
        <>
          <div className="restaurant-name">{cart.restaurant?.name || "Restaurant"}</div>
          <div className="cart-items">
            {cart.items.map(item => (
              <div className="cart-item" key={item.dish_id}>
                <div className="item-main"><div><strong>{item.name}</strong><div className="item-tags"><span>{item.veg_type}</span><span>spice {item.spice_level}/5</span></div></div><b>₹{item.line_total}</b></div>
                <div className="item-qty">Qty {item.qty} · ₹{item.unit_price} each</div>
              </div>
            ))}
          </div>
          <div className="cart-total"><span>Estimated total</span><strong>₹{cart.subtotal}</strong></div>
          <div className="eta-row"><span>ETA</span><strong>{cart.eta_minutes} min</strong></div>
        </>
      )}
      {trackedOrderId && <div className="desktop-tracking"><TrackingCard orderId={trackedOrderId} /></div>}
    </aside>
  );
}

function PreviewCard({ preview, onYes, onChange }: { preview: Preview; onYes: () => void; onChange: () => void }) {
  const [now, setNow] = useState(preview.expiresAt - 5 * 60 * 1000);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return (
    <article className="preview-card">
      <div className="preview-head"><div><span className="panel-kicker">Ready to order</span><h3>One last look</h3></div><span className="countdown" aria-label="Preview expires">{countdownText(preview.expiresAt, now)}</span></div>
      {preview.reasons.length > 0 && <div className="warning-banner">Extra confirmation: {preview.reasons.join(", ")}</div>}
      <div className="preview-items">{preview.items.map((item, index) => <div key={index}>{item}</div>)}</div>
      <div className="preview-address"><b>Deliver to</b><span>{preview.address}</span></div>
      <div className="preview-totals"><span>ETA {preview.eta} min</span><strong>₹{preview.total}</strong></div>
      <div className="preview-actions"><button className="button primary" onClick={onYes}>Yes, place order</button><button className="button secondary" onClick={onChange}>Change something</button></div>
    </article>
  );
}

function TrackingCard({ orderId }: { orderId: string }) {
  const [order, setOrder] = useState<OrderEvent | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let source: EventSource | null = null;
    let stopped = false;
    let reconnectTimer: number | undefined;
    const connect = () => {
      if (stopped) return;
      source = new EventSource(`/api/orders/${orderId}/events`);
      source.addEventListener("status", event => {
        try {
          const data = JSON.parse((event as MessageEvent).data) as OrderEvent;
          setOrder(data); setError("");
        } catch { setError("We couldn't update this order."); }
      });
      source.onerror = () => {
        source?.close();
        setError("Connection paused. Reconnecting...");
        reconnectTimer = window.setTimeout(connect, 2500);
      };
    };
    connect();
    return () => { stopped = true; source?.close(); if (reconnectTimer) clearTimeout(reconnectTimer); };
  }, [orderId]);
  const statusIndex = order ? statuses.indexOf(order.status as typeof statuses[number]) : 0;
  return (
    <article className="tracking-card">
      <div className="tracking-head"><div><span className="panel-kicker">Track order</span><h3>{order?.status === "CANCELLED" ? "Cancelled" : "On the way to dinner"}</h3></div><span>#{orderId.slice(-6)}</span></div>
      {error && <div className="warning-banner" role="status">{error}</div>}
      {order?.status === "CANCELLED" ? (
        <div className="cancelled">This order was cancelled.</div>
      ) : (
        <>
          <div className="progress" aria-label={`Order status ${order?.status || "PLACED"}`}>
            {statuses.map((status, index) => <div className={`progress-step ${index <= statusIndex ? "done" : ""}`} key={status}><span>{index + 1}</span><small>{status.replaceAll("_", " ")}</small></div>)}
          </div>
          <div className="tracking-eta"><span>Remaining ETA</span><strong>{order?.remaining_eta_minutes ?? "—"} min</strong></div>
        </>
      )}
    </article>
  );
}

export default function ChatPage() {
  const router = useRouter();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [cart, setCart] = useState<Cart | null>(null);
  const [conversationId, setConversationId] = useState("");
  const [input, setInput] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [placed, setPlaced] = useState<{ id: string; total: number; eta: number } | null>(null);
  const [trackedOrderId, setTrackedOrderId] = useState<string | null>(null);
  const [toolCallsByMessage, setToolCallsByMessage] = useState<Record<string, ToolRecord[]>>({});
  const [sheetOpen, setSheetOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const messageListRef = useRef<HTMLDivElement>(null);
  const followMessages = useRef(true);
  const currentTurnTools = useRef<ToolRecord[]>([]);
  const shouldStartTracking = useRef(false);

  const refreshCart = async () => {
    const response = await fetch("/api/cart", { credentials: "include" });
    if (response.ok) setCart(await response.json());
  };

  const transport = useMemo(() => new DefaultChatTransport<UIMessage>({
    api: "/api/chat",
    credentials: "include",
    fetch: (async (input, init) => {
      const response = await fetch(input, init);
      const id = response.headers.get("X-Conversation-Id");
      if (id) {
        setConversationId(id);
        window.history.replaceState({}, "", `/chat?conversation=${encodeURIComponent(id)}`);
      }
      return response;
    }) as typeof fetch,
  }), []);

  const { messages, sendMessage, status, error, setMessages, clearError } = useChat({
    id: conversationId || undefined,
    transport,
    onData: (part) => {
      if (typeof part !== "object" || part === null || !("type" in part)) return;
      if (part.type !== "data-tool-call" || !("data" in part)) return;
      const record = part.data as ToolRecord;
      currentTurnTools.current = [...currentTurnTools.current.filter(item => item.name !== record.name || item.output_summary !== record.output_summary), record];
      if (cartToolNames.has(record.name)) void refreshCart();
      if (record.name === "preview_order") {
        const next = parsePreview(record, profile?.address || "Profile address");
        if (next) setPreview(next);
      }
      if (record.name === "place_order") {
        const next = parsePlaced(record);
        if (next) {
          setPlaced(next);
          setTrackedOrderId(next.id);
          shouldStartTracking.current = true;
        }
      }
    },
    onFinish: ({ message }) => {
      const calls = [...currentTurnTools.current];
      if (calls.length) setToolCallsByMessage(previous => ({ ...previous, [message.id]: calls }));
      const place = calls.map(parsePlaced).find(Boolean);
      if (place) {
        setMessages(previous => previous.map(item => item.id === message.id ? {
          ...item,
          parts: [{ type: "text", text: `Order placed — ₹${place.total}, ETA ${place.eta} min. Track your order below.` }],
        } : item));
      }
      currentTurnTools.current = [];
    },
  });

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("conversation");
    if (requested) {
      window.setTimeout(() => setConversationId(requested), 0);
    }
  }, []);

  useEffect(() => {
    fetch("/api/profile", { credentials: "include" }).then(async response => {
      if (response.status === 401) { router.replace("/login"); return; }
      if (!response.ok) throw new Error("profile unavailable");
      const body = await response.json();
      setProfile(body.profile);
    }).catch(() => router.replace("/login"));
  }, [router]);

  useEffect(() => {
    fetch("/api/cart", { credentials: "include" })
      .then(async response => {
        if (response.ok) setCart(await response.json());
      });
  }, []);

  useEffect(() => {
    if (!conversationId) return;
    fetch(`/api/chat/${conversationId}`, { credentials: "include" }).then(async response => {
      if (!response.ok) return;
      const body = await response.json();
      const restored: UIMessage[] = body.messages
        .filter((message: { role: string }) => message.role === "user" || message.role === "assistant")
        .map((message: { id: string; role: "user"|"assistant"; content: string; tool_calls: ToolRecord[]|null }) => ({
          id: message.id, role: message.role,
          parts: [{ type: "text", text: message.content }],
        }));
      setMessages(restored);
      const callsMap: Record<string, ToolRecord[]> = {};
      for (const message of body.messages) {
        if (message.role === "assistant" && message.tool_calls?.length) callsMap[message.id] = message.tool_calls;
      }
      setToolCallsByMessage(callsMap);
      const allCalls = body.messages.flatMap((message: { tool_calls: ToolRecord[] | null }) => message.tool_calls || []);
      const previewCall = [...allCalls].reverse().find((call: ToolRecord) => call.name === "preview_order" && !call.is_error);
      if (previewCall) {
        const nextPreview = parsePreview(previewCall, profile?.address || "Profile address");
        if (nextPreview) setPreview(nextPreview);
      }
      const placedCall = [...allCalls].reverse().find((call: ToolRecord) => call.name === "place_order" && !call.is_error);
      if (placedCall) {
        const nextPlaced = parsePlaced(placedCall);
        if (nextPlaced) { setPlaced(nextPlaced); setTrackedOrderId(nextPlaced.id); }
      }
    });
  }, [conversationId, setMessages, profile]);

  async function send(text: string) {
    const value = text.trim();
    if (!value || status === "submitted" || status === "streaming") return;
    setPreview(null);
    clearError();
    await sendMessage({ text: value }, { body: { conversationId: conversationId || undefined, message: value } });
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const value = input; setInput(""); void send(value);
  }

  function newChat() {
    setMessages([]); setConversationId(""); setPreview(null); setPlaced(null); setTrackedOrderId(null); setToolCallsByMessage({});
    window.history.replaceState({}, "", "/chat");
  }

  const errorText = error?.message || "";
  const isRateLimited = /429|rate.?limit|quota|resource_exhausted/i.test(errorText);
  const isUnavailable = errorText.includes("LLM_UNAVAILABLE") || errorText.toLowerCase().includes("unavailable");

  useEffect(() => {
    const messageList = messageListRef.current;
    if (messageList && followMessages.current) {
      messageList.scrollTop = messageList.scrollHeight;
    }
  }, [messages, status]);

  if (!profile) return <main className="chat-loading">Getting your table ready...</main>;

  return (
    <main className="chat-shell">
      <header className="chat-topbar">
        <Link className="brand" href="/"><span className="brand-mark">G</span> Genie</Link>
        <div className="constraint-chips" aria-label="Active food constraints">
          <Link href="/profile" title="Edit profile"><span>{profile.diet}</span></Link>
          {profile.allergens.map(allergen => <Link href="/profile" key={allergen}><span>{allergen.replace("_", " ")}</span></Link>)}
          {profile.default_budget && <Link href="/profile"><span>₹{profile.default_budget} budget</span></Link>}
        </div>
        <button className="button secondary new-chat" onClick={newChat}>New chat</button>
      </header>

      <section className="chat-layout">
        <div className="conversation">
          <div
            ref={messageListRef}
            className="message-list"
            aria-live="polite"
            onScroll={(event) => {
              const element = event.currentTarget;
              followMessages.current =
                element.scrollHeight - element.scrollTop - element.clientHeight < 120;
            }}
          >
            {messages.length === 0 ? (
              <div className="empty-state">
                <span className="eyebrow">What are you craving?</span>
                <h1 className="display">Let&apos;s find dinner.</h1>
                <p>Tell me a dish, craving, budget, or how quickly you need it.</p>
                <div className="suggestions">{suggestions.map(suggestion => <button key={suggestion} onClick={() => send(suggestion)}>{suggestion}</button>)}</div>
              </div>
            ) : messages.map(message => (
              <article className={`message ${message.role}`} key={message.id}>
                <div className="message-author">{message.role === "user" ? "You" : "Genie"}</div>
                <div className="message-bubble">{textFromMessage(message)}</div>
                {message.role === "assistant" && <ToolTrace calls={toolCallsByMessage[message.id] || []} />}
              </article>
            ))}
            {status === "submitted" && <div className="message assistant"><div className="message-author">Genie</div><div className="thinking"><i/><i/><i/></div></div>}
            {preview && <PreviewCard preview={preview} onYes={() => send("yes")} onChange={() => inputRef.current?.focus()} />}
            {placed && trackedOrderId && <div className="chat-confirmation"><strong>Order placed</strong><span>₹{placed.total} · ETA {placed.eta} min · Track your order below</span></div>}
          </div>

          {error && (
            <div className={`chat-error ${isRateLimited ? "rate" : ""}`} role="alert">
              {isRateLimited ? "Genie is at its provider request limit. Please wait about a minute, then retry." : isUnavailable ? "LLM unavailable right now." : "Genie hit a snag."}
              <button onClick={() => {
                clearError();
                const lastUser = [...messages].reverse().find(message => message.role === "user");
                if (!lastUser) return;
                const retryText = textFromMessage(lastUser);
                const lastAssistantIndex = messages.findLastIndex(message => message.role === "assistant");
                setMessages(messages.slice(0, lastAssistantIndex >= 0 ? lastAssistantIndex + 1 : 0));
                if (retryText) void send(retryText);
              }}>Retry</button>
            </div>
          )}

          <form className="composer" onSubmit={submit}>
            <input ref={inputRef} value={input} onChange={event => setInput(event.target.value)} placeholder="Ask for something good..." aria-label="Message Genie" />
            <button className="send-button" type="submit" disabled={!input.trim() || status === "submitted" || status === "streaming"} aria-label="Send message">↑</button>
          </form>
        </div>

        <CartPanel cart={cart} sheetOpen={sheetOpen} onClose={() => setSheetOpen(false)} trackedOrderId={trackedOrderId} />
        {trackedOrderId && <div className="mobile-tracking"><TrackingCard orderId={trackedOrderId} /></div>}
        <button className="mobile-panel-button" onClick={() => setSheetOpen(true)}>Cart · ₹{cart?.subtotal ?? 0}</button>
      </section>
    </main>
  );
}
