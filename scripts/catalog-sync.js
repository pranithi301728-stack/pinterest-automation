import fs from "fs";
import path from "path";
import { google } from "googleapis";

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REFRESH_TOKEN,
  SHEET_ID,
  GEMINI_API_KEY,
  SITE_CONFIG_PATH = "site-config.json",
  SITE_BASE_URL = "https://cloudflare-pages.pranithi301728.workers.dev/",
} = process.env;

const BASE_URL = SITE_BASE_URL.replace(/\/$/, "");

const MAX_KEYWORD_LENGTH = 38;
const MAX_ANGLE_LENGTH = 70;

// Topic_ID -> Pinterest board name and landing page on your site
const TOPIC_MAP = {
  "tax-prep-checklists": {
    board_name: "Tax Prep Checklists",
    landing_page_url: `${BASE_URL}/assets/tax-prep-checklists/`,
  },
  "small-business-bookkeeping": {
    board_name: "Small Business Bookkeeping",
    landing_page_url: `${BASE_URL}/assets/small-business-bookkeeping/`,
  },
  "freelance-expense-trackers": {
    board_name: "Freelance Expense Trackers",
    landing_page_url: `${BASE_URL}/assets/freelance-expense-trackers/`,
  },
  "tax-deduction-spreadsheets": {
    board_name: "Tax Deduction Spreadsheets",
    landing_page_url: `${BASE_URL}/assets/tax-deduction-spreadsheets/`,
  },
  "budget-cash-flow": {
    board_name: "Personal Budget & Cash Flow",
    landing_page_url: `${BASE_URL}/assets/budget-cash-flow/`,
  },
};

const TOPICS = Object.keys(TOPIC_MAP);

const DEFAULT_FREE = {
  product_title: "SheetCraft Starter Money Tracker",
  cta_url: "https://payhip.com/b/hPL68",
};

function parsePrice(priceStr = "") {
  const num = parseFloat(String(priceStr).replace(/[^0-9.]/g, ""));
  return Number.isNaN(num) ? 0 : num;
}

// "KW-031" -> 31. Returns 0 if there is no number.
function idNumber(id) {
  const n = parseInt(String(id || "").replace(/\D/g, ""), 10);
  return Number.isNaN(n) ? 0 : n;
}

// Cuts text at a whole word so nothing is cut in the middle of a word.
function truncateAtWord(str, maxLen) {
  const text = String(str || "").trim();
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).replace(/[\s,:;\-]+$/, "");
}

function withoutPrice(product) {
  const { price_num, ...rest } = product;
  return rest;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function generateKeywordsWithGemini(product, boardInfo) {
  const prompt = `
You are a Pinterest SEO & conversion strategist specializing in Google Sheets templates, tax prep, bookkeeping, and personal finance.
Generate 10 high-save, high-click Pinterest topic ideas for this product:

- Product Name: ${product.product_title}
- Core Benefit / Angle: ${product.decision_angle}
- Price: ${product.price_usd}
- Target Buyer: ${product.target_buyer || "Freelancers, solo founders & everyday budgeters"}
- Topic Category: ${product.topic_id}
- Pinterest Board: ${boardInfo.board_name}

Rules:
1. "keyword": Write a crisp, high-intent Pinterest search phrase (2 to 5 words max, max ${MAX_KEYWORD_LENGTH} characters, Title Case, no hashtags) that fits cleanly inside a pin headline (e.g., "Freelance Tax Write-Offs", "1099 Expense Tracker", "Monthly Cash Flow Sheet").
2. Emphasize SAVE-WORTHY angles: checklists, deduction lists, tax deadlines, category breakdowns, and formula shortcuts people bookmark for later.
3. "decision_angle": Write 1 punchy, specific sentence (max ${MAX_ANGLE_LENGTH} characters) highlighting a concrete benefit or curiosity hook that makes viewers save the pin or click to copy the Google Sheet.
4. "seasonal_trend_tag": Use a short tag like "Tax Season", "Year-End Prep", "Quarterly Taxes", "Monthly Reset", or "Evergreen".
5. Return ONLY valid JSON: an array of 10 objects with keys "keyword", "decision_angle", and "seasonal_trend_tag".
`.trim();

  const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const maxAttempts = 4;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(geminiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    });

    if (res.ok) {
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
      // Throws if the AI returned broken JSON. The caller catches that.
      const parsed = JSON.parse(rawText);
      return Array.isArray(parsed) ? parsed : [];
    }

    const errText = await res.text();
    const isRetryable = [429, 500, 502, 503, 504].includes(res.status);

    if (!isRetryable || attempt === maxAttempts) {
      throw new Error(`Gemini API error (${res.status}): ${errText}`);
    }

    const waitMs = attempt * 3000;
    console.warn(
      `Gemini returned ${res.status} on attempt ${attempt}/${maxAttempts}; retrying in ${waitMs / 1000}s...`
    );
    await sleep(waitMs);
  }

  return [];
}

async function main() {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN || !SHEET_ID || !GEMINI_API_KEY) {
    throw new Error("Missing required environment variables (Google credentials, SHEET_ID, GEMINI_API_KEY).");
  }

  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
  const sheets = google.sheets({ version: "v4", auth });

  // 1. Read Products (row 2 onward) and existing Keywords
  const [prodRes, kwRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Products!A2:Q" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Keywords!A2:G" }),
  ]);
  const rows = prodRes.data.values || [];
  const existingKwRows = kwRes.data.values || [];

  // Next keyword number = highest existing number + 1. Safe even if rows were deleted.
  let nextKwNum = existingKwRows.reduce((max, r) => Math.max(max, idNumber(r[0])), 0) + 1;

  const seenKeywords = new Set(
    existingKwRows.map((r) => String(r[1] || "").trim().toLowerCase()).filter(Boolean)
  );

  const liveProducts = [];
  const newKeywordRows = [];
  const doneFlagUpdates = [];
  let geminiFailures = 0;

  // 2. Go through each LIVE product
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const sheetRowNum = i + 2;
    const status = String(row[5] || "").trim().toUpperCase();
    const payhipUrl = String(row[12] || "").trim();

    if (status !== "LIVE" || !payhipUrl.startsWith("http")) continue;

    const priceStr = String(row[7] || "$0.00").trim();
    const orderNum = parseInt(row[15], 10);
    const topicId = String(row[10] || "").trim().toLowerCase();
    const kwDone = String(row[11] || "FALSE").trim().toUpperCase() === "TRUE";

    const product = {
      product_id: String(row[0] || "").trim(),
      product_title: String(row[1] || "").trim(),
      decision_angle: String(row[2] || "").trim(),
      price_usd: priceStr,
      price_num: parsePrice(priceStr),
      topic_id: topicId,
      cta_url: payhipUrl,
      card_badge: String(row[13] || "").trim(),
      launch_month: String(row[14] || "").trim(),
      display_order: Number.isNaN(orderNum) ? 999 : orderNum,
      target_buyer: String(row[16] || "").trim(),
    };

    liveProducts.push(product);

    if (kwDone || !product.product_title) continue;

    const boardInfo = TOPIC_MAP[topicId];
    if (!boardInfo) {
      console.warn(`Skipping keywords for ${product.product_id}: unknown topic "${row[10]}" in Products column K.`);
      continue;
    }

    console.log(`Generating keywords via Gemini for ${product.product_id} (${product.product_title})...`);

    // 3. Ask Gemini. If it fails, skip this product only. It will be retried next run.
    let ideas;
    try {
      ideas = await generateKeywordsWithGemini(product, boardInfo);
    } catch (err) {
      geminiFailures++;
      console.warn(`Gemini failed for ${product.product_id}; it will be retried next run. ${err.message}`);
      continue;
    }

    for (const item of ideas) {
      if (!item || typeof item !== "object") continue;

      const cleanKw = String(item.keyword || "").trim();
      if (!cleanKw || cleanKw.length > MAX_KEYWORD_LENGTH) continue;

      const key = cleanKw.toLowerCase();
      if (seenKeywords.has(key)) continue;
      seenKeywords.add(key);

      newKeywordRows.push([
        `KW-${String(nextKwNum++).padStart(3, "0")}`,                           // A: Keyword_ID
        cleanKw,                                                                // B: Keyword
        boardInfo.board_name,                                                   // C: Board_Name
        truncateAtWord(item.decision_angle || product.decision_angle, MAX_ANGLE_LENGTH), // D
        boardInfo.landing_page_url,                                             // E: Landing_Page_URL
        String(item.seasonal_trend_tag || "Evergreen").trim(),                  // F: Seasonal_Trend_Tag
        "Active",                                                               // G: Status
      ]);
    }

    // Mark done after Gemini answered, even if every keyword was a duplicate.
    doneFlagUpdates.push({
      range: `Products!L${sheetRowNum}`,
      values: [["TRUE"]],
    });
  }

  // 4. Write keywords first, then mark products done
  if (newKeywordRows.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: "Keywords!A:G",
      valueInputOption: "RAW", // text only, so nothing is turned into a formula
      requestBody: { values: newKeywordRows },
    });
  }

  if (doneFlagUpdates.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: {
        valueInputOption: "USER_ENTERED", // so "TRUE" becomes a real checkbox value
        data: doneFlagUpdates,
      },
    });
  }

  console.log(
    `Keywords added: ${newKeywordRows.length}. Products marked done: ${doneFlagUpdates.length}. Gemini failures: ${geminiFailures}.`
  );

  // 5. Build site-config.json
  liveProducts.sort((a, b) => a.display_order - b.display_order);

  const freeProduct = liveProducts.find((p) => p.price_num === 0) || null;
  const cleanFree = freeProduct ? withoutPrice(freeProduct) : null;
  const paidProducts = liveProducts.filter((p) => p.price_num > 0).map(withoutPrice);

  // Safety: if the sheet read returned nothing, do not overwrite the live site with an empty config.
  if (!paidProducts.length && !cleanFree) {
    throw new Error("No LIVE products found. site-config.json was NOT changed.");
  }

  const config = {
    updated_at: new Date().toISOString(),
    free_product: cleanFree,
    paid_products: paidProducts,
  };

  for (const topic of TOPICS) {
    // Use a paid product for this topic. If there is none, use the free starter, never another topic's paid product.
    const match = paidProducts.find((p) => p.topic_id === topic) || cleanFree;

    if (!paidProducts.some((p) => p.topic_id === topic)) {
      console.warn(`No LIVE paid product for topic "${topic}". Using the free starter there.`);
    }

    config[topic] = match
      ? { product_title: match.product_title, cta_url: match.cta_url }
      : { product_title: DEFAULT_FREE.product_title, cta_url: DEFAULT_FREE.cta_url };
  }

  // Write to a temp file first, then swap it in, so the live file is never half-written.
  const outputPath = path.resolve(SITE_CONFIG_PATH);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, outputPath);

  console.log(`Synced ${paidProducts.length} LIVE paid product(s) + ${cleanFree ? 1 : 0} free product to ${outputPath}`);
}

main().catch((err) => {
  console.error("catalog-sync failed:", err);
  process.exit(1);
});
