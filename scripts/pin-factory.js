import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { google } from "googleapis";
import { chromium } from "playwright";

const SHEET_ID = process.env.GOOGLE_SHEET_ID || process.env.SHEET_ID;
const MAX_WEEKLY_PINS = Number(process.env.MAX_WEEKLY_PINS || 18);

// A pin must reach this score (from the GA4 sync file) before we copy it.
// 1 visit = 1 point, 1 engaged visit = 4 points, so 10 is about 3 engaged visits.
const MIN_WINNER_SCORE = Number(process.env.MIN_WINNER_SCORE || 2);
// The most copies we make of any single winning pin in one run.
const MAX_CLONES_PER_WINNER = 3;
// Longest pin title we allow (Pinterest cuts long titles, and the image fits about 72 characters).
const MAX_TITLE_LENGTH = 60;

const SITE_BASE_URL = (
  process.env.SITE_BASE_URL || "https://cloudflare-pages.pranithi301728.workers.dev"
).replace(/\/$/, "");
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY || "";
const GITHUB_BRANCH = process.env.GITHUB_REF_NAME || "main";

const TEMPLATES = ["TPL-01", "TPL-02", "TPL-03", "TPL-04", "TPL-05"];

const PALETTES = {
  forest: {
    pageBg: "#f0fdf4",
    cardBg: "#ffffff",
    cardBorder: "#bbf7d0",
    primary: "#14532d",
    accent: "#15803d",
    badgeBg: "#dcfce7",
    badgeText: "#166534",
    softPanelBg: "#f8fafc",
    softPanelBorder: "#e2e8f0",
    ink: "#0f172a",
    mutedInk: "#334155",
  },
  navy: {
    pageBg: "#eff6ff",
    cardBg: "#ffffff",
    cardBorder: "#bfdbfe",
    primary: "#1e3a8a",
    accent: "#1d4ed8",
    badgeBg: "#dbeafe",
    badgeText: "#1e40af",
    softPanelBg: "#f8fafc",
    softPanelBorder: "#e2e8f0",
    ink: "#0f172a",
    mutedInk: "#334155",
  },
  teal: {
    pageBg: "#f0fdfa",
    cardBg: "#ffffff",
    cardBorder: "#99f6e4",
    primary: "#134e4a",
    accent: "#0f766e",
    badgeBg: "#ccfbf1",
    badgeText: "#115e59",
    softPanelBg: "#f8fafc",
    softPanelBorder: "#e2e8f0",
    ink: "#0f172a",
    mutedInk: "#334155",
  },
  amber: {
    pageBg: "#fffbeb",
    cardBg: "#ffffff",
    cardBorder: "#fde68a",
    primary: "#78350f",
    accent: "#b45309",
    badgeBg: "#fef3c7",
    badgeText: "#92400e",
    softPanelBg: "#fffdf7",
    softPanelBorder: "#fde68a",
    ink: "#0f172a",
    mutedInk: "#334155",
  },
};

const VALID_PALETTE_KEYS = Object.keys(PALETTES);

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
    .replace(
      /\s*\((Free Google Sheet|Google Sheet Template|Auto-Formulas|Auto-Totals|Copy the Google Sheet)\)\s*$/i,
      ""
    )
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

// Remove leading "free" so titles don't duplicate or violate paid product rules.
function stripLeadingFree(str = "") {
  return String(str).trim().replace(/^free\s+/i, "");
}

// Remove standalone "free" references when isPaid is true.
function stripFreeWords(str = "") {
  return String(str)
    .replace(/\(\s*free\b[^)]*\)/gi, "")
    .replace(/\bfree\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.:;!?])/g, "$1")
    .trim();
}

// Remove immediate duplicate consecutive words (e.g., "Sheet Sheet" -> "Sheet").
function deduplicateAdjacentWords(str = "") {
  return String(str)
    .replace(/\b([a-z0-9]+)\s+\1\b/gi, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// Cuts text at a whole word, never in the middle of one.
function truncateAtWord(str, maxLen) {
  const text = String(str || "").trim();
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > 12 ? cut.slice(0, lastSpace) : cut;
  return base.replace(/[\s:,\-–—(]+$/, "");
}

// Takes the first title that fits. The last one in the list is the plain keyword.
function pickTitle(candidates, maxLen = MAX_TITLE_LENGTH) {
  for (const candidate of candidates) {
    if (candidate.length <= maxLen) return candidate;
  }
  return truncateAtWord(candidates[candidates.length - 1], maxLen);
}

function sanitizeCopyItem(rawItem, job, index) {
  const fallback = buildNaturalCopy({
    keyword: job.keyword,
    boardName: job.boardName,
    decisionAngle: job.decisionAngle,
    isClone: job.mode === "clone",
    isPaid: job.isPaid,
    index,
  });

  let pinTitle = String(rawItem?.pinTitle || "").trim() || fallback.pinTitle;
  let pinDescription = String(rawItem?.pinDescription || "").trim() || fallback.pinDescription;
  let ctaText = String(rawItem?.ctaText || "").trim() || fallback.ctaText;

  if (job.isPaid) {
    pinTitle = stripFreeWords(pinTitle) || fallback.pinTitle;
    pinDescription = stripFreeWords(pinDescription) || fallback.pinDescription;
    ctaText = stripFreeWords(ctaText) || fallback.ctaText;
  }

  pinTitle = truncateAtWord(toTitleCase(deduplicateAdjacentWords(pinTitle)), MAX_TITLE_LENGTH);
  if (!pinTitle) pinTitle = fallback.pinTitle;

  pinDescription = truncateAtWord(pinDescription.replace(/\s+/g, " ").trim(), 450);
  if (pinDescription.length < 180) {
    pinDescription = fallback.pinDescription;
  }

  ctaText = truncateAtWord(ctaText.replace(/\s+/g, " ").trim(), 30);
  if (!ctaText) ctaText = fallback.ctaText;

  const rawBullets = Array.isArray(rawItem?.imageBullets) ? rawItem.imageBullets : [];
  const cleanBullets = rawBullets
    .map((b) => {
      let text = String(b || "").replace(/^[✓•\-*]+\s*/, "").trim();
      if (job.isPaid) text = stripFreeWords(text);
      return truncateAtWord(text, 41);
    })
    .filter(Boolean)
    .slice(0, 3);

  while (cleanBullets.length < 3) {
    cleanBullets.push(fallback.imageBullets[cleanBullets.length]);
  }

  const rawPalette = String(rawItem?.palette || "").trim().toLowerCase();
  const palette = VALID_PALETTE_KEYS.includes(rawPalette) ? rawPalette : fallback.palette;

  return {
    pinTitle,
    pinDescription,
    imageBullets: cleanBullets,
    ctaText,
    palette,
  };
}

function buildNaturalCopy({ keyword, boardName, decisionAngle, isClone, isPaid = false, index = 0 }) {
  const rawKw = (keyword || boardName || "Spreadsheet Template").trim();
  const plainKw = stripLeadingFree(rawKw) || rawKw;
  const capKw = toTitleCase(deduplicateAdjacentWords(isPaid ? stripFreeWords(plainKw) : plainKw));
  const lowerKw = capKw.toLowerCase();
  const cleanAngle = (isPaid ? stripFreeWords(decisionAngle || "") : (decisionAngle || ""))
    .trim()
    .replace(/[.!]+$/, "");

  const sheetTag = isPaid
    ? /google sheet/i.test(capKw)
      ? "Pro Template"
      : "Google Sheet Template"
    : /google sheet/i.test(capKw)
      ? "Free Template"
      : "Free Google Sheet";

  const easyTag = /^(simple|easy)\b/i.test(capKw) ? "Step by Step" : "Made Simple";

  const seedTitles = [
    [`${capKw} (${sheetTag})`, capKw],
    [`${capKw}: Simple 5-Minute Setup`, capKw],
    [`Start Here: ${capKw}`, capKw],
    [easyTag === "Made Simple" ? `${capKw} Made Simple` : `${capKw}: Step by Step`, capKw],
  ];

  const cloneTitles = [
    [`${capKw} (Copy the Google Sheet)`, capKw],
    [`${capKw}: Auto-Totals Included`, capKw],
    [`Save This: ${capKw}`, capKw],
    [`${capKw}: Ready-to-Use Sheet`, capKw],
  ];

  const openers = [
    cleanAngle
      ? `${capKw}: ${cleanAngle}. Save this pin for quick tax & bookkeeping reference or open the Google Sheets template to customize your numbers.`
      : `Keep ${lowerKw} organized in one clean spreadsheet tab. Save this pin for later or tap to get the Google Sheets template.`,
    `Skip messy manual math—this pre-built Google Sheets layout handles ${lowerKw} totals and expense tracking automatically. Click through to open your template.`,
    `Everything you need for ${lowerKw} and small business bookkeeping without expensive monthly software. Save for later or grab the ready-to-use sheet now.`,
  ];

  const closers = isPaid
    ? [
        "Built for Google Sheets so you can duplicate, customize, and stay audit-ready all year. Tap to get instant access.",
        "Designed for calm weekly check-ins that take only a few minutes. Click through to download your template.",
        "Instant Google Sheets access with pre-built formulas and clear tax categories. Get your copy today.",
      ]
    : [
        "Built for Google Sheets so you can duplicate, edit, and stay ready all year. Tap to grab your free starter sheet.",
        "Designed for calm weekly check-ins that take only a few minutes. Click through for free template access.",
        "Instant Google Sheets access with pre-built formulas and clear categories. Get your free copy now.",
      ];

  const titlePool = isClone ? cloneTitles : seedTitles;
  const pinTitle = pickTitle(titlePool[index % titlePool.length]);
  const pinDescription = truncateAtWord(
    `${openers[index % openers.length]} ${closers[(index + 1) % closers.length]}`
      .replace(/\s+/g, " ")
      .trim(),
    450
  );

  const imageBullets = isPaid
    ? [
        "Save-Worthy Checklist & Auto-Totals",
        "Instant Google Sheets Copy Included",
        "Ready to Use in Under 10 Minutes",
      ]
    : [
        "Free Starter Checklist & Auto-Totals",
        "Instant Google Sheets Copy (No App)",
        "Ready to Use in Under 10 Minutes",
      ];

  const ctaText = isPaid
    ? truncateAtWord("Get Full Google Sheet →", 30)
    : truncateAtWord("Get Free Template →", 30);

  const palette = VALID_PALETTE_KEYS[index % VALID_PALETTE_KEYS.length];

  return { pinTitle, pinDescription, imageBullets, ctaText, palette };
}

function buildBatchPrompt(jobs) {
  const jobList = jobs.map((j, idx) => ({
    index: idx,
    keyword: j.keyword,
    boardName: j.boardName,
    decisionAngle: j.decisionAngle,
    isPaid: j.isPaid,
    mode: j.mode,
  }));

  return `
You are a senior Pinterest SEO & conversion copywriter for SheetCraft (Google Sheets templates for US freelancers, solopreneurs, and small business owners).
Generate conversion-focused Pinterest copy and visual settings for ALL ${jobs.length} pin jobs below in ONE batch.

JOBS INPUT (JSON):
${JSON.stringify(jobList, null, 2)}

STRICT RULES FOR EVERY PIN OBJECT:
1. "pinTitle": Strictly <= 60 characters, Title Case, high buyer intent, NO duplicate/repeated words.
   - CRITICAL: If "isPaid" is true, NEVER use the word "Free" anywhere in pinTitle, pinDescription, imageBullets, or ctaText.
   - If "isPaid" is false, you may highlight "Free" naturally without repeating it.
2. "pinDescription": 250 to 450 characters of natural US buyer SEO copy incorporating 2 to 3 related search terms (e.g., Google Sheets template, bookkeeping, tax write-offs, expense tracker, cash flow) and ending with a clear call to action.
3. "imageBullets": Array of exactly 3 custom, topic-specific benefit bullets tailored to that job's keyword/board, each strictly under 42 characters (no leading checkmarks or bullets).
4. "ctaText": Strictly <= 30 characters button label with "→" at the end (e.g., "Get Full Template →" for paid, "Get Free Starter Sheet →" for free).
5. "palette": Choose the best fitting visual color palette strictly from: "forest", "navy", "teal", or "amber".

Return ONLY valid JSON matching this exact root object schema (with ${jobs.length} items in "pins", in the exact same order as the input jobs):
{
  "pins": [
    {
      "pinTitle": "...",
      "pinDescription": "...",
      "imageBullets": ["...", "...", "..."],
      "ctaText": "...",
      "palette": "forest"
    }
  ]
}
`.trim();
}

async function callGeminiBatch(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is missing");

  const model = process.env.GEMINI_MODEL ||"gemini-3.5-flash-lite";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.5,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 250)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) throw new Error("Gemini returned empty text");
  return JSON.parse(rawText);
}

async function callGroqBatch(prompt) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error("GROQ_API_KEY is missing");

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      response_format: { type: "json_object" },
      temperature: 0.5,
      messages: [
        {
          role: "system",
          content: "You are a Pinterest SEO copywriter. Always output valid JSON matching the requested schema.",
        },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq HTTP ${res.status}: ${errText.slice(0, 250)}`);
  }

  const data = await res.json();
  const rawText = data?.choices?.[0]?.message?.content;
  if (!rawText) throw new Error("Groq returned empty content");
  return JSON.parse(rawText);
}

async function callOpenRouterBatch(prompt) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is missing");

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": SITE_BASE_URL,
      "X-Title": "SheetCraft Pin Factory",
    },
    body: JSON.stringify({
      model: "openrouter/free",
      response_format: { type: "json_object" },
      temperature: 0.5,
      messages: [
        {
          role: "system",
          content: "You are a Pinterest SEO copywriter. Always output valid JSON matching the requested schema.",
        },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OpenRouter HTTP ${res.status}: ${errText.slice(0, 250)}`);
  }

  const data = await res.json();
  const rawText = data?.choices?.[0]?.message?.content;
  if (!rawText) throw new Error("OpenRouter returned empty content");
  return JSON.parse(rawText);
}

// 3-Tier Free AI Batch Generator: Gemini -> Groq -> OpenRouter -> Local Fallback
async function generateBatchPinCopy(jobs) {
  if (!jobs.length) return [];

  const prompt = buildBatchPrompt(jobs);
  const providers = [
    { name: "Gemini (gemini-2.5-flash)", fn: () => callGeminiBatch(prompt) },
    { name: "Groq (llama-3.3-70b-versatile)", fn: () => callGroqBatch(prompt) },
    { name: "OpenRouter (openrouter/free)", fn: () => callOpenRouterBatch(prompt) },
  ];

  for (const provider of providers) {
    try {
      console.log(`Requesting batch pin copy from ${provider.name} for ${jobs.length} job(s)...`);
      const result = await provider.fn();
      const pins = Array.isArray(result?.pins) ? result.pins : Array.isArray(result) ? result : null;
      if (!pins || pins.length === 0) {
        throw new Error("Response JSON did not contain a non-empty 'pins' array");
      }
      console.log(`Batch pin copy generated via ${provider.name} (${pins.length}/${jobs.length} items).`);
      return jobs.map((job, idx) => sanitizeCopyItem(pins[idx] || {}, job, idx));
    } catch (err) {
      console.warn(`${provider.name} failed (${err.message}); falling back to next tier...`);
    }
  }

  console.warn("All 3 AI tiers failed or lacked API keys; using local buildNaturalCopy() fallback.");
  return jobs.map((job, idx) =>
    buildNaturalCopy({
      keyword: job.keyword,
      boardName: job.boardName,
      decisionAngle: job.decisionAngle,
      isClone: job.mode === "clone",
      isPaid: job.isPaid,
      index: idx,
    })
  );
}

async function fetchLifestylePhotos(count = 16) {
  const queries = [
    "person working on laptop desk",
    "freelancer home office coffee",
    "hands typing on laptop workspace",
    "modern desk setup tablet",
  ];
  const query = queries[Math.floor(Math.random() * queries.length)];

  // Tier 1: Unsplash API
  const unsplashKey = process.env.UNSPLASH_ACCESS_KEY;
  if (unsplashKey) {
    try {
      const unsplashUrl = "https://" + "https://unsplash.com";
      const res = await fetch(
        `${unsplashUrl}?query=${encodeURIComponent(query)}&orientation=portrait&per_page=${count}`,
        { headers: { Authorization: `Client-ID ${unsplashKey}` } }
      );
      if (res.ok) {
        const data = await res.json();
        const urls = (data.results || []).map((p) => p.urls?.regular).filter(Boolean);
        if (urls.length) {
          console.log(`Fetched ${urls.length} lifestyle photos from Unsplash.`);
          return urls;
        }
      } else {
        console.warn(`Unsplash HTTP ${res.status}; falling back to Openverse...`);
      }
    } catch (err) {
      console.warn(`Unsplash failed (${err.message}); falling back to Openverse...`);
    }
  }

  // Tier 2: Openverse API (Zero-key fallback)
  try {
    const openverseUrl = "https://" + "api.openverse.org/v1/images/";
    const res = await fetch(
      `${openverseUrl}?q=${encodeURIComponent(query)}&aspect_ratio=tall&page_size=${count}`,
      { headers: { "User-Agent": "SheetCraftPinFactory/1.0" } }
    );
    if (res.ok) {
      const data = await res.json();
      const urls = (data.results || []).map((p) => p.url).filter(Boolean);
      console.log(`Fetched ${urls.length} lifestyle photos from Openverse.`);
      return urls;
    }
  } catch (err) {
    console.warn(`Openverse failed (${err.message}); using solid brand backgrounds.`);
  }

  return [];
}

async function getPreviewDataUri(boardName, index, productId = "") {
  const previewFiles = [
    "PROD-19-03-2.png",
    "PROD-PAID-22-1.png",
    "PROD-PAID-22-4.png",
    "PROD-PAID-22-5.png",
  ];

  const cleanPid = String(productId || "").trim().toLowerCase();
  const exactMatch = cleanPid
    ? previewFiles.filter((f) => f.toLowerCase().startsWith(cleanPid))
    : [];
  const pool = exactMatch.length ? exactMatch : previewFiles;
  const chosenFile = pool[index % pool.length];

  const rawHost = "https://" + "raw." + "githubusercontent.com";
  const remoteUrl = `${rawHost}/pranithi301728/cloudflare-pages/main/assets/previews/${chosenFile}`;

  try {
    const res = await fetch(remoteUrl);
    if (!res.ok) return "";
    const arrayBuf = await res.arrayBuffer();
    const base64 = Buffer.from(arrayBuf).toString("base64");
    return `data:image/png;base64,${base64}`;
  } catch {
    return "";
  }
}


function buildPinHtml({ templateId, boardName, title, keyword, ctaText, palette, previewUri, photoUrl }) {
  const theme = PALETTES[palette] || PALETTES.forest;
  const badge = escapeXml((boardName || "SHEETCRAFT").toUpperCase());
  const safeTitle = escapeXml(title);
  const safeCta = escapeXml(ctaText || "Open Template Sheet ->");
  const safeKw = escapeXml(keyword || "Google Sheets Template");

  const hasPhoto = Boolean(photoUrl);
  const bgStyle = hasPhoto
    ? `background-image: linear-gradient(180deg, rgba(15,23,42,0.88) 0%, rgba(15,23,42,0.52) 45%, rgba(15,23,42,0.94) 100%), url('${photoUrl}'); background-size: cover; background-position: center;`
    : `background: ${theme.pageBg};`;

  const screenHtml = previewUri
    ? `<img src="${previewUri}" style="width:100%; height:100%; object-fit:cover; object-position:top; display:block;" />`
    : `<div style="padding:36px; background:#fff; height:100%; font-family:sans-serif;">
         <div style="color:#166534; font-weight:800; font-size:22px;">SheetCraft_2026_Tracker.gsheet</div>
         <div style="font-size:48px; font-weight:900; margin-top:20px; color:#0f172a;">$68,400</div>
       </div>`;

  const layouts = {
    "TPL-01": `
      <div class="canvas" style="${bgStyle} color:#fff;">
        <div class="badge" style="background:#22c55e; color:#052e16;">${badge}</div>
        <h1 class="title" style="color:#fff;">${safeTitle}</h1>
        <div class="laptop-wrap" style="transform: perspective(1100px) rotateY(-10deg) rotateX(4deg);">
          <div class="laptop-screen">${screenHtml}</div>
          <div class="laptop-base"></div>
        </div>
        <div class="cta" style="background:#22c55e; color:#052e16;">${safeCta}</div>
        <div class="footer" style="color:#cbd5e1;">SHEETCRAFT • ${safeKw}</div>
      </div>`,

    "TPL-02": `
      <div class="canvas" style="background:${theme.pageBg}; color:${theme.ink}; padding:0;">
        <div style="height:460px; width:100%; ${hasPhoto ? `background-image:url('${photoUrl}'); background-size:cover; background-position:center;` : `background:${theme.primary};`}"></div>
        <div style="padding:44px 68px; flex:1; display:flex; flex-direction:column; justify-content:space-between;">
          <div>
            <div class="badge" style="background:${theme.badgeBg}; color:${theme.badgeText};">${badge}</div>
            <h1 class="title" style="font-size:58px; margin-top:18px;">${safeTitle}</h1>
          </div>
          <div class="tablet-frame" style="height:370px;">${screenHtml}</div>
          <div class="cta" style="background:${theme.accent}; color:#fff;">${safeCta}</div>
        </div>
      </div>`,

    "TPL-03": `
      <div class="canvas" style="background:radial-gradient(circle at top right, #1e293b, #090d16); color:#fff;">
        <div class="badge" style="background:${theme.badgeBg}; color:${theme.badgeText};">${badge} • GOOGLE SHEETS</div>
        <h1 class="title" style="color:#fff;">${safeTitle}</h1>
        <div class="tablet-frame" style="height:610px; border:14px solid #334155; transform: perspective(1000px) rotateY(8deg) rotateX(3deg);">${screenHtml}</div>
        <div class="cta" style="background:${theme.accent}; color:#fff;">${safeCta}</div>
        <div class="footer" style="color:#94a3b8;">SHEETCRAFT • INSTANT DIGITAL TEMPLATE</div>
      </div>`,

    "TPL-04": `
      <div class="canvas" style="background:#ffffff; color:#0f172a; border-top:22px solid ${theme.accent};">
        <div class="badge" style="background:${theme.badgeBg}; color:${theme.badgeText};">${badge}</div>
        <h1 class="title">${safeTitle}</h1>
        <div style="background:${theme.pageBg}; padding:28px; border-radius:28px; border:3px solid ${theme.cardBorder};">
          <div class="tablet-frame" style="height:560px;">${screenHtml}</div>
        </div>
        <div class="cta" style="background:#0f172a; color:#fff;">${safeCta}</div>
        <div class="footer" style="color:#64748b;">SHEETCRAFT • ${safeKw}</div>
      </div>`,

    "TPL-05": `
      <div class="canvas" style="${bgStyle} color:#fff;">
        <div style="background:rgba(15,23,42,0.78); backdrop-filter:blur(12px); padding:48px; border-radius:32px; border:2px solid rgba(255,255,255,0.18); display:flex; flex-direction:column; gap:28px; height:100%; justify-content:space-between;">
          <div>
            <div class="badge" style="background:${theme.badgeBg}; color:${theme.badgeText};">${badge}</div>
            <h1 class="title" style="color:#fff; font-size:60px; margin-top:20px;">${safeTitle}</h1>
          </div>
          <div class="tablet-frame" style="height:540px;">${screenHtml}</div>
          <div class="cta" style="background:#22c55e; color:#052e16;">${safeCta}</div>
        </div>
      </div>`,
  };

  return `<!DOCTYPE html>
  <html>
  <head>
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body { width: 1000px; height: 1500px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; overflow: hidden; }
      .canvas { width: 1000px; height: 1500px; padding: 68px; display: flex; flex-direction: column; justify-content: space-between; }
      .badge { display: inline-block; align-self: flex-start; padding: 12px 26px; border-radius: 999px; font-size: 20px; font-weight: 800; letter-spacing: 0.5px; }
      .title { font-size: 66px; font-weight: 900; line-height: 1.14; letter-spacing: -1px; }
      .laptop-wrap { width: 100%; display: flex; flex-direction: column; align-items: center; filter: drop-shadow(0 28px 45px rgba(0,0,0,0.45)); }
      .laptop-screen { width: 810px; height: 520px; border: 14px solid #1e293b; border-radius: 22px 22px 0 0; overflow: hidden; background: #fff; }
      .laptop-base { width: 890px; height: 26px; background: linear-gradient(180deg, #cbd5e1, #64748b); border-radius: 0 0 18px 18px; }
      .tablet-frame { width: 100%; border-radius: 22px; overflow: hidden; box-shadow: 0 24px 48px rgba(0,0,0,0.22); border: 4px solid #e2e8f0; background: #fff; }
      .cta { width: 100%; padding: 30px; border-radius: 20px; text-align: center; font-size: 35px; font-weight: 800; box-shadow: 0 12px 24px rgba(0,0,0,0.18); }
      .footer { text-align: center; font-size: 22px; font-weight: 700; letter-spacing: 1px; }
    </style>
  </head>
  <body>${layouts[templateId] || layouts["TPL-01"]}</body>
  </html>`;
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
// Uses Column I (timesUsed) when available, plus Queue history fallback.
function buildKeywordUsage(existingQueue, keywordRows) {
  const usage = new Map();
  const bump = (kw) => usage.set(kw, (usage.get(kw) || 0) + 1);

  for (const k of keywordRows) {
    if (k.timesUsed > 0) {
      usage.set(k.keyword.toLowerCase(), k.timesUsed);
    }
  }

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
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Keywords!A2:J" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Winners!A2:K" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Queue!A1:N" }),
  ]);

  // Keywords!A2:J columns:
  // A (0): Keyword_ID, B (1): Keyword, C (2): Board_Name, D (3): Decision_Angle,
  // E (4): Landing_Page_URL, F (5): Seasonal_Trend_Tag, G (6): Status,
  // H (7): Product_ID, I (8): Times_Used, J (9): Last_Used
  const allKeywordRows = (kwRes.data.values || [])
    .map((r, idx) => {
      const productId = String(r[7] || "").trim();
      const parsedTimesUsed = parseInt(String(r[8] || "0").trim(), 10);
      return {
        sheetRowNum: idx + 2,
        keywordId: (r[0] || "").trim(),
        keyword: (r[1] || "").trim(),
        boardName: (r[2] || "").trim(),
        decisionAngle: (r[3] || "").trim(),
        landingPageUrl: (r[4] || "").trim(),
        status: (r[6] || "").trim().toUpperCase(),
        productId,
        isPaid: !productId.toUpperCase().startsWith("PROD-FREE"),
        timesUsed: Number.isNaN(parsedTimesUsed) ? 0 : parsedTimesUsed,
        lastUsed: String(r[9] || "").trim(),
      };
    })
    .filter((r) => r.keyword);

  // Keeps USED rows in memory so cloned Free pins never lose their "Free" label
  const keywordMetaByText = new Map(allKeywordRows.map((k) => [k.keyword.toLowerCase(), k]));

  const activeKeywordRows = allKeywordRows.filter((r) =>
    ["ACTIVE", "LIVE", "READY", "QUEUED_DRIP"].includes(r.status)
  );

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

    const resolvedKeyword = win.keyword || extractCleanTopic(win.pinTitle, win.boardName);
    const matchedKwRow = keywordMetaByText.get(resolvedKeyword.toLowerCase()) || null;

    jobs.push({
      mode: "clone",
      keyword: resolvedKeyword,
      boardName: win.boardName,
      decisionAngle: win.decisionAngle,
      baseUrl,
      templateId: nextTemplate,
      isPaid: matchedKwRow ? matchedKwRow.isPaid : true,
      keywordRow: matchedKwRow,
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
      isPaid: kw.isPaid,
      keywordRow: kw,
    });
  }

  // Generate copy & palette choices for all prepared jobs in a single batch call before rendering SVGs
  const generatedCopyList = await generateBatchPinCopy(jobs);

  const dateFolder = new Date().toISOString().slice(0, 10);
  const outDir = path.join(process.cwd(), "pins", dateFolder);
  fs.mkdirSync(outDir, { recursive: true });

  const newQueueRows = [];
  const pinsPerBoard = {};
  const usedKeywordCounts = new Map(); // sheetRowNum -> { rowMeta, count }

  const lifestylePhotos = await fetchLifestylePhotos(jobs.length);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1000, height: 1500 } });

  try {
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      const board = findBoard(job.boardName);
      if (!board) {
        console.warn(`Skipping pin for "${job.keyword}": unknown board "${job.boardName}"`);
        continue;
      }

      const copy = generatedCopyList[i];
      const queueId = `Q-${dateFolder.replace(/-/g, "")}-${String(nextNum++).padStart(3, "0")}`;

      const html = buildPinHtml({
        templateId: job.templateId,
        boardName: board.name,
        title: copy.pinTitle,
        keyword: job.keyword,
        ctaText: copy.ctaText,
        palette: copy.palette,
        previewUri: await getPreviewDataUri(board.name, i, job.keywordRow?.productId),
        photoUrl: lifestylePhotos.length ? lifestylePhotos[i % lifestylePhotos.length] : "",
      });

      const relPngPath = `pins/${dateFolder}/${queueId}.png`;
      const absPngPath = path.join(process.cwd(), relPngPath);

      await page.setContent(html, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.waitForTimeout(800);
      const rawBuffer = await page.screenshot({ type: "png" });
      await sharp(rawBuffer).png({ compressionLevel: 9 }).toFile(absPngPath);

      const rawHost = "https://" + "https://githubusercontent.com";
      const imageUrl = GITHUB_REPOSITORY
        ? `${rawHost}/${GITHUB_REPOSITORY}/${GITHUB_BRANCH}/${relPngPath}`
        : relPngPath;

      const destinationUtmUrl = buildUtmUrl(job.baseUrl, {
        boardName: board.name,
        queueId,
        templateId: job.templateId,
        mode: job.mode,
      });

      pinsPerBoard[board.name] = (pinsPerBoard[board.name] || 0) + 1;

      if (job.keywordRow) {
        const existingEntry = usedKeywordCounts.get(job.keywordRow.sheetRowNum);
        if (existingEntry) {
          existingEntry.count += 1;
        } else {
          usedKeywordCounts.set(job.keywordRow.sheetRowNum, { rowMeta: job.keywordRow, count: 1 });
        }
      }

      // Columns A to N. Keep "FALSE" as text: the Make.com filter checks for the text FALSE.
      newQueueRows.push([
        queueId,
        copy.pinTitle,
        copy.pinDescription,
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
  } 
    
  finally {
    await browser.close();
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

  // 4. Auto-Rotate Used Drip Keywords (Keywords!G, I, J)
  if (usedKeywordCounts.size > 0) {
    const rotationUpdates = [];

    for (const [sheetRowNum, { rowMeta, count }] of usedKeywordCounts.entries()) {
      const updatedTimesUsed = rowMeta.timesUsed + count;
      const updatedStatus = updatedTimesUsed >= 1 ? "USED" : rowMeta.status;

      rotationUpdates.push(
        {
          range: `Keywords!G${sheetRowNum}`,
          values: [[updatedStatus]],
        },
        {
          range: `Keywords!I${sheetRowNum}:J${sheetRowNum}`,
          values: [[updatedTimesUsed, dateFolder]],
        }
      );
    }

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: {
        valueInputOption: "RAW",
        data: rotationUpdates,
      },
    });

    console.log(`Rotated ${usedKeywordCounts.size} used keyword row(s) in Keywords tab (Status=USED, Times_Used++, Last_Used=${dateFolder}).`);
  }

  console.log(
    `Generated ${newQueueRows.length} pins (${cloneTarget} clones, ${freshTarget} seed/fresh) in ${outDir}`
  );
  console.log("Pins per board:", JSON.stringify(pinsPerBoard));
}

main().catch((err) => {
  console.error("pin-factory failed:", err);
  process.exit(1);
});
