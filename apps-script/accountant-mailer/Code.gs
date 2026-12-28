/**
 * osek-accountant-mailer — אבי לאון עוסק מורשה
 *
 * רץ ב-Google Apps Script. טריגר אחד כל 10 דקות (tick):
 *   1. חשבוניות מס מהמייל נשמרות בתיקיית החודש ב-Drive.
 *   2. כל קובץ חדש בתיקיית החודש נכנס לגיליון "הוצאות" בסטטוס "ממתין".
 *   3. הכנסות אשראי נקלטות מדוח העסקאות היומי של Cardcom לגיליון "הכנסות".
 *   4. רק שורה שסומנה "לשלוח" נשלחת לרו"ח.
 *   5. אחרי 18:00 נשלח סיכום יומי לאבי.
 *
 * ידני: testSyncNow, testSummaryNow, testScanNow, mergeMonthFolders, setup, uninstall
 */

const CONFIG = {
  ROOT_FOLDER_ID: '1wM7SmiLSUATwIH9NjSTmeRecsWz2VhGa', // "אבי לאון עוסק מורשה - ארז קונפורטי יועץ מס"
  ACCOUNTANT_EMAIL: 'files@webenefit.co.il',
  SENDER_NAME: 'אבי לאון - עוסק מורשה',
  TIMEZONE: 'Asia/Jerusalem',

  // --- סיכום יומי ותיקיות ---
  DAILY_SEND_HOUR: 18,          // סיכום יומי לאבי, 18:05-18:20
  SENT_SUBFOLDER_NAME: 'הקבצים שנשלחו', // אחרי שליחה הקובץ עובר לכאן (בתוך תיקיית החודש)
  SKIPPED_SUBFOLDER_NAME: 'לא נשלח - ויביט או חשבונית שלי', // קבצים בתיקיית החודש שנחסמו בשליחה היומית
  PREV_MONTH_GRACE_DAYS: 5,     // בימים 1–5 בחודש בודק גם את תיקיית החודש הקודם (קבצים שנוספו אחרי 18:00 ביום האחרון)
  MAX_EMAIL_BYTES: 20 * 1024 * 1024, // פיצול למספר מיילים מעל ~20MB

  // --- זיהוי חשבוניות במייל ---
  OWNER_NAMES: ['אבי לאון', 'לאון אבי', 'avi leon', 'leon avi'],
  OSEK_NUMBER: '',              // מספר עוסק מורשה (ספרות בלבד) — מומלץ למלא, מזהה גם חשבוניות בלי שם מלא
  EXCLUDE_NAMES: ['ויביט פיתוח תוכנה ואינטרנט', '513435909'], // שם החברה המלא או ח.פ. ויביט → לא נשלח ("ויביט" לבד — כן נשלח)
  EXCLUDE_SUBJECTS: ['דוח ריכוז מסמכים'],
  OWN_OSEK_ID: '034463471',     // מסמך שהעוסק הוציא (מנפיק: "בית תוכנה 034463471") → לא נשלח, גם כשלקוח שולח אותו חזרה
  OWN_ISSUER_LABEL: 'בית תוכנה',         // דוחות Cardcom על מסמכים שהופקו (הכנסות) → לא נשלח
  MIN_OCR_CHARS: 40,            // פחות מזה = ה-OCR לא הצליח לקרוא → לא שולח, מסמן osek-needs-review
  MARK_SENT_AS_READ: true,      // מייל שטופל ונשלח לרו"ח מסומן כנקרא
  SAVE_EMAIL_INVOICES_TO_DRIVE: true, // חשבונית שנשלחה מהמייל נשמרת גם בתיקיית החודש ← "הקבצים שנשלחו"
  INVOICE_WORDS:['חשבונית', 'קבלה', 'invoice', 'receipt'],
  GMAIL_QUERY: 'newer_than:3d -in:sent -in:chats -in:spam -in:trash -from:me ' +
               '(חשבונית OR קבלה OR invoice OR receipt OR filename:pdf)',
  MIN_IMAGE_BYTES: 30 * 1024,   // תמונות קטנות (לוגו/חתימה) לא נבדקות
  MAX_ATTACHMENT_BYTES: 15 * 1024 * 1024,
  MAX_MESSAGES_PER_RUN: 25,
  MAX_RUNTIME_MS: 4.5 * 60 * 1000,

  LABEL_CHECKED: 'osek-checked',
  LABEL_SENT: 'osek-sent-to-accountant', // היסטורי, לפני 24/12/2026
  LABEL_IN_SHEET: 'osek-in-sheet',       // נשמר ב-Drive ונכנס לגיליון, ממתין לאישור
  LABEL_INCOME: 'osek-income',           // דוח Cardcom שנקלט להכנסות
  LABEL_NOT_MINE: 'osek-not-mine',
  LABEL_REVIEW: 'osek-needs-review',
  LABEL_NOT_INVOICE: 'osek-not-invoice', // מזכיר חשבונית/קבלה אבל אינו חשבונית מס → לא נשלח

  // --- בדיקות ---
  TEST_MODE: false,             // true = הכל נשלח אליך במקום לרו"ח
};

const HASH_STORE_KEY = 'SENT_HASHES';
const HASH_STORE_MAX = 220;

/* ============================== טריגר ============================== */


/** להריץ פעם אחת אחרי ההדבקה. יוצר טריגר, תוויות, ומתחיל לסרוק מיילים מעכשיו והלאה. */
function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'tick')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(10).create();

  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SCAN_SINCE_MS')) props.setProperty('SCAN_SINCE_MS', String(Date.now()));
  getLabelIds_();
  console.log('הותקן. סריקת מיילים מ-' + new Date(Number(props.getProperty('SCAN_SINCE_MS'))));
}


/** בדיקה ידנית: סריקת מיילים מיידית. */
function testScanNow() { scanInvoices_(Date.now()); }

/** הסרת הטריגר (עצירת האוטומציה). */
function uninstall() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'tick')
    .forEach(t => ScriptApp.deleteTrigger(t));
  console.log('הטריגר הוסר.');
}

/* ======================= חלק 1: חשבוניות במייל ======================= */

function scanInvoices_(started) {
  const props = PropertiesService.getScriptProperties();
  const since = Number(props.getProperty('SCAN_SINCE_MS') || 0);
  const labels = getLabelIds_();
  const q = CONFIG.GMAIL_QUERY + ' -label:' + CONFIG.LABEL_CHECKED;

  const res = retry_(() => Gmail.Users.Messages.list('me', { q: q, maxResults: CONFIG.MAX_MESSAGES_PER_RUN }));
  const ids = (res.messages || []).map(m => m.id);

  for (const id of ids) {
    if (Date.now() - started > CONFIG.MAX_RUNTIME_MS) break;
    let result = 'checked';
    try {
      result = processMessage_(id, since);
    } catch (e) {
      console.error('שגיאה בהודעה ' + id + ': ' + e);
      continue; // לא מסמן — יינסה שוב בריצה הבאה
    }
    const add = [labels[CONFIG.LABEL_CHECKED]];
    const remove = [];
    if (result.indexOf('saved') !== -1) {
      add.push(labels[CONFIG.LABEL_IN_SHEET]);
      if (CONFIG.MARK_SENT_AS_READ) remove.push('UNREAD');
    }
    if (result.indexOf('not_mine') !== -1) add.push(labels[CONFIG.LABEL_NOT_MINE]);
    if (result.indexOf('not_invoice') !== -1) add.push(labels[CONFIG.LABEL_NOT_INVOICE]);
    if (result.indexOf('review') !== -1) add.push(labels[CONFIG.LABEL_REVIEW]);
    Gmail.Users.Messages.modify({ addLabelIds: add, removeLabelIds: remove }, 'me', id);
  }
}

/** @return {'sent'|'not_mine'|'checked'} */
function processMessage_(id, since) {
  const msg = GmailApp.getMessageById(id);
  if (msg.getDate().getTime() < since) return 'checked';
  if (/webenefit\.co\.il/i.test(msg.getFrom() + msg.getTo())) return 'checked';
  if (CONFIG.EXCLUDE_SUBJECTS.some(s => msg.getSubject().indexOf(s) !== -1)) return 'not_mine';

  const owner = ownerNeedles_();
  const exclude = needles_(CONFIG.EXCLUDE_NAMES);
  const invoiceWords = needles_(CONFIG.INVOICE_WORDS);

  const isPdf = (ct, name) => /pdf/i.test(String(ct)) || /\.pdf$/i.test(String(name));
  const images = msg.getAttachments({ includeInlineImages: false, includeAttachments: true })
    .filter(a => !isPdf(a.getContentType(), a.getName()) && /^image\//i.test(String(a.getContentType())) &&
      a.getSize() >= CONFIG.MIN_IMAGE_BYTES && a.getSize() <= CONFIG.MAX_ATTACHMENT_BYTES);
  const atts = pdfParts_(id, isPdf).concat(images);

  const hashes = loadHashes_();
  const matched = [];
  let sawInvoice = false;
  let needsReview = false;
  let ownDoc = false;
  let notInvoice = false;

  for (const att of atts) {
    const blob = att.copyBlob();
    const text = extractText_(blob);
    if (compact_(text).length < CONFIG.MIN_OCR_CHARS) { needsReview = true; continue; } // לא נקרא → לא שולח
    const haystack = msg.getSubject() + '\n' + att.getName() + '\n' + text;
    if (!hasAny_(haystack, invoiceWords)) continue;
    if (!isTaxInvoiceDoc_(text)) { notInvoice = true; continue; } // רק חשבונית מס / חשבונית מס קבלה
    sawInvoice = true;
    if (hasAny_(stripOwnContacts_(text), exclude)) continue; // ויביט (שם/ח.פ.) → לא נשלח
    if (isOwnIssued_(text)) { ownDoc = true; continue; }     // חשבונית שאני הוצאתי ללקוח → לא נשלח
    // על שם אבי לאון, או בלי שם לקוח בכלל → נשלח
    const h = md5_(blob);
    if (hashes.indexOf(h) !== -1) continue;        // כבר נשלח
    matched.push({ blob: blob, hash: h });
  }

  if (matched.length) {
    saveToMonthFolder_(matched.map(x => x.blob), msg.getDate(), senderName_(msg.getFrom()));
    return needsReview ? 'saved+review' : 'saved';
  }

  // מייל בלי קובץ מצורף (קישור לחשבונית בגוף המייל) — מעביר את המייל עצמו
  if (atts.length === 0) {
    const text = msg.getSubject() + '\n' + msg.getPlainBody();
    if (hasAny_(text, invoiceWords) && hasAny_(text, owner) && !hasAny_(stripOwnContacts_(text), exclude)) {
      if (!isTaxInvoiceMail_(msg.getSubject(), msg.getPlainBody())) return 'not_invoice';
      if (isOwnIssued_(text)) return 'not_mine';
      saveToMonthFolder_([emailAsPdf_(msg)], msg.getDate(), senderName_(msg.getFrom()));
      return 'saved';
    }
    return 'checked';
  }

  if (needsReview) return 'review';
  if (sawInvoice || ownDoc) return 'not_mine';
  return notInvoice ? 'not_invoice' : 'checked';
}

/** כל קובצי ה-PDF במייל, ישירות מה-Gmail API. getAttachments מפספס PDF שמסומן inline (למשל iCount עם לוגו). */
function pdfParts_(id, isPdf) {
  const parts = [];
  const walk = p => {
    if (!p) return;
    if (p.filename && p.body && p.body.attachmentId && isPdf(p.mimeType, p.filename) &&
      Number(p.body.size || 0) <= CONFIG.MAX_ATTACHMENT_BYTES) parts.push(p);
    (p.parts || []).forEach(walk);
  };
  walk(retry_(() => Gmail.Users.Messages.get('me', id, { format: 'full' })).payload);
  return parts.map(p => {
    const data = retry_(() => Gmail.Users.Messages.Attachments.get('me', id, p.body.attachmentId)).data;
    const bytes = typeof data === 'string' ? Utilities.base64DecodeWebSafe(data) : data;
    return Utilities.newBlob(bytes, 'application/pdf', p.filename);
  });
}

/**
 * האם המסמך עצמו הוא חשבונית מס / חשבונית מס קבלה (או Invoice מספק חו"ל), ולא רק מזכיר חשבונית.
 * דורש: כותרת "חשבונית מס" (בכל סדר מילים / כיוון קריאה) צמודה למספר מסמך, וגם שורת סה"כ.
 * קבלה בלבד, הזמנה, דוח, תקנון והתכתבות — לא עוברים.
 */
function isTaxInvoiceDoc_(text) {
  const t = String(text || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ');
  if (!/סה["״”'׳]*\s?כ|כ["״”'׳]*\s?הס|כ["״”'׳]*\s?סה|סך הכל|לכה ךס|total|amount/i.test(t)) return false;
  const L = '(?<![א-ת])', R = '(?![א-ת])', S = '[\\s\\-–/]{1,3}';
  const he = L + '(?:חשבונית' + S + 'מס|מס' + S + 'חשבונית|סמ' + S + 'תינובשח|תינובשח' + S + 'סמ)' + R;
  const num = '(?<![\\d/.,])\\d{3,}(?![\\d/.,]*[/.,]\\d)';
  const gap = '[^\\d.]{0,30}';
  if (new RegExp(he + gap + num).test(t) || new RegExp(num + gap + he).test(t)) return true;
  return /\binvoice\s*(?:no\.?|number|num\.?|id|#)?\s*[:#]?\s*(?=[a-z0-9-]*\d{3})[a-z0-9-]{4,}(?![\/.]\d)/i.test(t);
}

/** מייל בלי קובץ: רק מייל שהוא עצמו הודעת חשבונית (הנושא), לא תשובה/העברה בשרשור. */
function isTaxInvoiceMail_(subject, body) {
  const s = String(subject || '').trim();
  if (/^(re|fw|fwd|השב|הועבר|תגובה)\s*:/i.test(s)) return false;
  if (/(?<![א-ת])חשבונית[\s\-–/]{1,3}מס(?![א-ת])/.test(s)) return true;
  return /\binvoice\b/i.test(s) && isTaxInvoiceDoc_(s + '\n' + body);
}

/** האם המסמך הונפק על ידי העוסק עצמו: "בית תוכנה" צמוד (עד 40 תווים) למספר העוסק, בכל כיוון קריאה. */
function isOwnIssued_(text) {
  const c = compact_(text);
  const id = String(CONFIG.OWN_OSEK_ID).replace(/\D/g, '');
  const label = compact_(CONFIG.OWN_ISSUER_LABEL);
  const labels = [label, label.split('').reverse().join('')];
  const ids = [id, id.split('').reverse().join('')];
  for (const i of ids) {
    let p = c.indexOf(i);
    while (p !== -1) {
      const win = c.slice(Math.max(0, p - 40), p + i.length + 40);
      if (labels.some(l => win.indexOf(l) !== -1)) return true;
      p = c.indexOf(i, p + 1);
    }
  }
  return false;
}

/** מסיר כתובות מייל ואתר (avi@vibit.co.il, vibit.co.il) כדי שלא ייחשבו "על שם ויביט". */
function stripOwnContacts_(text) {
  return String(text || '')
    .replace(/[\w.+-]+@[\w.-]+/g, ' ')
    .replace(/(https?:\/\/)?(www\.)?vibit\.co\.il\S*/gi, ' ');
}


/** המרת גוף מייל (חשבונית בקישור) ל-PDF לשמירה ב-Drive. */
function emailAsPdf_(msg) {
  const header = '<p dir="rtl"><b>מאת:</b> ' + msg.getFrom() + '<br><b>תאריך:</b> ' +
    fmt_(msg.getDate(), 'dd/MM/yyyy HH:mm') + '<br><b>נושא:</b> ' + msg.getSubject() + '</p><hr>';
  const safeName = msg.getSubject().replace(/[\\\/:*?"<>|]/g, ' ').slice(0, 80) || 'email';
  return Utilities.newBlob(header + msg.getBody(), 'text/html', safeName + '.html')
    .getAs(MimeType.PDF).setName(safeName + '.pdf');
}

/** OCR / חילוץ טקסט מ-PDF או תמונה דרך המרה זמנית ל-Google Doc. */
function extractText_(blob) {
  let id = null;
  try {
    const file = retry_(() => Drive.Files.create(
      { name: 'osek-ocr-tmp-' + Date.now(), mimeType: MimeType.GOOGLE_DOCS },
      blob,
      { ocrLanguage: 'iw' } // Drive דורש 'iw' לעברית ('he' נכשל ב-Invalid Value)
    ));
    id = file.id;
    return DocumentApp.openById(id).getBody().getText();
  } catch (e) {
    console.warn('OCR נכשל עבור ' + blob.getName() + ': ' + e);
    return '';
  } finally {
    if (id) {
      try { Drive.Files.remove(id); }
      catch (_) { try { DriveApp.getFileById(id).setTrashed(true); } catch (__) {} }
    }
  }
}

/* ===================== חלק 2: שליחה יומית מ-Drive ===================== */



function monthsToCheck_(now, alwaysPrev) {
  const y = Number(fmt_(now, 'yyyy'));
  const m = Number(fmt_(now, 'M'));
  const d = Number(fmt_(now, 'd'));
  const list = [{ y: y, m: m }];
  if (alwaysPrev || d <= CONFIG.PREV_MONTH_GRACE_DAYS) {
    list.push(m === 1 ? { y: y - 1, m: 12 } : { y: y, m: m - 1 });
  }
  return list;
}

/** מוצא את כל תיקיות החודש: "12-2026", "2026-12", "202612", "12.26", "דצמבר 2026", "Dec 2026" וכו'. */
function findMonthFolders_(y, m) {
  const out = [];
  const it = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID).getFolders();
  while (it.hasNext()) {
    const f = it.next();
    if (matchesMonth_(f.getName(), y, m)) out.push(f);
  }
  return out;
}

function matchesMonth_(name, y, m) {
  const HE = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
  const EN = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const tokens = String(name).toLowerCase().split(/[^0-9a-zא-ת]+/).filter(Boolean);
  const yy = String(y), y2 = yy.slice(2), mm = ('0' + m).slice(-2);

  if (tokens.indexOf(yy + mm) !== -1 || tokens.indexOf(mm + yy) !== -1) return true;

  const yearOk = tokens.indexOf(yy) !== -1 || tokens.indexOf(y2) !== -1;
  if (!yearOk) return false;

  const names = [HE[m - 1], EN[m - 1], EN[m - 1].slice(0, 3)];
  if (m === 3) names.push('מרס');
  return tokens.some(t =>
    (/^\d{1,2}$/.test(t) && Number(t) === m && t !== y2) || names.indexOf(t) !== -1
  );
}

function listFolderFiles_(folderId) {
  const files = [];
  let pageToken = null;
  do {
    const res = retry_(() => Drive.Files.list({
      q: "'" + folderId + "' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'",
      fields: 'nextPageToken, files(id,name,mimeType,size,md5Checksum,createdTime,properties)',
      pageSize: 200,
      pageToken: pageToken,
    }));
    (res.files || []).forEach(f => files.push(f));
    pageToken = res.nextPageToken;
  } while (pageToken);
  return files;
}

function fileBlob_(f) {
  const file = DriveApp.getFileById(f.id);
  if (String(f.mimeType).indexOf('application/vnd.google-apps.') === 0) {
    return file.getAs(MimeType.PDF).setName(f.name + '.pdf'); // Docs/Sheets → PDF
  }
  return file.getBlob().setName(f.name);
}




/** מוצא את "הקבצים שנשלחו" (גם אם יש רווחים בשם). אם יש כמה — מאחד לאחת. */
function sentSubfolder_(monthFolder) {
  const want = CONFIG.SENT_SUBFOLDER_NAME.trim();
  const matches = [];
  const it = monthFolder.getFolders();
  while (it.hasNext()) { const f = it.next(); if (f.getName().trim() === want) matches.push(f); }
  if (!matches.length) return monthFolder.createFolder(want);
  matches.sort((a, b) => a.getDateCreated() - b.getDateCreated());
  const keep = matches[0];
  if (keep.getName() !== want) keep.setName(want);
  matches.slice(1).forEach(dup => {
    const files = dup.getFiles(); while (files.hasNext()) files.next().moveTo(keep);
    const subs = dup.getFolders(); while (subs.hasNext()) subs.next().moveTo(keep);
    dup.setTrashed(true);
  });
  return keep;
}


/* ============================== עזרים ============================== */

function recipient_() {
  return CONFIG.TEST_MODE ? Session.getEffectiveUser().getEmail() : CONFIG.ACCOUNTANT_EMAIL;
}

function sendInChunks_(subject, body, blobs) {
  const chunks = [];
  let cur = [], size = 0;
  blobs.forEach(b => {
    const s = b.getBytes().length;
    if (cur.length && size + s > CONFIG.MAX_EMAIL_BYTES) { chunks.push(cur); cur = []; size = 0; }
    cur.push(b); size += s;
  });
  if (cur.length || !chunks.length) chunks.push(cur);
  chunks.forEach((chunk, i) => {
    const subj = chunks.length > 1 ? subject + ' (' + (i + 1) + '/' + chunks.length + ')' : subject;
    GmailApp.sendEmail(recipient_(), subj, body, { attachments: chunk, name: CONFIG.SENDER_NAME });
  });
}

/** נרמול: אותיות/ספרות בלבד, בלי רווחים וניקוד — עמיד לטקסט עברי הפוך מ-PDF. */
function compact_(s) {
  return String(s || '').toLowerCase()
    .replace(/[֑-ׇ]/g, '')
    .replace(/[^0-9a-zא-ת]/g, '');
}

function needles_(list) {
  const out = [];
  list.forEach(n => {
    const c = compact_(n);
    if (c) out.push(c, c.split('').reverse().join(''));
  });
  return out;
}

function ownerNeedles_() {
  const n = needles_(CONFIG.OWNER_NAMES);
  const num = String(CONFIG.OSEK_NUMBER || '').replace(/\D/g, '');
  if (num) n.push(num);
  return n;
}

function hasAny_(text, needles) {
  const c = compact_(text);
  return needles.some(n => c.indexOf(n) !== -1);
}

function md5_(blob) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, blob.getBytes())
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function loadHashes_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(HASH_STORE_KEY) || '[]'); }
  catch (_) { return []; }
}

function rememberHashes_(list) {
  if (!list.length) return;
  const all = loadHashes_().concat(list).slice(-HASH_STORE_MAX);
  PropertiesService.getScriptProperties().setProperty(HASH_STORE_KEY, JSON.stringify(all));
}

function getLabelIds_() {
  const wanted = [CONFIG.LABEL_CHECKED, CONFIG.LABEL_SENT, CONFIG.LABEL_NOT_MINE, CONFIG.LABEL_REVIEW, CONFIG.LABEL_NOT_INVOICE, CONFIG.LABEL_IN_SHEET, CONFIG.LABEL_INCOME];
  const existing = (Gmail.Users.Labels.list('me').labels || []);
  const map = {};
  wanted.forEach(name => {
    const found = existing.find(l => l.name === name);
    map[name] = found ? found.id : Gmail.Users.Labels.create(
      { name: name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }, 'me').id;
  });
  return map;
}

function fmt_(d, pattern) {
  return Utilities.formatDate(d, CONFIG.TIMEZONE, pattern);
}

function notifyError_(e) {
  const props = PropertiesService.getScriptProperties();
  const last = Number(props.getProperty('LAST_ERROR_MAIL') || 0);
  if (Date.now() - last < 6 * 3600 * 1000) return; // לכל היותר פעם ב-6 שעות
  props.setProperty('LAST_ERROR_MAIL', String(Date.now()));
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(),
    'שגיאה בסקריפט חשבוניות לרו"ח',
    String(e && e.stack || e));
}

/* ======================= שליחה ידנית של קבצים ======================= */

/* ======================= גיליון הוצאות והכנסות ======================= */

const SHEET = {
  ID: '1b0ch14gkSNV1FK-BvK8a45emn1O82Sxa4l6RmcPntVo',
  EXP: 'הוצאות', INC: 'הכנסות', SUM: 'סיכום',
  TERMINAL: '204748',           // מסוף Cardcom של העוסק (21663 = ויביט, לא נקלט)
  VAT: "'סיכום'!$B$4",
  SKIPPED: 'לא נשלח - ויביט או חשבונית שלי',
  DUPS: 'כפולים',
};

/** טריגר כל 10 דקות. שום דבר לא נשלח לרו"ח בלי סטטוס "לשלוח" בגיליון. */
function tick() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  const started = Date.now();
  try {
    [() => sendApproved_(), () => scanInvoices_(started), () => syncFolder_(started), () => importIncome_(), () => importZ_(), () => dailySummary_()]
      .forEach(step => { try { step(); } catch (e) { console.error(e && e.stack || e); notifyError_(e); } });
  } finally {
    lock.releaseLock();
  }
}

/** ניסיון חוזר לתקלות רגעיות של Google. רק לפעולות שבטוח לחזור עליהן, לא לשליחת מיילים. */
function retry_(fn) {
  const waits = [2000, 5000, 12000];
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) {
      const temporary = /unavailable|internal error|backend error|try again|timed? ?out|rate limit|empty response|\b50[0234]\b|שגיאה פנימית|נסו שוב|אינו זמין/i.test(String(e));
      if (!temporary || i >= waits.length) throw e;
      console.warn('תקלה רגעית, ניסיון חוזר ' + (i + 1) + ': ' + e);
      Utilities.sleep(waits[i]);
    }
  }
}

function readTab_(tab, lastCol) {
  return retry_(() => Sheets.Spreadsheets.Values.get(SHEET.ID, "'" + tab + "'!A2:" + lastCol,
    { valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING' })).values || [];
}

function writeAt_(a1, values) {
  retry_(() => Sheets.Spreadsheets.Values.update({ values: values }, SHEET.ID, a1, { valueInputOption: 'USER_ENTERED' }));
}

/** טקסט חופשי לתא: גרש מוביל, כדי שטקסט ממסמך לא יהפוך לנוסחה או למספר. */
function txt_(s) { return s ? "'" + String(s) : ''; }

/** שומר חשבונית מהמייל בתיקיית החודש. היא נכנסת לגיליון ב-syncFolder_ וממתינה לאישור. */
function saveToMonthFolder_(blobs, date, supplier) {
  const y = Number(fmt_(date, 'yyyy')), m = Number(fmt_(date, 'M'));
  const preferred = y + '-' + ('0' + m).slice(-2); // YYYY-MM, אותו שם שהשרת osek-control יוצר (src/invoices/drive.js)
  const folders = findMonthFolders_(y, m);
  const folder = folders.find(f => f.getName() === preferred) || folders[0] ||
    DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID).createFolder(preferred);
  blobs.forEach(b => {
    const file = folder.createFile(b.copyBlob().setName(fmt_(date, 'yyyy-MM-dd') + '_' + b.getName()));
    Drive.Files.update({ properties: { source: 'gmail', supplier: String(supplier || '').slice(0, 40) } }, file.getId());
  });
}

function senderName_(from) {
  const n = String(from).replace(/<[^>]*>/, '').replace(/"/g, '').trim();
  return n || String(from).replace(/[<>]/g, '');
}

function moveToSub_(f, monthFolder, name) {
  const it = monthFolder.getFoldersByName(name);
  DriveApp.getFileById(f.id).moveTo(it.hasNext() ? it.next() : monthFolder.createFolder(name));
  console.log(name + ': ' + f.name);
}

/** מסמך של ויביט, חשבונית שהעוסק הוציא, או קובץ מהאפליקציה שאינו חשבונית מס. */
function isBlocked_(f, text) {
  if (compact_(text).length < CONFIG.MIN_OCR_CHARS) return false;
  const fromMail = f.properties && f.properties.source === 'gmail';
  if (!fromMail && /^\d{4}-\d{2}-\d{2}_/.test(f.name) && !isTaxInvoiceDoc_(text)) return true;
  return hasAny_(stripOwnContacts_(text), needles_(CONFIG.EXCLUDE_NAMES)) || isOwnIssued_(text);
}

/** כל קובץ חדש בתיקיית החודש → שורה "ממתין" בגיליון ההוצאות. */
function syncFolder_(started) {
  const now = new Date();
  const rows = readTab_(SHEET.EXP, 'P');
  const ids = new Set(rows.map(r => String(r[14] || '')));
  const hashes = new Set(loadHashes_().concat(rows.map(r => String(r[15] || ''))));
  let next = rows.length + 2;
  monthsToCheck_(now, false).forEach(({ y, m }) => findMonthFolders_(y, m).forEach(folder => {
    listFolderFiles_(folder.getId()).forEach(f => {
      if (ids.has(f.id) || f.mimeType === 'application/vnd.google-apps.shortcut') return;
      if (Date.now() - started > CONFIG.MAX_RUNTIME_MS) return;
      if (f.md5Checksum && hashes.has(f.md5Checksum)) { moveToSub_(f, folder, SHEET.DUPS); return; }
      const readable = /pdf|image\//i.test(String(f.mimeType));
      const text = readable ? extractText_(DriveApp.getFileById(f.id).getBlob()) : '';
      if (isBlocked_(f, text)) { moveToSub_(f, folder, SHEET.SKIPPED); return; }
      const x = parseInvoice_(text, new Date(f.createdTime), f);
      const plan = duplicatePlan_(rows, x);
      if (plan.action === 'skip') { moveToSub_(f, folder, SHEET.DUPS); return; }
      const at = plan.action === 'replace' ? plan.index : next - 2;
      if (plan.action === 'note') x.notes.push('אותו מספר חשבונית מופיע בשורה ' + (plan.index + 2) + ', לבדוק');
      const old = plan.action === 'replace' ? String(rows[at][14] || '') : '';
      const values = expenseRow_(x, at + 2, f);
      writeAt_("'" + SHEET.EXP + "'!A" + (at + 2), [values]);
      rows[at] = [x.date, x.supplier, '', x.number, x.total == null ? '' : x.total, '', '', '', '', '', 'ממתין', '', '', '', f.id];
      if (plan.action !== 'replace') next++;
      if (old) moveOldToDups_(old);
      ids.add(f.id);
      if (f.md5Checksum) hashes.add(f.md5Checksum);
    });
  }));
}

/**
 * אותה חשבונית יכולה להגיע גם כקובץ וגם כגוף המייל.
 * skip = כבר יש שורה מלאה או זהה. replace = יש שורה ממתינה בלי סכום והקובץ החדש מלא. note = לא חד-משמעי, להחלטת אבי.
 */
function duplicatePlan_(rows, x) {
  if (!x.number || x.number.replace(/\D/g, '').length < 4) return { action: 'add' };
  const norm = s => compact_(s).replace(/(בעמ|ltd)$/, '');
  const i = rows.findIndex(r => String(r[3]) === x.number);
  if (i === -1) return { action: 'add' };
  const oldTotal = rows[i][4] === '' || rows[i][4] == null ? null : Number(rows[i][4]);
  const a = norm(rows[i][1]), b = norm(x.supplier);
  const sameSupplier = Boolean(a && b) && (a.indexOf(b) !== -1 || b.indexOf(a) !== -1);
  if (oldTotal != null && x.total != null) return { action: oldTotal === x.total && sameSupplier ? 'skip' : 'note', index: i };
  if (!sameSupplier) return { action: 'note', index: i };
  if (x.total == null) return { action: 'skip', index: i };
  return { action: rows[i][10] === 'ממתין' ? 'replace' : 'note', index: i };
}

function moveOldToDups_(fileId) {
  const parents = DriveApp.getFileById(fileId).getParents();
  if (parents.hasNext()) moveToSub_({ id: fileId, name: fileId }, parents.next(), SHEET.DUPS);
}

function expenseRow_(x, r, f) {
  const ils = x.currency === 'ILS';
  const vat = !ils ? 0 : x.vat != null ? x.vat : x.total != null ? '=ROUND(E' + r + '*' + SHEET.VAT + '/(1+' + SHEET.VAT + '),2)' : '';
  return [x.date, txt_(x.supplier), txt_(x.description), txt_(x.number), x.total == null ? '' : x.total, x.currency,
    ils ? 1 : '=INDEX(GOOGLEFINANCE("CURRENCY:' + x.currency + 'ILS","price",A' + r + '-1),2,2)',
    vat, '=ROUND(E' + r + '*G' + r + ',2)', '=I' + r + '-H' + r, 'ממתין', '', txt_(x.notes.join('. ')),
    '=HYPERLINK("https://drive.google.com/file/d/"&O' + r + '&"/view","פתח")', f.id, txt_(f.md5Checksum)];
}

/** PDF עברי יוצא לפעמים הפוך. אם כן, הופך כל שורה ומשאיר מספרים ולועזית כמו שהם. */
function logicalText_(text) {
  const t = String(text || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  const count = re => (t.match(re) || []).length;
  if (count(/תינובשח|הלבק|םולשת|ךיראת|מ"עמ|כ"הס/g) <= count(/חשבונית|קבלה|תשלום|תאריך|מע"מ|סה"כ/g)) return t;
  return t.split('\n').map(l => l.split('').reverse().join('')
    .replace(/[0-9A-Za-z][0-9A-Za-z.,:\/@_\-]*[0-9A-Za-z]/g, s => s.split('').reverse().join(''))).join('\n');
}

function parseInvoice_(raw, created, f) {
  const t = logicalText_(raw), flat = t.replace(/\s+/g, ' '), notes = [];
  const out = { notes: notes, vat: null, total: null, number: '' };

  // מטבע
  out.currency = /₪|ש["״']?ח|שקל|ILS|NIS|חשבונית/.test(flat) ? 'ILS' : /€|EUR/.test(flat) ? 'EUR' : /\$|USD/.test(flat) ? 'USD' : 'ILS';

  // סכום ומע"מ: הסכום הגדול ביותר שמופיע איתו גם המע"מ התואם שלו
  const nums = (flat.match(/(?<![\d.,\/])\d[\d,]*\.\d{1,2}(?![\d.\/])/g) || []).map(s => Number(s.replace(/,/g, ''))).filter(n => n > 0);
  if (out.currency === 'ILS') {
    const sorted = nums.slice().sort((a, b) => b - a);
    for (const n of sorted) {
      const v = nums.find(k => k < n && Math.abs(k - n * 18 / 118) <= 0.02);
      if (v) { out.total = n; out.vat = v; break; }
    }
  }
  if (out.total == null) {
    const N = '[^\\d]{0,20}(\\d[\\d,]*\\.\\d{1,2})(?![\\d./])';
    for (const label of ['סכום התשלום', 'סה"כ לתשלום', 'סכום כולל מע"מ', 'total due', 'amount due', 'grand total', 'סה"כ', 'total']) {
      const hits = (flat.match(new RegExp(label + N, 'gi')) || []).map(s => Number(s.match(/(\d[\d,]*\.\d{1,2})$/)[1].replace(/,/g, '')));
      if (hits.length) { out.total = Math.max.apply(null, hits); break; }
    }
    if (out.total == null) notes.push('להשלים סכום ומע"מ, לא נקראו מהמסמך');
    else if (out.currency === 'ILS') notes.push('המע"מ מחושב מהסה"כ, לא נקרא מהמסמך');
  }
  if (out.currency !== 'ILS') notes.push('שער משוער לפי תאריך החשבונית');

  // מספר חשבונית
  const D = '(?<![\\d/.,])(\\d{3,}|\\d+/\\d+/\\d+)(?![\\d/.]*\\d)';
  const he = '(?:חשבונית[\\s\\-–/]{1,3}מס|מס[\\s\\-–/]{1,3}חשבונית)(?![א-ת])';
  const m = flat.match(new RegExp(he + '[^\\d.]{0,30}' + D)) || flat.match(new RegExp(D + '[^\\d.]{0,30}' + he)) ||
    flat.match(/\binvoice\s*(?:no\.?|number|num\.?|id|#)?\s*[:#]?\s*((?=[a-z0-9-]*\d{3})[a-z0-9-]{4,})(?![\/.]\d)/i) ||
    f.name.match(/חשבונית מס[^\d]*(\d{3,})/) || f.name.match(/-\s(\d{4,})\.pdf$/);
  if (m) out.number = m[1];

  // תאריך: המאוחר ביותר שאינו אחרי קליטת הקובץ, עד 120 יום אחורה
  const max = created.getTime() + 864e5, min = created.getTime() - 120 * 864e5;
  const dates = (flat.match(/(?<!\d)\d{1,2}[.\/-]\d{1,2}[.\/-](?:20)?\d{2}(?!\d)/g) || []).map(s => {
    const p = s.split(/[.\/-]/).map(Number);
    return p[1] <= 12 && p[0] <= 31 ? Date.UTC(p[2] < 100 ? 2000 + p[2] : p[2], p[1] - 1, p[0]) : 0;
  }).concat((flat.match(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}, 20\d{2}\b/g) || []).map(s => Date.parse(s + ' UTC')))
    .filter(d => d >= min && d <= max);
  out.date = dates.length ? new Date(Math.max.apply(null, dates)).toISOString().slice(0, 10) : fmt_(created, 'yyyy-MM-dd');

  // ספק
  const app = f.name.match(/^\d{4}-\d{2}-\d{2}_(.+?)(?:_[\d.]+)?\.\w+$/);
  const line = t.split('\n').map(s => s.trim()).find(s => (s.match(/[א-תA-Za-z]/g) || []).length >= 4 && !/^page|חשבונית|תאריך|מקור/i.test(s));
  out.supplier = (f.properties && f.properties.supplier) || (app && !(f.properties && f.properties.source) && app[1]) || (line || '').slice(0, 60) || 'לא זוהה';

  if (raw && !new RegExp(he).test(flat) && !/\binvoice\b/i.test(flat) && !(f.properties && f.properties.source === 'gmail')) notes.push('לא זוהתה "חשבונית מס" במסמך, לבדוק');

  // מוביט (Moovit-Pango): "הודעת חיוב" חודשית על נסיעות. אין בה "חשבונית מס", אבל היא קבילה בצירוף פירוט הנסיעות
  if (/moovit|מוביט/i.test(flat) && /הודעת חיוב/.test(flat)) {
    out.supplier = 'מוביט';
    out.description = 'תחבורה ציבורית';
    out.number = (flat.match(/הודעת חיוב[^\d]{0,12}(\d{6,})/) || flat.match(/(?<![\d.\/])(\d{8,10})(?!\d)[^\d]{0,12}הודעת חיוב/) || [])[1] || out.number;
    const note = notes.findIndex(n => /לא זוהתה/.test(n));
    if (note >= 0) notes.splice(note, 1);
    notes.push('לצרף לרו"ח פירוט נסיעות');
  }
  return out;
}

/** שולח לרו"ח רק שורות בסטטוס "לשלוח", ומסמן "נשלח". */
function sendApproved_() {
  const rows = readTab_(SHEET.EXP, 'P');
  const now = new Date(), today = fmt_(now, 'yyyy-MM-dd');
  const batch = [];
  rows.forEach((r, i) => {
    if (r[10] !== 'לשלוח') return;
    const row = i + 2;
    if (!r[14]) { writeAt_("'" + SHEET.EXP + "'!K" + row, [['ממתין', '', txt_('אין קובץ לשליחה, להעלות לתיקיית החודש')]]); return; }
    const meta = retry_(() => Drive.Files.get(String(r[14]), { fields: 'id,name,mimeType,size,md5Checksum,parents,properties' }));
    if (meta.properties && meta.properties.sentToAccountant) { // כבר יצא: רק לסמן, לא לשלוח שוב
      writeAt_("'" + SHEET.EXP + "'!K" + row, [['נשלח', meta.properties.sentToAccountant]]);
      return;
    }
    batch.push({ row: row, r: r, f: meta });
  });
  if (!batch.length) return;
  const subject = 'חשבוניות – ' + CONFIG.SENDER_NAME + ' – ' + fmt_(now, 'dd/MM/yyyy');
  const body = 'מצורפות ' + batch.length + ' חשבוניות:\n\n' +
    batch.map((x, i) => (i + 1) + '. ' + [x.r[0], x.r[1], x.r[3], x.r[4] ? x.r[4] + ' ' + x.r[5] : ''].filter(Boolean).join(' | ')).join('\n') + '\n';
  sendInChunks_(subject, body, batch.map(x => fileBlob_(x.f)));
  batch.forEach(x => retry_(() => Drive.Files.update({ properties: { sentToAccountant: today } }, x.f.id))); // קודם סימון, נגד שליחה כפולה
  batch.forEach(x => writeAt_("'" + SHEET.EXP + "'!K" + x.row, [['נשלח', today]]));
  rememberHashes_(batch.map(x => x.f.md5Checksum).filter(Boolean));
  batch.forEach(x => {
    const parent = x.f.parents && x.f.parents[0] && DriveApp.getFolderById(x.f.parents[0]);
    if (parent && parent.getName().trim() !== CONFIG.SENT_SUBFOLDER_NAME) DriveApp.getFileById(x.f.id).moveTo(sentSubfolder_(parent));
  });
}

/** מפרק את דוח העסקאות היומי של Cardcom. */
function parseCardcom_(html) {
  const clean = s => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const text = clean(html);
  const term = (text.match(/מספר מסוף:\s*(\d+)/) || [])[1];
  const d = text.match(/מתאריך:\s*(\d{2})\/(\d{2})\/(\d{4})/);
  const total = (text.match(/שקל:\s*(-?[\d,]+\.\d+)/) || [])[1];
  const rows = [];
  html.split(/<h2>/).slice(1).forEach(sec => {
    const standing = /^\s*הוראות קבע/.test(sec);
    sec.split('</tr>').forEach(tr => {
      const c = (tr.match(/<td[^>]*>[\s\S]*?<\/td>/g) || []).map(clean);
      if (c.length < 7 || !/^\d+$/.test(c[0])) return;
      const refund = /זיכוי/.test(c[2]);
      rows.push({ id: c[0], amount: Number(c[1].replace(/,/g, '')) * (refund ? -1 : 1), currency: c[2], customer: c[6] || c[3], type: refund ? 'זיכוי' : standing ? 'הוראת קבע' : 'אשראי' });
    });
  });
  return { terminal: term, date: d ? d[3] + '-' + d[2] + '-' + d[1] : null, total: total ? Number(total.replace(/,/g, '')) : 0, rows: rows };
}

/** הכנסות: דוח העסקאות היומי של מסוף העוסק (גם אם המייל כבר באשפה). */
function importIncome_() {
  const label = getLabelIds_()[CONFIG.LABEL_INCOME];
  const res = retry_(() => Gmail.Users.Messages.list('me', {
    q: 'from:report@secure.cardcom.co.il subject:"דוח עסקאות" newer_than:6d -label:' + CONFIG.LABEL_INCOME, includeSpamTrash: true, maxResults: 20,
  }));
  const msgs = (res.messages || []).reverse();
  if (!msgs.length) return;
  const have = readTab_(SHEET.INC, 'I');
  const ids = new Set(have.map(r => String(r[3] || '')));
  let next = have.length + 2;
  msgs.forEach(({ id }) => {
    const p = parseCardcom_(GmailApp.getMessageById(id).getBody());
    if (p.terminal === SHEET.TERMINAL) {
      const sum = p.rows.reduce((a, r) => a + r.amount, 0);
      if (Math.abs(sum - p.total) > 0.01) throw new Error('דוח Cardcom ' + p.date + ': סכום השורות ' + sum.toFixed(2) + ' שונה מהסה"כ ' + p.total);
      const add = p.rows.filter(r => !ids.has(r.id)).map((r, i) => {
        const n = next + i;
        return [p.date, txt_(r.customer), r.type, txt_(r.id), r.amount, '=ROUND(E' + n + '/(1+' + SHEET.VAT + '),2)', '=E' + n + '-F' + n, 'Cardcom', r.customer ? '' : 'שם הלקוח לא מופיע בדוח'];
      });
      if (add.length) { writeAt_("'" + SHEET.INC + "'!A" + next, add); next += add.length; p.rows.forEach(r => ids.add(r.id)); }
    }
    Gmail.Users.Messages.modify({ addLabelIds: [label] }, 'me', id);
  });
}

/**
 * דוח Z: מה ששולם שלא באשראי (מזומן, צ'קים, "אחר" = העברה). עסקאות אשראי נקלטות מדוח העסקאות.
 * שורה לכל פריט, או שורה אחת לסכום כולו אם אי אפשר לדעת אילו פריטים שולמו שלא באשראי.
 */
function parseZ_(html) {
  const clean = s => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const num = s => Number(String(s).replace(/,/g, ''));
  const span = id => { const m = html.match(new RegExp('id="' + id + '"[^>]*>\\s*(-?[\\d,.]+)')); if (!m) throw new Error('דוח Z: חסר השדה ' + id); return num(m[1]); };
  const text = clean(html);
  const no = (text.match(/דוח Z מספר (\d+)/) || [])[1];
  const term = (text.match(/קופה (\d+)/) || [])[1];
  const d = text.match(/תאריך ביצוע דוח (\d{2})\/(\d{2})\/(\d{4})/);
  if (!no || !term || !d) throw new Error('דוח Z: לא נקראו מספר, מסוף או תאריך');
  const totals = text.match(/סיכום חיובים (-?[\d,.]+) .*?זיכויים (-?[\d,.]+)/);
  if (!totals) throw new Error('דוח Z: לא נקראו סיכומי חיובים וזיכויים');
  const items = table => (((html.match(new RegExp('<table id="' + table + '"[\\s\\S]*?</table>')) || [''])[0]).split('</tr>'))
    .map(tr => (tr.match(/<td[^>]*>[\s\S]*?<\/td>/g) || []).map(clean))
    .filter(c => c.length === 4 && /^-?[\d,]+\.\d+$/.test(c[3])).map(c => ({ text: c[1], amount: num(c[3]) }));
  const rows = [];
  const side = (ids, table, sign, type) => {
    const sum = Math.round(ids.reduce((a, id) => a + span(id), 0) * 100) / 100;
    const count = ids.reduce((a, id) => a + span(id + 'q'), 0);
    if (!sum) return;
    const list = items(table), hits = [];
    if (list.length <= 15) for (let mask = 1; mask < 1 << list.length; mask++) {
      const pick = list.filter((x, i) => mask >> i & 1);
      if (pick.length === count && Math.abs(pick.reduce((a, x) => a + x.amount, 0) - sum) < 0.005) hits.push(pick);
    }
    const same = p => p.map(x => x.amount).sort().join();
    const found = hits.length && hits.every(p => same(p) === same(hits[0]));
    (found ? hits[0].map(x => ({ amount: x.amount, text: hits.length === 1 ? x.text : '' })) : [{ amount: sum, text: count > 1 ? count + ' מסמכים יחד' : '' }])
      .forEach(x => rows.push({ id: 'Z' + no + '-' + (rows.length + 1), amount: sign * x.amount, type: type, text: x.text }));
  };
  // ביום בלי חיובים או בלי זיכויים, Cardcom משמיט את החלק הזה מהדוח
  if (num(totals[1])) side(['lvlvMazuman', 'lblvCHack', 'lblvOther'], 'TblBill', 1, 'לא באשראי');
  if (num(totals[2])) side(['lvlrMazuman', 'lblrCHack', 'lblrOther'], 'tblRetur', -1, 'זיכוי לא באשראי');
  return { terminal: term, date: d[3] + '-' + d[2] + '-' + d[1], rows: rows };
}

/**
 * לאן נכנס תשלום מדוח Z: כבר קיים (skip), שורה ידנית באותו סכום מ-60 הימים האחרונים שעוד לא
 * שויכה לדוח Z (match, מתעדכנת רק ההערה), או שורה חדשה (add).
 */
function zPlan_(inc, x, date) {
  const key = new RegExp('(^|[^\\w-])' + x.id + '(?!\\d)');
  if (inc.some(r => key.test(String(r[3] || '')) || key.test(String(r[8] || '')))) return { action: 'skip' };
  const day = s => { const m = String(s).match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? Date.UTC(m[3], m[2] - 1, m[1]) : NaN; };
  const p = date.split('-'), at = Date.UTC(p[0], p[1] - 1, p[2]);
  const i = inc.findIndex(r => {
    const age = (at - day(r[0])) / 864e5;
    return r[7] !== 'Cardcom' && Math.abs(Number(r[4]) - x.amount) < 0.005 && age >= -3 && age <= 60 &&
      !/(^|[^\w-])Z\d+-\d+/.test(String(r[3] || '') + ' ' + String(r[8] || ''));
  });
  return i < 0 ? { action: 'add' } : { action: 'match', index: i };
}

/** הכנסות שלא באשראי, מדוח Z היומי (גם אם המייל כבר באשפה). */
function importZ_() {
  const label = getLabelIds_()[CONFIG.LABEL_INCOME];
  const res = retry_(() => Gmail.Users.Messages.list('me', {
    q: 'from:report@out.cardcom.co.il subject:"דוח Z" "' + SHEET.TERMINAL + '" newer_than:6d -label:' + CONFIG.LABEL_INCOME, includeSpamTrash: true, maxResults: 20,
  }));
  const msgs = (res.messages || []).reverse();
  if (!msgs.length) return;
  const inc = readTab_(SHEET.INC, 'I');
  msgs.forEach(({ id }) => {
    const z = parseZ_(GmailApp.getMessageById(id).getBody());
    if (z.terminal === SHEET.TERMINAL) z.rows.forEach(x => {
      const plan = zPlan_(inc, x, z.date);
      if (plan.action === 'match') {
        const r = inc[plan.index];
        while (r.length < 9) r.push('');
        r[8] = (r[8] ? r[8] + '. ' : '') + 'התקבל תשלום, דוח ' + x.id;
        writeAt_("'" + SHEET.INC + "'!I" + (plan.index + 2), [[txt_(r[8])]]);
      } else if (plan.action === 'add') {
        const n = inc.length + 2;
        const note = 'להשלים לקוח ומספר חשבונית' + (x.text ? ': ' + x.text : '');
        writeAt_("'" + SHEET.INC + "'!A" + n, [[z.date, '', x.type, txt_(x.id), x.amount, '=ROUND(E' + n + '/(1+' + SHEET.VAT + '),2)', '=E' + n + '-F' + n, 'דוח Z', txt_(note)]]);
        inc.push([z.date.split('-').reverse().join('/'), '', x.type, x.id, x.amount, '', '', 'דוח Z', note]);
      }
    });
    Gmail.Users.Messages.modify({ addLabelIds: [label] }, 'me', id);
  });
}

/** סיכום יומי לאבי אחרי 18:00 (לא לרו"ח). */
function dailySummary_() {
  const now = new Date(), today = fmt_(now, 'yyyy-MM-dd');
  const props = PropertiesService.getScriptProperties();
  if (Number(fmt_(now, 'HHmm')) < CONFIG.DAILY_SEND_HOUR * 100 + 5 || props.getProperty('LAST_SUMMARY') === today) return;
  sendSummary_(now);
  props.setProperty('LAST_SUMMARY', today);
}

function sendSummary_(now) {
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const ils = n => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₪';
  const table = (head, rows) => '<table dir="rtl" style="border-collapse:collapse;font-size:14px"><tr>' +
    head.map(h => '<th style="border:1px solid #ccc;padding:5px 9px;background:#1f3864;color:#fff">' + esc(h) + '</th>').join('') + '</tr>' +
    rows.map(r => '<tr>' + r.map(c => '<td style="border:1px solid #ccc;padding:5px 9px">' + esc(c) + '</td>').join('') + '</tr>').join('') + '</table>';
  const d = x => fmt_(x, 'dd/MM/yyyy');
  const exp = readTab_(SHEET.EXP, 'P'), inc = readTab_(SHEET.INC, 'I');
  const pending = exp.filter(r => r[10] === 'ממתין');
  const sent = exp.filter(r => r[10] === 'נשלח' && r[11] === d(now));
  const undated = exp.filter(r => r[10] === 'נשלח' && !r[11]);
  const yesterday = d(new Date(now.getTime() - 864e5));
  const recent = inc.filter(r => r[0] === yesterday || r[0] === d(now));
  const month = (retry_(() => Sheets.Spreadsheets.Values.get(SHEET.ID, "'" + SHEET.SUM + "'!A7:J19")).values || []).find(r => r[0] === fmt_(now, 'MM/yyyy'));

  let z = 'דוח Z של היום עוד לא הגיע';
  const zm = Gmail.Users.Messages.list('me', { q: 'from:report@out.cardcom.co.il subject:"דוח Z" "' + SHEET.TERMINAL + '" newer_than:1d', includeSpamTrash: true, maxResults: 3 }).messages || [];
  zm.map(m => GmailApp.getMessageById(m.id)).filter(m => d(m.getDate()) === d(now)).slice(0, 1).forEach(m => {
    const s = m.getPlainBody().replace(/\s+/g, ' ');
    const a = s.match(/חיובים ([\d,.]+)/), b = s.match(/זיכויים ([\d,.]+)/);
    if (a) z = 'חיובים ' + a[1] + ' ₪, זיכויים ' + (b ? b[1] : '0.00') + ' ₪ (דוח Z של 18:00, לא כולל הוראות קבע)';
  });

  const url = 'https://docs.google.com/spreadsheets/d/' + SHEET.ID + '/edit';
  const html = '<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;text-align:right">' +
    '<h3>ממתינות לאישור שלך: ' + pending.length + (pending.length ? ', ' + ils(pending.reduce((a, r) => a + Number(r[8] || 0), 0)) : '') + '</h3>' +
    (pending.length ? table(['תאריך', 'ספק', 'מס\' חשבונית', 'סה"כ', 'הערה'], pending.map(r => [r[0], r[1], r[3], ils(r[8]), r[12]])) : '<p>אין חשבוניות חדשות.</p>') +
    '<p><a href="' + url + '#gid=101">פתיחת גיליון ההוצאות</a>. כדי לשלוח לרו"ח, לשנות סטטוס ל"לשלוח".</p>' +
    (undated.length ? '<h3 style="color:#b00020">סומנו "נשלח" בלי תאריך שליחה: ' + undated.length + '</h3>' +
      table(['תאריך', 'ספק', 'מס\' חשבונית', 'סה"כ'], undated.map(r => [r[0], r[1], r[3], ils(r[8])])) +
      '<p>הסקריפט לא שלח אותן. כדי לשלוח, לשנות ל"לשלוח". אם נשלחו בדרך אחרת, למלא תאריך בעמודה "נשלח לרו&quot;ח".</p>' : '') +
    (sent.length ? '<h3>נשלחו היום לרו"ח: ' + sent.length + '</h3>' + table(['ספק', 'מס\' חשבונית', 'סה"כ'], sent.map(r => [r[1], r[3], ils(r[8])])) : '') +
    '<h3>הכנסות מאתמול</h3>' + (recent.length ? table(['תאריך', 'לקוח', 'סוג', 'סכום'], recent.map(r => [r[0], r[1] || r[8], r[2], ils(r[4])])) : '<p>אין.</p>') +
    '<p>היום ב-Cardcom: ' + esc(z) + '</p>' +
    (month ? '<h3>מצטבר ' + esc(month[0]) + '</h3>' + table(['הכנסות כולל מע"מ', 'הוצאות כולל מע"מ', 'הפרש לפני מע"מ', 'מע"מ משוער'], [[month[1], month[4], month[7], month[8]]]) : '') + '</div>';
  MailApp.sendEmail({ to: Session.getEffectiveUser().getEmail(), name: 'סיכום יומי - העוסק', subject: 'סיכום יומי ' + d(now) + ': ' + pending.length + ' חשבוניות ממתינות לאישור', htmlBody: html });
}

/** ידני: שולח לך עכשיו את הסיכום היומי. */
function testSummaryNow() { sendSummary_(new Date()); }
/** ידני: מריץ סנכרון קבצים והכנסות, בלי לשלוח לרו"ח. */
function testSyncNow() { syncFolder_(Date.now()); importIncome_(); importZ_(); console.log('סנכרון הסתיים'); }

/** ידני: מאחד תיקיות "MM-YYYY" לתוך "YYYY-MM". מזהי הקבצים לא משתנים, כך שהקישורים בגיליון ממשיכים לעבוד. */
function mergeMonthFolders() {
  const lock = LockService.getScriptLock();
  lock.waitLock(5 * 60 * 1000); // לא במקביל ל-tick
  try {
    const list = parent => { const a = [], it = parent.getFolders(); while (it.hasNext()) a.push(it.next()); return a; };
    const all = list(DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID));
    all.forEach(src => {
      const p = src.getName().trim().match(/^(\d{2})-(\d{4})$/);
      if (!p) return;
      const name = p[2] + '-' + p[1];
      const dst = all.find(f => f.getName().trim() === name);
      if (!dst) { src.setName(name); console.log('שונה שם: ' + name); return; }
      mergeInto_(src, dst, list);
    });
  } finally {
    lock.releaseLock();
  }
}

function mergeInto_(src, dst, list) {
  let moved = 0;
  const files = [], it = src.getFiles();
  while (it.hasNext()) files.push(it.next());
  files.forEach(f => { f.moveTo(dst); moved++; });
  const targets = list(dst);
  list(src).forEach(sub => {
    const same = targets.find(t => t.getName().trim() === sub.getName().trim());
    if (same) mergeInto_(sub, same, list); else sub.moveTo(dst);
  });
  const empty = !src.getFiles().hasNext() && !src.getFolders().hasNext();
  if (empty) src.setTrashed(true);
  console.log(src.getName() + ' → ' + dst.getName() + ': ' + moved + ' קבצים, ' + (empty ? 'התיקייה הריקה באשפה' : 'לא ריקה, נשארה'));
}
