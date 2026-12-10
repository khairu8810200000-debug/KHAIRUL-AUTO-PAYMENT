/**
 * KHAIRUL AUTO PAYMENT — Google Sheets + Apps Script + WhatsApp Cloud API
 *
 * Sheets:
 * Kenderaan: No Plat | Model | Nama | Telefon | Jumlah Ansuran | Hari Bayaran | Aktif
 * Bayaran: Tarikh | No Plat | Jumlah
 * LogWhatsApp: Bulan | No Plat | Telefon | Status | Masa | Butiran
 *
 * Script Properties (Project Settings > Script properties):
 * WA_ACCESS_TOKEN, WA_PHONE_NUMBER_ID, WA_TEMPLATE_NAME, WA_TEMPLATE_LANG
 * DRY_RUN = true initially; change to false only after approved template + opt-in.
 */
// V2.0: payment reminders only; live sending remains explicitly opt-in.
const CFG = {
  VEHICLES: "Kenderaan",
  PAYMENTS: "Bayaran",
  LOG: "LogWhatsApp",
  TIMEZONE: "Asia/Kuala_Lumpur",
  DRY_RUN_DEFAULT: true
};

function setupKhairulAutoPayment() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureSheet_(ss, CFG.VEHICLES, ["No Plat","Model","Nama","Telefon","Jumlah Ansuran","Hari Bayaran","Aktif"]);
  ensureSheet_(ss, CFG.PAYMENTS, ["Tarikh","No Plat","Jumlah"]);
  ensureSheet_(ss, CFG.LOG, ["Bulan","No Plat","Telefon","Status","Masa","Butiran"]);
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === "semakAnsuranHarian")
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("semakAnsuranHarian").timeBased().everyDays(1).atHour(9).create();
  Logger.log("Setup siap. Trigger harian sekitar 9 pagi waktu projek.");
}

function semakAnsuranHarian() {
  const props = PropertiesService.getScriptProperties();
  const dryRun = String(props.getProperty("DRY_RUN") || "true").toLowerCase() !== "false" || props.getProperty("LIVE_V2_APPROVED") !== "YES";
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const vehicles = readRows_(ss.getSheetByName(CFG.VEHICLES));
  const payments = readRows_(ss.getSheetByName(CFG.PAYMENTS));
  const logSheet = ensureSheet_(ss, CFG.LOG, ["Bulan","No Plat","Telefon","Status","Masa","Butiran"]);
  const now = new Date();
  const today = Number(Utilities.formatDate(now, CFG.TIMEZONE, "d"));
  const month = Utilities.formatDate(now, CFG.TIMEZONE, "yyyy-MM");
  const sentKeys = new Set(readRows_(logSheet).filter(r => r[3] === "SENT").map(r => [r[0], String(r[1]).trim().toUpperCase(), String(r[5]).split("|")[0]].join("|")));

  vehicles.forEach(v => {
    const plate = String(v[0] || "").trim().toUpperCase();
    const name = String(v[2] || "").trim();
    const phone = normalizePhone_(v[3]);
    const amount = Number(v[4]);
    const dueDay = Number(v[5]);
    const active = String(v[6] || "YA").trim().toUpperCase();
    if (!plate || active !== "YA" || !Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) return;
    const [year, mon] = month.split("-").map(Number);
    const due = new Date(Date.UTC(year, mon-1, Math.min(dueDay, new Date(Date.UTC(year, mon, 0)).getUTCDate())));
    const current = new Date(Date.UTC(year, mon-1, today));
    let days = Math.round((due-current)/86400000);
    if (days < 0) { due.setUTCMonth(mon, 1); due.setUTCDate(Math.min(dueDay,new Date(Date.UTC(year,mon+1,0)).getUTCDate())); days = Math.round((due-current)/86400000); }
    if (days !== 0 && days !== 1) return;
    const targetMonth = due.toISOString().slice(0,7);
    const stage = days === 1 ? "PRE" : "DUE";
    const key = [targetMonth,plate,stage].join("|");
    if (!/^60(?:1\d{8,9})$/.test(phone) || !Number.isFinite(amount) || amount <= 0) {
      log_(logSheet, month, plate, phone, "SKIP", "Telefon atau jumlah ansuran tidak sah");
      return;
    }
    if (sentKeys.has(key) || sentKeys.has([targetMonth,plate,"WhatsApp berjaya diterima API; baki ansuran RM"+amount.toFixed(2)].join("|"))) return;
    // Legacy SENT rows have no stage; conservatively suppress the month.
    if (readRows_(logSheet).some(r => r[0] === targetMonth && String(r[1]).trim().toUpperCase() === plate && r[3] === "SENT" && !/^(PRE|DUE)\|/.test(String(r[5])))) return;

    const paid = payments.filter(p =>
      String(p[1] || "").trim().toUpperCase() === plate &&
      monthOf_(p[0]) === targetMonth
    ).reduce((s,p) => s + (Number.isFinite(Number(p[2])) && Number(p[2]) > 0 ? Number(p[2]) : 0), 0);

    if (paid >= amount) {
      log_(logSheet, month, plate, phone, "PAID", "Bayaran bulan ini telah mencukupi");
      return;
    }

    const dueDate = due.toISOString().slice(0,10).split("-").reverse().join("/");
    const balance = Math.max(0, Math.round((amount-paid)*100)/100);
    if (dryRun) {
      log_(logSheet, targetMonth, plate, phone, "DRY_RUN", stage + "| Calon sahaja; baki RM" + balance.toFixed(2));
      return;
    }
    const result = sendTemplate_(phone, plate, balance, dueDate);
    if (result.ok) {
      log_(logSheet, targetMonth, plate, phone, "SENT", stage + "| API accepted; baki RM" + balance.toFixed(2));
      sentKeys.add(key);
    } else {
      log_(logSheet, month, plate, phone, "ERROR", result.error);
    }
  });
}

function sendTemplate_(phone, plate, amount, dueDate) {
  const p = PropertiesService.getScriptProperties();
  const token = p.getProperty("WA_ACCESS_TOKEN");
  const phoneId = p.getProperty("WA_PHONE_NUMBER_ID");
  const template = p.getProperty("WA_TEMPLATE_NAME");
  const lang = p.getProperty("WA_TEMPLATE_LANG") || "ms";
  if (!token || !phoneId || !template) return {ok:false,error:"Tetapan WhatsApp belum lengkap"};
  const payload = {
    messaging_product: "whatsapp",
    to: phone,
    type: "template",
    template: {
      name: template,
      language: {code: lang},
      components: [{
        type: "body",
        parameters: [
          {type:"text", text:plate},
          {type:"text", text:"RM" + amount.toFixed(2)},
          {type:"text", text:dueDate}
        ]
      }]
    }
  };
  const response = UrlFetchApp.fetch("https://graph.facebook.com/v23.0/" + phoneId + "/messages", {
    method:"post",
    contentType:"application/json",
    headers:{Authorization:"Bearer " + token},
    payload:JSON.stringify(payload),
    muteHttpExceptions:true
  });
  const body = response.getContentText();
  return response.getResponseCode() >= 200 && response.getResponseCode() < 300
    ? {ok:true}
    : {ok:false,error:"HTTP " + response.getResponseCode() + ": " + body.slice(0,500)};
}

function testSemakanSahaja() {
  const props = PropertiesService.getScriptProperties();
  props.setProperty("DRY_RUN","true");
  semakAnsuranHarian();
}

function readRows_(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2,1,sheet.getLastRow()-1,sheet.getLastColumn()).getValues();
}
function ensureSheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) sh.appendRow(headers);
  return sh;
}
function normalizePhone_(v) {
  let s = String(v || "").replace(/[^0-9]/g,"");
  if (s.startsWith("0")) s = "6" + s;
  return s;
}
function monthOf_(value) {
  if (value instanceof Date) return Utilities.formatDate(value, CFG.TIMEZONE, "yyyy-MM");
  const s = String(value || "").trim();
  if (/^\d{4}-\d{2}/.test(s)) return s.slice(0,7);
  const d = new Date(s);
  return isNaN(d.getTime()) ? "" : Utilities.formatDate(d, CFG.TIMEZONE, "yyyy-MM");
}
function log_(sh, month, plate, phone, status, details) {
  sh.appendRow([month, plate, phone, status, new Date(), details]);
}
