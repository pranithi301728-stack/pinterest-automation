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
const DRIP_ACTIVE_PER_BOARD = 2;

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

const BOARD_SEED_MAP = {
  "tax-prep-checklists": [
    "small business tax preparation checklist",
    "self employed tax prep checklist",
    "1099 tax filing checklist template",
  ],
  "small-business-bookkeeping": [
    "small business bookkeeping spreadsheet",
    "simple bookkeeping template google sheets",
    "llc income and expense tracker",
  ],
  "freelance-expense-trackers": [
    "freelance expense tracker spreadsheet",
    "self employed expense tracker google sheets",
    "1099 contractor expense log template",
  ],
  "tax-deduction-spreadsheets": [
    "freelance tax deduction spreadsheet",
    "small business tax write off tracker",
    "schedule c tax deduction worksheet",
  ],
  "budget-cash-flow": [
    "monthly cash flow budget spreadsheet",
    "personal budget and cash flow tracker",
    "small business cash flow forecast google sheets",
  ],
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

function toTitleCase(str) {
  return String(str || "")
    .trim()
    .split(/\s+/)
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : ""))
    .join(" ");
}

function withoutPrice(product) {
  const { price_num, ...rest } = product;
  return rest;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 1. Google US Suggest (gl=us) helper
async function fetchGoogleSuggestUS(productTitle, topicId) {
  const seeds = BOARD_SEED_MAP[topicId] || [];
  const cleanTitle = String(productTitle || "")
    .replace(/^sheetcraft\s+/i, "")
    .trim();
  const queries = [cleanTitle, ...seeds].filter(Boolean);
  const collected = new Set();

  for (const query of queries) {
    try {
      const url = `https://suggestqueries.google.com/complete/search?client=firefox&gl=us&hl=en&q=${encodeURIComponent(
        query
      )}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Accept: "application/json",
        },
      });
      if (!res.ok) continue;

      const data = await res.json();
      const suggestions = Array.isArray(data?.[1]) ? data[1] : [];
      for (const s of suggestions) {
        const phrase = String(s || "").trim();
        if (phrase && phrase.length <= 65) {
          collected.add(phrase);
        }
      }
    } catch {
      // Non-fatal: continue with remaining seeds
    }
  }

  return Array.from(collected).slice(0, 15);
}

// 2. Reddit Public JSON helper (US freelancer & small business pain points)
async function fetchRedditPainPoints(productTitle, topicId) {
  const seeds = BOARD_SEED_MAP[topicId] || [];
  const baseTopic = seeds[0] || String(productTitle || "").replace(/^sheetcraft\s+/i, "").trim();
  const redditQuery = `${baseTopic} (subreddit:freelance OR subreddit:smallbusiness OR subreddit:selfemployed OR subreddit:tax OR subreddit:personalfinance OR subreddit:Bookkeeping)`;
  const url = `https://www.reddit.com/search.json?q=${encodeURIComponent(redditQuery)}&sort=top&t=month&limit=8`;

  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "SheetCraftKeywordSeeder/1.0 (by /u/sheetcraft_bot)",
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      console.warn(`Reddit search returned HTTP ${res.status} for "${baseTopic}"; continuing without Reddit context.`);
      return [];
    }

    const json = await res.json();
    const children = json?.data?.children || [];
    const painPoints = [];

    for (const child of children) {
      const post = child?.data;
      if (!post?.title) continue;
      const title = String(post.title).replace(/\s+/g, " ").trim();
      const snippet = String(post.selftext || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 140);
      const sub = post.subreddit ? `r/${post.subreddit}` : "Reddit";
      painPoints.push(snippet ? `[${sub}] ${title} — "${snippet}..."` : `[${sub}] ${title}`);
    }

    return painPoints.slice(0, 8);
  } catch (err) {
    console.warn(`Reddit fetch failed for "${baseTopic}" (${err.message}); continuing without Reddit context.`);
    return [];
  }
}

// 3. Gemini Refinement using Google US Suggest + Reddit pain points
async function generateKeywordsWithGemini(product, boardInfo, googleSuggestions, redditPainPoints) {
  const googleSection = googleSuggestions.length
    ? googleSuggestions.map((s) => `- ${s}`).join("\n")
    : "- No live autocomplete phrases returned; infer natural US buyer search phrases.";

  const redditSection = redditPainPoints.length
    ? redditPainPoints.map((p) => `- ${p}`).join("\n")
    : "- No live Reddit threads returned; focus on common US freelancer/small-business spreadsheet pain points.";

  const prompt = `
You are a Pinterest SEO & conversion strategist specializing in Google Sheets templates, tax prep, bookkeeping, and personal finance for US buyers.
Generate 10 high-save, high-click Pinterest topic ideas for this product:

- Product Name: ${product.product_title}
- Core Benefit / Angle: ${product.decision_angle}
- Price: ${product.price_usd}
- Target Buyer: ${product.target_buyer || "US Freelancers, solo founders & everyday budgeters"}
- Topic Category: ${product.topic_id}
- Pinterest Board: ${boardInfo.board_name}

LIVE US GOOGLE AUTOCOMPLETE SEARCH PHRASES (gl=us):
${googleSection}

REAL US FREELANCER / SMALL BUSINESS PAIN POINTS FROM REDDIT:
${redditSection}

Rules:
1. "keyword": Write a crisp, high-intent Pinterest search phrase (2 to 5 words max, strictly <= ${MAX_KEYWORD_LENGTH} characters, Title Case, no hashtags) grounded in the US Google Suggest phrases above (e.g., "Freelance Tax Write-Offs", "1099 Expense Tracker", "Monthly Cash Flow Sheet").
2. Order the 10 items from highest immediate buyer intent (#1 and #2 will launch first in the weekly drip) to broader seasonal/evergreen angles (#3 to #10).
3. "decision_angle": Write 1 punchy, specific hook sentence (strictly <= ${MAX_ANGLE_LENGTH} characters) directly addressing the real Reddit pain points above so viewers save the pin or click to copy the Google Sheet.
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

    console.log(`Researching US Google Suggest & Reddit pain points for ${product.product_id} (${product.product_title})...`);
    const [googleSuggestions, redditPainPoints] = await Promise.all([
      fetchGoogleSuggestUS(product.product_title, topicId),
      fetchRedditPainPoints(product.product_title, topicId),
    ]);
    console.log(
      `  -> Collected ${googleSuggestions.length} US Google suggestions & ${redditPainPoints.length} Reddit threads.`
    );

    console.log(`Generating refined keywords via Gemini for ${product.product_id}...`);

    // 3. Ask Gemini. If it fails, skip this product only. It will be retried next run.
    let ideas;
    try {
      ideas = await generateKeywordsWithGemini(product, boardInfo, googleSuggestions, redditPainPoints);
    } catch (err) {
      geminiFailures++;
      console.warn(`Gemini failed for ${product.product_id}; it will be retried next run. ${err.message}`);
      continue;
    }

    let acceptedForProduct = 0;

    for (const item of ideas) {
      if (!item || typeof item !== "object") continue;
      if (acceptedForProduct >= 10) break;

      const cleanKw = toTitleCase(truncateAtWord(item.keyword || "", MAX_KEYWORD_LENGTH));
      if (!cleanKw || cleanKw.length > MAX_KEYWORD_LENGTH) continue;

      const key = cleanKw.toLowerCase();
      if (seenKeywords.has(key)) continue;
      seenKeywords.add(key);

      // 5-Board Safe Drip Filter: first 2 keywords per product start ACTIVE; remaining 8 start QUEUED_DRIP
      const dripStatus = acceptedForProduct < DRIP_ACTIVE_PER_BOARD ? "ACTIVE" : "QUEUED_DRIP";
      acceptedForProduct++;

      newKeywordRows.push([
        `KW-${String(nextKwNum++).padStart(3, "0")}`,                                     // A: Keyword_ID
        cleanKw,                                                                          // B: Keyword
        boardInfo.board_name,                                                             // C: Board_Name
        truncateAtWord(item.decision_angle || product.decision_angle, MAX_ANGLE_LENGTH),  // D: Decision_Angle
        boardInfo.landing_page_url,                                                       // E: Landing_Page_URL
        String(item.seasonal_trend_tag || "Evergreen").trim(),                            // F: Seasonal_Trend_Tag
        dripStatus,     
        product.product_id,                                                               // H: Product_ID
        0,                                                                                // I: Times_Used
        "",    // G: Status
      ]);
    }

    // Mark done after Gemini answered, even if every keyword was a duplicate.
    doneFlagUpdates.push({
      range: `Products!L${sheetRowNum}`,
      values: [["TRUE"]],
    });
  }

  // 4. Write new keywords first, then mark products done
  if (newKeywordRows.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: "Keywords!A:J",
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

  // 4b. Weekly Drip Promotion: if no new products seeded keywords this run, promote up to 2 QUEUED_DRIP
  // keywords per board to ACTIVE (for boards that don't already have 2 ACTIVE keywords queued up).
  let promotedCount = 0;
  if (newKeywordRows.length === 0 && existingKwRows.length > 0) {
    const activeCountByBoard = new Map();
    const queuedRowsByBoard = new Map();

    existingKwRows.forEach((r, idx) => {
      const boardName = String(r[2] || "").trim();
      const kwStatus = String(r[6] || "").trim().toUpperCase();
      if (!boardName) return;

      if (kwStatus === "ACTIVE") {
        activeCountByBoard.set(boardName, (activeCountByBoard.get(boardName) || 0) + 1);
      } else if (kwStatus === "QUEUED_DRIP") {
        if (!queuedRowsByBoard.has(boardName)) queuedRowsByBoard.set(boardName, []);
        queuedRowsByBoard.get(boardName).push(idx + 2); // 1-based sheet row
      }
    });

    const dripPromotions = [];
    for (const boardInfo of Object.values(TOPIC_MAP)) {
      const boardName = boardInfo.board_name;
      const currentActive = activeCountByBoard.get(boardName) || 0;
      const slotsAvailable = Math.max(0, DRIP_ACTIVE_PER_BOARD - currentActive);
      const queuedRows = queuedRowsByBoard.get(boardName) || [];

      for (const targetRow of queuedRows.slice(0, slotsAvailable)) {
        dripPromotions.push({
          range: `Keywords!G${targetRow}`,
          values: [["ACTIVE"]],
        });
        promotedCount++;
      }
    }

    if (dripPromotions.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: SHEET_ID,
        requestBody: {
          valueInputOption: "RAW",
          data: dripPromotions,
        },
      });
    }
  }

  console.log(
    `Keywords added: ${newKeywordRows.length}. Drip keywords promoted: ${promotedCount}. Products marked done: ${doneFlagUpdates.length}. Gemini failures: ${geminiFailures}.`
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
