import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDB } from "../../config/db.js";

/**
 * AI product recommendations — mounted at `/api/ai`.
 *
 * The browser never talks to the AI provider: it sends a natural-language
 * query here, this server injects the CURRENT marketplace catalogue, the model
 * picks matches, and the response is validated against the database before it
 * is returned. That means:
 *   - the AI key stays in backend environment variables only,
 *   - the model can only ever return ids of real, APPROVED products,
 *   - a provider outage degrades to a clear, actionable error instead of a
 *     broken page.
 *
 * Supported providers (whichever key is configured):
 *   OPENAI_API_KEY  -> OpenAI chat completions
 *   GEMINI_API_KEY  -> Google Gemini generateContent
 * If neither is set the endpoint answers 503 with code
 * `AI_NOT_CONFIGURED`, which the client renders as a friendly message.
 */
const router = Router();

const MAX_QUERY_LENGTH = 400;
const MAX_CATALOGUE = 60;
const MAX_RECOMMENDATIONS = 8;
const REQUEST_TIMEOUT_MS = 20_000;

interface CatalogueEntry {
  id: string;
  title: string;
  category: string;
  price: number;
  tags: string[];
}

interface PublicProductDoc {
  _id: ObjectId;
  title: string;
  description?: string;
  category: string;
  price: number;
  tags?: string[];
  sellerId: string;
  averageRating?: number;
  totalSales?: number;
}

function clampLimit(raw: unknown): number {
  const value = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) return 4;
  return Math.min(MAX_RECOMMENDATIONS, Math.floor(value));
}

function providerName(): "openai" | "gemini" | null {
  if (process.env.OPENAI_API_KEY) return "openai";
  if (process.env.GEMINI_API_KEY) return "gemini";
  return null;
}

/**
 * Builds a compact catalogue of APPROVED products to hand to the model.
 * Descriptions are truncated so a large catalogue cannot blow the token budget.
 */
async function loadCatalogue(): Promise<CatalogueEntry[]> {
  const rows = await getDB()
    .collection<PublicProductDoc>("product")
    .find(
      { status: "approved" },
      {
        projection: {
          title: 1,
          description: 1,
          category: 1,
          price: 1,
          tags: 1,
          averageRating: 1,
          totalSales: 1,
        },
      }
    )
    .sort({ totalSales: -1, averageRating: -1, createdAt: -1 })
    .limit(MAX_CATALOGUE)
    .toArray();

  return rows.map((row) => ({
    id: String(row._id),
    title: row.title,
    category: row.category,
    price: row.price,
    tags: Array.isArray(row.tags) ? row.tags.slice(0, 8) : [],
  }));
}

function buildSystemPrompt(): string {
  return [
    "You are the product discovery assistant for PixelMart, a digital product",
    "marketplace selling website templates, UI kits, source code, graphics,",
    "illustrations, e-books and presentation templates.",
    "",
    "Given a user query and a JSON catalogue of products, reply with ONLY a",
    "compact JSON object of the shape:",
    '{"recommendations":[{"id":"<exact id from catalogue>","reason":"<max 120 chars>"}]}',
    "",
    `Choose at most ${MAX_RECOMMENDATIONS} products. Only use ids that appear`,
    "verbatim in the catalogue. Order them best-fit first. If nothing matches,",
    'return {"recommendations":[]}. Never invent ids or products.',
  ].join("\n");
}

async function callOpenAI(
  query: string,
  catalogue: CatalogueEntry[]
): Promise<string[]> {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildSystemPrompt() },
        {
          role: "user",
          content: `Query: ${query}\n\nCatalogue:\n${JSON.stringify(catalogue)}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `OpenAI request failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`
    );
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  return extractIds(data.choices?.[0]?.message?.content ?? "");
}

async function callGemini(
  query: string,
  catalogue: CatalogueEntry[]
): Promise<string[]> {
  const model = process.env.GEMINI_MODEL || "gemini-1.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": process.env.GEMINI_API_KEY as string,
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            {
              text: `${buildSystemPrompt()}\n\nQuery: ${query}\n\nCatalogue:\n${JSON.stringify(catalogue)}`,
            },
          ],
        },
      ],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Gemini request failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`
    );
  }

  const data = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };

  const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  return extractIds(text);
}

/**
 * Parses the model's JSON payload defensively and returns only the id strings.
 * Models occasionally wrap output in code fences, so those are stripped first.
 */
function extractIds(raw: string): string[] {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Fall back to any 24-char hex id found in the text.
    return cleaned.match(/[a-fA-F0-9]{24}/g) ?? [];
  }

  if (Array.isArray(parsed)) {
    return parsed
      .map((entry) =>
        typeof entry === "string"
          ? entry
          : typeof entry === "object" && entry !== null
            ? String((entry as { id?: unknown }).id ?? "")
            : ""
      )
      .filter(Boolean);
  }

  if (typeof parsed === "object" && parsed !== null) {
    const list = (parsed as { recommendations?: unknown }).recommendations;
    if (Array.isArray(list)) {
      return list
        .map((entry) =>
          typeof entry === "object" && entry !== null
            ? String((entry as { id?: unknown }).id ?? "")
            : ""
        )
        .filter(Boolean);
    }
  }

  return [];
}

// ---------------------------------------------------------------------------
// POST /api/ai/recommend
//   body: { query: string, limit?: number }
//
// Public on purpose: guests use it from the home page hero, and it only ever
// returns fields already exposed by the public product API. It is still
// bounded (400-char query, 8 results, 60-product catalogue, 20s timeout).
// ---------------------------------------------------------------------------
router.post("/recommend", async (req, res, next) => {
  try {
    const provider = providerName();

    if (!provider) {
      return res.status(503).json({
        success: false,
        code: "AI_NOT_CONFIGURED",
        message:
          "AI recommendations are not configured on the server yet. Add OPENAI_API_KEY or GEMINI_API_KEY to enable them.",
      });
    }

    const rawQuery = req.body?.query;
    if (typeof rawQuery !== "string" || !rawQuery.trim()) {
      return res.status(400).json({
        success: false,
        message: "Please describe what you are looking for.",
      });
    }

    const query = rawQuery.trim().slice(0, MAX_QUERY_LENGTH);
    const limit = clampLimit(req.body?.limit);

    // The catalogue comes from the database, not the client — the model only
    // ever sees products that are actually approved and purchasable.
    const catalogue = await loadCatalogue();

    if (catalogue.length === 0) {
      return res.json({
        success: true,
        provider,
        recommendations: [],
        message: "There are no approved products to recommend yet.",
      });
    }

    let ids: string[];
    try {
      ids =
        provider === "openai"
          ? await callOpenAI(query, catalogue)
          : await callGemini(query, catalogue);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown AI provider error";
      console.error("[ai] recommendation failed:", message);

      // Never leak the provider response/keys to the browser.
      return res.status(502).json({
        success: false,
        code: "AI_PROVIDER_ERROR",
        message:
          "The AI service could not process that request. Please try again in a moment.",
      });
    }

    // Validate against the catalogue: only real ids, deduplicated, capped.
    const allowed = new Set(catalogue.map((entry) => entry.id));
    const validIds = Array.from(new Set(ids))
      .filter((id) => allowed.has(id))
      .slice(0, limit);

    if (validIds.length === 0) {
      return res.json({
        success: true,
        provider,
        recommendations: [],
        message:
          "No close matches found. Try different keywords or browse Explore Products.",
      });
    }

    const products = await getDB()
      .collection<PublicProductDoc>("product")
      .find(
        {
          _id: { $in: validIds.map((id) => new ObjectId(id)) },
          status: "approved",
        },
        {
          projection: {
            title: 1,
            category: 1,
            price: 1,
            image: 1,
            tags: 1,
            averageRating: 1,
            reviewCount: 1,
            sellerId: 1,
            totalSales: 1,
          },
        }
      )
      .toArray();

    // Preserve the model's ranking.
    const byId = new Map(products.map((product) => [String(product._id), product]));
    const ordered = validIds
      .map((id) => byId.get(id))
      .filter((product): product is PublicProductDoc => Boolean(product));

    return res.json({
      success: true,
      provider,
      query,
      recommendations: ordered.map((product) => ({
        _id: String(product._id),
        title: product.title,
        category: product.category,
        price: product.price,
        image: (product as { image?: string | null }).image ?? null,
        tags: Array.isArray(product.tags) ? product.tags : [],
        averageRating: product.averageRating ?? 0,
        reviewCount: (product as { reviewCount?: number }).reviewCount ?? 0,
        sellerId: product.sellerId,
        totalSales: product.totalSales ?? 0,
      })),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
