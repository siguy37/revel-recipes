/**
 * Recipe Videos – upload backend for the Revel Kitchen and Motor Town recipe sites.
 *
 * What it does
 *  - Takes video clips from the recipe sites (sent in small pieces so big phone videos work)
 *    and saves them in Drive:  Recipe Videos / <site> / <recipe id> /
 *  - Logs every clip in the "Recipe Videos Log" Google Sheet (Clips tab).
 *  - Tracks each recipe's video in the Videos tab: collecting -> draft -> approved -> published.
 *  - Once a recipe's video is approved, no more clips are accepted for it.
 *  - Serves the Approve / Redo links in the review email.
 *
 * Setup (once)
 *  1. Fill in the store PINs below (the same PINs staff type to open the recipe sites).
 *  2. Run  setup  from the toolbar (pick "setup", press Run, allow access).
 *  3. Deploy > New deployment > Web app.  Execute as: Me.  Who has access: Anyone.
 *     Copy the Web app URL and send it to Claude.
 *  4. Project Settings > Script Properties: add CLAUDE_KEY = the recipe video task's API key.
 *     Run  fireClaude  once (allow access), then Deploy > Manage deployments > edit > New version.
 *     From then on an upload (20 min after the last clip) or an approval starts the job.
 */

// ---- Fill these in -------------------------------------------------------
const PINS = {
  rk: ['', '', ''],   // Revel Kitchen store PINs (Brentwood, Maplewood, Kirkwood)
  mt: ['']            // Motor Town store PIN
};
// --------------------------------------------------------------------------

const ROOT_NAME = 'Recipe Videos';
const SHEET_NAME = 'Recipe Videos Log';
const CLIP_COLS = ['clip_id', 'received', 'site', 'recipe_id', 'recipe_en', 'recipe_es', 'step_no',
  'step_en', 'step_es', 'who', 'size_mb', 'mime', 'folder_id', 'parts', 'status'];
const VIDEO_COLS = ['key', 'site', 'recipe_id', 'recipe_en', 'state', 'draft_file_id', 'clean_file_id',
  'vtt_en', 'vtt_es', 'video_path', 'video_key', 'updated', 'note', 'approved_by', 'clips_in_draft'];
const LOCKED = ['approved', 'published'];

function setup() {
  const p = PropertiesService.getScriptProperties();
  let root = p.getProperty('ROOT_ID') ? DriveApp.getFolderById(p.getProperty('ROOT_ID')) : null;
  if (!root) { root = DriveApp.createFolder(ROOT_NAME); p.setProperty('ROOT_ID', root.getId()); }
  let ss = p.getProperty('SHEET_ID') ? SpreadsheetApp.openById(p.getProperty('SHEET_ID')) : null;
  if (!ss) {
    ss = SpreadsheetApp.create(SHEET_NAME);
    DriveApp.getFileById(ss.getId()).moveTo(root);
    p.setProperty('SHEET_ID', ss.getId());
  }
  const tab = (name, cols) => {
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    if (sh.getLastRow() === 0) { sh.appendRow(cols); sh.setFrozenRows(1); }
    return sh;
  };
  tab('Clips', CLIP_COLS);
  tab('Videos', VIDEO_COLS);
  const st = tab('Settings', ['name', 'value']);
  if (!p.getProperty('TOKEN')) p.setProperty('TOKEN', Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''));
  st.getRange(2, 1, 3, 2).setValues([
    ['review_token', p.getProperty('TOKEN')],
    ['web_app_url', ScriptApp.getService().getUrl() || '(deploy first, then run setup again)'],
    ['root_folder_id', root.getId()]
  ]);
  const s1 = ss.getSheetByName('Sheet1'); if (s1 && ss.getSheets().length > 1) ss.deleteSheet(s1);
  Logger.log('Ready. Sheet: ' + ss.getUrl());
}

// ---------- helpers ----------
const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
const props = () => PropertiesService.getScriptProperties();
const book = () => SpreadsheetApp.openById(props().getProperty('SHEET_ID'));
function pinOk(site, pin) { return !!PINS[site] && !!pin && PINS[site].filter(String).indexOf(String(pin)) >= 0; }
function rows(name) {
  const v = book().getSheetByName(name).getDataRange().getValues();
  const head = v.shift();
  return v.map((r, i) => { const o = { _row: i + 2 }; head.forEach((h, j) => o[h] = r[j]); return o; });
}
function setCells(name, rowNo, obj) {
  const sh = book().getSheetByName(name);
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  Object.keys(obj).forEach(k => { const c = head.indexOf(k); if (c >= 0) sh.getRange(rowNo, c + 1).setValue(obj[k]); });
}
function video(site, rid) { return rows('Videos').filter(r => r.key === site + ':' + rid)[0] || null; }
function ensureVideo(site, rid, name) {
  const v = video(site, rid);
  if (v) return v;
  book().getSheetByName('Videos').appendRow([site + ':' + rid, site, rid, name, 'collecting', '', '', '', '', '', '', new Date(), '', '', '']);
  return video(site, rid);
}
function clipCount(site, rid) {
  return rows('Clips').filter(r => r.site === site && r.recipe_id === rid && r.status !== 'removed').length;
}
function sub(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

// ---------- uploads ----------
function doPost(e) {
  let b;
  try { b = JSON.parse(e.postData.contents); } catch (err) { return out({ ok: false, error: 'bad request' }); }
  if (b.action !== 'chunk') return out({ ok: false, error: 'unknown action' });
  const site = String(b.site || ''), rid = String(b.recipe_id || ''), cid = String(b.clip_id || '');
  if (!pinOk(site, b.pin)) return out({ ok: false, error: 'pin' });
  if (!/^[\w-]{1,80}$/.test(rid) || !/^[a-z0-9]{8,32}$/.test(cid)) return out({ ok: false, error: 'bad ids' });
  const n = Number(b.n), total = Number(b.total);
  if (!(n >= 0 && total >= 1 && n < total && total <= 60)) return out({ ok: false, error: 'bad chunk' });
  const v = video(site, rid);
  if (v && LOCKED.indexOf(v.state) >= 0) return out({ ok: false, error: 'locked', state: v.state });

  const folder = sub(sub(DriveApp.getFolderById(props().getProperty('ROOT_ID')), site), rid);
  const name = cid + '.part' + ('00' + n).slice(-3);
  const old = folder.getFilesByName(name); while (old.hasNext()) old.next().setTrashed(true);
  folder.createFile(Utilities.newBlob(Utilities.base64Decode(b.data), 'application/octet-stream', name));
  if (n < total - 1) return out({ ok: true });

  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    let size = 0; const it = folder.searchFiles("title contains '" + cid + ".part'");
    let parts = 0; while (it.hasNext()) { size += it.next().getSize(); parts++; }
    if (parts < total) return out({ ok: false, error: 'missing parts', have: parts });
    ensureVideo(site, rid, String(b.recipe_en || rid));
    book().getSheetByName('Clips').appendRow([cid, new Date(), site, rid, String(b.recipe_en || ''), String(b.recipe_es || ''),
      Number(b.step_no) || 0, String(b.step_en || '').slice(0, 600), String(b.step_es || '').slice(0, 600),
      String(b.who || '').slice(0, 60), Math.round(size / 1048576 * 10) / 10, String(b.mime || ''), folder.getId(), total, 'new']);
    scheduleBuild(20);
    return out({ ok: true, done: true, clips: clipCount(site, rid) });
  } finally { lock.releaseLock(); }
}

// ---------- status + review links ----------
function doGet(e) {
  const q = e.parameter || {}, site = String(q.site || ''), rid = String(q.recipe || '');
  if (q.action === 'status') {
    if (!pinOk(site, q.pin)) return out({ ok: false, error: 'pin' });
    const v = video(site, rid);
    const res = { ok: true, state: v ? v.state : 'none', clips: clipCount(site, rid) };
    if (v && v.state === 'published' && v.video_path)
      res.video = { path: v.video_path, key: v.video_key, vtt_en: v.vtt_en, vtt_es: v.vtt_es };
    return out(res);
  }
  if (['approve', 'redo_keep', 'redo_clear'].indexOf(q.action) >= 0) {
    if (String(q.token || '') !== props().getProperty('TOKEN')) return page('Link not valid', 'This review link is not valid.');
    const v = video(site, rid);
    if (!v) return page('Not found', 'No video found for this recipe.');
    if (q.action === 'approve') {
      if (v.state === 'published' || v.state === 'approved') return page('Already approved', v.recipe_en + ' is already approved.');
      if (v.state !== 'draft' || !v.clean_file_id) return page('Nothing to approve', 'There is no draft to approve yet.');
      setCells('Videos', v._row, { state: 'approved', approved_by: String(q.by || 'review email'), updated: new Date(), note: '' });
      scheduleBuild(1);
      return page('Approved ✔', v.recipe_en + ' is approved. Uploads are now closed for this recipe, and the video goes on the recipe page in about 15 minutes.');
    }
    if (LOCKED.indexOf(v.state) >= 0) return page('Already approved', 'This video was already approved, so it can no longer be sent back.');
    if (q.action === 'redo_clear') {
      rows('Clips').filter(r => r.site === site && r.recipe_id === rid && r.status !== 'removed').forEach(r => {
        const f = DriveApp.getFolderById(r.folder_id).searchFiles("title contains '" + r.clip_id + ".part'");
        while (f.hasNext()) f.next().setTrashed(true);
        setCells('Clips', r._row, { status: 'removed' });
      });
    }
    setCells('Videos', v._row, { state: 'collecting', updated: new Date(), note: q.action === 'redo_clear' ? 'Sent back: start over' : 'Sent back: add more clips' });
    return page('Sent back', q.action === 'redo_clear'
      ? 'The clips for ' + v.recipe_en + ' were removed. Staff can upload new clips.'
      : 'Uploads are open again for ' + v.recipe_en + '. The draft will be rebuilt with any new clips.');
  }
  return out({ ok: true, service: 'recipe-videos' });
}

// ---------- start Claude's video job only when there is work (no nightly polling) ----------
// Needs the Script Property CLAUDE_KEY (the scheduled task's API key). Without it nothing is
// started and the weekly safety run picks the work up instead.
const FIRE_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_018EzHmre5rpPoi8DXDjoru4/fire';

// Waits `minutes` after the latest upload, so several clips in a row start one build, not many.
function scheduleBuild(minutes) {
  try {
    if (!props().getProperty('CLAUDE_KEY')) return;
    ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'fireClaude') ScriptApp.deleteTrigger(t); });
    ScriptApp.newTrigger('fireClaude').timeBased().after(minutes * 60000).create();
  } catch (err) { console.warn('scheduleBuild: ' + err); }
}

function fireClaude() {
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'fireClaude') ScriptApp.deleteTrigger(t); });
  const p = props(), key = p.getProperty('CLAUDE_KEY');
  if (!key) { Logger.log('No CLAUDE_KEY in Script Properties.'); return; }
  // At most one run every 15 minutes, so a build that is still going isn't started twice.
  const wait = 15 * 60000 - (Date.now() - Number(p.getProperty('LAST_FIRE') || 0));
  if (wait > 0) { ScriptApp.newTrigger('fireClaude').timeBased().after(wait + 60000).create(); return; }
  const r = UrlFetchApp.fetch(FIRE_URL, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + key, 'anthropic-version': '2023-06-01' },
    payload: JSON.stringify({ text: 'Started by a recipe video upload or approval.' })
  });
  if (r.getResponseCode() === 200) { p.setProperty('LAST_FIRE', String(Date.now())); Logger.log('Started.'); }
  else Logger.log('Could not start (' + r.getResponseCode() + '): ' + r.getContentText().slice(0, 300));
}

function page(title, msg) {
  return HtmlService.createHtmlOutput('<div style="font:18px/1.5 system-ui,sans-serif;max-width:520px;margin:40px auto;padding:0 16px"><h2>' +
    title + '</h2><p>' + msg + '</p></div>').setTitle(title);
}
