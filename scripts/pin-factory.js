import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { google } from "googleapis";

const SHEET_ID = process.env.GOOGLE_SHEET_ID || process.env.SHEET_ID;
const MAX_WEEKLY_PINS = Number(process.env.MAX_WEEKLY_PINS || 18);

// A pin must reach this score (from the GA4 sync file) before we copy it.
// 1 visit = 1 point, 1 engaged visit = 4 points, so 10 is about 3 engaged visits.
const MIN_WINNER_SCORE = Number(process.env.MIN_WINNER_SCORE || 10);
// The most copies we make of any single winning pin in one run.
const MAX_CLONES_PER_WINNER = 3;
// Longest pin title we allow (Pinterest cuts long titles, and the image fits about 72 characters).
const MAX_TITLE_LENGTH = 60;

const SITE_BASE_URL = (
  process.env.SITE_BASE_URL || "https://cloudflare-pages.pranithi301728.workers.dev"
).replace(/\/$/, "");
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY || "";
const GITHUB_BRANCH = process.env.GITHUB_REF_NAME || "main";

const TEMPLATES = ["TPL-01", "TPL-02", "TPL-03", "TPL-04"];

const BOARD_ID_MAP = {
  "Freelance Expense Trackers": "232005886993345053",
  "Personal Budget & Cash Flow": "232005886993345055",
  "Personal Budget & Cash Flow Templates": "232005886993345055",
  "Small Business Bookkeeping": "232005886993345050",
  "Tax Deduction Spreadsheets": "232005886993345054",
  "Tax Prep Checklists": "232005886993345048",
};

// Where each board's landing page lives on your site (/assets/<topic>/).
const BOARD_TOPIC_PATH = {
  "tax prep checklists": "tax-prep-checklists",
  "small business bookkeeping": "small-business-bookkeeping",
  "freelance expense trackers": "freelance-expense-trackers",
  "tax deduction spreadsheets": "tax-deduction-spreadsheets",
  "personal budget & cash flow": "budget-cash-flow",
  "personal budget & cash flow templates": "budget-cash-flow",
};

const ID_TO_BOARD_NAME = Object.entries(BOARD_ID_MAP).reduce((acc, [name, id]) => {
  if (!acc[id]) acc[id] = name;
  return acc;
}, {});

const BOARD_LOOKUP = new Map(
  Object.entries(BOARD_ID_MAP).map(([name, id]) => [name.toLowerCase(), { name, id }])
);

// Finds a board by name (ignores capital letters and extra spaces). Returns null if unknown.
function findBoard(boardName) {
  return BOARD_LOOKUP.get(String(boardName || "").trim().toLowerCase()) || null;
}

function getAuthClient() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) {
    throw new Error(
      "Missing Google OAuth2 environment variables (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN)"
    );
  }
  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
  return auth;
}

function escapeXml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function wrapText(text, maxChars, maxLines = 3) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];

  const lines = [];
  let current = "";

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;

    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) {
        lines.push(current);
        current = "";
      }
      if (lines.length === maxLines) break;
      current = word.length > maxChars ? `${word.slice(0, maxChars - 1)}…` : word;
    }
  }

  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

function slugify(value = "") {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizePinId(raw) {
  if (raw === undefined || raw === null) return "";
  const str = String(raw).trim();
  // Something like 2.32E+17 means Google Sheets already rounded the ID, so the real
  // number is lost. Return "" instead of guessing a wrong number.
  if (/^\d+(\.\d+)?e\+\d+$/i.test(str)) return "";
  return str;
}

function normalizeLandingUrl(rawUrl, boardName) {
  const topicPath = BOARD_TOPIC_PATH[String(boardName || "").trim().toLowerCase()];
  const fallbackPath = topicPath ? `/assets/${topicPath}/` : "/";
  let urlStr = (rawUrl || "").trim() || `${SITE_BASE_URL}${fallbackPath}`;
  if (urlStr.includes("yourdomain.com")) {
    urlStr = urlStr.replace(/https?:\/\/yourdomain\.com/i, SITE_BASE_URL);
  }
  if (urlStr.startsWith("/")) {
    urlStr = `${SITE_BASE_URL}${urlStr}`;
  }
  return urlStr;
}

function buildUtmUrl(baseUrl, { boardName, queueId, templateId, mode }) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    console.warn(`Bad landing page URL "${baseUrl}". Using the home page instead.`);
    url = new URL(`${SITE_BASE_URL}/`);
  }
  url.searchParams.set("utm_source", "pinterest");
  url.searchParams.set("utm_medium", "organic");
  url.searchParams.set("utm_campaign", slugify(boardName || "general"));
  url.searchParams.set("utm_content", queueId.toLowerCase());
  url.searchParams.set("utm_term", `${templateId.toLowerCase()}-${mode}`);
  return url.toString();
}

// Used only for older winners that have no keyword saved in Queue column N.
function extractCleanTopic(rawTitle, boardName) {
  const cleaned = String(rawTitle || "")
    .replace(
      /^(How to Handle|A Practical|Stop Losing Track:|Copy This|Clean|Simple|Start Here:|Save This:|Start|Easy)\s+/i,
      ""
    )
    .replace(/\s*\((Free Google Sheet|Auto-Formulas|Auto-Totals|Copy the Google Sheet)\)\s*$/i, "")
    .replace(
      /\s+(Without Spreadsheet Stress|Setup You Can Start Today|System for Solo Builders|Checklist for Solo Builders|Made Simple|Template)$/i,
      ""
    )
    .split(":")[0]
    .trim();
  return cleaned || boardName || "Spreadsheet Template";
}

const SMALL_WORDS = new Set([
  "a", "an", "and", "as", "at", "but", "by", "for", "in", "of", "on", "or", "the", "to", "vs",
]);

// "freelance tax prep checklist" -> "Freelance Tax Prep Checklist"
function toTitleCase(str = "") {
  return String(str)
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

// The pin text adds its own "Free" wording, so remove a leading "free" from the keyword.
function stripLeadingFree(str = "") {
  return String(str).trim().replace(/^free\s+/i, "");
}

// Cuts text at a whole word, never in the middle of one.
function truncateAtWord(str, maxLen) {
  const text = String(str || "").trim();
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > 20 ? cut.slice(0, lastSpace) : cut;
  return base.replace(/[\s:,\-–—(]+$/, "");
}

// Takes the first title that fits. The last one in the list is the plain keyword.
function pickTitle(candidates, maxLen = MAX_TITLE_LENGTH) {
  for (const candidate of candidates) {
    if (candidate.length <= maxLen) return candidate;
  }
  return truncateAtWord(candidates[candidates.length - 1], maxLen);
}

function buildNaturalCopy({ keyword, boardName, decisionAngle, isClone, index = 0 }) {
  const rawKw = (keyword || boardName || "Spreadsheet Template").trim();
  const plainKw = stripLeadingFree(rawKw) || rawKw;
  const capKw = toTitleCase(plainKw);
  const lowerKw = plainKw.toLowerCase();
  const cleanAngle = (decisionAngle || "").trim().replace(/[.!]+$/, "");

  // Avoid saying the same word twice, like "Google Sheets ... (Free Google Sheet)" or "Simple ... Made Simple".
  const freeSheetTag = /google sheet/i.test(capKw) ? "Free Template" : "Free Google Sheet";
  const easyTag = /^(simple|easy)\b/i.test(capKw) ? "Step by Step" : "Made Simple";

  const seedTitles = [
    [`${capKw} (${freeSheetTag})`, capKw],
    [`${capKw}: Simple 5-Minute Setup`, capKw],
    [`Start Here: ${capKw}`, capKw],
    [easyTag === "Made Simple" ? `${capKw} Made Simple` : `${capKw}: Step by Step`, capKw],
  ];

  const cloneTitles = [
    [`${capKw} (Copy the Google Sheet)`, capKw],
    [`${capKw}: Auto-Totals Included`, capKw],
    [`Save This: ${capKw}`, capKw],
    [`${capKw}: Ready-to-Copy Sheet`, capKw],
  ];

  const openers = [
    cleanAngle
      ? `${capKw}: ${cleanAngle}. Save this pin as a quick reference or open the template to customize your numbers.`
      : `Keep ${lowerKw} organized in one clean tab. Save this pin for later or tap to get the sheet.`,
    `Skip messy manual math—this pre-built layout handles ${lowerKw} totals automatically. Click through to copy your template.`,
    `Everything you need for ${lowerKw} without expensive software. Save for later or grab the starter sheet now.`,
  ];

  const closers = [
    "Built for Google Sheets so you can duplicate, edit, and stay ready all year.",
    "Designed for calm weekly check-ins that take only a few minutes.",
    "Instant Google Sheets access with pre-built formulas and clear categories.",
  ];

  const titlePool = isClone ? cloneTitles : seedTitles;
  const pinTitle = pickTitle(titlePool[index % titlePool.length]);
  const pinDescription = truncateAtWord(
    `${openers[index % openers.length]} ${closers[(index + 1) % closers.length]}`
      .replace(/\s+/g, " ")
      .trim(),
    480
  );

  return { pinTitle, pinDescription };
}

function buildPinSvg({ templateId, boardName, title, angle, keyword }) {
  const titleLines = wrapText(title, 24, 3);
  const angleLines = wrapText(angle, 36, 2);
  const badgeText = escapeXml((boardName || "SHEETCRAFT").toUpperCase());
  const keywordTag = escapeXml(keyword || "Google Sheets Template");

  const titleSvg = titleLines
    .map((line, idx) => `<tspan x="80" dy="${idx === 0 ? 0 : 76}">${escapeXml(line)}</tspan>`)
    .join("");

  const angleSvg = angleLines
    .map((line, idx) => `<tspan x="80" dy="${idx === 0 ? 0 : 44}">${escapeXml(line)}</tspan>`)
    .join("");

  if (templateId === "TPL-02") {
    return `<svg width="1000" height="1500" xmlns="http://www.w3.org/2000/svg">
      <rect width="1000" height="1500" fill="#f8fafc"/>
      <rect width="1000" height="580" fill="#14532d"/>
      <rect x="80" y="72" width="480" height="48" rx="24" fill="#bbf7d0"/>
      <text x="320" y="103" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" fill="#14532d" text-anchor="middle">${badgeText}</text>
      <text x="80" y="205" font-family="Arial, Helvetica, sans-serif" font-size="62" font-weight="800" fill="#ffffff">${titleSvg}</text>
      <rect x="65" y="510" width="870" height="765" rx="28" fill="#ffffff" stroke="#e2e8f0" stroke-width="3"/>
      <text x="80" y="585" font-family="Arial, Helvetica, sans-serif" font-size="31" font-weight="600" fill="#334155">${angleSvg}</text>
      <line x1="80" y1="710" x2="920" y2="710" stroke="#e2e8f0" stroke-width="2"/>
      <text x="115" y="785" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">✓ Save-Worthy Checklist &amp; Auto-Totals</text>
      <text x="115" y="850" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">✓ Instant Google Sheets Copy (No App Needed)</text>
      <text x="115" y="915" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">✓ Ready to Use in Under 10 Minutes</text>
      <rect x="115" y="1035" width="770" height="98" rx="18" fill="#15803d"/>
      <text x="500" y="1096" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700" fill="#ffffff" text-anchor="middle">Get Free Template &amp; Checklist →</text>
      <text x="500" y="1420" font-family="Arial, Helvetica, sans-serif" font-size="25" font-weight="700" fill="#475569" text-anchor="middle">SHEETCRAFT • ${keywordTag}</text>
    </svg>`;
  }

  if (templateId === "TPL-03") {
    return `<svg width="1000" height="1500" xmlns="http://www.w3.org/2000/svg">
      <rect width="1000" height="1500" fill="#ffffff"/>
      <rect x="0" y="0" width="1000" height="18" fill="#15803d"/>
      <text x="80" y="92" font-family="Arial, Helvetica, sans-serif" font-size="23" font-weight="800" fill="#15803d">${badgeText}</text>
      <text x="80" y="175" font-family="Arial, Helvetica, sans-serif" font-size="62" font-weight="800" fill="#0f172a">${titleSvg}</text>
      <text x="80" y="475" font-family="Arial, Helvetica, sans-serif" font-size="30" fill="#475569">${angleSvg}</text>
      <rect x="80" y="610" width="840" height="535" rx="22" fill="#f0fdf4" stroke="#86efac" stroke-width="3"/>
      <rect x="80" y="610" width="840" height="68" rx="22" fill="#166534"/>
      <text x="120" y="654" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#ffffff">Category</text>
      <text x="480" y="654" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#ffffff">Status</text>
      <text x="720" y="654" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#ffffff">Total</text>
      <line x1="80" y1="775" x2="920" y2="775" stroke="#bbf7d0" stroke-width="2"/>
      <line x1="80" y1="870" x2="920" y2="870" stroke="#bbf7d0" stroke-width="2"/>
      <line x1="80" y1="965" x2="920" y2="965" stroke="#bbf7d0" stroke-width="2"/>
      <text x="120" y="740" font-family="Arial, Helvetica, sans-serif" font-size="26" fill="#0f172a">Income &amp; Payout Log</text>
      <text x="480" y="740" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#15803d">Auto-Sum</text>
      <text x="720" y="740" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#0f172a">$12,450</text>
      <text x="120" y="835" font-family="Arial, Helvetica, sans-serif" font-size="26" fill="#0f172a">Business Write-Offs</text>
      <text x="480" y="835" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#15803d">Verified</text>
      <text x="720" y="835" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#0f172a">$3,890</text>
      <text x="120" y="930" font-family="Arial, Helvetica, sans-serif" font-size="26" fill="#0f172a">Net Profit &amp; Tax Reserve</text>
      <text x="480" y="930" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#15803d">Ready</text>
      <text x="720" y="930" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#0f172a">$8,560</text>
      <text x="120" y="1055" font-family="Arial, Helvetica, sans-serif" font-size="25" font-weight="700" fill="#166534">+ Full Editable Formula Sheet &amp; Deduction Categories Inside</text>
      <rect x="80" y="1205" width="840" height="98" rx="18" fill="#15803d"/>
      <text x="500" y="1266" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700" fill="#ffffff" text-anchor="middle">Open Full Template Sheet →</text>
      <text x="500" y="1420" font-family="Arial, Helvetica, sans-serif" font-size="25" font-weight="700" fill="#64748b" text-anchor="middle">SheetCraft Spreadsheets</text>
    </svg>`;
  }

  if (templateId === "TPL-04") {
    return `<svg width="1000" height="1500" xmlns="http://www.w3.org/2000/svg">
      <rect width="1000" height="1500" fill="#fefce8"/>
      <rect x="55" y="55" width="890" height="1390" rx="32" fill="#ffffff" stroke="#fde047" stroke-width="4"/>
      <rect x="95" y="102" width="460" height="48" rx="24" fill="#dcfce7"/>
      <text x="325" y="133" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" fill="#166534" text-anchor="middle">${badgeText}</text>
      <text x="80" y="220" font-family="Arial, Helvetica, sans-serif" font-size="60" font-weight="800" fill="#0f172a">${titleSvg}</text>
      <text x="80" y="510" font-family="Arial, Helvetica, sans-serif" font-size="30" fill="#475569">${angleSvg}</text>
      <rect x="95" y="655" width="810" height="110" rx="18" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
      <text x="130" y="720" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#0f172a">1. Click link &amp; copy sheet in one step</text>
      <rect x="95" y="790" width="810" height="110" rx="18" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
      <text x="130" y="855" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#0f172a">2. Log income, bills &amp; write-offs cleanly</text>
      <rect x="95" y="925" width="810" height="110" rx="18" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
      <text x="130" y="990" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#0f172a">3. Save pin &amp; check automatic totals anytime</text>
      <rect x="95" y="1135" width="810" height="98" rx="18" fill="#166534"/>
      <text x="500" y="1196" font-family="Arial, Helvetica, sans-serif" font-size="33" font-weight="700" fill="#ffffff" text-anchor="middle">Grab Your Copy Now →</text>
      <text x="500" y="1385" font-family="Arial, Helvetica, sans-serif" font-size="25" font-weight="700" fill="#64748b" text-anchor="middle">SHEETCRAFT • ${keywordTag}</text>
    </svg>`;
  }

  return `<svg width="1000" height="1500" xmlns="http://www.w3.org/2000/svg">
    <rect width="1000" height="1500" fill="#f0fdf4"/>
    <rect x="55" y="55" width="890" height="1390" rx="32" fill="#ffffff" stroke="#bbf7d0" stroke-width="4"/>
    <rect x="80" y="102" width="480" height="48" rx="24" fill="#dcfce7"/>
    <text x="320" y="133" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" fill="#166534" text-anchor="middle">${badgeText}</text>
    <text x="80" y="225" font-family="Arial, Helvetica, sans-serif" font-size="62" font-weight="800" fill="#0f172a">${titleSvg}</text>
    <line x1="80" y1="505" x2="920" y2="505" stroke="#e2e8f0" stroke-width="3"/>
    <text x="80" y="575" font-family="Arial, Helvetica, sans-serif" font-size="31" fill="#334155">${angleSvg}</text>
    <rect x="80" y="730" width="840" height="285" rx="22" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
    <text x="120" y="800" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">• Save for later &amp; skip messy manual math</text>
    <text x="120" y="870" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">• Pre-built formulas &amp; clear categories</text>
    <text x="120" y="940" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">• Built for freelancers &amp; solo builders</text>
    <rect x="80" y="1115" width="840" height="100" rx="18" fill="#15803d"/>
    <text x="500" y="1176" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700" fill="#ffffff" text-anchor="middle">Get the Free &amp; Paid Templates →</text>
    <text x="500" y="1385" font-family="Arial, Helvetica, sans-serif" font-size="25" font-weight="700" fill="#64748b" text-anchor="middle">SHEETCRAFT • ${keywordTag}</text>
  </svg>`;
}

// Reads the Queue tab (columns A to N). Column N holds the keyword each pin was made from.
function buildQueueLookup(existingQueue) {
  const byQueueId = new Map();
  const byPinId = new Map();

  for (let i = 1; i < existingQueue.length; i++) {
    const row = existingQueue[i] || [];
    const queueId = String(row[0] || "").trim().toLowerCase();
    const pinId = normalizePinId(row[11]);
    const item = {
      queueId: String(row[0] || "").trim(),
      pinTitle: String(row[1] || "").trim(),
      boardName: String(row[4] || "").trim(),
      decisionAngle: String(row[5] || "").trim(),
      utmUrl: String(row[6] || "").trim(),
      templateId: String(row[7] || "").trim(),
      pinId,
      boardId: String(row[12] || "").trim(),
      keyword: String(row[13] || "").trim(),
    };

    if (queueId) byQueueId.set(queueId, item);
    if (pinId) byPinId.set(pinId, item);
  }

  return { byQueueId, byPinId };
}

// Counts how many pins each keyword already has, so the least-used keywords go first.
// Older rows have no keyword in column N, so for them we look for the keyword inside the pin title.
function buildKeywordUsage(existingQueue, keywordRows) {
  const usage = new Map();
  const bump = (kw) => usage.set(kw, (usage.get(kw) || 0) + 1);

  for (let i = 1; i < existingQueue.length; i++) {
    const row = existingQueue[i] || [];
    const recorded = String(row[13] || "").trim().toLowerCase();
    if (recorded) {
      bump(recorded);
      continue;
    }
    const title = String(row[1] || "").toLowerCase();
    if (!title) continue;
    for (const k of keywordRows) {
      const kw = k.keyword.toLowerCase();
      if (title.includes(kw)) bump(kw);
    }
  }
  return usage;
}

async function main() {
  if (!SHEET_ID) throw new Error("Missing GOOGLE_SHEET_ID or SHEET_ID");

  const auth = getAuthClient();
  const sheets = google.sheets({ version: "v4", auth });

  const [kwRes, winRes, queueRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Keywords!A2:G" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Winners!A2:K" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Queue!A1:N" }),
  ]);

  const activeKeywordRows = (kwRes.data.values || [])
    .map((r) => ({
      keywordId: (r[0] || "").trim(),
      keyword: (r[1] || "").trim(),
      boardName: (r[2] || "").trim(),
      decisionAngle: (r[3] || "").trim(),
      landingPageUrl: (r[4] || "").trim(),
      status: (r[6] || "").trim().toUpperCase(),
    }))
    .filter((r) => r.keyword && ["ACTIVE", "LIVE", "READY"].includes(r.status));

  // Skip keywords whose board name we do not know, instead of sending them to the wrong board.
  const keywordRows = activeKeywordRows.filter((r) => {
    if (findBoard(r.boardName)) return true;
    console.warn(`Skipping keyword "${r.keyword}" (${r.keywordId}): unknown board "${r.boardName}"`);
    return false;
  });

  if (!keywordRows.length) {
    throw new Error("No usable rows in Keywords tab (Status = ACTIVE/LIVE/READY with a known board).");
  }

  const existingQueue = queueRes.data.values || [];
  const { byQueueId, byPinId } = buildQueueLookup(existingQueue);

  // Least-used keywords first. Keywords with the same count keep their order in the sheet.
  const usage = buildKeywordUsage(existingQueue, keywordRows);
  keywordRows.sort(
    (a, b) => (usage.get(a.keyword.toLowerCase()) || 0) - (usage.get(b.keyword.toLowerCase()) || 0)
  );

  // GA4 Winners!A2:K columns:
  // A (0): Rank, B (1): Queue_ID, C (2): Pin_ID, D (3): Board_ID, E (4): Template_ID,
  // F (5): Sessions_30d, G (6): Engaged_Sessions_30d, H (7): Conversions_30d,
  // I (8): Weighted_Score, J (9): Destination_UTM_URL, K (10): Synced_At
  const winnerRows = (winRes.data.values || [])
    .map((r, idx) => {
      const rank = Number(r[0] || idx + 1);
      const queueId = String(r[1] || "").trim();
      const pinId = normalizePinId(r[2]);
      const boardId = String(r[3] || "").trim();
      const templateId = String(r[4] || "").trim();
      const weightedScore = Number(r[8] || 0);
      const destinationUtmUrl = String(r[9] || "").trim();

      const qMeta =
        (queueId && byQueueId.get(queueId.toLowerCase())) ||
        (pinId && byPinId.get(pinId)) ||
        null;

      const resolvedBoardName =
        (qMeta && qMeta.boardName) ||
        ID_TO_BOARD_NAME[boardId] ||
        "";

      return {
        rank,
        queueId,
        pinId,
        boardId,
        boardName: resolvedBoardName,
        pinTitle: (qMeta && qMeta.pinTitle) || resolvedBoardName,
        keyword: (qMeta && qMeta.keyword) || "",
        decisionAngle:
          (qMeta && qMeta.decisionAngle) ||
          `Proven ${resolvedBoardName || "spreadsheet"} pin driving engaged visits`,
        templateId,
        weightedScore,
        destinationUtmUrl: destinationUtmUrl || (qMeta && qMeta.utmUrl) || "",
      };
    })
    // A pin only counts as a winner once its score reaches MIN_WINNER_SCORE.
    .filter(
      (r) =>
        (r.pinId || r.queueId) &&
        r.boardName &&
        findBoard(r.boardName) &&
        r.weightedScore >= MIN_WINNER_SCORE
    )
    .sort((a, b) => b.weightedScore - a.weightedScore)
    .slice(0, 5);

  // Next queue number = highest number already used + 1 (safe even if you delete rows).
  let nextNum = 1;
  for (let i = 1; i < existingQueue.length; i++) {
    const n = parseInt(String((existingQueue[i] || [])[0] || "").split("-").pop(), 10);
    if (!Number.isNaN(n) && n >= nextNum) nextNum = n + 1;
  }

  const hasWinners = winnerRows.length > 0;
  const cloneTarget = hasWinners
    ? Math.min(Math.round(MAX_WEEKLY_PINS * 0.6), winnerRows.length * MAX_CLONES_PER_WINNER)
    : 0;
  const freshTarget = MAX_WEEKLY_PINS - cloneTarget;

  console.log(
    `Winners with score >= ${MIN_WINNER_SCORE}: ${winnerRows.length}. Plan: ${cloneTarget} copies of winners, ${freshTarget} fresh pins.`
  );

  const jobs = [];

  for (let i = 0; i < cloneTarget; i++) {
    const win = winnerRows[i % winnerRows.length];
    const baseUrl = normalizeLandingUrl(
      win.destinationUtmUrl ? win.destinationUtmUrl.split("?")[0] : "",
      win.boardName
    );
    const tplIdx = TEMPLATES.indexOf(win.templateId);
    const nextTemplate =
      tplIdx >= 0
        ? TEMPLATES[(tplIdx + i + 1) % TEMPLATES.length]
        : TEMPLATES[(i + 1) % TEMPLATES.length];

    jobs.push({
      mode: "clone",
      keyword: win.keyword || extractCleanTopic(win.pinTitle, win.boardName),
      boardName: win.boardName,
      decisionAngle: win.decisionAngle,
      baseUrl,
      templateId: nextTemplate,
    });
  }

  for (let i = 0; i < freshTarget; i++) {
    const kw = keywordRows[i % keywordRows.length];
    jobs.push({
      mode: "seed",
      keyword: kw.keyword,
      boardName: kw.boardName,
      decisionAngle: kw.decisionAngle,
      baseUrl: normalizeLandingUrl(kw.landingPageUrl, kw.boardName),
      templateId: TEMPLATES[i % TEMPLATES.length],
    });
  }

  const dateFolder = new Date().toISOString().slice(0, 10);
  const outDir = path.join(process.cwd(), "pins", dateFolder);
  fs.mkdirSync(outDir, { recursive: true });

  const newQueueRows = [];
  const pinsPerBoard = {};

  for (const job of jobs) {
    const board = findBoard(job.boardName);
    if (!board) {
      console.warn(`Skipping pin for "${job.keyword}": unknown board "${job.boardName}"`);
      continue;
    }

    const queueId = `Q-${dateFolder.replace(/-/g, "")}-${String(nextNum++).padStart(3, "0")}`;
    const { pinTitle, pinDescription } = buildNaturalCopy({
      keyword: job.keyword,
      boardName: board.name,
      decisionAngle: job.decisionAngle,
      isClone: job.mode === "clone",
      index: newQueueRows.length,
    });

    const svg = buildPinSvg({
      templateId: job.templateId,
      boardName: board.name,
      title: pinTitle,
      angle: job.decisionAngle,
      keyword: job.keyword,
    });

    const relPngPath = `pins/${dateFolder}/${queueId}.png`;
    const absPngPath = path.join(process.cwd(), relPngPath);
    await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(absPngPath);

    const imageUrl = GITHUB_REPOSITORY
      ? `https://raw.githubusercontent.com/${GITHUB_REPOSITORY}/${GITHUB_BRANCH}/${relPngPath}`
      : relPngPath;

    const destinationUtmUrl = buildUtmUrl(job.baseUrl, {
      boardName: board.name,
      queueId,
      templateId: job.templateId,
      mode: job.mode,
    });

    pinsPerBoard[board.name] = (pinsPerBoard[board.name] || 0) + 1;

    // Columns A to N. Keep "FALSE" as text: the Make.com filter checks for the text FALSE.
    newQueueRows.push([
      queueId,
      pinTitle,
      pinDescription,
      imageUrl,
      board.name,
      job.decisionAngle,
      destinationUtmUrl,
      job.templateId,
      "Pending",
      "FALSE",
      "",
      "",
      board.id,
      job.keyword,
    ]);
  }

  if (!newQueueRows.length) {
    console.log("No pins were generated, so nothing was added to the Queue.");
    return;
  }

  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: "Queue!A:N",
    valueInputOption: "RAW",
    requestBody: { values: newQueueRows },
  });

  console.log(
    `Generated ${newQueueRows.length} pins (${cloneTarget} clones, ${freshTarget} seed/fresh) in ${outDir}`
  );
  console.log("Pins per board:", JSON.stringify(pinsPerBoard));
}

main().catch((err) => {
  console.error("pin-factory failed:", err);
  process.exit(1);
});
