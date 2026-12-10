const SHEET_ID = process.env.SHEET_ID;
const GA4_PROPERTY_ID = process.env.GA4_PROPERTY_ID;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;

if (!SHEET_ID || !GA4_PROPERTY_ID || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) {
  console.error(
    "Missing required environment variables. Required: SHEET_ID, GA4_PROPERTY_ID, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN."
  );
  process.exit(1);
}

async function getGoogleAccessToken() {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google OAuth token refresh failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return data.access_token;
}

async function fetchSheetValues(accessToken, range) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    SHEET_ID
  )}/values/${encodeURIComponent(range)}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets read failed (${range}) (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return data.values || [];
}

async function overwriteSheetValues(accessToken, range, values) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    SHEET_ID
  )}/values/${encodeURIComponent(range)}?valueInputOption=RAW`;

  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets write failed (${range}) (${res.status}): ${errText}`);
  }
}

async function clearSheetValues(accessToken, range) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    SHEET_ID
  )}/values/${encodeURIComponent(range)}:clear`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets clear failed (${range}) (${res.status}): ${errText}`);
  }
}

async function fetchGa4PinterestReport(accessToken) {
  const cleanPropertyId = String(GA4_PROPERTY_ID).replace(/^properties\//, "").trim();
  const url = `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(
    cleanPropertyId
  )}:runReport`;

  const payload = {
    dateRanges: [{ startDate: "30daysAgo", endDate: "today" }],
    dimensions: [
      { name: "sessionManualAdContent" },
      { name: "sessionCampaignName" },
    ],
    metrics: [
      { name: "sessions" },
      { name: "engagedSessions" },
      { name: "conversions" },
    ],
    dimensionFilter: {
      filter: {
        fieldName: "sessionSource",
        stringFilter: {
          matchType: "EXACT",
          value: "pinterest",
          caseSensitive: false,
        },
      },
    },
    limit: 1000,
  };

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GA4 Data API runReport failed (${res.status}): ${errText}`);
  }

  return res.json();
}

function normalizePinId(raw) {
  if (raw === undefined || raw === null) return "";
  const str = String(raw).trim();
  // 2.32E+17 means Sheets already rounded the ID, so the real number is lost. Return blank instead of a wrong guess.
  if (/^\d+(\.\d+)?e\+\d+$/i.test(str)) return "";
  return str;
}

function parseQueueMap(queueRows) {
  const map = new Map();
  // Assumes Queue!A2:M rows:
  // A (0): Queue_ID, G (6): Destination_UTM_URL, H (7): Template_ID,
  // I (8): Status, J (9): Posted, K (10): Posted_Timestamp, L (11): Pin_ID, M (12): Board_ID
  for (let i = 1; i < queueRows.length; i++) {
    const row = queueRows[i] || [];
    const queueId = String(row[0] || "").trim();
    if (!queueId) continue;

    map.set(queueId.toLowerCase(), {
      queueId,
      utmUrl: String(row[6] || "").trim(),
      templateId: String(row[7] || "").trim(),
      status: String(row[8] || "").trim(),
      postedTimestamp: String(row[10] || "").trim(),
      pinId: normalizePinId(row[11]),
      boardId: String(row[12] || "").trim(),
    });
  }
  return map;
}

async function run() {
  const accessToken = await getGoogleAccessToken();
  const [queueRows, ga4Report] = await Promise.all([
    fetchSheetValues(accessToken, "Queue!A1:M"),
    fetchGa4PinterestReport(accessToken),
  ]);

  const queueMap = parseQueueMap(queueRows);
  const aggregated = new Map();

  for (const row of ga4Report.rows || []) {
    const utmContent = String(row.dimensionValues?.[0]?.value || "").trim();
    const campaignName = String(row.dimensionValues?.[1]?.value || "").trim();
    const sessions = Number(row.metricValues?.[0]?.value || 0);
    const engagedSessions = Number(row.metricValues?.[1]?.value || 0);
    const conversions = Number(row.metricValues?.[2]?.value || 0);

    const key = (utmContent || campaignName || "(not set)").toLowerCase();
    const qMeta = queueMap.get(key) || {};
    const score = conversions * 5 + engagedSessions * 3 + sessions * 1;

    const existing = aggregated.get(key);
    if (!existing) {
      aggregated.set(key, {
        queueId: qMeta.queueId || utmContent || campaignName || "(not set)",
        pinId: qMeta.pinId || "",
        boardId: qMeta.boardId || "",
        templateId: qMeta.templateId || "",
        campaignName,
        sessions,
        engagedSessions,
        conversions,
        score,
        utmUrl: qMeta.utmUrl || "",
      });
    } else {
      existing.sessions += sessions;
      existing.engagedSessions += engagedSessions;
      existing.conversions += conversions;
      existing.score += score;
    }
  }

  const ranked = Array.from(aggregated.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.engagedSessions !== a.engagedSessions) return b.engagedSessions - a.engagedSessions;
    return b.sessions - a.sessions;
  });

  const syncedAt = new Date().toISOString();

  const analyticsRows = [
    [
      "Queue_ID",
      "Pin_ID",
      "Board_ID",
      "Template_ID",
      "Campaign",
      "Sessions_30d",
      "Engaged_Sessions_30d",
      "Conversions_30d",
      "Weighted_Score",
      "Synced_At",
    ],
    ...ranked.map((item) => [
      item.queueId,
      item.pinId,
      item.boardId,
      item.templateId,
      item.campaignName,
      item.sessions,
      item.engagedSessions,
      item.conversions,
      item.score,
      syncedAt,
    ]),
  ];

  const topWinners = ranked.slice(0, 8);
  const winnersRows = [
    [
      "Rank",
      "Queue_ID",
      "Pin_ID",
      "Board_ID",
      "Template_ID",
      "Sessions_30d",
      "Engaged_Sessions_30d",
      "Conversions_30d",
      "Weighted_Score",
      "Destination_UTM_URL",
      "Synced_At",
    ],
    ...topWinners.map((item, idx) => [
      idx + 1,
      item.queueId,
      item.pinId,
      item.boardId,
      item.templateId,
      item.sessions,
      item.engagedSessions,
      item.conversions,
      item.score,
      item.utmUrl,
      syncedAt,
    ]),
  ];

    // Write the new data first. If this fails, the old data stays in place.
  await Promise.all([
    overwriteSheetValues(accessToken, "Analytics!A1", analyticsRows),
    overwriteSheetValues(accessToken, "Winners!A1", winnersRows),
  ]);

  // Then clear only the old rows below the new data.
  await Promise.all([
    clearSheetValues(accessToken, `Analytics!A${analyticsRows.length + 1}:J1000`),
    clearSheetValues(accessToken, `Winners!A${winnersRows.length + 1}:K100`),
  ]);

  console.log(
    `GA4 sync complete: evaluated ${ranked.length} Pinterest utm_content/campaign rows; wrote ${topWinners.length} rows to Winners.`
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
