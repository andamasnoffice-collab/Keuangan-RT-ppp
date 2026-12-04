const FIREBASE_DATABASE_URL = "https://keuangan-rt-ppp-default-rtdb.asia-southeast1.firebasedatabase.app";
const FIREBASE_API_KEY = "AIzaSyA2b5b4bFrRJvQGxLvvZJ3xOy2QXtydWck";
const SPREADSHEET_PROPERTY = "KEUANGAN_RT_BACKUP_SPREADSHEET_ID";

function doPost(e) {
  let token = "", requestId = "";
  try {
    const params = e && e.parameter ? e.parameter : {};
    token = String(params.idToken || "");
    requestId = String(params.requestId || "");
    if (!token || !requestId) throw new Error("Token Firebase atau ID permintaan tidak tersedia.");

    const user = verifyFirebaseUser_(token);
    const payload = JSON.parse(String(params.payload || "{}"));
    if (payload.format !== "keuangan-rt-spreadsheet-backup" || !Array.isArray(payload.sheets)) {
      throw new Error("Format data backup tidak valid.");
    }

    const spreadsheet = getOrCreateSpreadsheet_();
    writeSheets_(spreadsheet, payload.sheets);
    const result = {
      status: "success",
      requestId: requestId,
      spreadsheetId: spreadsheet.getId(),
      spreadsheetUrl: spreadsheet.getUrl(),
      spreadsheetName: spreadsheet.getName(),
      updatedAt: new Date().toISOString(),
      updatedBy: user.localId,
      sheetCount: payload.sheets.length,
      years: payload.years || []
    };
    writeFirebaseStatus_(token, result);
    return jsonOutput_({ ok: true, ...result });
  } catch (error) {
    if (token && requestId) {
      try {
        verifyFirebaseUser_(token);
        writeFirebaseStatus_(token, {
          status: "failed",
          requestId: requestId,
          error: String(error && error.message ? error.message : error).slice(0, 500),
          updatedAt: new Date().toISOString()
        });
      } catch (ignored) {}
    }
    return jsonOutput_({ ok: false, requestId: requestId, error: String(error && error.message ? error.message : error) });
  }
}

function verifyFirebaseUser_(idToken) {
  const response = UrlFetchApp.fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(FIREBASE_API_KEY),
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ idToken: idToken }),
      muteHttpExceptions: true
    }
  );
  const code = response.getResponseCode();
  const body = JSON.parse(response.getContentText() || "{}");
  if (code !== 200 || !body.users || !body.users.length) {
    throw new Error("Sesi Firebase tidak valid atau sudah kedaluwarsa. Login ulang pada aplikasi.");
  }
  return body.users[0];
}

function getOrCreateSpreadsheet_() {
  const properties = PropertiesService.getScriptProperties();
  const existingId = properties.getProperty(SPREADSHEET_PROPERTY);
  if (existingId) {
    try { return SpreadsheetApp.openById(existingId); }
    catch (error) { properties.deleteProperty(SPREADSHEET_PROPERTY); }
  }
  const spreadsheet = SpreadsheetApp.create("Backup Keuangan Perum Puri Papahan");
  spreadsheet.setSpreadsheetTimeZone("Asia/Jakarta");
  const first = spreadsheet.getSheets()[0];
  first.setName("Petunjuk");
  first.getRange(1, 1, 4, 2).setValues([
    ["BACKUP KEUANGAN PERUM PURI PAPAHAN", ""],
    ["Sumber data", "Firebase Realtime Database"],
    ["Pembaruan", "Otomatis setiap pengurus menekan Perbarui Ringkasan Publik & Arus Kas"],
    ["Catatan", "Spreadsheet adalah salinan laporan. Firebase tetap menjadi sumber data utama."]
  ]);
  first.setFrozenRows(1);
  first.autoResizeColumns(1, 2);
  properties.setProperty(SPREADSHEET_PROPERTY, spreadsheet.getId());
  return spreadsheet;
}

function writeSheets_(spreadsheet, sheets) {
  const wanted = new Set(sheets.map(item => String(item.name || "").slice(0, 90)));
  sheets.forEach(item => {
    const name = String(item.name || "").slice(0, 90);
    if (!name || !Array.isArray(item.rows)) throw new Error("Ada sheet dengan nama atau data yang tidak valid.");
    let sheet = spreadsheet.getSheetByName(name);
    if (!sheet) sheet = spreadsheet.insertSheet(name);
    const existingFilter = sheet.getFilter();
    if (existingFilter) existingFilter.remove();
    sheet.getDataRange().getMergedRanges().forEach(range => range.breakApart());
    sheet.clearContents();
    sheet.clearFormats();
    const rows = item.rows;
    if (!rows.length) return;
    const width = Math.max(1, ...rows.map(row => Array.isArray(row) ? row.length : 1));
    const values = rows.map(row => {
      const cells = Array.isArray(row) ? row.slice(0, width) : [String(row)];
      while (cells.length < width) cells.push("");
      return cells.map(value => value === null || value === undefined ? "" : value);
    });
    sheet.getRange(1, 1, values.length, width).setValues(values);
    sheet.setFrozenRows(Math.min(4, values.length));
    sheet.getRange(1, 1, 1, width).merge();
    sheet.getRange(1, 1).setFontWeight("bold").setFontSize(14);
    if (values.length >= 4) {
      sheet.getRange(4, 1, 1, width).setFontWeight("bold").setBackground("#d9ead3");
      sheet.getRange(4, 1, values.length - 3, width).setVerticalAlignment("middle");
      const firstAmountColumn = name.indexOf("Rekap Setiap Bulan ") === 0 ? 2 : 4;
      if (width >= firstAmountColumn) sheet.getRange(5, firstAmountColumn, Math.max(1, values.length - 4), width - firstAmountColumn + 1).setNumberFormat('"Rp" #,##0;[Red]-"Rp" #,##0;–');
    }
    sheet.autoResizeColumns(1, Math.min(width, 20));
    if (width > 8) sheet.setColumnWidths(4, width - 3, 105);
    createFilterIfPossible_(sheet);
  });

  // Remove stale year tabs only when they belong to this report family.
  spreadsheet.getSheets().forEach(sheet => {
    const name = sheet.getName();
    if ((/^(Kas RT|Air|Sampah) \d{4}$/.test(name) || /^Rekap Setiap Bulan \d{4}$/.test(name)) && !wanted.has(name)) {
      spreadsheet.deleteSheet(sheet);
    }
  });
}

function writeFirebaseStatus_(idToken, result) {
  const url = FIREBASE_DATABASE_URL + "/settings/spreadsheetBackupStatus.json?auth=" + encodeURIComponent(idToken);
  const response = UrlFetchApp.fetch(url, {
    method: "put",
    contentType: "application/json",
    payload: JSON.stringify(result),
    muteHttpExceptions: true
  });
  if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
    throw new Error("Spreadsheet tersimpan, tetapi status tidak dapat dikonfirmasi ke Firebase: " + response.getContentText().slice(0, 200));
  }
}

function jsonOutput_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

// Helper avoids throwing when the selected range is empty or a filter already exists.
function createFilterIfPossible_(sheet) {
  try {
    const filter = sheet.getFilter();
    if (!filter && sheet.getLastRow() >= 4 && sheet.getLastColumn() >= 1) {
      sheet.getRange(4, 1, sheet.getLastRow() - 3, sheet.getLastColumn()).createFilter();
    }
  } catch (error) {}
}

function setupBackupSpreadsheet() {
  const spreadsheet = getOrCreateSpreadsheet_();
  Logger.log("Spreadsheet backup siap: " + spreadsheet.getUrl());
  return spreadsheet.getUrl();
}
