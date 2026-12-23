import "dotenv/config";
import readline from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { runGenieTurn } from "../src/core/agent/genie";
import { resolveLlmConfig } from "../src/core/agent/provider";
import { signupUser } from "../src/core/auth/service";
import { allergenSchema, dietSchema } from "../src/core/data/schemas";
import { normalizeAllergens } from "../src/core/domain/allergens";
import { getDb, schema, type TwiggyDb } from "../src/db";
import { seedCatalog } from "../src/db/seed";

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token?.startsWith("--") && i + 1 < argv.length) {
      args[token.slice(2)] = argv[++i]!;
    }
  }
  return args;
}

async function openDatabase(): Promise<{ db: TwiggyDb; close: () => Promise<void> }> {
  if (process.env.DATABASE_URL) {
    return {
      db: getDb(),
      close: async () => {},
    };
  }

  console.log("[chat-cli] DATABASE_URL unset; booting in-memory PGlite with seeded catalog.");
  const pglite = new PGlite();
  const migrationsDir = path.resolve(process.cwd(), "drizzle");
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sqlText = await readFile(path.join(migrationsDir, file), "utf8");
    for (const stmt of sqlText
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean)) {
      await pglite.exec(stmt);
    }
  }
  const db = drizzle(pglite, { schema }) as unknown as TwiggyDb;
  await seedCatalog(db);
  return {
    db,
    close: async () => {
      await pglite.close();
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const diet = dietSchema.parse(args.diet ?? "veg");
  const city = args.city ?? "Bengaluru";
  const budget = args.budget ? Number(args.budget) : 400;
  const rawAllergens = args.allergens
    ? args.allergens.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const { normalized, unknown } = normalizeAllergens(rawAllergens);
  if (unknown.length > 0) {
    throw new Error(`Unknown allergen(s): ${unknown.join(", ")}`);
  }
  const allergens = normalized.map((a) => allergenSchema.parse(a));

  const llm = resolveLlmConfig();
  console.log(`[chat-cli] Provider=${llm.provider} Model=${llm.modelId}`);

  const { db, close } = await openDatabase();

  // Sequential FIFO line queue so pasted/piped multi-line inputs are never dropped
  // and each turn finishes completely before the next line is processed.
  const rl = readline.createInterface({ input, output, crlfDelay: Infinity });
  const queue: string[] = [];
  let inputClosed = false;
  let notify: (() => void) | null = null;

  rl.on("line", (line) => {
    queue.push(line);
    if (notify) {
      const wake = notify;
      notify = null;
      wake();
    }
  });
  rl.on("close", () => {
    inputClosed = true;
    if (notify) {
      const wake = notify;
      notify = null;
      wake();
    }
  });

  const nextLine = async (): Promise<string | null> => {
    while (queue.length === 0) {
      if (inputClosed) {
        return null;
      }
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
    return queue.shift() ?? null;
  };

  try {
    const user = await signupUser(db, {
      email: `cli-${Date.now()}@twiggy.local`,
      password: "cli-session-password-123",
      name: "CLI User",
      city,
      diet,
      allergens,
      default_budget: budget,
    });

    console.log(
      `[chat-cli] Profile: city=${city}, diet=${diet}, allergens=[${allergens.join(", ")}], budget=₹${budget}`,
    );
    console.log("Type your message (or 'exit' to quit).\n");

    let conversationId: string | undefined;

    while (true) {
      if (input.isTTY) {
        output.write("You> ");
      }
      const line = await nextLine();
      if (line === null) {
        break;
      }
      const message = line.trim();
      if (!message || message.toLowerCase() === "exit") {
        if (message.toLowerCase() === "exit") {
          break;
        }
        continue;
      }

      if (!input.isTTY) {
        console.log(`You> ${message}`);
      }

      const turn = await runGenieTurn({
        db,
        userId: user.user.id,
        conversationId,
        message,
        rateLimit: false,
      });
      conversationId = turn.conversationId;

      const reader = turn.stream.getReader();
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      } finally {
        reader.releaseLock();
      }

      const done = await turn.completion;
      console.log(
        `  [provider] ${done.provider}/${done.model}${done.fallbackUsed ? " (fallback)" : ""}`,
      );
      if (done.toolCalls.length > 0) {
        for (const tc of done.toolCalls) {
          console.log(
            `  [tool] ${tc.name}(${JSON.stringify(tc.input)}) -> ${tc.is_error ? "ERROR " : ""}${tc.output_summary} (${tc.duration_ms}ms)`,
          );
        }
      }
      console.log(`Genie> ${done.assistantText}\n`);
    }
  } finally {
    rl.close();
    await close();
  }
}

main().catch((err) => {
  console.error("chat-cli failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
