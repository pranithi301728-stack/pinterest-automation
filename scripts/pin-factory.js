import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { google } from "googleapis";

const SHEET_ID = process.env.GOOGLE_SHEET_ID || process.env.SHEET_ID;
const MAX_WEEKLY_PINS = Number(process.env.MAX_WEEKLY_PINS || 18);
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

const ID_TO_BOARD_NAME = Object.entries(BOARD_ID_MAP).reduce((acc, [name, id]) => {
  if (!acc[id]) acc[id] = name;
  return acc;
}, {});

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
  if (/^\d+(\.\d+)?e\+\d+$/i.test(str)) {
    return Number(str).toLocaleString("fullwide", { useGrouping: false });
  }
  return str;
}

function normalizeLandingUrl(rawUrl, boardName) {
  const fallbackPath = `/${slugify(boardName)}/`;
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
  const url = new URL(baseUrl);
  url.searchParams.set("utm_source", "pinterest");
  url.searchParams.set("utm_medium", "organic");
  url.searchParams.set("utm_campaign", slugify(boardName || "general"));
  url.searchParams.set("utm_content", queueId.toLowerCase());
  url.searchParams.set("utm_term", `${templateId.toLowerCase()}-${mode}`);
  return url.toString();
}

function extractCleanTopic(rawTitle, boardName) {
  const cleaned = String(rawTitle || "")
    .replace(/^(How to Handle|A Practical|Stop Losing Track:|Copy This|Clean|Simple)\s+/i, "")
    .replace(/\((Free Google Sheet|Auto-Formulas)\)/i, "")
    .split(":")[0]
    .trim();
  return cleaned || boardName || "Spreadsheet Template";
}

function buildNaturalCopy({ keyword, boardName, decisionAngle, isClone, index = 0 }) {
  const cleanKw = (keyword || boardName || "Spreadsheet Template").trim();
  const capKw = cleanKw.charAt(0).toUpperCase() + cleanKw.slice(1);
  const cleanAngle = (decisionAngle || "").trim().replace(/[.!]+$/, "");

  const seedTitles = [
    `${capKw} Template (Free Google Sheet)`,
    `5-Min ${capKw} System for Solo Builders`,
    `${capKw} Checklist: Catch Every Write-Off`,
    `Start ${capKw} Without Spreadsheet Stress`,
  ];

  const cloneTitles = [
    `Copy This ${capKw} Sheet (Auto-Totals)`,
    `${capKw} Cheat Sheet + Ready Template`,
    `Clean ${capKw} Tracker That Saves Hours`,
    `Easy ${capKw} Setup Before Deadlines Hit`,
  ];

  const openers = [
    cleanAngle
      ? `${cleanAngle}. Save this pin as a quick reference or open the template to customize your numbers.`
      : `Keep ${cleanKw.toLowerCase()} organized in one clean tab. Save this pin for later or tap to get the sheet.`,
    `Skip messy manual math—this pre-built layout handles ${cleanKw.toLowerCase()} totals automatically. Click through to copy your template.`,
    `Everything you need to track ${cleanKw.toLowerCase()} without expensive software. Save for later or grab the starter sheet now.`,
  ];

  const closers = [
    "Built for Google Sheets so you can duplicate, edit, and stay ready all year.",
    "Designed for calm weekly check-ins that take only a few minutes.",
    "Instant Google Sheets access with pre-built formulas and clear categories.",
  ];

  const titlePool = isClone ? cloneTitles : seedTitles;
  const pinTitle = titlePool[index % titlePool.length].slice(0, 75);
  const pinDescription = `${openers[index % openers.length]} ${closers[(index + 1) % closers.length]}`
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 480);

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
    };

    if (queueId) byQueueId.set(queueId, item);
    if (pinId) byPinId.set(pinId, item);
  }

  return { byQueueId, byPinId };
}

async function main() {
  if (!SHEET_ID) throw new Error("Missing GOOGLE_SHEET_ID or SHEET_ID");

  const auth = getAuthClient();
  const sheets = google.sheets({ version: "v4", auth });

  const [kwRes, winRes, queueRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Keywords!A2:G" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Winners!A2:K" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Queue!A1:M" }),
  ]);

  const keywordRows = (kwRes.data.values || [])
    .map((r) => ({
      keywordId: (r[0] || "").trim(),
      keyword: (r[1] || "").trim(),
      boardName: (r[2] || "").trim(),
      decisionAngle: (r[3] || "").trim(),
      landingPageUrl: (r[4] || "").trim(),
      seasonalTag: (r[5] || "").trim(),
      status: (r[6] || "").trim().toUpperCase(),
    }))
    .filter((r) => r.keyword && ["ACTIVE", "LIVE", "READY"].includes(r.status));

  if (!keywordRows.length) {
    throw new Error("No active rows found in Keywords tab (Status = ACTIVE/LIVE/READY).");
  }

  const existingQueue = queueRes.data.values || [];
  const { byQueueId, byPinId } = buildQueueLookup(existingQueue);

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
        sheetRow: idx + 2,
        rank,
        queueId,
        pinId,
        boardId,
        boardName: resolvedBoardName,
        pinTitle: (qMeta && qMeta.pinTitle) || resolvedBoardName,
        decisionAngle:
          (qMeta && qMeta.decisionAngle) ||
          `Proven ${resolvedBoardName || "spreadsheet"} pin driving engaged visits`,
        templateId,
        weightedScore,
        destinationUtmUrl: destinationUtmUrl || (qMeta && qMeta.utmUrl) || "",
        cloneCount: 0,
      };
    })
    .filter((r) => (r.pinId || r.queueId) && r.boardName && r.weightedScore > 0)
    .sort((a, b) => b.weightedScore - a.weightedScore)
    .slice(0, 5);

  let nextNum = Math.max(existingQueue.length, 1);

  const hasWinners = winnerRows.length > 0;
  const cloneTarget = hasWinners ? Math.round(MAX_WEEKLY_PINS * 0.6) : 0;
  const freshTarget = MAX_WEEKLY_PINS - cloneTarget;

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
      winnerRow: win,
      keyword: extractCleanTopic(win.pinTitle, win.boardName),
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
      winnerRow: null,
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

  for (const job of jobs) {
    const queueId = `Q-${dateFolder.replace(/-/g, "")}-${String(nextNum++).padStart(3, "0")}`;
    const { pinTitle, pinDescription } = buildNaturalCopy({
      keyword: job.keyword,
      boardName: job.boardName,
      decisionAngle: job.decisionAngle,
      isClone: job.mode === "clone",
      index: newQueueRows.length,
    });

    const svg = buildPinSvg({
      templateId: job.templateId,
      boardName: job.boardName,
      title: pinTitle,
      angle: job.decisionAngle,
      keyword: job.keyword,
    });

    const relPngPath = `pins/${dateFolder}/${queueId}.png`;
    const absPngPath = path.join(process.cwd(), relPngPath);
    await sharp(Buffer.from(svg)).png({ quality: 92 }).toFile(absPngPath);

    const imageUrl = GITHUB_REPOSITORY
      ? `https://raw.githubusercontent.com/${GITHUB_REPOSITORY}/${GITHUB_BRANCH}/${relPngPath}`
      : relPngPath;

    const destinationUtmUrl = buildUtmUrl(job.baseUrl, {
      boardName: job.boardName,
      queueId,
      templateId: job.templateId,
      mode: job.mode,
    });

    const boardId = BOARD_ID_MAP[job.boardName] || "232005886993345053";

    newQueueRows.push([
      queueId,
      pinTitle,
      pinDescription,
      imageUrl,
      job.boardName,
      job.decisionAngle,
      destinationUtmUrl,
      job.templateId,
      "Pending",
      "FALSE",
      "",
      "",
      boardId,
    ]);
  }

  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: "Queue!A:M",
    valueInputOption: "RAW",
    requestBody: { values: newQueueRows },
  });

  console.log(
    `Generated ${newQueueRows.length} pins (${cloneTarget} clones, ${freshTarget} seed/fresh) in ${outDir}`
  );
}

main().catch((err) => {
  console.error("pin-factory failed:", err);
  process.exit(1);
});
