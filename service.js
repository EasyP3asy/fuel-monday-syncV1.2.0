require("dotenv").config();

const dns = require("dns");
dns.setDefaultResultOrder("ipv4first");

const fetch = require("node-fetch");
const cron = require("node-cron");
const { google } = require("googleapis");

const motiveQueries = require("./motive-queries");

// ==========================
// ENV VARIABLES
// ==========================

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_USER_ID;

const MOTIVE_BASE_URL = process.env.MOTIVE_BASE_URL;
const MOTIVE_X_API_KEY = process.env.MOTIVE_X_API_KEY;
const MOTIVE_X_WEB_USER_AUTH = process.env.MOTIVE_X_WEB_USER_AUTH;

const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID;
const GOOGLE_SHEET_NAME = process.env.GOOGLE_SHEET_NAME || "Monitoring";
const GOOGLE_SERVICE_ACCOUNT_EMAIL = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
const GOOGLE_PRIVATE_KEY = process.env.GOOGLE_PRIVATE_KEY;


const ENABLE_CRON =
  String(process.env.ENABLE_CRON || "false").toLowerCase() === "true";

const MOTIVE_FOLLOW_CONCURRENCY = Number(
  process.env.MOTIVE_FOLLOW_CONCURRENCY || 3
);

// ==========================
// STARTUP RUN
// ==========================

main().catch(async (err) => {
  console.error("Startup run failed:", err);
  await sendErrorToTelegram(err instanceof Error ? err.message : String(err));
});

// ==========================
// MAIN FLOW
// ==========================

async function main() {
  validateRequiredEnv();

  console.log("Starting Motive -> Google Sheets sync:", new Date().toISOString());  

  const motiveTruckInfoArray = await fetchAllMotiveVehicles();

  if (!Array.isArray(motiveTruckInfoArray) || motiveTruckInfoArray.length === 0) {
    console.warn("No vehicles returned from Motive.");
    await writeRowsToGoogleSheets([]);
    return;
  }

  const motiveTruckInfoQueriesArray = [];

  for (const truck of motiveTruckInfoArray) {
    const truckId = truck?.vehicle?.id;

    if (truckId) {
      motiveTruckInfoQueriesArray.push(motiveQueries.getCurrentTruckInfo(truckId));
    }
  }

  if (motiveTruckInfoQueriesArray.length === 0) {
    console.warn("No valid truck IDs found from Motive vehicle list.");
    await writeRowsToGoogleSheets([]);
    return;
  }

  const truckInfoResults = await fetchWithLimit(
    motiveTruckInfoQueriesArray,
    MOTIVE_FOLLOW_CONCURRENCY
  );

  const truckIdToTruckDataMap = new Map();

  for (const result of truckInfoResults) {
    if (result?.error) {
      console.warn("Skipping failed Motive detail request:", result.error);
      continue;
    }

    const truckInfo = result?.travel_group;

    if (!truckInfo?.vehicle?.id) {
      continue;
    }

    const truckStatus = truckInfo?.vehicle?.status;

    if (truckStatus === "deactivated") {
      continue;
    }

    const truckId = truckInfo.vehicle.id;
    const truckNumber = truckInfo?.vehicle?.number ?? "N/A";

    const driverFirstName = truckInfo?.driver?.first_name || "";
    const driverLastName = truckInfo?.driver?.last_name || "";

    const driverFullName =
      [driverFirstName, driverLastName].filter(Boolean).join(" ").trim() ||
      "N/A";

    let dashCamStatus =
      truckInfo?.vehicle?.dashcam_status === "camera_obstructed"
        ? "Obstructed"
        : truckInfo?.vehicle?.dashcam_status || "N/A";

    const cameraLastCaptureTimeRaw =
      truckInfo?.vehicle?.image_check?.last_image_metadata?.image_received_time ||
      null;
   
    if (dashCamStatus !== "N/A") {
      const lastCapturedImageInMinutes = diffInMinutes(cameraLastCaptureTimeRaw);

      if (
        typeof lastCapturedImageInMinutes === "number" &&
        lastCapturedImageInMinutes > 240
      ) {
        dashCamStatus = "Freezed";
      }
    }

    const cameraImageUrl = getCameraImageUrl(truckInfo);

    const latitude = truckInfo?.current_location?.lat ?? null;
    const longitude = truckInfo?.current_location?.lon ?? null;
    const formattedAddress =
      truckInfo?.current_location?.formatted_address || "N/A";

    const hasCoordinates = latitude != null && longitude != null;

    const mapUrl = hasCoordinates
      ? `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`
      : "";

    const locationUpdatedRaw = truckInfo?.current_location?.located_at || null;
    const currentState = truckInfo?.current_state?.entity_state || "N/A";
    const currentSpeed = truckInfo?.current_location?.ground_speed_kph ?? "N/A";

    const currentStateSinceRaw =
      truckInfo?.current_state?.entity_state_last_updated || null;

    const currentTotalIdleSeconds =
      truckInfo?.current_state?.total_idle_seconds ?? 0;

    const driverSeatBeltStatus =
      truckInfo?.telematics_state?.driver_seat_belt_status != null
        ? String(truckInfo.telematics_state.driver_seat_belt_status)
        : "N/A";

    const defPrcnt = truckInfo?.telematics_state?.def_level_percent ?? null;
    const fuelPrcnt = truckInfo?.telematics_state?.fuel_level_percent ?? null;

    const telematicsLastUpdateRaw =
      truckInfo?.telematics_state?.max_last_updated_at || null;

    const truckInfoObject = {
      truckId,
      truckNumber,
      driverFullName,
      dashCamStatus,
      cameraLastCaptureDate: cameraLastCaptureTimeRaw,
      cameraImageUrl,
      latitude,
      longitude,
      formattedAddress,
      mapUrl,
      locationUpdatedDate: locationUpdatedRaw,
      currentState,
      currentSpeed,
      currentStateSince: currentStateSinceRaw,
      currentTotalIdleSeconds,
      driverSeatBeltStatus,
      defPrcnt,
      fuelPrcnt,
      telematicsLastUpdateDate: telematicsLastUpdateRaw,
      lastSync: new Date().toISOString(),
    };

    truckIdToTruckDataMap.set(String(truckId), truckInfoObject);
  }

  const trucks = Array.from(truckIdToTruckDataMap.values()).sort((a, b) => {
    return String(a.truckNumber).localeCompare(String(b.truckNumber), undefined, {
      numeric: true,
      sensitivity: "base",
    });
  });

  await writeRowsToGoogleSheets(trucks);

  console.log(`Sync complete. Wrote ${trucks.length} trucks to Google Sheets.`);
}

// ==========================
// GOOGLE SHEETS
// ==========================

function validateRequiredEnv() {
  const missing = [];

  if (!MOTIVE_BASE_URL) missing.push("MOTIVE_BASE_URL");
  if (!MOTIVE_X_API_KEY) missing.push("MOTIVE_X_API_KEY");
  if (!MOTIVE_X_WEB_USER_AUTH) missing.push("MOTIVE_X_WEB_USER_AUTH");

  if (!GOOGLE_SHEET_ID) missing.push("GOOGLE_SHEET_ID");
  if (!GOOGLE_SERVICE_ACCOUNT_EMAIL) {
    missing.push("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  }
  if (!GOOGLE_PRIVATE_KEY) missing.push("GOOGLE_PRIVATE_KEY");

  if (missing.length > 0) {
    throw new Error(`Missing required .env variables: ${missing.join(", ")}`);
  }
}

async function getSheetsClient() {
  const privateKey = GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n");

  const auth = new google.auth.JWT({
    email: GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });

  return google.sheets({
    version: "v4",
    auth,
  });
}

function getSheetHeaders() {
  return [
    "Truck ID",
    "Truck Number",
    "Driver Name",
    "Dashcam Status",
    "Camera Last Capture",
    "Front Facing Image",
    "Driver Facing Image",
    "Location",
    "Map Link",
    "Location Updated",
    "Current State",
    "Speed KPH",
    "State Last Update",
    "Idle Seconds",
    "Seat Belt",
    "DEF %",
    "Fuel %",
    "Telematics Last Update",
    "Last Sync",
  ];
}

function buildSheetRows(trucks) {
  const headers = getSheetHeaders();

  const rows = trucks.map((truck) => {
      const frontRawImageUrl = truck.cameraImageUrl?.frontImageRawUrl
        ? `=IMAGE("${escapeForFormula(truck.cameraImageUrl.frontImageRawUrl)}")`
        : "";

      const driverFacingImageRawUrl = truck.cameraImageUrl?.driverFacingImageRawUrl
        ? `=IMAGE("${escapeForFormula(truck.cameraImageUrl.driverFacingImageRawUrl)}")`
        : "";

      const mapFormula = truck.mapUrl
        ? `=HYPERLINK("${escapeForFormula(truck.mapUrl)}", "Open Map")`
        : "";

    return [
      String(truck.truckId ?? ""),
      String(truck.truckNumber ?? ""),
      String(truck.driverFullName ?? "N/A"),
      String(truck.dashCamStatus ?? "N/A"),
      String(truck.cameraLastCaptureDate ?? "N/A"),
      frontRawImageUrl,
      driverFacingImageRawUrl,
      String(truck.formattedAddress ?? "N/A"),
      mapFormula,
      String(truck.locationUpdatedDate ?? "N/A"),
      String(truck.currentState ?? "N/A"),
      truck.currentSpeed === "N/A" ? "N/A" : Number(truck.currentSpeed),
      String(truck.currentStateSince ?? "N/A"),
      Number(truck.currentTotalIdleSeconds ?? 0),
      String(truck.driverSeatBeltStatus ?? "N/A"),
      truck.defPrcnt == null ? "" : Number(truck.defPrcnt),
      truck.fuelPrcnt == null ? "" : Number(truck.fuelPrcnt),
      String(truck.telematicsLastUpdateDate ?? "N/A"),
      String(truck.lastSync ?? ""),
    ];
  });

  return [headers, ...rows];
}

async function writeRowsToGoogleSheets(trucks) {
  const sheets = await getSheetsClient();

  const sheetId = await ensureSheetTabExists(sheets, GOOGLE_SHEET_NAME);

  const rows = buildSheetRows(trucks);

  await sheets.spreadsheets.values.clear({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `'${GOOGLE_SHEET_NAME}'!A:S`,
  });

  await sheets.spreadsheets.values.update({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `'${GOOGLE_SHEET_NAME}'!A1`,
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: rows,
    },
  });
  
  console.log(`Google Sheets updated: ${GOOGLE_SHEET_NAME}, rows: ${rows.length}`);
}

async function ensureSheetTabExists(sheets, sheetName) {
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId: GOOGLE_SHEET_ID,
  });

  const existingSheet = spreadsheet.data.sheets.find((sheet) => {
    return sheet.properties.title === sheetName;
  });

  if (existingSheet) {
    return existingSheet.properties.sheetId;
  }

  const createResponse = await sheets.spreadsheets.batchUpdate({
    spreadsheetId: GOOGLE_SHEET_ID,
    requestBody: {
      requests: [
        {
          addSheet: {
            properties: {
              title: sheetName,
            },
          },
        },
      ],
    },
  });

  return createResponse.data.replies[0].addSheet.properties.sheetId;
}


// ==========================
// MOTIVE / FETCH HELPERS
// ==========================

async function fetchWithLimit(urls, limit = 5) {
  const results = new Array(urls.length);
  let index = 0;

  async function worker() {
    while (true) {
      const current = index++;

      if (current >= urls.length) {
        break;
      }

      const url = urls[current];

      try {
        const data = await makeApiRequest({
          url,
          method: "GET",
          headers: {
            "x-web-user-auth": MOTIVE_X_WEB_USER_AUTH,
          },
        });

        if (data === null) {
          results[current] = {
            url,
            error: "Request failed. makeApiRequest returned null.",
          };
        } else {
          results[current] = data;
        }
      } catch (err) {
        results[current] = {
          url,
          error: err instanceof Error ? err.message : String(err),
        };        
        await sendErrorToTelegram( err instanceof Error ? err.message : String(err) );
      }
    }
  }

  const workers = Array.from(
    {
      length: Math.min(limit, urls.length),
    },
    () => worker()
  );

  await Promise.all(workers);

  return results;
}

async function makeApiRequest({
  url,
  method = "GET",
  body,
  headers = {},
  token,
  queryParams,
  retries = 4,
  retryDelayMs = 1000,
}) {
  let finalUrl = url;

  if (queryParams && typeof queryParams === "object") {
    const qs = new URLSearchParams(queryParams).toString();

    if (qs) {
      finalUrl += (finalUrl.includes("?") ? "&" : "?") + qs;
    }
  }

  const finalHeaders = {
    ...headers,
  };

  if (token) {
    finalHeaders.Authorization = token;
  }

  const options = {
    method: method.toUpperCase(),
    headers: finalHeaders,
  };

  if (body !== undefined && options.method !== "GET" && options.method !== "HEAD") {
    const isSpecialBody =
      body instanceof FormData ||
      body instanceof URLSearchParams ||
      typeof body === "string" ||
      body instanceof Blob ||
      body instanceof ArrayBuffer;

    if (isSpecialBody) {
      options.body = body;
    } else {
      options.body = JSON.stringify(body);

      if (!finalHeaders["Content-Type"] && !finalHeaders["content-type"]) {
        finalHeaders["Content-Type"] = "application/json";
      }
    }
  }

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const response = await fetch(finalUrl, options);
      const contentType = response.headers.get("content-type") || "";

      let responseData;

      if (contentType.includes("application/json")) {
        responseData = await response.json();
      } else {
        responseData = await response.text();
      }

      if (!response.ok) {
        const shouldRetry =
          attempt < retries && isRetryableStatus(response.status);

        console.error("API request failed:", {
          url: finalUrl,
          method: options.method,
          status: response.status,
          statusText: response.statusText,
          headers: redactHeaders(finalHeaders),
          responseData: truncateForLog(responseData),
          attempt,
          willRetry: shouldRetry,
        });

        if (shouldRetry) {
          await sleep(retryDelayMs * Math.pow(2, attempt - 1));
          continue;
        }

        return null;
      }

      return responseData;
    } catch (error) {
      const shouldRetry = attempt < retries;

      console.error("Error in API request:", {
        url: finalUrl,
        method: options.method,
        headers: redactHeaders(finalHeaders),
        error: error instanceof Error ? error.message : String(error),
        attempt,
        willRetry: shouldRetry,
      });

      if (shouldRetry) {
        await sleep(retryDelayMs * Math.pow(2, attempt - 1));
        continue;
      }

      return null;
    }
  }

  return null;
}

// ==========================
// DATA HELPERS
// ==========================

function getCameraImageUrl(truckInfo) {
  const metadata = truckInfo?.vehicle?.image_check?.last_image_metadata;

  return {
    frontImageRawUrl : metadata?.front_facing_image_url || null,
    driverFacingImageRawUrl : metadata?.driver_facing_image_url || null,
  };
}

function diffToText(earlier, later = new Date()) {
  if (!earlier) return "N/A";

  const start = earlier instanceof Date ? earlier : new Date(earlier);
  const end = later instanceof Date ? later : new Date(later);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return "N/A";
  }

  let diffMs = end - start;

  if (diffMs < 0) {
    diffMs = Math.abs(diffMs);
  }

  const totalMinutes = Math.floor(diffMs / (1000 * 60));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;

  const parts = [];

  if (days) {
    parts.push(`${days} day${days !== 1 ? "s" : ""}`);
  }

  if (hours) {
    parts.push(`${hours} hour${hours !== 1 ? "s" : ""}`);
  }

  if (mins || parts.length === 0) {
    parts.push(`${mins} minute${mins !== 1 ? "s" : ""}`);
  }

  return `${parts.join(" ")} ago`;
}

function diffInMinutes(startDate, endDate = new Date()) {
  if (!startDate) return null;

  const dateA = startDate instanceof Date ? startDate : new Date(startDate);
  const dateB = endDate instanceof Date ? endDate : new Date(endDate);

  if (Number.isNaN(dateA.getTime()) || Number.isNaN(dateB.getTime())) {
    return null;
  }

  return (dateB.getTime() - dateA.getTime()) / (1000 * 60);
}

function escapeForFormula(value = "") {
  return String(value).replace(/"/g, '""');
}

function trimTrailingSlash(value = "") {
  return String(value).replace(/\/+$/, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
  return [429, 500, 502, 503, 504].includes(status);
}

function redactHeaders(headers = {}) {
  const safeHeaders = {
    ...headers,
  };

  for (const key of ["Authorization", "x-api-key", "x-web-user-auth"]) {
    if (safeHeaders[key]) {
      safeHeaders[key] = "[REDACTED]";
    }
  }

  return safeHeaders;
}

function truncateForLog(value, maxLength = 1500) {
  const text = typeof value === "string" ? value : JSON.stringify(value);

  if (!text) {
    return value;
  }

  if (text.length <= maxLength) {
    return value;
  }

  return `${text.slice(0, maxLength)}... [truncated]`;
}

// ==========================
// TELEGRAM ERROR ALERT
// ==========================

function escapeMarkdown(text = "") {
  return String(text).replace(/([_*[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

async function sendErrorToTelegram(messageText) {
  if (!TELEGRAM_BOT_TOKEN || !CHAT_ID) {
    console.warn("Telegram credentials are missing. Skipping Telegram alert.");
    return;
  }

  const message = `*Motive Monitor Error* 🚨\n\n${escapeMarkdown(messageText)}`;
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

  const params = {
    chat_id: CHAT_ID,
    text: message,
    parse_mode: "MarkdownV2",
  };

  try {
    const telegramRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
    });

    if (!telegramRes.ok) {
      const errorText = await telegramRes.text();
      throw new Error(`Telegram API error: ${errorText}`);
    }

    console.log("Telegram alert sent");
  } catch (err) {
    console.error("Failed to send Telegram message:", err);
  }
}

// ==========================
// CRON
// ==========================

let isRunning = false;

if (ENABLE_CRON) {
  cron.schedule(
    "*/10 * * * *",
    async () => {
      if (isRunning) {
        console.log("Cron: previous run still in progress, skipping this one");
        return;
      }

      isRunning = true;
      console.log("Cron: starting run at", new Date().toISOString());

      try {
        await main();
        console.log("Cron: finished run");
      } catch (err) {
        console.error("Cron: error in run:", err);
        await sendErrorToTelegram(err instanceof Error ? err.message : String(err));
      } finally {
        isRunning = false;
      }
    },
    {
      timezone: "America/New_York",
    }
  );

  
} else {
  console.log("Cron disabled. Set ENABLE_CRON=true to run every 15 minutes.");
}

async function fetchAllMotiveVehicles({ perPage = 100 } = {}) {
  const allVehicles = [];
  let pageNo = 1;

  while (true) {
    const response = await makeApiRequest({
      url: `${trimTrailingSlash(MOTIVE_BASE_URL)}/v1/vehicles`,
      method: "GET",
      headers: {
        "x-api-key": MOTIVE_X_API_KEY,
      },
      queryParams: {
        per_page: perPage,
        page_no: pageNo,
      },
    });

    const vehicles = response?.vehicles || [];

    if (!Array.isArray(vehicles) || vehicles.length === 0) {
      break;
    }

    allVehicles.push(...vehicles);
   

    if (vehicles.length < perPage) {
      break;
    }

    pageNo += 1;
  }

  return allVehicles;
}