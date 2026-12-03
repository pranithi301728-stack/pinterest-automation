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

// 1. Authenticate via personal OAuth2
const oauth2Client = new google.auth.OAuth2(
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  "https://developers.google.com/oauthplayground"
);
oauth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });

const sheets = google.sheets({ version: "v4", auth: oauth2Client });
const drive = google.drive({ version: "v3", auth: oauth2Client });

// 2. Ask Gemini to design a seasonal spreadsheet blueprint
async function generateSpreadsheetBlueprint(existingProductsSummary) {
  const now = new Date();
  const monthYear = now.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  const prompt = `
You are a senior digital spreadsheet product architect for SheetCraft (US freelancers, solopreneurs, and small business owners; currency USD $, dates MM/DD/YYYY).
Current month/year: ${monthYear}.

Existing products already in our catalog (do NOT duplicate these):
${existingProductsSummary || "None yet"}

Choose ONE topic_id strictly from this list:
${VALID_TOPICS.join(", ")}

Design a high-value, seasonal, decision-focused Google Sheets product blueprint with 2 tabs:
- Tab 1: "Dashboard & Summary" (contains title, quick instructions, KPI summary cards using live SUM/SUMIF/COUNTIF formulas referencing Tab 2, and a category breakdown table).
- Tab 2: "Tracker Log" (contains clean column headers and 6 realistic starter sample rows so formulas immediately display real numbers).

Rules:
- Every formula must use valid Google Sheets syntax (SUM, SUMIF, COUNTIF, IFERROR) and exact cell ranges matching the rows you define.
- Keep price_usd realistic for SheetCraft (either "$9.00", "$15.00", "$19.00", or "$22.00").
- Return ONLY valid JSON matching this exact schema (no markdown fences):
{
  "product_name": "SheetCraft ...",
  "decision_angle": "Concise 1-sentence value proposition for Pinterest & landing page",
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

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.4,
        },
      }),
    }
  );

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

// 3. Create & format the spreadsheet in Google Drive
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

// 4. Main workflow
async function main() {
  // Read existing Products rows to avoid duplicates and calculate next Product_ID
  const existingRes = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: "Products!A2:L",
  });
  const rows = existingRes.data.values || [];
  const existingSummary = rows.map((r) => `- ${r[1]} (${r[10]}): ${r[2]}`).join("\n");

  const blueprint = await generateSpreadsheetBlueprint(existingSummary);
  console.log(`Generated blueprint: ${blueprint.product_name} [${blueprint.topic_id}]`);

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
