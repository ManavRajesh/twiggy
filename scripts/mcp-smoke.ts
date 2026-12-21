import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function extractJson(result: unknown): Record<string, unknown> {
  const r = result as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
  };
  if (r.isError) {
    throw new Error(
      `Tool returned error: ${JSON.stringify(r.structuredContent ?? r.content)}`,
    );
  }
  if (!r.structuredContent) {
    throw new Error("Missing structuredContent in tool response");
  }
  return r.structuredContent;
}

async function main() {
  const baseUrl = (
    process.argv[2] ??
    process.env.BASE_URL ??
    "http://127.0.0.1:3000"
  ).replace(/\/+$/, "");

  console.log(`Target BASE_URL: ${baseUrl}`);

  const tokenRes = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 1000,
    }),
  });

  if (!tokenRes.ok) {
    const body = await tokenRes.text();
    throw new Error(
      `POST /api/eval/token failed (${tokenRes.status}): ${body}`,
    );
  }

  const { token } = (await tokenRes.json()) as { token: string };
  console.log("Obtained eval bearer token.");

  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  const client = new Client({ name: "twiggy-mcp-smoke", version: "0.1.0" });

  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    console.log(
      `Connected! Tools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`,
    );

    const search = extractJson(
      await client.callTool({
        name: "search_restaurants",
        arguments: { limit: 3 },
      }),
    ) as {
      restaurants: Array<{
        id: string;
        matching_dishes: Array<{ id: string; price: number }>;
      }>;
    };
    const firstRestaurant = search.restaurants[0];
    if (!firstRestaurant) {
      throw new Error("search_restaurants returned no restaurants");
    }
    console.log(`search_restaurants -> ${firstRestaurant.id}`);

    const menu = extractJson(
      await client.callTool({
        name: "get_menu",
        arguments: { restaurant_id: firstRestaurant.id },
      }),
    ) as { dishes: Array<{ id: string; name: string; price: number }> };
    const firstDish = menu.dishes[0];
    if (!firstDish) {
      throw new Error(`get_menu(${firstRestaurant.id}) returned no dishes`);
    }
    console.log(`get_menu -> ${firstDish.id} (${firstDish.name})`);

    const added = extractJson(
      await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: firstDish.id, qty: 1 },
      }),
    ) as { subtotal: number };
    console.log(`add_to_cart -> subtotal ₹${added.subtotal}`);

    const cart = extractJson(
      await client.callTool({ name: "view_cart", arguments: {} }),
    ) as { items: unknown[]; subtotal: number; eta_minutes: number };
    console.log(
      `view_cart -> ${cart.items.length} item(s), subtotal ₹${cart.subtotal}, ETA ${cart.eta_minutes} min`,
    );

    const preview = extractJson(
      await client.callTool({ name: "preview_order", arguments: {} }),
    ) as {
      confirmation_id: string;
      total: number;
      requires_extra_confirmation: boolean;
    };
    console.log(
      `preview_order -> ${preview.confirmation_id}, total ₹${preview.total}, extra=${preview.requires_extra_confirmation}`,
    );

    const placed = extractJson(
      await client.callTool({
        name: "place_order",
        arguments: {
          confirmation_id: preview.confirmation_id,
          acknowledge_extra: preview.requires_extra_confirmation,
        },
      }),
    ) as { id: string; status: string };
    console.log(`place_order -> ${placed.id} (${placed.status})`);

    const tracked = extractJson(
      await client.callTool({
        name: "track_order",
        arguments: { order_id: placed.id },
      }),
    ) as { id: string; status: string; remaining_eta_minutes: number };
    console.log(
      `track_order -> ${tracked.id} (${tracked.status}, remaining ETA ${tracked.remaining_eta_minutes} min)`,
    );

    console.log("MCP smoke test PASSED.");
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error("MCP smoke test FAILED:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
