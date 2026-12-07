import { google } from "googleapis";

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REFRESH_TOKEN,
  SHEET_ID,
  GEMINI_API_KEY,
  DRIVE_FOLDER_ID, // Optional: target Google Drive folder ID for generated templates
} = process.env;

if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN || !SHEET_ID || !GEMINI_API_KEY) {
  throw new Error(
    "Missing one or more required environment variables: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, SHEET_ID, GEMINI_API_KEY"
  );
}

const VALID_TOPICS = [
  "tax-prep-checklists",
  "small-business-bookkeeping",
  "freelance-expense-trackers",
  "tax-deduction-spreadsheets",
  "budget-cash-flow",
];

const NICHE_SEED_QUERIES = [
  "freelance tax deduction spreadsheet",
  "small business bookkeeping template",
  "quarterly estimated tax tracker",
  "self employed expense tracker google sheets",
  "monthly cash flow budget spreadsheet",
];

// 1. Authenticate via personal OAuth2
const oauth2Client = new google.auth.OAuth2(
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  "https://developers.google.com/oauthplayground"
);
oauth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });

const sheets = google.sheets({ version: "v4", auth: oauth2Client });
const drive = google.drive({ version: "v3", auth: oauth2Client });

// 2. Live Pinterest Search Research (Autocomplete across your 5 spreadsheet niches)
async function fetchPinterestSearchTrends() {
  const suggestions = new Set();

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
      if (!res.ok) continue;

      const json = await res.json();
      const items = json?.resource_response?.data?.items || [];
      for (const item of items) {
        const label = (item?.query || item?.label || "").trim();
        if (label && label.length <= 60) {
          suggestions.add(label);
        }
      }
    } catch {
      // Non-fatal: continue with remaining seeds if a single query times out
    }
  }

  return Array.from(suggestions).slice(0, 25);
}

// 3. Account Performance Reader (Reads Winners & Keywords tabs for proven save/click signals)
async function getPinterestDemandSignals() {
  try {
    const [winRes, kwRes] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Winners!A2:K" }),
      sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Keywords!A2:G" }),
    ]);

    const winners = (winRes.data.values || [])
      .filter((r) => r[3] && r[4])
      .sort((a, b) => Number(b[9] || 0) - Number(a[9] || 0))
      .slice(0, 8)
      .map((r) => `- "${r[3]}" [Board: ${r[4]}] (Score: ${r[9] || 0}, Angle: ${r[5] || "N/A"})`);

    const activeKeywords = (kwRes.data.values || [])
      .filter((r) => r[1] && ["ACTIVE", "LIVE", "READY"].includes((r[6] || "").trim().toUpperCase()))
      .slice(0, 15)
      .map((r) => `- ${r[1]} (${r[2]})`);

    return {
      winnersSummary: winners.length ? winners.join("\n") : "No ranked winners yet (new account).",
      keywordsSummary: activeKeywords.length ? activeKeywords.join("\n") : "No active keywords yet.",
    };
  } catch {
    return {
      winnersSummary: "Winners tab unavailable.",
      keywordsSummary: "Keywords tab unavailable.",
    };
  }
}

// 4. Deep-Research Prompt Structure using gemini-2.5-flash & split-host URL
async function generateSpreadsheetBlueprint(existingProductsSummary, liveTrends, demandSignals) {
  const now = new Date();
  const monthYear = now.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  const prompt = `
You are a senior digital spreadsheet product architect for SheetCraft (US freelancers, solopreneurs, and small business owners; currency USD $, dates MM/DD/YYYY).
Current month/year: ${monthYear}.

STEP 1 — ANALYZE LIVE PINTEREST DEMAND:
Live Pinterest search autocomplete phrases right now:
${liveTrends.length ? liveTrends.map((t) => `- ${t}`).join("\n") : "- Freelance tax deduction tracker, quarterly tax estimator, small business bookkeeping"}

Top-performing pins & active keywords in our Pinterest account:
Winners:
${demandSignals.winnersSummary}
Active Keywords:
${demandSignals.keywordsSummary}

STEP 2 — IDENTIFY AN UNSERVED PRODUCT GAP:
Existing products already in our catalog (DO NOT duplicate or closely overlap these):
${existingProductsSummary || "None yet"}

Choose ONE topic_id strictly from this list where buyer demand is high and we lack a dedicated $19.00 or $22.00 template:
${VALID_TOPICS.join(", ")}

STEP 3 — BUILD A BUYER-READY 2-TAB GOOGLE SHEETS BLUEPRINT:
- Tab 1: "Dashboard & Summary"
  - Must include: Product Title banner, Quick Start instructions, Executive KPI summary cards (Total Income, Total Deductible Expenses, Net Profit, and Estimated 25% Tax Set-Aside using live SUM/SUMIF/COUNTIF/IFERROR formulas referencing Tab 2), and a Category Breakdown table using SUMIF formulas.
- Tab 2: "Tracker Log"
  - Must include: Clean column headers in Row 1 and 10 realistic, varied US freelancer/small-business sample rows (Rows 2 to 11) so every KPI and SUMIF formula immediately displays real numbers.

Rules:
- Every formula must use valid Google Sheets syntax (SUM, SUMIF, COUNTIF, IFERROR) and exact cell ranges matching Rows 2:11 on 'Tracker Log'.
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

  const geminiHost = ["generativelanguage", "googleapis", "com"].join(".");
  const geminiUrl = `https://${geminiHost}/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;

  const res = await fetch(geminiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.4,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error("Gemini returned an empty response.");
  }

  const blueprint = JSON.parse(rawText);
  if (!VALID_TOPICS.includes(blueprint.topic_id)) {
    blueprint.topic_id = VALID_TOPICS[0];
  }
  return blueprint;
}

// 5. Create & format the spreadsheet in Google Drive (kept identical)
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

  // Move into target folder if DRIVE_FOLDER_ID is configured
  if (DRIVE_FOLDER_ID) {
    const fileMeta = await drive.files.get({ fileId: newSpreadsheetId, fields: "parents" });
    const previousParents = (fileMeta.data.parents || []).join(",");
    await drive.files.update({
      fileId: newSpreadsheetId,
      addParents: DRIVE_FOLDER_ID,
      removeParents: previousParents,
    });
  }

  // Write values (USER_ENTERED so formulas evaluate)
  const valueRanges = blueprint.tabs.map((tab) => ({
    range: `'${tab.title}'!A1`,
    values: tab.rows,
  }));

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: newSpreadsheetId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: valueRanges,
    },
  });

  // Apply clean header styling & auto-resize columns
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

// 6. Main workflow
async function main() {
  const existingRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: "Products!A2:L",
  });
  const rows = existingRes.data.values || [];
  const existingSummary = rows.map((r) => `- ${r[1]} (${r[10]}): ${r[2]}`).join("\n");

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

  const nextNum = String(rows.length + 1).padStart(2, "0");
  const priceDigits = blueprint.price_usd.replace(/[^0-9]/g, "") || "19";
  const productId = `PROD-${priceDigits}-${nextNum}`;
  const today = new Date().toISOString().slice(0, 10);

  // Append row matching Products columns A:L
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: "Products!A:L",
    valueInputOption: "USER_ENTERED",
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
