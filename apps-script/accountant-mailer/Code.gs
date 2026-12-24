/**
 * osek-accountant-mailer — אבי לאון עוסק מורשה
 *
 * רץ ב-Google Apps Script (בשרתי Google, בלי תוכנה חיצונית).
 * טריגר אחד כל 10 דקות (tick):
 *   1. סורק את Gmail — כל חשבונית במייל (על שם אבי לאון או בלי שם; לא על שם ויביט) נשלחת מיד לרו"ח
 *      ונשמר בתיקיית החודש ב-Drive (בתוך "הקבצים שנשלחו").
 *   2. מ-18:00 (פעם ביום) — שולח לרו"ח את הקבצים החדשים בתיקיית החודש ב-Drive
 *      ומעביר אותם לתת-תיקייה "הקבצים שנשלחו".
 *
 * התקנה: ראו README.md. אחרי הדבקה — להריץ setup() פעם אחת.
 */

const CONFIG = {
  ROOT_FOLDER_ID: '1wM7SmiLSUATwIH9NjSTmeRecsWz2VhGa', // "אבי לאון עוסק מורשה - ארז קונפורטי יועץ מס"
  ACCOUNTANT_EMAIL: 'files@webenefit.co.il',
  SENDER_NAME: 'אבי לאון - עוסק מורשה',
  TIMEZONE: 'Asia/Jerusalem',

  // --- שליחה יומית מתיקיית החודש ---
  DAILY_SEND_HOUR: 18,          // 18:00–18:10 (הטריגר רץ כל 10 דק')
  SEND_ONLY_NEW: true,          // true = רק קבצים שעוד לא נשלחו. false = כל התיקייה כל יום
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
  LABEL_SENT: 'osek-sent-to-accountant',
  LABEL_NOT_MINE: 'osek-not-mine',
  LABEL_REVIEW: 'osek-needs-review',
  LABEL_NOT_INVOICE: 'osek-not-invoice', // מזכיר חשבונית/קבלה אבל אינו חשבונית מס → לא נשלח

  // --- בדיקות ---
  TEST_MODE: false,             // true = הכל נשלח אליך במקום לרו"ח
};

const HASH_STORE_KEY = 'SENT_HASHES';
const HASH_STORE_MAX = 220;

/* ============================== טריגר ============================== */

function tick() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  const started = Date.now();
  try {
    scanInvoices_(started);
    maybeDailySend_();
  } catch (e) {
    notifyError_(e);
    throw e;
  } finally {
    lock.releaseLock();
  }
}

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

/** אופציונלי: מסמן את כל מה שכבר נמצא בתיקיות החודש (הנוכחי והקודם) כ"נשלח", כדי שלא יישלח שוב. */
function markExistingAsSent() {
  const now = new Date();
  const today = fmt_(now, 'yyyy-MM-dd');
  monthsToCheck_(now, true).forEach(({ y, m }) => {
    findMonthFolders_(y, m).forEach(folder => {
      listFolderFiles_(folder.getId()).forEach(f => markFileSent_(f, today, folder));
    });
  });
  console.log('סומן.');
}

/** בדיקה ידנית: שליחה יומית מיידית (מתעלם מהשעה). */
function testDailySendNow() { dailySend_(new Date()); }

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

  const res = Gmail.Users.Messages.list('me', { q: q, maxResults: CONFIG.MAX_MESSAGES_PER_RUN });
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
    if (result.indexOf('sent') !== -1) {
      add.push(labels[CONFIG.LABEL_SENT]);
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

  const atts = msg.getAttachments({ includeInlineImages: false, includeAttachments: true })
    .filter(a => {
      const ct = String(a.getContentType()).toLowerCase();
      const isPdf = ct.indexOf('pdf') !== -1 || /\.pdf$/i.test(a.getName());
      const isImg = ct.indexOf('image/') === 0 && a.getSize() >= CONFIG.MIN_IMAGE_BYTES;
      return (isPdf || isImg) && a.getSize() <= CONFIG.MAX_ATTACHMENT_BYTES;
    });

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

  const subject = 'חשבונית – ' + CONFIG.SENDER_NAME + ' – ' + msg.getSubject();
  const body =
    'חשבונית על שם אבי לאון (עוסק מורשה), הועברה אוטומטית.\n\n' +
    'מאת: ' + msg.getFrom() + '\n' +
    'תאריך: ' + fmt_(msg.getDate(), 'dd/MM/yyyy HH:mm') + '\n' +
    'נושא מקורי: ' + msg.getSubject() + '\n';

  if (matched.length) {
    sendInChunks_(subject, body, matched.map(x => x.blob));
    rememberHashes_(matched.map(x => x.hash));
    saveToMonthFolder_(matched.map(x => x.blob), msg.getDate());
    return needsReview ? 'sent+review' : 'sent';
  }

  // מייל בלי קובץ מצורף (קישור לחשבונית בגוף המייל) — מעביר את המייל עצמו
  if (atts.length === 0) {
    const text = msg.getSubject() + '\n' + msg.getPlainBody();
    if (hasAny_(text, invoiceWords) && hasAny_(text, owner) && !hasAny_(stripOwnContacts_(text), exclude)) {
      if (!isTaxInvoiceMail_(msg.getSubject(), msg.getPlainBody())) return 'not_invoice';
      if (isOwnIssued_(text)) return 'not_mine';
      msg.forward(recipient_(), { subject: subject, name: CONFIG.SENDER_NAME });
      saveToMonthFolder_([emailAsPdf_(msg)], msg.getDate());
      return 'sent';
    }
    return 'checked';
  }

  if (needsReview) return 'review';
  if (sawInvoice || ownDoc) return 'not_mine';
  return notInvoice ? 'not_invoice' : 'checked';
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

/**
 * שומר חשבוניות שנשלחו מהמייל בתיקיית החודש (לפי תאריך המייל), ישר בתוך "הקבצים שנשלחו".
 * תיקיית חודש: קודם "MM-YYYY", אחר כך כל תיקייה תואמת. אם אין אף אחת, נוצרת "MM-YYYY".
 */
function saveToMonthFolder_(blobs, date) {
  if (CONFIG.TEST_MODE || !CONFIG.SAVE_EMAIL_INVOICES_TO_DRIVE) return;
  const y = Number(fmt_(date, 'yyyy')), m = Number(fmt_(date, 'M'));
  const preferred = ('0' + m).slice(-2) + '-' + y;
  const folders = findMonthFolders_(y, m);
  const monthFolder = folders.find(f => f.getName() === preferred) || folders[0] ||
    DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID).createFolder(preferred);
  const target = sentSubfolder_(monthFolder);
  const today = fmt_(new Date(), 'yyyy-MM-dd');
  const prefix = fmt_(date, 'yyyy-MM-dd') + '_';
  blobs.forEach(b => {
    const file = target.createFile(b.copyBlob().setName(prefix + b.getName()));
    Drive.Files.update({ properties: { sentToAccountant: today, source: 'gmail' } }, file.getId());
  });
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
    const file = Drive.Files.create(
      { name: 'osek-ocr-tmp-' + Date.now(), mimeType: MimeType.GOOGLE_DOCS },
      blob,
      { ocrLanguage: 'iw' } // Drive דורש 'iw' לעברית ('he' נכשל ב-Invalid Value)
    );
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

function maybeDailySend_() {
  const now = new Date();
  if (Number(fmt_(now, 'H')) < CONFIG.DAILY_SEND_HOUR) return;
  const props = PropertiesService.getScriptProperties();
  const today = fmt_(now, 'yyyy-MM-dd');
  if (props.getProperty('LAST_DAILY_SEND') === today) return;
  dailySend_(now);
  props.setProperty('LAST_DAILY_SEND', today);
}

function dailySend_(now) {
  const today = fmt_(now, 'yyyy-MM-dd');
  const hashes = loadHashes_();
  const seen = {};
  const toSend = [];   // {file, blob}
  const linksOnly = []; // קבצים גדולים מדי לצירוף
  let monthLabel = '';

  monthsToCheck_(now, false).forEach(({ y, m }, idx) => {
    if (idx === 0) monthLabel = ('0' + m).slice(-2) + '/' + y;
    findMonthFolders_(y, m).forEach(folder => {
      listFolderFiles_(folder.getId()).forEach(f => {
        if (f.mimeType === 'application/vnd.google-apps.shortcut') return;
        const alreadySent = f.properties && f.properties.sentToAccountant;
        if (CONFIG.SEND_ONLY_NEW && alreadySent) return;
        const key = f.md5Checksum || f.id;
        if (seen[key]) { markFileSent_(f, today, folder); return; }  // אותו קובץ בשתי התיקיות
        seen[key] = true;
        if (CONFIG.SEND_ONLY_NEW && f.md5Checksum && hashes.indexOf(f.md5Checksum) !== -1) {
          markFileSent_(f, today, folder);                            // כבר נשלח מהמייל
          return;
        }
        if (isBlockedDriveFile_(f)) { moveToSkipped_(f, folder); return; }   // ויביט / חשבונית שלי / לא חשבונית מס
        if (Number(f.size || 0) > CONFIG.MAX_EMAIL_BYTES) { linksOnly.push({ file: f, folder: folder }); return; }
        toSend.push({ file: f, folder: folder, blob: fileBlob_(f) });
      });
    });
  });

  if (!toSend.length && !linksOnly.length) {
    console.log('אין קבצים חדשים לשליחה.');
    return;
  }

  const subject = 'חשבוניות – ' + CONFIG.SENDER_NAME + ' – ' + monthLabel + ' – ' + fmt_(now, 'dd/MM/yyyy');
  let body = 'מצורפים ' + toSend.length + ' מסמכים מתיקיית החודש:\n\n' +
    toSend.map((x, i) => (i + 1) + '. ' + x.file.name).join('\n') + '\n';
  if (linksOnly.length) {
    body += '\nקבצים גדולים (קישור בלבד):\n' + linksOnly.map(x => '• ' + x.file.name + ' – ' + x.file.webViewLink).join('\n') + '\n';
  }

  sendInChunks_(subject, body, toSend.map(x => x.blob));
  toSend.concat(linksOnly).forEach(x => markFileSent_(x.file, today, x.folder));
  rememberHashes_(toSend.map(x => x.file.md5Checksum).filter(Boolean));
}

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
    const res = Drive.Files.list({
      q: "'" + folderId + "' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'",
      fields: 'nextPageToken, files(id,name,mimeType,size,md5Checksum,properties,webViewLink)',
      pageSize: 200,
      pageToken: pageToken,
    });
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

/** קובץ Drive (PDF/תמונה) של ויביט, חשבונית שהעוסק הוציא, או קובץ מהאפליקציה שאינו חשבונית מס → לא לשלוח. קובץ שלא נקרא — נשלח כרגיל. */
function isBlockedDriveFile_(f) {
  if (!/pdf|image\//i.test(String(f.mimeType))) return false;
  const text = extractText_(DriveApp.getFileById(f.id).getBlob());
  if (compact_(text).length < CONFIG.MIN_OCR_CHARS) return false;
  // קובץ שהאפליקציה שמרה (שם שמתחיל בתאריך) חייב להיות חשבונית מס. סריקות והעלאות ידניות לא נבדקות בכלל הזה.
  if (/^\d{4}-\d{2}-\d{2}_/.test(f.name) && !isTaxInvoiceDoc_(text)) return true;
  return hasAny_(stripOwnContacts_(text), needles_(CONFIG.EXCLUDE_NAMES)) || isOwnIssued_(text);
}

function moveToSkipped_(f, monthFolder) {
  const it = monthFolder.getFoldersByName(CONFIG.SKIPPED_SUBFOLDER_NAME);
  const sub = it.hasNext() ? it.next() : monthFolder.createFolder(CONFIG.SKIPPED_SUBFOLDER_NAME);
  DriveApp.getFileById(f.id).moveTo(sub);
  console.log('נחסם (לא נשלח): ' + f.name);
}

/** מסמן כנשלח ומעביר לתת-תיקייה "הקבצים שנשלחו" בתוך תיקיית החודש. */
function markFileSent_(f, date, monthFolder) {
  Drive.Files.update({ properties: { sentToAccountant: date } }, f.id);
  if (monthFolder) DriveApp.getFileById(f.id).moveTo(sentSubfolder_(monthFolder));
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

/** חד-פעמי: איחוד תיקיות "הקבצים שנשלחו" כפולות בתיקיות החודש הנוכחי והקודם. */
function fixSentFolders() {
  monthsToCheck_(new Date(), true).forEach(({ y, m }) =>
    findMonthFolders_(y, m).forEach(f => console.log(f.getName() + ' → ' + sentSubfolder_(f).getName())));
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
  const wanted = [CONFIG.LABEL_CHECKED, CONFIG.LABEL_SENT, CONFIG.LABEL_NOT_MINE, CONFIG.LABEL_REVIEW, CONFIG.LABEL_NOT_INVOICE];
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

/**
 * שולח עכשיו לרו"ח קבצי Drive לפי מזהה, ושם אותם ב"הקבצים שנשלחו" של תיקיית החודש.
 * קובץ שכבר בתיקיית החודש מועבר. קובץ ממקום אחר מועתק.
 */
function sendFilesNow_(fileIds, monthFolderId) {
  const monthFolder = DriveApp.getFolderById(monthFolderId);
  const sent = sentSubfolder_(monthFolder);
  const now = new Date();
  const today = fmt_(now, 'yyyy-MM-dd');
  const files = fileIds.map(id => DriveApp.getFileById(id));
  const subject = 'חשבוניות – ' + CONFIG.SENDER_NAME + ' – ' + fmt_(now, 'MM/yyyy') + ' – ' + fmt_(now, 'dd/MM/yyyy');
  const body = 'מצורפים ' + files.length + ' מסמכים:\n\n' + files.map((f, i) => (i + 1) + '. ' + f.getName()).join('\n') + '\n';
  sendInChunks_(subject, body, files.map(f => f.getBlob()));

  const hashes = [];
  files.forEach(f => {
    const meta = Drive.Files.get(f.getId(), { fields: 'id,parents,md5Checksum' });
    if (meta.md5Checksum) hashes.push(meta.md5Checksum);
    Drive.Files.update({ properties: { sentToAccountant: today } }, f.getId());
    if ((meta.parents || []).indexOf(monthFolderId) !== -1) {
      f.moveTo(sent);
    } else {
      const copy = f.makeCopy(f.getName(), sent);
      Drive.Files.update({ properties: { sentToAccountant: today } }, copy.getId());
    }
  });
  rememberHashes_(hashes);
  console.log('נשלחו ' + files.length + ' קבצים ל-' + recipient_());
}

/** חד-פעמי 14/12/2026: 2 מסמכי DigitalOcean + משתלת על הדרך. השליחה היומית של היום מבוטלת. */
function sendSelectedNow() {
  sendFilesNow_([
    '1ALw-MfbhwENTAOdMY60YEUbeXRXfflWc', // DigitalOcean Invoice 2026 Nov
    '1NZq5JndIkS7uDOXhh5YCl5b8zBpT_bU-', // DigitalOcean Payment Receipt 01/12/2026
    '1Cz6nMWAG40ewesN34FFvlYMtdUFxtey1', // משתלת על הדרך – חשבונית מס קבלה 3208959
  ], '1ZGTGCJXlsJlixIXwcFKrH6-gaEkau8XR'); // 12-2026
  PropertiesService.getScriptProperties().setProperty('LAST_DAILY_SEND', fmt_(new Date(), 'yyyy-MM-dd'));
}

/** מסמן קובץ כ"נשלח" ומעביר ל"הקבצים שנשלחו" בלי לשלוח מייל (למשל כשנשלח ידנית / לא רלוונטי). */
function markAsSentWithoutEmail_(fileId, monthFolderId) {
  markFileSent_({ id: fileId }, fmt_(new Date(), 'yyyy-MM-dd'), DriveApp.getFolderById(monthFolderId));
}

/** חד-פעמי 14/12/2026: ספייס איט מדיה (על שם ויביט, נשלח ידנית) — לא לשלוח. */
function skipSpaceIt() {
  markAsSentWithoutEmail_('1b94cvwiuLLjVZkT8ZndRFGGj8qmWVQQj', '1WZWP10nobAViBKSUJua3Q8P1_EX1wu5-'); // 2026-12
  console.log('ספייס איט הועבר ל"הקבצים שנשלחו" בלי שליחה');
}

/** בדיקה: מריץ OCR על קובץ Drive ומדפיס מה נקרא. */
function debugOcr() {
  const blob = DriveApp.getFileById('15Q06J12-8ZLINx2jdjLqJOJfe6Rq7CYk').getBlob();
  const t = extractText_(blob);
  console.log('אורך: ' + compact_(t).length + ' | ויביט? ' + hasAny_(stripOwnContacts_(t), needles_(CONFIG.EXCLUDE_NAMES)));
  console.log(t.slice(0, 400));
}

/** מסמן כנקראו את כל המיילים שכבר נשלחו לרו"ח (תווית osek-sent-to-accountant). */
function markSentAsRead() {
  const ids = (Gmail.Users.Messages.list('me', { q: 'label:' + CONFIG.LABEL_SENT + ' is:unread', maxResults: 100 }).messages || []).map(m => m.id);
  if (ids.length) Gmail.Users.Messages.batchModify({ ids: ids, removeLabelIds: ['UNREAD'] }, 'me');
  console.log('סומנו כנקראו: ' + ids.length);
}

/** בדיקה: OCR על החשבונית 5002 מהמייל של תמורה — אמור להיות "שלי". */
function debugOwn() {
  const att = GmailApp.getMessageById('1a29e1fd88a0ecee').getAttachments()[0];
  const t = extractText_(att.copyBlob());
  console.log('אורך: ' + compact_(t).length + ' | שלי? ' + isOwnIssued_(t));
  const mn = DriveApp.getFileById('1oM6eYC2wkwZxuRnpRDTYnmM2f6IroHfv').getBlob(); // MyNames — חשבונית ספק
  console.log('MyNames שלי? ' + isOwnIssued_(extractText_(mn)));
}

/** בדיקה: מריץ את כלל "חשבונית מס בלבד" על כל הקבצים ב"הקבצים שנשלחו" של החודש. לא שולח ולא מזיז. */
function debugTaxInvoiceRule() {
  const now = new Date();
  findMonthFolders_(Number(fmt_(now, 'yyyy')), Number(fmt_(now, 'M'))).forEach(m =>
    listFolderFiles_(sentSubfolder_(m).getId()).forEach(f => {
      const t = extractText_(DriveApp.getFileById(f.id).getBlob());
      console.log((isTaxInvoiceDoc_(t) ? 'חשבונית  ' : 'לא-חשבונית') + ' | ' + f.name + ' | ' + compact_(t).length);
    }));
}
