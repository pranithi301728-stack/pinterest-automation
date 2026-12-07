import { google } from "googleapis";

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REFRESH_TOKEN,
  SHEET_ID,
  PINTEREST_ACCESS_TOKEN,
  PINTEREST_REFRESH_TOKEN,
  PINTEREST_CLIENT_ID,
  PINTEREST_CLIENT_SECRET,
  PINTEREST_API_BASE = "https://api.pinterest.com/v5",
} = process.env;

function getSheetsClient() {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN || !SHEET_ID) {
    throw new Error("Missing Google Sheets credentials or SHEET_ID.");
  }
  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
  return google.sheets({ version: "v4", auth });
}

async function refreshPinterestToken() {
  if (PINTEREST_REFRESH_TOKEN && PINTEREST_CLIENT_ID && PINTEREST_CLIENT_SECRET) {
    const basicAuth = Buffer.from(
      `${PINTEREST_CLIENT_ID}:${PINTEREST_CLIENT_SECRET}`
    ).toString("base64");

    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: PINTEREST_REFRESH_TOKEN,
    });

    const res = await fetch(`${PINTEREST_API_BASE}/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Pinterest token refresh failed (${res.status}): ${errText}`);
    }

    const tokenData = await res.json();
    if (!tokenData.access_token) {
      throw new Error("Pinterest token response missing access_token.");
    }
    return tokenData.access_token;
  }

  if (PINTEREST_ACCESS_TOKEN) {
    return PINTEREST_ACCESS_TOKEN;
  }

  throw new Error(
    "Missing Pinterest OAuth credentials. Set PINTEREST_REFRESH_TOKEN + PINTEREST_CLIENT_ID + PINTEREST_CLIENT_SECRET (or PINTEREST_ACCESS_TOKEN)."
  );
}

async function fetchPinAnalytics(accessToken, pinId) {
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const url =
    `${PINTEREST_API_BASE}/pins/${encodeURIComponent(pinId)}/analytics` +
    `?start_date=${startDate}&end_date=${endDate}&metric_types=IMPRESSION,OUTBOUND_CLICK,SAVE&app_types=ALL`;

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Pinterest analytics error for pin ${pinId} (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const daily = data?.all?.daily_metrics || [];

  let impressions = 0;
  let outboundClicks = 0;
  let saves = 0;

  for (const day of daily) {
    const metrics = day?.metrics || {};
    impressions += Number(metrics.IMPRESSION || 0);
    outboundClicks += Number(metrics.OUTBOUND_CLICK || 0);
    saves += Number(metrics.SAVE || 0);
  }

  if (impressions === 0 && outboundClicks === 0 && saves === 0 && data?.all?.summary_metrics) {
    const summary = data.all.summary_metrics;
    impressions = Number(summary.IMPRESSION || 0);
    outboundClicks = Number(summary.OUTBOUND_CLICK || 0);
    saves = Number(summary.SAVE || 0);
  }

  return { impressions, outboundClicks, saves };
}

function getWeekOfMonday(dateObj = new Date()) {
  const d = new Date(dateObj);
  const day = d.getUTCDay();
  const diff = d.getUTCDate() - day + (day === 0 ? -6 : 1);
  d.setUTCDate(diff);
  return d.toISOString().slice(0, 10);
}

async function main() {
  const sheets = getSheetsClient();
  const accessToken = await refreshPinterestToken();

  const [queueRes, existingWinnersRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Queue!A2:L" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Winners!A2:K" }),
  ]);

  const queueRows = queueRes.data.values || [];
  const previousCloneCounts = new Map();

  for (const r of existingWinnersRes.data.values || []) {
    const pid = (r[2] || "").trim();
    const clones = Number(r[10] || 0);
    if (pid) {
      previousCloneCounts.set(pid, Math.max(previousCloneCounts.get(pid) || 0, clones));
    }
  }

  const nowMs = Date.now();
  const fortyEightHoursMs = 48 * 60 * 60 * 1000;
  const eligiblePins = [];

  for (const r of queueRows) {
    const queueId = (r[0] || "").trim();
    const pinTitle = (r[1] || "").trim();
    const boardName = (r[4] || "").trim();
    const decisionAngle = (r[5] || "").trim();
    const destinationUtmUrl = (r[6] || "").trim();
    const status = (r[8] || "").trim().toLowerCase();
    const posted = (r[9] || "").trim().toUpperCase() === "TRUE";
    const postedTimestampStr = (r[10] || "").trim();
    const pinId = (r[11] || "").trim();

    if (!pinId || (!posted && status !== "posted") || !postedTimestampStr) continue;

    const postedMs = Date.parse(postedTimestampStr);
    if (Number.isNaN(postedMs)) continue;

    const isEligible48h = nowMs - postedMs >= fortyEightHoursMs;
    if (!isEligible48h) continue;

    // 1. Crash-proof pin loop: skip deleted or unindexed pins instead of aborting
    let metrics;
    try {
      metrics = await fetchPinAnalytics(accessToken, pinId);
    } catch (err) {
      console.warn(`Skipping pin ${pinId} (${queueId}): ${err.message}`);
      continue;
    }

    const { impressions, outboundClicks, saves } = metrics;

    // 2. Impression tie-breaker (+ impressions * 0.01) for early warm-up ranking
    const weightedScore = Number(
      (outboundClicks * 2 + saves * 4 + impressions * 0.01).toFixed(2)
    );

    eligiblePins.push({
      queueId,
      pinId,
      pinTitle,
      boardName,
      decisionAngle,
      destinationUtmUrl,
      postedTimestamp: postedTimestampStr,
      eligible48hCheck: "TRUE",
      impressions,
      outboundClicks,
      saves,
      weightedScore,
      cloneCount: previousCloneCounts.get(pinId) || 0,
    });
  }

  const updatedAtIso = new Date().toISOString();

  // Write eligible pin analytics rows into Analytics!A2:J
  if (eligiblePins.length > 0) {
    const analyticsValues = eligiblePins.map((p) => [
      p.pinId,
      p.boardName,
      p.decisionAngle,
      p.postedTimestamp,
      p.eligible48hCheck,
      p.impressions,
      p.outboundClicks,
      p.saves,
      p.weightedScore,
      updatedAtIso,
    ]);

    await sheets.spreadsheets.values.clear({
      spreadsheetId: SHEET_ID,
      range: "Analytics!A2:J",
    });

    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: "Analytics!A2",
      valueInputOption: "USER_ENTERED",
      requestBody: { values: analyticsValues },
    });
  }

  // 3. Sort by Weighted_Score descending and keep Top 8 for Winners!A2:K9
  const top8 = [...eligiblePins]
    .sort((a, b) => b.weightedScore - a.weightedScore)
    .slice(0, 8);

  const weekOf = getWeekOfMonday(new Date());
  const winnerRows = top8.map((p, index) => [
    index + 1,
    weekOf,
    p.pinId,
    p.pinTitle,
    p.boardName,
    p.decisionAngle,
    p.destinationUtmUrl,
    p.outboundClicks,
    p.saves,
    p.weightedScore,
    p.cloneCount,
  ]);

  await sheets.spreadsheets.values.clear({
    spreadsheetId: SHEET_ID,
    range: "Winners!A2:K",
  });

  if (winnerRows.length > 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: "Winners!A2",
      valueInputOption: "USER_ENTERED",
      requestBody: { values: winnerRows },
    });
  }

  console.log(
    `Evaluated ${eligiblePins.length} pins (>=48h old); updated Analytics and saved Top ${winnerRows.length} to Winners.`
  );
}

main().catch((err) => {
  console.error("analytics-cloner failed:", err);
  process.exit(1);
});
