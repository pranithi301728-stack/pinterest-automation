import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { google } from "googleapis";

const SHEET_ID = process.env.GOOGLE_SHEET_ID;
const MAX_WEEKLY_PINS = Number(process.env.MAX_WEEKLY_PINS || 18);
const SITE_BASE_URL = (
  process.env.SITE_BASE_URL || "https://cloudflare-pages.pranithi301728.workers.dev"
).replace(/\/$/, "");
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY || "";
const GITHUB_BRANCH = process.env.GITHUB_REF_NAME || "main";

const TEMPLATES = ["TPL-01", "TPL-02", "TPL-03", "TPL-04"];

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

function wrapText(text, maxChars, maxLines = 4) {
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

function buildNaturalCopy({ keyword, boardName, decisionAngle, isClone, index = 0 }) {
  const cleanKw = (keyword || boardName || "Spreadsheet Template").trim();
  const capKw = cleanKw.charAt(0).toUpperCase() + cleanKw.slice(1);
  const cleanAngle = (decisionAngle || "").trim().replace(/[.!]+$/, "");

  const seedTitles = [
    `${capKw}: A Calm Way to Stay Organized`,
    `How to Handle ${capKw} Without Spreadsheet Stress`,
    `${capKw} Checklist for Solo Builders`,
    `A Practical ${capKw} Setup You Can Start Today`,
  ];

  const cloneTitles = [
    `${capKw}: Cleaner Tracking for Less Effort`,
    `Better ${capKw} Habits Before Deadlines Hit`,
    `${capKw} Made Simple With Ready-to-Use Sheets`,
    `Save Time on ${capKw} With One Clear System`,
  ];

  const openers = [
    cleanAngle ? `${cleanAngle}.` : `Keep ${cleanKw.toLowerCase()} clear and easy all year.`,
    `If ${cleanKw.toLowerCase()} usually feels messy, start with a simple layout you can stick to.`,
    `A clean system makes ${cleanKw.toLowerCase()} easier to review without digging through scattered notes.`,
  ];

  const closers = [
    "Built for Google Sheets so you can copy, customize, and stay on top of your numbers.",
    "Designed for calm, everyday tracking that takes only a few minutes to update.",
    "Grab the free starter sheet or explore the full template on SheetCraft.",
  ];

  const titlePool = isClone ? cloneTitles : seedTitles;
  const pinTitle = titlePool[index % titlePool.length].slice(0, 100);
  const pinDescription = `${openers[index % openers.length]} ${closers[(index + 1) % closers.length]}`
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 480);

  return { pinTitle, pinDescription };
}

function buildPinSvg({ templateId, boardName, title, angle, keyword }) {
  const titleLines = wrapText(title, 22, 4);
  const angleLines = wrapText(angle, 34, 3);
  const badgeText = escapeXml((boardName || "SHEETCRAFT").toUpperCase());
  const keywordTag = escapeXml(keyword || "Google Sheets Template");

  const titleSvg = titleLines
    .map((line, idx) => `<tspan x="80" dy="${idx === 0 ? 0 : 78}">${escapeXml(line)}</tspan>`)
    .join("");

  const angleSvg = angleLines
    .map((line, idx) => `<tspan x="80" dy="${idx === 0 ? 0 : 44}">${escapeXml(line)}</tspan>`)
    .join("");

  if (templateId === "TPL-02") {
    return `<svg width="1000" height="1500" xmlns="http://www.w3.org/2000/svg">
      <rect width="1000" height="1500" fill="#f8fafc"/>
      <rect width="1000" height="620" fill="#14532d"/>
      <rect x="80" y="75" width="460" height="48" rx="24" fill="#bbf7d0"/>
      <text x="310" y="106" font-family="Arial, Helvetica, sans-serif" font-size="21" font-weight="700" fill="#14532d" text-anchor="middle">${badgeText}</text>
      <text x="80" y="210" font-family="Arial, Helvetica, sans-serif" font-size="64" font-weight="800" fill="#ffffff">${titleSvg}</text>
      <rect x="65" y="550" width="870" height="720" rx="28" fill="#ffffff" stroke="#e2e8f0" stroke-width="3"/>
      <text x="80" y="640" font-family="Arial, Helvetica, sans-serif" font-size="32" font-weight="600" fill="#334155">${angleSvg}</text>
      <line x1="80" y1="810" x2="920" y2="810" stroke="#e2e8f0" stroke-width="2"/>
      <text x="115" y="885" font-family="Arial, Helvetica, sans-serif" font-size="30" font-weight="700" fill="#15803d">✓ Instant Google Sheets Copy</text>
      <text x="115" y="950" font-family="Arial, Helvetica, sans-serif" font-size="30" font-weight="700" fill="#15803d">✓ Built-In Formulas &amp; Clean Totals</text>
      <text x="115" y="1015" font-family="Arial, Helvetica, sans-serif" font-size="30" font-weight="700" fill="#15803d">✓ Ready in Under 10 Minutes</text>
      <rect x="115" y="1100" width="770" height="96" rx="18" fill="#15803d"/>
      <text x="500" y="1160" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700" fill="#ffffff" text-anchor="middle">Download the Template →</text>
      <text x="500" y="1420" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#475569" text-anchor="middle">SHEETCRAFT • ${keywordTag}</text>
    </svg>`;
  }

  if (templateId === "TPL-03") {
    return `<svg width="1000" height="1500" xmlns="http://www.w3.org/2000/svg">
      <rect width="1000" height="1500" fill="#ffffff"/>
      <rect x="0" y="0" width="1000" height="18" fill="#15803d"/>
      <text x="80" y="95" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="800" fill="#15803d">${badgeText}</text>
      <text x="80" y="185" font-family="Arial, Helvetica, sans-serif" font-size="64" font-weight="800" fill="#0f172a">${titleSvg}</text>
      <text x="80" y="535" font-family="Arial, Helvetica, sans-serif" font-size="31" fill="#475569">${angleSvg}</text>
      <rect x="80" y="700" width="840" height="460" rx="22" fill="#f0fdf4" stroke="#86efac" stroke-width="3"/>
      <rect x="80" y="700" width="840" height="68" rx="22" fill="#166534"/>
      <text x="120" y="744" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#ffffff">Category</text>
      <text x="480" y="744" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#ffffff">Status</text>
      <text x="720" y="744" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#ffffff">Total</text>
      <line x1="80" y1="865" x2="920" y2="865" stroke="#bbf7d0" stroke-width="2"/>
      <line x1="80" y1="960" x2="920" y2="960" stroke="#bbf7d0" stroke-width="2"/>
      <line x1="80" y1="1055" x2="920" y2="1055" stroke="#bbf7d0" stroke-width="2"/>
      <text x="120" y="830" font-family="Arial, Helvetica, sans-serif" font-size="26" fill="#0f172a">Income &amp; Payout Log</text>
      <text x="480" y="830" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#15803d">Auto-Sum</text>
      <text x="720" y="830" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#0f172a">$12,450</text>
      <text x="120" y="925" font-family="Arial, Helvetica, sans-serif" font-size="26" fill="#0f172a">Business Write-Offs</text>
      <text x="480" y="925" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#15803d">Verified</text>
      <text x="720" y="925" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#0f172a">$3,890</text>
      <text x="120" y="1020" font-family="Arial, Helvetica, sans-serif" font-size="26" fill="#0f172a">Net Profit &amp; Tax Reserve</text>
      <text x="480" y="1020" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#15803d">Ready</text>
      <text x="720" y="1020" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#0f172a">$8,560</text>
      <rect x="80" y="1225" width="840" height="98" rx="18" fill="#15803d"/>
      <text x="500" y="1286" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700" fill="#ffffff" text-anchor="middle">Get the Spreadsheet Template →</text>
      <text x="500" y="1420" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#64748b" text-anchor="middle">SheetCraft Spreadsheets</text>
    </svg>`;
  }

  if (templateId === "TPL-04") {
    return `<svg width="1000" height="1500" xmlns="http://www.w3.org/2000/svg">
      <rect width="1000" height="1500" fill="#fefce8"/>
      <rect x="55" y="55" width="890" height="1390" rx="32" fill="#ffffff" stroke="#fde047" stroke-width="4"/>
      <rect x="95" y="105" width="440" height="48" rx="24" fill="#dcfce7"/>
      <text x="315" y="136" font-family="Arial, Helvetica, sans-serif" font-size="21" font-weight="700" fill="#166534" text-anchor="middle">${badgeText}</text>
      <text x="80" y="235" font-family="Arial, Helvetica, sans-serif" font-size="62" font-weight="800" fill="#0f172a">${titleSvg}</text>
      <text x="80" y="595" font-family="Arial, Helvetica, sans-serif" font-size="31" fill="#475569">${angleSvg}</text>
      <rect x="95" y="775" width="810" height="110" rx="18" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
      <text x="130" y="840" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#0f172a">1. Open in Google Sheets in one click</text>
      <rect x="95" y="910" width="810" height="110" rx="18" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
      <text x="130" y="975" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#0f172a">2. Enter income, bills &amp; write-offs cleanly</text>
      <rect x="95" y="1045" width="810" height="110" rx="18" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
      <text x="130" y="1110" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#0f172a">3. View automatic totals before tax time</text>
      <rect x="95" y="1210" width="810" height="96" rx="18" fill="#166534"/>
      <text x="500" y="1270" font-family="Arial, Helvetica, sans-serif" font-size="33" font-weight="700" fill="#ffffff" text-anchor="middle">Grab Your Copy Now →</text>
      <text x="500" y="1385" font-family="Arial, Helvetica, sans-serif" font-size="25" font-weight="700" fill="#64748b" text-anchor="middle">SHEETCRAFT • ${keywordTag}</text>
    </svg>`;
  }

  return `<svg width="1000" height="1500" xmlns="http://www.w3.org/2000/svg">
    <rect width="1000" height="1500" fill="#f0fdf4"/>
    <rect x="55" y="55" width="890" height="1390" rx="32" fill="#ffffff" stroke="#bbf7d0" stroke-width="4"/>
    <rect x="80" y="105" width="460" height="48" rx="24" fill="#dcfce7"/>
    <text x="310" y="136" font-family="Arial, Helvetica, sans-serif" font-size="21" font-weight="700" fill="#166534" text-anchor="middle">${badgeText}</text>
    <text x="80" y="240" font-family="Arial, Helvetica, sans-serif" font-size="66" font-weight="800" fill="#0f172a">${titleSvg}</text>
    <line x1="80" y1="585" x2="920" y2="585" stroke="#e2e8f0" stroke-width="3"/>
    <text x="80" y="655" font-family="Arial, Helvetica, sans-serif" font-size="32" fill="#334155">${angleSvg}</text>
    <rect x="80" y="845" width="840" height="270" rx="22" fill="#f8fafc" stroke="#e2e8f0" stroke-width="2"/>
    <text x="120" y="915" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">• No complicated accounting software</text>
    <text x="120" y="985" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">• Pre-built formulas &amp; clear categories</text>
    <text x="120" y="1055" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="700" fill="#15803d">• Built for freelancers &amp; solo builders</text>
    <rect x="80" y="1185" width="840" height="100" rx="18" fill="#15803d"/>
    <text x="500" y="1246" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700" fill="#ffffff" text-anchor="middle">Get the Free &amp; Paid Templates →</text>
    <text x="500" y="1385" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#64748b" text-anchor="middle">SHEETCRAFT • ${keywordTag}</text>
  </svg>`;
}

async function main() {
  if (!SHEET_ID) throw new Error("Missing GOOGLE_SHEET_ID");

  const auth = getAuthClient();
  const sheets = google.sheets({ version: "v4", auth });

  const [kwRes, winRes, queueRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Keywords!A2:G" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Winners!A2:K" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Queue!A2:L" }),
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

  const winnerRows = (winRes.data.values || [])
    .map((r, idx) => ({
      sheetRow: idx + 2,
      rank: Number(r[0] || 999),
      weekOf: (r[1] || "").trim(),
      pinId: (r[2] || "").trim(),
      pinTitle: (r[3] || "").trim(),
      boardName: (r[4] || "").trim(),
      decisionAngle: (r[5] || "").trim(),
      destinationUtmUrl: (r[6] || "").trim(),
      weightedScore: Number(r[9] || 0),
      cloneCount: Number(r[10] || 0),
    }))
    .filter((r) => r.pinId && r.boardName)
    .sort((a, b) => b.weightedScore - a.weightedScore)
    .slice(0, 5);

  const existingQueue = queueRes.data.values || [];
  let nextNum = existingQueue.length + 1;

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
    jobs.push({
      mode: "clone",
      winnerRow: win,
      keyword: win.pinTitle,
      boardName: win.boardName,
      decisionAngle: win.decisionAngle,
      baseUrl,
      templateId: TEMPLATES[(i + win.cloneCount + 1) % TEMPLATES.length],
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
  const cloneCountUpdates = new Map();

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
    ]);

    if (job.winnerRow) {
      const prev = cloneCountUpdates.get(job.winnerRow.sheetRow) ?? job.winnerRow.cloneCount;
      cloneCountUpdates.set(job.winnerRow.sheetRow, prev + 1);
    }
  }

  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: "Queue!A:L",
    valueInputOption: "USER_ENTERED",
    requestBody: { values: newQueueRows },
  });

  for (const [sheetRow, updatedCount] of cloneCountUpdates.entries()) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `Winners!K${sheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [[updatedCount]] },
    });
  }

  console.log(
    `Generated ${newQueueRows.length} pins (${cloneTarget} clones, ${freshTarget} seed/fresh) in pins/${dateFolder}.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
