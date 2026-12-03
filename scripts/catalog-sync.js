import fs from "fs";
import path from "path";
import { google } from "googleapis";

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REFRESH_TOKEN,
  SHEET_ID,
  SITE_CONFIG_PATH = "site-config.json",
} = process.env;

const TOPICS = [
  "tax-prep-checklists",
  "small-business-bookkeeping",
  "freelance-expense-trackers",
  "tax-deduction-spreadsheets",
  "budget-cash-flow",
];

function parsePrice(priceStr = "") {
  const num = parseFloat(String(priceStr).replace(/[^0-9.]/g, ""));
  return Number.isNaN(num) ? 0 : num;
}

async function main() {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN || !SHEET_ID) {
    throw new Error("Missing required Google Sheets environment variables.");
  }

  const auth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });

  const sheets = google.sheets({ version: "v4", auth });
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: "Products!A2:Q",
  });

  const rows = res.data.values || [];

  const liveProducts = rows
    .filter((row) => {
      const status = (row[5] || "").trim().toUpperCase();
      const payhipUrl = (row[12] || "").trim();
      return status === "LIVE" && payhipUrl.startsWith("http");
    })
    .map((row) => {
      const priceStr = (row[7] || "$0.00").trim();
      const orderNum = parseInt(row[15], 10);
      return {
        product_id: (row[0] || "").trim(),
        product_title: (row[1] || "").trim(),
        decision_angle: (row[2] || "").trim(),
        price_usd: priceStr,
        price_num: parsePrice(priceStr),
        topic_id: (row[10] || "tax-prep-checklists").trim(),
        cta_url: (row[12] || "").trim(),
        card_badge: (row[13] || "").trim(),
        launch_month: (row[14] || "").trim(),
        display_order: Number.isNaN(orderNum) ? 999 : orderNum,
        target_buyer: (row[16] || "").trim(),
      };
    })
    .sort((a, b) => a.display_order - b.display_order);

  const freeProduct = liveProducts.find((p) => p.price_num === 0) || null;

  const paidProducts = liveProducts
    .filter((p) => p.price_num > 0)
    .map(({ price_num, ...rest }) => rest);

  const cleanFree = freeProduct
    ? (({ price_num, ...rest }) => rest)(freeProduct)
    : null;

  const config = {
    updated_at: new Date().toISOString(),
    free_product: cleanFree,
    paid_products: paidProducts,
  };

  for (const topic of TOPICS) {
    const topicMatch =
      paidProducts.find((p) => p.topic_id === topic) ||
      paidProducts[0] ||
      cleanFree;

    config[topic] = topicMatch
      ? {
          product_title: topicMatch.product_title,
          cta_url: topicMatch.cta_url,
        }
      : {
          product_title: "SheetCraft Starter Money Tracker (Free)",
          cta_url: "https://payhip.com/b/hPL68",
        };
  }

  const outputPath = path.resolve(SITE_CONFIG_PATH);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(config, null, 2) + "\n", "utf8");

  console.log(
    `Synced ${paidProducts.length} LIVE paid products + ${cleanFree ? 1 : 0} free product to ${outputPath}`
  );
}

main().catch((err) => {
  console.error("catalog-sync failed:", err);
  process.exit(1);
});
