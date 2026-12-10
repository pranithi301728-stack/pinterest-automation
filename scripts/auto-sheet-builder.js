import { google } from "googleapis";

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REFRESH_TOKEN,
  SHEET_ID,
  GEMINI_API_KEY,
  DRIVE_FOLDER_ID, // Optional: Drive folder ID for new template sheets
} = process.env;

if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN || !SHEET_ID || !GEMINI_API_KEY) {
  throw new Error(
    "Missing required environment variables: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, SHEET_ID, GEMINI_API_KEY"
  );
}

const VALID_TOPICS = [
  "tax-prep-checklists",
  "small-business-bookkeeping",
  "freelance-expense-trackers",
  "tax-deduction-spreadsheets",
  "budget-cash-flow",
];

const VALID_PRICES = ["$19.00", "$22.00"];

const NICHE_SEED_QUERIES = [
  "freelance tax deduction spreadsheet",
  "small business bookkeeping template",
  "quarterly estimated tax tracker",
  "self employed expense tracker google sheets",
  "monthly cash flow budget spreadsheet",
];

// Board IDs, same as the pin factory. Used to turn a Board_ID back into a board name.
const BOARD_ID_MAP = {
  "Freelance Expense Trackers": "232005886993345053",
  "Personal Budget & Cash Flow": "232005886993345055",
  "Small Business Bookkeeping": "232005886993345050",
  "Tax Deduction Spreadsheets": "232005886993345054",
  "Tax Prep Checklists": "232005886993345048",
};
const ID_TO_BOARD_NAME = Object.fromEntries(
  Object.entries(BOARD_ID_MAP).map(([name, id]) => [id, name])
);

// Formulas must cover this many rows, so they keep working as buyers add data.
const FORMULA_LAST_ROW = 500;

// Error text Google Sheets shows when a formula breaks.
const SHEET_ERROR_PATTERN = /^#(REF!|NAME\?|VALUE!|DIV\/0!|N\/A|ERROR!|NUM!|NULL!)/;

// 1. Authenticate with your personal OAuth2 credentials
const oauth2Client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
oauth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });

const sheets = google.sheets({ version: "v4", auth: oauth2Client });
const drive = google.drive({ version: "v3", auth: oauth2Client });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// "$19.00" -> 19. Returns 0 if the text has no number.
function parsePrice(priceStr = "") {
  const num = parseFloat(String(priceStr).replace(/[^0-9.]/g, ""));
  return Number.isNaN(num) ? 0 : num;
}

// "PROD-19-03" -> 3. Returns 0 if there is no number at the end.
function productNumber(id) {
  const n = parseInt(String(id || "").split("-").pop(), 10);
  return Number.isNaN(n) ? 0 : n;
}

// 2. Live Pinterest search suggestions (unofficial). Failures are logged, not fatal.
async function fetchPinterestSearchTrends() {
  const suggestions = new Set();
  let failed = 0;

  for (const seed of NICHE_SEED_QUERIES) {
    try {
      const url = `https://www.pinterest.com/resource/AdvancedTypeaheadResource/get/?data=${encodeURIComponent(
        JSON.stringify({ options: { term: seed, pin_scope: "pins" } })
      )}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
          Accept: "application/json",
        },
      });
      if (!res.ok) {
        failed++;
        continue;
      }

      const json = await res.json();
      const items = json?.resource_response?.data?.items || [];
      for (const item of items) {
        const label = String(item?.query || item?.label || "").trim();
        if (label && label.length <= 60) suggestions.add(label);
      }
    } catch {
      failed++;
    }
  }

  if (suggestions.size === 0) {
    console.warn(`Pinterest suggestions returned 0 phrases (${failed} request(s) failed). The AI will use fallback phrases.`);
  }
  return Array.from(suggestions).slice(0, 25);
}

// 3. Read Winners and Keywords with the correct columns.
// Winners: A Rank, B Queue_ID, C Pin_ID, D Board_ID, E Template_ID, F Sessions, G Engaged, H Conversions, I Weighted_Score, J URL
// Keywords: A Keyword_ID, B Keyword, C Board_Name, D Decision_Angle, E Landing_Page_URL, F Seasonal_Trend_Tag, G Status
async function getPinterestDemandSignals() {
  try {
    const [winRes, kwRes, queueRes] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Winners!A2:K" }),
      sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Keywords!A2:G" }),
      sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Queue!A2:B" }),
    ]);

    // Queue_ID -> pin title, so the AI sees the real title, not a number.
    const titleByQueueId = new Map(
      (queueRes.data.values || []).map((r) => [String(r[0] || "").trim(), String(r[1] || "").trim()])
    );

    const winners = (winRes.data.values || [])
      .filter((r) => String(r[1] || "").trim())
      .sort((a, b) => Number(b[8] || 0) - Number(a[8] || 0))
      .slice(0, 8)
      .map((r) => {
        const queueId = String(r[1] || "").trim();
        const title = titleByQueueId.get(queueId) || queueId;
        const boardName = ID_TO_BOARD_NAME[String(r[3] || "").trim()] || "Unknown board";
        return `- "${title}" [Board: ${boardName}] (Score: ${r[8] || 0}, Template: ${r[4] || "N/A"})`;
      });

    const activeKeywords = (kwRes.data.values || [])
      .filter((r) => r[1] && ["ACTIVE", "LIVE", "READY"].includes(String(r[6] || "").trim().toUpperCase()))
      .slice(0, 15)
      .map((r) => `- ${r[1]} (${r[2]})`);

    return {
      winnersSummary: winners.length ? winners.join("\n") : "No ranked winners yet (new account).",
      keywordsSummary: activeKeywords.length ? activeKeywords.join("\n") : "No active keywords yet.",
    };
  } catch (err) {
    console.warn(`Could not read demand signals: ${err.message}`);
    return {
      winnersSummary: "Winners tab unavailable.",
      keywordsSummary: "Keywords tab unavailable.",
    };
  }
}

// 4. Ask Gemini for the sheet design. Retries on busy-server errors.
async function generateSpreadsheetBlueprint(existingProductsSummary, liveTrends, demandSignals) {
  const monthYear = new Date().toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  const prompt = `
You are a senior digital spreadsheet product architect for SheetCraft (US freelancers, solopreneurs, and small business owners; currency USD $, dates MM/DD/YYYY).
Current month/year: ${monthYear}.

STEP 1 - ANALYZE LIVE PINTEREST DEMAND:
Live Pinterest search autocomplete phrases right now:
${liveTrends.length ? liveTrends.map((t) => `- ${t}`).join("\n") : "- Freelance tax deduction tracker, quarterly tax estimator, small business bookkeeping"}

Top-performing pins & active keywords in our Pinterest account:
Winners:
${demandSignals.winnersSummary}
Active Keywords:
${demandSignals.keywordsSummary}

STEP 2 - IDENTIFY AN UNSERVED PRODUCT GAP:
Existing products already in our catalog (DO NOT duplicate or closely overlap these):
${existingProductsSummary || "None yet"}

Choose ONE topic_id strictly from this list where buyer demand is high and we lack a dedicated $19.00 or $22.00 template:
${VALID_TOPICS.join(", ")}

STEP 3 - BUILD A BUYER-READY 2-TAB GOOGLE SHEETS BLUEPRINT:
- Tab 1: "Dashboard & Summary"
  - Must include: Product Title banner, Quick Start instructions, Executive KPI summary cards (Total Income, Total Deductible Expenses, Net Profit, and Estimated 25% Tax Set-Aside using SUM/SUMIF/COUNTIF/IFERROR formulas that reference Tab 2), and a Category Breakdown table using SUMIF formulas.
- Tab 2: "Tracker Log"
  - Must include: Clean column headers in Row 1 and 10 realistic, varied US freelancer/small-business sample rows (Rows 2 to 11).

Rules:
- Every formula must use valid Google Sheets syntax (SUM, SUMIF, COUNTIF, IFERROR).
- Formulas on Tab 1 must reference Tab 2 ranges from row 2 to row ${FORMULA_LAST_ROW} (for example 'Tracker Log'!C2:C${FORMULA_LAST_ROW}), so they keep working as the buyer adds rows.
- Formulas must not reference cells outside the sheet they are on, except Tab 2 ranges as described above.
- Set price_usd to either "$19.00" or "$22.00".
- Return ONLY valid JSON matching this exact schema (no markdown fences):
{
  "product_name": "SheetCraft ...",
  "decision_angle": "Concise, save-worthy 1-sentence value proposition for Pinterest & Payhip",
  "topic_id": "one-of-the-valid-topics",
  "price_usd": "$19.00",
  "tabs": [
    {
      "title": "Dashboard & Summary",
      "rows": [
        ["Cell A1", "Cell B1", "..."]
      ]
    },
    {
      "title": "Tracker Log",
      "rows": [
        ["Header 1", "Header 2", "..."],
        ["Sample 1", "Sample 2", "..."]
      ]
    }
  ]
}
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
        generationConfig: { responseMimeType: "application/json", temperature: 0.4 },
      }),
    });

    if (res.ok) {
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) throw new Error("Gemini returned an empty response.");
      return validateBlueprint(JSON.parse(rawText));
    }

    const errText = await res.text();
    const isRetryable = [429, 500, 502, 503, 504].includes(res.status);
    if (!isRetryable || attempt === maxAttempts) {
      throw new Error(`Gemini API error (${res.status}): ${errText}`);
    }

    const waitMs = attempt * 3000;
    console.warn(`Gemini returned ${res.status} on attempt ${attempt}/${maxAttempts}; retrying in ${waitMs / 1000}s...`);
    await sleep(waitMs);
  }

  throw new Error("Gemini did not return a blueprint.");
}

// Checks the AI output before anything is created. Fixes small problems, stops on big ones.
function validateBlueprint(bp) {
  if (!bp || typeof bp !== "object") throw new Error("Blueprint is not an object.");
  if (!bp.product_name || typeof bp.product_name !== "string") throw new Error("Blueprint has no product_name.");
  if (!Array.isArray(bp.tabs) || bp.tabs.length === 0) throw new Error("Blueprint has no tabs.");

  for (const tab of bp.tabs) {
    if (!tab.title || !Array.isArray(tab.rows) || tab.rows.length === 0) {
      throw new Error(`Tab "${tab.title || "(no title)"}" has no rows.`);
    }
  }

  if (!VALID_TOPICS.includes(bp.topic_id)) {
    console.warn(`Unknown topic "${bp.topic_id}" from AI. Using "${VALID_TOPICS[0]}".`);
    bp.topic_id = VALID_TOPICS[0];
  }

  if (!VALID_PRICES.includes(bp.price_usd)) {
    console.warn(`Unexpected price "${bp.price_usd}" from AI. Using $19.00.`);
    bp.price_usd = "$19.00";
  }

  return bp;
}

// 5. Create the sheet in Drive, write the data, and format the header row.
async function createFormattedSpreadsheet(blueprint) {
  const createRes = await sheets.spreadsheets.create({
    requestBody: {
      properties: { title: blueprint.product_name.replace(/\s+/g, "_") },
      sheets: blueprint.tabs.map((tab, idx) => ({
        properties: {
          sheetId: idx + 1,
          title: tab.title,
          gridProperties: { frozenRowCount: 1 },
        },
      })),
    },
  });

  const newSpreadsheetId = createRes.data.spreadsheetId;

  if (DRIVE_FOLDER_ID) {
    const fileMeta = await drive.files.get({ fileId: newSpreadsheetId, fields: "parents" });
    const previousParents = (fileMeta.data.parents || []).join(",");
    await drive.files.update({
      fileId: newSpreadsheetId,
      addParents: DRIVE_FOLDER_ID,
      removeParents: previousParents,
    });
  }

  // USER_ENTERED so formulas evaluate.
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: newSpreadsheetId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: blueprint.tabs.map((tab) => ({
        range: `'${tab.title}'!A1`,
        values: tab.rows,
      })),
    },
  });

  const formatRequests = blueprint.tabs.flatMap((tab, idx) => {
    const sheetId = idx + 1;
    const colCount = Math.max(...tab.rows.map((r) => r.length), 1);
    return [
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: 0.11, green: 0.25, blue: 0.22 },
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 11 },
            },
          },
          fields: "userEnteredFormat(backgroundColor,textFormat)",
        },
      },
      {
        autoResizeDimensions: {
          dimensions: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: colCount },
        },
      },
    ];
  });

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: newSpreadsheetId,
    requestBody: { requests: formatRequests },
  });

  return newSpreadsheetId;
}

// 6. Read the new sheet back and look for broken formulas (#REF!, #NAME?, and so on).
async function findFormulaErrors(spreadsheetId, tabTitles) {
  // Give Google a few seconds to calculate the formulas.
  await sleep(5000);

  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges: tabTitles.map((t) => `'${t}'!A1:Z${FORMULA_LAST_ROW}`),
    valueRenderOption: "FORMATTED_VALUE",
  });

  const errors = [];
  (res.data.valueRanges || []).forEach((vr, tabIdx) => {
    (vr.values || []).forEach((row, rowIdx) => {
      row.forEach((cell, colIdx) => {
        if (SHEET_ERROR_PATTERN.test(String(cell))) {
          errors.push(`${tabTitles[tabIdx]}!R${rowIdx + 1}C${colIdx + 1}: ${cell}`);
        }
      });
    });
  });
  return errors;
}

// 7. Main workflow
async function main() {
  // Existing products (used so the AI does not duplicate them)
  const existingRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: "Products!A2:L",
  });
  const productRows = existingRes.data.values || [];
  const existingSummary = productRows
    .map((r) => `- ${r[1] || "(no title)"} (${r[10] || "no topic"}): ${r[2] || ""}`)
    .join("\n");

  console.log("Fetching live Pinterest search trends & account demand signals...");
  const [liveTrends, demandSignals] = await Promise.all([
    fetchPinterestSearchTrends(),
    getPinterestDemandSignals(),
  ]);
  console.log(`Collected ${liveTrends.length} live Pinterest search phrases.`);

  const blueprint = await generateSpreadsheetBlueprint(existingSummary, liveTrends, demandSignals);
  console.log(`Generated blueprint: ${blueprint.product_name} [${blueprint.topic_id}] (${blueprint.price_usd})`);

  const newSheetId = await createFormattedSpreadsheet(blueprint);
  const editUrl = `https://docs.google.com/spreadsheets/d/${newSheetId}/edit`;
  const copyUrl = `https://docs.google.com/spreadsheets/d/${newSheetId}/copy`;

  // Check the formulas before the product is logged.
  const formulaErrors = await findFormulaErrors(
    newSheetId,
    blueprint.tabs.map((t) => t.title)
  );
  if (formulaErrors.length) {
    console.warn(`FORMULA ERRORS FOUND (${formulaErrors.length}). Fix these in the new sheet before going LIVE:`);
    formulaErrors.slice(0, 20).forEach((e) => console.warn(`  ${e}`));
  } else {
    console.log("Formula check passed: no errors found.");
  }

  // Product ID: PROD-<whole dollars>-<next number>, e.g. PROD-19-04
  const priceNum = Math.round(parsePrice(blueprint.price_usd));
  const nextNum = productRows.reduce((max, r) => Math.max(max, productNumber(r[0])), 0) + 1;
  const productId = `PROD-${priceNum}-${String(nextNum).padStart(2, "0")}`;
  const today = new Date().toISOString().slice(0, 10);

  // Status stays DRAFT_REVIEW either way. You move it to LIVE by hand after you check the sheet.
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: "Products!A:L",
    valueInputOption: "RAW", // text as written, so the price and ID are not changed
    requestBody: {
      values: [[
        productId,
        blueprint.product_name,
        blueprint.decision_angle,
        editUrl,
        copyUrl,
        "DRAFT_REVIEW",
        "Payhip",
        blueprint.price_usd,
        today,
        "",
        blueprint.topic_id,
        "FALSE",
      ]],
    },
  });

  console.log(`Logged ${productId} to Products tab as DRAFT_REVIEW.`);
  console.log(`Review URL: ${editUrl}`);
}

main().catch((err) => {
  console.error("auto-sheet-builder failed:", err);
  process.exit(1);
});
