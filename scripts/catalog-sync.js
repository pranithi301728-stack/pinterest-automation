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

// Exact mapping of Topic_ID -> Pinterest Board_Name & Cloudflare sub-page URL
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

function parsePrice(priceStr = "") {
  const num = parseFloat(String(priceStr).replace(/[^0-9.]/g, ""));
  return Number.isNaN(num) ? 0 : num;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function generateKeywordsWithGemini(product, boardInfo) {
  if (!GEMINI_API_KEY) {
    throw new Error("Missing GEMINI_API_KEY for keyword generation.");
  }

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
1. "keyword": Write a crisp, high-intent Pinterest search phrase (2 to 5 words max, max 38 characters, Title Case, no hashtags) that fits cleanly inside a pin headline (e.g., "Freelance Tax Write-Offs", "1099 Expense Tracker", "Monthly Cash Flow Sheet").
2. Emphasize SAVE-WORTHY angles: checklists, deduction lists, tax deadlines, category breakdowns, and formula shortcuts people bookmark for later.
3. "decision_angle": Write 1 punchy, specific sentence (max 85 characters) highlighting a concrete benefit or curiosity hook that makes viewers save the pin or click to copy the Google Sheet.
4. "seasonal_trend_tag": Use a short tag like "Tax Season", "Year-End Prep", "Quarterly Taxes", "Monthly Reset", or "Evergreen".
5. Return ONLY valid JSON: an array of 10 objects with keys "keyword", "decision_angle", and "seasonal_trend_tag".
`;

  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;
  const maxAttempts = 4;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(geminiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    });

    if (res.ok) {
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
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
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN || !SHEET_ID) {
    throw new Error("Missing required Google Sheets environment variables.");
  }

  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });

  const sheets = google.sheets({ version: "v4", auth });

  // 1. Read Products!A2:Q
  const prodRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: "Products!A2:Q",
  });
  const rows = prodRes.data.values || [];

  // 2. Read existing Keywords!A2:B to determine next Keyword_ID and avoid duplicates
  const kwRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: "Keywords!A2:B",
  });
  const existingKwRows = kwRes.data.values || [];
  let nextKwNum = existingKwRows.length + 1;

  const seenKeywords = new Set(
    existingKwRows.map((r) => (r[1] || "").trim().toLowerCase()).filter(Boolean)
  );

  const liveProducts = [];
  const newKeywordRows = [];
  const kwFlagUpdates = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const sheetRowNum = i + 2; // 1-indexed row in Google Sheets
    const status = (row[5] || "").trim().toUpperCase();
    const payhipUrl = (row[12] || "").trim();

    if (status !== "LIVE" || !payhipUrl.startsWith("http")) continue;

    const priceStr = (row[7] || "$0.00").trim();
    const orderNum = parseInt(row[15], 10);
    const topicId = (row[10] || "tax-prep-checklists").trim();
    const kwGenerated = (row[11] || "FALSE").trim().toUpperCase() === "TRUE";

    const product = {
      product_id: (row[0] || "").trim(),
      product_title: (row[1] || "").trim(),
      decision_angle: (row[2] || "").trim(),
      price_usd: priceStr,
      price_num: parsePrice(priceStr),
      topic_id: topicId,
      cta_url: payhipUrl,
      card_badge: (row[13] || "").trim(),
      launch_month: (row[14] || "").trim(),
      display_order: Number.isNaN(orderNum) ? 999 : orderNum,
      target_buyer: (row[16] || "").trim(),
    };

    liveProducts.push(product);

    // 3. Generate deep keywords for any LIVE product where Col L (Keywords_Generated) is FALSE
    if (!kwGenerated && product.product_title) {
      const boardInfo = TOPIC_MAP[topicId] || TOPIC_MAP["tax-prep-checklists"];
      console.log(`Generating 10 save-focused keywords via Gemini for ${product.product_id} (${product.product_title})...`);

      const ideas = await generateKeywordsWithGemini(product, boardInfo);

      for (const item of ideas) {
        const cleanKw = (item.keyword || "").trim();
        if (!cleanKw || seenKeywords.has(cleanKw.toLowerCase())) continue;

        seenKeywords.add(cleanKw.toLowerCase());
        const kwId = `KW-${String(nextKwNum++).padStart(3, "0")}`;

        newKeywordRows.push([
          kwId,                                                   // Col A: Keyword_ID
          cleanKw,                                                // Col B: Keyword
          boardInfo.board_name,                                   // Col C: Board_Name
          (item.decision_angle || product.decision_angle).trim(), // Col D: Decision_Angle
          boardInfo.landing_page_url,                             // Col E: Landing_Page_URL
          (item.seasonal_trend_tag || "Evergreen").trim(),        // Col F: Seasonal_Trend_Tag
          "Active",                                               // Col G: Status
        ]);
      }

      // Queue Col L update to TRUE
      kwFlagUpdates.push({
        range: `Products!L${sheetRowNum}`,
        values: [["TRUE"]],
      });
    }
  }

  // 4. Write new keywords to Keywords!A:G and mark Products!L = TRUE
  if (newKeywordRows.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: "Keywords!A:G",
      valueInputOption: "USER_ENTERED",
      requestBody: { values: newKeywordRows },
    });

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: kwFlagUpdates,
      },
    });

    console.log(`Added ${newKeywordRows.length} Active keywords and marked ${kwFlagUpdates.length} products TRUE.`);
  } else {
    console.log("No new unseeded LIVE products found in Products tab.");
  }

  // 5. Build & write site-config.json for Cloudflare Pages
  liveProducts.sort((a, b) => a.display_order - b.display_order);

  const freeProduct = liveProducts.find((p) => p.price_num === 0) || null;
  const paidProducts = liveProducts
    .filter((p) => p.price_num > 0)
    .map(({ price_num, ...rest }) => rest);
  const cleanFree = freeProduct
    ? (({ price_num, ...rest }) => rest)(freeProduct)
    : null;

  const config = {
    updated_at: new Date().toISOString(),
    free_product: cleanFree,
    paid_products: paidProducts,
  };

  for (const topic of TOPICS) {
    const topicMatch =
      paidProducts.find((p) => p.topic_id === topic) ||
      paidProducts[0] ||
      cleanFree;

    config[topic] = topicMatch
      ? {
          product_title: topicMatch.product_title,
          cta_url: topicMatch.cta_url,
        }
      : {
          product_title: "SheetCraft Starter Money Tracker (Free)",
          cta_url: "https://payhip.com/b/hPL68",
        };
  }

  const outputPath = path.resolve(SITE_CONFIG_PATH);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(config, null, 2) + "\n", "utf8");

  console.log(
    `Synced ${paidProducts.length} LIVE paid products + ${cleanFree ? 1 : 0} free product to ${outputPath}`
  );
}

main().catch((err) => {
  console.error("catalog-sync failed:", err);
  process.exit(1);
});
