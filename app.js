// Set to true to bring back the Best Icon leaderboard and everything linked to it.
const FEATURE_BEST_ICON = false;

/* KCL Wind Auction — data layer.
 * Currently persists to localStorage. To move to a real database later,
 * replace the load()/save() calls with fetch() calls to your API endpoints.
 * Data shape is kept flat & JSON-friendly for easy migration.
 */

const DB_KEY = "kclwind_db_v1";
const SESSION_KEY = "kclwind_session";

/* ============================================================
 * SUPABASE (Postgres) — REALTIME DATABASE
 * ------------------------------------------------------------
 * 1. Go to https://supabase.com → New project (free tier)
 * 2. SQL Editor → run the setup SQL (see README)
 * 3. Project Settings → API → copy Project URL + anon public key
 * 4. Paste below, replacing PASTE_...
 * ============================================================ */
const SUPABASE_CONFIG = {
  url: "https://oaznjrsrkrxnsvqdrsxb.supabase.co",
  anonKey: "sb_publishable_tjNBTZUXSrpIvF1ZA2jYCw_z-Jm7nk7"
};

let sbClient = null;
let supabaseClientPromise = null;
let remoteSnapshot = null;
let appStateSnapshotLoading = true;
let registrationRowsMemoryCache = null;
let tournamentRegistrationStateLoading = true;
const REGISTRATION_CACHE_KEY = "kclwind_registration_cache_v1";
const DIRTY_DB_KEY = "kclwind_db_dirty_v1";
const VALID_SLOTS = new Set(["A", "B", "C", "D"]);

let knownRemoteVersion = null;
let knownRemoteTs = 0;
let knownRemoteClient = "";
let lastRemoteJSON = "";
let appStateInitialReadSucceeded = false;
let remoteLoaded = false;
let loadError = "";
const BACKUP_DB_KEY = DB_KEY + ":verified";
const SAVE_BLOCKED = "Data not loaded. Saving is disabled";
let appStateInitialSyncPromise = null;
let liveSyncChannel = null;
let liveSyncRetryTimer = null;
let liveSyncStarted = false;

function normalizeSlot(slot) {
  const s = String(slot == null ? "" : slot).trim().toUpperCase();
  return VALID_SLOTS.has(s) ? s : "";
}

function ensureDbMeta(targetDb) {
  if (!targetDb || typeof targetDb !== "object") return { version: 0 };
  const current = targetDb.meta && typeof targetDb.meta === "object" ? targetDb.meta : {};
  const ver = Number(current.version);
  targetDb.meta = { ...current, version: Number.isFinite(ver) && ver >= 0 ? ver : 0 };
  return targetDb.meta;
}

/* Draw Slots are assigned only by the admin (Teams → Draw Slot). Remember the newest
   authoritative slot per team so a stale device (or an old cached app.js) can never
   blank out an assigned slot by pushing its own full local copy of app_state. */
let knownRemoteSlots = new Map();

function captureRemoteSlots(teams) {
  if (!Array.isArray(teams)) return;
  const next = new Map();
  teams.forEach(team => {
    if (!team || typeof team !== "object") return;
    next.set(String(team.id), normalizeSlot(team.slot));
  });
  if (next.size) knownRemoteSlots = next;
}

// Restore a slot that would otherwise be erased by a plain (non slot) write.
// Only called for writes that do NOT intend to change slots.
function preserveAssignedSlots(targetDb) {
  if (!targetDb || !Array.isArray(targetDb.teams) || !knownRemoteSlots.size) return false;
  let changed = false;
  targetDb.teams.forEach(team => {
    if (!team || typeof team !== "object") return;
    if (normalizeSlot(team.slot)) return;
    const known = knownRemoteSlots.get(String(team.id));
    if (known) { team.slot = known; changed = true; }
  });
  return changed;
}

function getPendingLocalWrite() {
  try {
    const raw = localStorage.getItem(editBaseKey + ":dirty") || localStorage.getItem(DIRTY_DB_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function hasPendingLocalWrite(role = null) {
  const pending = getPendingLocalWrite();
  if (!pending) return false;
  if (role && pending.role !== role) return false;
  return true;
}

function markPendingLocalWrite(role, ts) {
  try {
    localStorage.setItem(editBaseKey + ":dirty", JSON.stringify({
      role: String(role || ""),
      ts: Number(ts) || Date.now(),
      client: CLIENT_ID,
    }));
  } catch {}
}

function clearPendingLocalWrite() {
  try {
    localStorage.removeItem(editBaseKey + ":dirty");
    localStorage.removeItem(editBaseKey + ":draft");
    if (JSON.parse(localStorage.getItem(DIRTY_DB_KEY))?.role === session.role) localStorage.removeItem(DIRTY_DB_KEY);
  } catch {}
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    const timer = setTimeout(() => { s.remove(); reject(new Error("Supabase client script timed out")); },10000);
    s.src = src; s.onload = () => { clearTimeout(timer); resolve(); };
    s.onerror = () => { clearTimeout(timer); reject(new Error("Could not load Supabase client script")); };
    document.head.appendChild(s);
  });
}

function getSupabaseClient() {
  if (sbClient) return Promise.resolve(sbClient);
  const c = SUPABASE_CONFIG;
  if (!c.url || c.url.startsWith("PASTE")) return Promise.resolve(null);
  if (!supabaseClientPromise) {
    supabaseClientPromise = (async () => {
      if (!window.supabase) await loadScript("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2");
      if (!window.supabase) throw new Error("Supabase library did not load.");
      return window.supabase.createClient(c.url, c.anonKey, {global:{fetch:(input,init) =>
        fetch(input,{...init,cache:"no-store"})}});
    })().then(client => {
      sbClient = client;
      return client;
    }).catch(error => {
      supabaseClientPromise = null;
      throw error;
    });
  }
  return supabaseClientPromise.then(client => {
    sbClient = client;
    return client;
  });
}

/* ============================================================
 * PLAYER PHOTOS — SUPABASE STORAGE
 * ------------------------------------------------------------
 * Photos live in the public "player-photos" bucket at
 * players/<playerId>.jpg (+ players/<playerId>_thumb.jpg).
 * player.photoUrl / player.thumbUrl hold the public URLs; the old
 * data-URL player.photo is kept only until a player is migrated.
 * ============================================================ */
const PLAYER_PHOTO_BUCKET = "player-photos";
const FULL_PHOTO_MAX = 800;
const FULL_PHOTO_QUALITY = 0.8;
const THUMB_PHOTO_SIZE = 160;
const THUMB_PHOTO_QUALITY = 0.7;

function isRemotePhotoSrc(src) {
  return /^(?:https?:)?\/\//i.test(String(src || ""));
}

// Full-size photo: storage URL first, then the legacy data-URL photo.
function playerPhotoSrc(player) {
  if (!player) return "";
  const url = String(player.photoUrl || "");
  if (url) return url;
  return String(player.photo || "");
}

// Small photo for rows/tables: thumbnail URL, then full URL, then legacy data URL.
function playerThumbSrc(player) {
  if (!player) return "";
  const thumb = String(player.thumbUrl || "");
  if (thumb) return thumb;
  const url = String(player.photoUrl || "");
  if (url) return url;
  return String(player.photo || "");
}

// Only the remote (Storage) URL, or "" when the player is not migrated yet.
function playerRemotePhotoUrl(player) {
  const url = String(player?.photoUrl || "");
  return isRemotePhotoSrc(url) ? url : "";
}

function playerPhotoStoragePath(playerId, thumb = false) {
  const id = String(playerId == null ? "" : playerId).trim() || "unknown";
  return `players/${id}${thumb ? "_thumb" : ""}.jpg`;
}

function dataUrlToBlob(dataUrl) {
  return new Promise(resolve => {
    try {
      const raw = String(dataUrl || "");
      const comma = raw.indexOf(",");
      if (!/^data:/i.test(raw) || comma < 0) { resolve(null); return; }
      const header = raw.slice(5, comma);
      const body = raw.slice(comma + 1);
      const mime = (header.split(";")[0] || "image/jpeg") || "image/jpeg";
      let bytes;
      if (/;base64/i.test(header)) {
        const bin = atob(body);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        const text = decodeURIComponent(body);
        bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
      }
      resolve(new Blob([bytes], { type: mime }));
    } catch {
      resolve(null);
    }
  });
}

// Resize an existing data-URL photo to a JPEG data URL.
function resizeDataUrl(dataUrl, maxSize = FULL_PHOTO_MAX, quality = FULL_PHOTO_QUALITY) {
  return new Promise(resolve => {
    if (!dataUrl) { resolve(""); return; }
    const img = new Image();
    if (isRemotePhotoSrc(dataUrl)) img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) { resolve(""); return; }
        const scale = Math.min(1, maxSize / Math.max(w, h));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      } catch {
        resolve("");
      }
    };
    img.onerror = () => resolve("");
    img.src = dataUrl;
  });
}

// Upload one JPEG (full or thumbnail) to the bucket and return its public URL.
async function uploadPlayerPhoto(playerId, dataUrl, { thumb = false } = {}) {
  const client = sbClient || await getSupabaseClient();
  if (!client) throw new Error("Supabase is unavailable. Check the connection and retry.");
  const blob = await dataUrlToBlob(dataUrl);
  if (!blob) throw new Error("The photo could not be processed.");
  const path = playerPhotoStoragePath(playerId, thumb);
  const { error } = await client.storage.from(PLAYER_PHOTO_BUCKET).upload(path, blob, {
    upsert: true,
    contentType: "image/jpeg",
    cacheControl: "31536000",
  });
  if (error) throw error;
  const { data } = client.storage.from(PLAYER_PHOTO_BUCKET).getPublicUrl(path);
  const publicUrl = String((data && data.publicUrl) || "");
  if (!publicUrl) throw new Error("Could not build the public photo URL.");
  // Cache-buster so a replaced photo refreshes on every device.
  return `${publicUrl}?v=${Date.now()}`;
}

// Upload the full photo plus a 160px thumbnail for one player.
async function uploadPlayerPhotoPair(playerId, dataUrl) {
  const fullUrl = await uploadPlayerPhoto(playerId, dataUrl, { thumb: false });
  let thumbUrl = "";
  try {
    const thumbData = await resizeDataUrl(dataUrl, THUMB_PHOTO_SIZE, THUMB_PHOTO_QUALITY);
    if (thumbData) thumbUrl = await uploadPlayerPhoto(playerId, thumbData, { thumb: true });
  } catch (error) {
    console.warn("Could not build the player thumbnail; using the full photo.", error);
  }
  return { photoUrl: fullUrl, thumbUrl };
}

/* ============================================================
 * STAGE PHOTO PREPARATION (admin)
 * ------------------------------------------------------------
 * When a player reaches the auction stage the admin makes sure the
 * photo exists in Storage. All of this runs OFF the click path so
 * SOLD / UNSOLD / Next stay instant. The original data-URL
 * player.photo is kept; the Storage URLs are only added on success.
 * ============================================================ */
const STAGE_PHOTO_MAX = 600;
const STAGE_PHOTO_QUALITY = 0.8;
const PLAYER_PREVIEW_MAX_BYTES = 8192;
const playerPhotoPreviewCache = new Map(); // playerId -> tiny inline JPEG data URL
const stagePhotoWorkPending = new Set();

function dataUrlByteSize(dataUrl) {
  const raw = String(dataUrl || "");
  const comma = raw.indexOf(",");
  if (comma < 0) return 0;
  const body = raw.slice(comma + 1);
  return /;base64/i.test(raw.slice(0, comma))
    ? Math.floor((body.length * 3) / 4)
    : body.length;
}

// Tiny inline preview (96px, q0.6, kept under 8 KB) published in the live state
// so viewers can blur it in while the real photo loads.
async function buildPlayerPreview(dataUrl) {
  if (!dataUrl) return "";
  const tiers = [[96, 0.6], [80, 0.5], [64, 0.45]];
  let last = "";
  for (const [size, quality] of tiers) {
    const out = await resizeDataUrl(dataUrl, size, quality);
    if (!out) return last;
    last = out;
    if (dataUrlByteSize(out) <= PLAYER_PREVIEW_MAX_BYTES) return out;
  }
  return last;
}

function isStagePlayerId(playerId) {
  return playerId != null && String(playerId) === String(db.auction.stagePlayerId);
}

// Upload one player's photo + thumbnail and record the URLs on the player.
async function uploadPlayerPhotoIfNeeded(player) {
  if (!player || player.id == null) return;
  const key = String(player.id);
  if (isRemotePhotoSrc(player.photoUrl) || !player.photo) return;
  // Upload the full photo and thumbnail only after the stage broadcast is sent.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const full = await resizeDataUrl(player.photo, STAGE_PHOTO_MAX, STAGE_PHOTO_QUALITY);
      if (!full) throw new Error("The photo could not be resized.");
      const { photoUrl, thumbUrl } = await uploadPlayerPhotoPair(player.id, full);
      // The original player.photo is intentionally kept.
      player.photoUrl = photoUrl;
      player.thumbUrl = thumbUrl || "";
      if (isStagePlayerId(player.id)) {
        // Patch the already-delivered stage message without making viewers wait for a new state.
        const latest = liveAuctionLatestBroadcastPayload;
        if (latest?.player?.id != null && String(latest.player.id) === key && latest.rev != null) {
          const photoPatch = {
            ...latest,
            sentAt: Date.now(),
            photoPatch: true,
            player: { ...latest.player, photoUrl: photoUrl || null },
          };
          photoPatch.payloadBytes = broadcastPayloadBytes(photoPatch);
          sendLiveAuctionBroadcast(photoPatch);
        }
        // Persist the URL in the backup row as a background operation.
        publishLiveAuctionState();
      }
      scheduleBackgroundAuctionSave(`player-photo:${key}`, () => saveDB(db));
      return;
    } catch (error) {
      if (attempt === 2) {
        console.warn(`Could not upload the photo for ${player.name || key}.`, error);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

function queueStagePhotoUpload(player) {
  if (!player || player.id == null) return;
  const key = String(player.id);
  if (stagePhotoWorkPending.has(key)) return;
  stagePhotoWorkPending.add(key);
  uploadPlayerPhotoIfNeeded(player)
    .catch(error => console.warn(`Photo preparation failed for ${player.name || key}.`, error))
    .finally(() => stagePhotoWorkPending.delete(key));
}

// Off the click path: prepare the stage player's photo and the next three in the queue.
function scheduleStagePhotoWork(currentPlayer, upcoming) {
  if (!session || session.role !== "admin") return;
  const targets = [currentPlayer, ...(Array.isArray(upcoming) ? upcoming : [])]
    .filter(player => player && player.id != null && !isRemotePhotoSrc(player.photoUrl));
  if (!targets.length) return;
  const run = () => targets.forEach(queueStagePhotoUpload);
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 1000 });
  } else {
    setTimeout(run, 200);
  }
}

function isEmptyDB(d) {
  return !(d.teams || []).length && !(d.players || []).length && !(d.links || []).length &&
    !(d.notes || []).length && !(d.tournaments || []).length &&
    !(d.tournament && d.tournament.name) && !(d.auction && d.auction.name);
}

// Union of local+remote matches by id (remote wins on conflict); tombstoned ids stay deleted
function mergeMatches(local, remote, tomb) {
  const map = new Map();
  (local || []).forEach(m => { if (m && m.id && !tomb.has(m.id)) map.set(m.id, m); });
  (remote || []).forEach(m => { if (m && m.id && !tomb.has(m.id)) map.set(m.id, m); });
  return [...map.values()];
}
function mergeTombstones(a, b) {
  return [...new Set([...(a || []), ...(b || [])])].slice(-300);
}

function fmtPoints(n) {
  const numeric = Number(n);
  const parsed = Number.isFinite(numeric)
    ? numeric
    : Number(String(n ?? "").replace(/[^\d.-]/g, ""));
  const points = Number.isFinite(parsed) ? parsed : 0;
  return `${points.toLocaleString("en-IN")} ${points === 1 ? "pt" : "pts"}`;
}

function applyAuthoritativeRemoteData(data, { render = true } = {}) {
  if (!data || typeof data !== "object") return false;
  const previousRolePlayers = structuredClone(Array.isArray(db.players) ? db.players : []);
  const preserveOwnerNotes = session?.role === "owner" && hasPendingLocalWrite("owner");
  const ownerId = session?.email || session?.name || "";
  const preservedOwnerNotes = preserveOwnerNotes
    ? (Array.isArray(db.notes) ? db.notes : []).filter(n => n && n.owner === ownerId)
    : [];

  const changed = key => JSON.stringify(db[key]) !== JSON.stringify(data[key] ?? defaultDB[key]);
  const rosterChanged = changed("players") || changed("teams");
  const matchesChanged = changed("matches") || rosterChanged || changed("tournaments");
  const notesChanged = changed("notes");
  const linksChanged = changed("links");
  db.deletedMatches = data.deletedMatches || [];
  for (const key of Object.keys(defaultDB)) {
    if (!(key in data) && !(key === "notes" && preserveOwnerNotes)) db[key] = structuredClone(defaultDB[key]);
  }
  Object.keys(data).forEach(k => {
    if (k === "_ts" || k === "_client") return; // write metadata — handled below
    if (k === "notes" && preserveOwnerNotes) {
      const remoteOthers = (Array.isArray(data.notes) ? data.notes : []).filter(n => n && n.owner !== ownerId);
      db.notes = [...remoteOthers, ...preservedOwnerNotes];
    } else if (k in db) db[k] = data[k];
  });
  if (!Array.isArray(data.tournaments) && data.tournament && typeof data.tournament === "object") {
    db.tournaments = [];
  }
  ensureDbMeta(db);
  if (data.meta && typeof data.meta === "object") {
    const v = Number(data.meta.version);
    if (Number.isFinite(v) && v >= 0) db.meta.version = v;
  }
  if (data._ts) db._ts = Number(data._ts) || db._ts || 0;
  knownRemoteVersion = Number(data.meta?.version) || 0;
  knownRemoteTs = Number(data._ts) || 0;
  appliedDataRev = knownRemoteTs;
  knownRemoteClient = String(data._client || "");
  lastRemoteJSON = JSON.stringify(data);
  remoteSnapshot = db;
  // Only trust slots from a versioned (current-build) snapshot — a row without `meta`
  // came from an old cached build and must not be allowed to blank assigned slots.
  if (data.meta && typeof data.meta === "object") captureRemoteSlots(data.teams);

  normalizeTournaments();
  reportRoleConflicts(previousRolePlayers);
  normalizePlayerTeams();
  editBase = structuredClone(db);
  try { localStorage.setItem(DB_KEY, JSON.stringify(db)); } catch {}
  if (render) {
    if (rosterChanged) {
      renderList("teams", teamItem);
      renderList("players", playerItem);
      renderMyTeamSection(getOwnerTeam());
      refreshMountedThumbnailsFromDB();
    }
    if (notesChanged) renderList("notes",noteItem,n => n.owner === (session.email || session.name));
    if (linksChanged) renderList("links",linkItem);
    const playersForm = document.getElementById("players-form");
    if (!playersForm || playersForm.classList.contains("hidden")) refreshPlayerRoleSelects(null);
    observeMatchCelebrations(db.matches);
    updateRequiredRunsTracker();
    if (matchesChanged) {
      window.__renderMatch?.();
      window.__renderMatches?.();
      window.__renderStandings?.();
    }
    window.__renderTournamentCards?.();
    window.__renderRegistrationSettings?.();
    window.__renderLiveAuctionSquad?.();
    renderOwnerDetails();
  }
  return true;
}

async function fetchLatestAppStateFromSupabase(timeoutMs = 10000) {
  const abort = new AbortController();
  let timer;
  const req = (async () => {
    const client = sbClient || await getSupabaseClient();
    if (!client) throw new Error("Supabase client unavailable");
    const res = await client.from("app_state").select("data").eq("id",1).abortSignal(abort.signal).maybeSingle();
    if (res.error) throw new Error([res.status,res.error.code,res.error.message].filter(Boolean).join(" · "));
    if (!res.data?.data || !usableSnapshot(res.data.data)) throw new Error("app_state row 1 is missing, invalid or empty");
    return {ok:true,data:res.data.data};
  })();
  const res = await Promise.race([
    req,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Timed out loading latest app_state after " + timeoutMs + " ms"));
        abort.abort();
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  return res;
}

function usableSnapshot(data) {
  return data && typeof data === "object" && !Array.isArray(data) &&
    ["players","teams","matches","tournaments","notes","links"].every(key => data[key] == null || Array.isArray(data[key])) &&
    (!isEmptyDB(data) || data.matches?.length > 0);
}

let stateReadInFlight;
let appliedDataRev = 0;
let saveGeneration = 0;
let readFailed = false;
let saveStatus = "";

const editControls = '[id^="add-"],[data-edit],[data-action="edit"],[data-action="delete"],[data-fx-add],[data-tournament-action],[data-registration-action],#approve-all-registrations,#recover-approved-players,#registration-open-toggle,#move-player-photos,#start-auction,#end-auction,#reset-auction,#ao-sold,#ao-unsold,#ao-confirm-sold,#ao-close,#ao-undo-sale,form button[type="submit"]';
let dataLockObserver;
function setDataControlsLocked(locked) {
  dataLockObserver?.disconnect();
  if (!locked) {
    document.querySelectorAll("[data-load-disabled]").forEach(el => {
      el.disabled = false;
      delete el.dataset.loadDisabled;
    });
    return;
  }
  function lock() {
    document.querySelectorAll(editControls).forEach(el => {
      if (!el.disabled) { el.dataset.loadDisabled = ""; el.disabled = true; }
    });
  }
  lock();
  dataLockObserver ??= new MutationObserver(lock);
  dataLockObserver.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["disabled"]});
}

function blockUnloadedSave() {
  saveStatus = SAVE_BLOCKED;
  showDataStatus();
  return {ok:false,reason:SAVE_BLOCKED};
}

function showDataStatus() {
  const footer = document.querySelector("footer") || document.body;
  let panel = document.getElementById("shared-data-status");
  if (!panel) {
    panel = document.createElement("div");
    panel.id = "shared-data-status";
    const label = document.createElement("small");
    label.setAttribute("role","status");
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "btn";
    refresh.onclick = () => initRemoteDB();
    const save = document.createElement("button");
    save.type = "button";
    save.onclick = () => enqueueRemotePush();
    panel.append(label,refresh,save);
    footer.append(panel);
  }
  const [label,refresh,save] = panel.children;
  const ts = knownRemoteTs || db._ts;
  const time = ts ? new Date(ts).toLocaleString() : "unknown";
  label.textContent = readFailed ? (usableSnapshot(db) ? "Offline copy from " + time : "Data unavailable") + ". " + loadError + " · " : remoteLoaded ? "Updated " + time + " · " : "Loading latest data... ";
  if (!readFailed && !remoteLoaded) label.append(document.createElement("progress"));
  refresh.textContent = readFailed ? "Retry" : "Refresh data";
  save.hidden = !saveStatus;
  save.textContent = saveStatus;
  save.disabled = saveStatus !== "Not saved. Retry";
  save.style.color = saveStatus === SAVE_BLOCKED || !save.disabled ? "#b91c1c" : "";
}

function initRemoteDB() {
  if (stateReadInFlight) return stateReadInFlight;
  stateReadInFlight = (async () => {
    try {
      let result;
      readFailed = false;
      showDataStatus();
      for (const wait of [0,1000,2000,4000]) {
        if (wait) await new Promise(resolve => setTimeout(resolve,wait));
        try { result = await fetchLatestAppStateFromSupabase(); break; }
        catch (error) { if (wait === 4000) throw error; }
      }
      const first = !remoteLoaded;
      if (first) {
        const pending = hasPendingLocalWrite(session.role);
        const draft = pending && !recoverLegacyDraft ? replayDataChanges(editBase,db,result.data) : null;
        applyAuthoritativeRemoteData(result.data,{render:false});
        if (draft) Object.assign(db,draft);
        appStateSnapshotLoading = tournamentRegistrationStateLoading = false;
        paintUI();
      } else applyRemoteData(result.data,"fetch");
      try { localStorage.setItem(BACKUP_DB_KEY,JSON.stringify(result.data)); } catch {}
      remoteLoaded = true;
      appStateInitialReadSucceeded = true;
      if (saveStatus === SAVE_BLOCKED) saveStatus = "";
      setDataControlsLocked(false);
      window.__renderRegistrationSettings?.();
      window.__renderRegistrationRows?.();
      if (loadError) window.__retryRegistrationRead?.();
      loadError = "";
      readFailed = false;
      return true;
    } catch (error) {
      remoteLoaded = false;
      loadError = error.message || String(error);
      saveStatus = SAVE_BLOCKED;
      setDataControlsLocked(true);
      readFailed = true;
      console.warn("Could not refresh shared data",error);
      return false;
    } finally {
      showDataStatus();
      stateReadInFlight = null;
    }
  })();
  return stateReadInFlight;
}

/* ---------- Session / roles ---------- */
const session = (() => {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch { return null; }
})();
if (!session) {
  location.href = "login.html";
}

// Which sections each role may edit. "admin" = everything except "My *" pages.
const ROLE_PERMS = {
  admin:    ["tournament", "auction", "teams", "players", "links"],
  owner:    ["notes"],
  audience: [],
};

// "My Tournament" / "My Auction" / "Notes" are owner-only pages.
const isOwnerOnlyPage = /my-(tournament|auction|team)\.html$|notes\.html$/.test(location.pathname);
if (session.role !== "owner" && isOwnerOnlyPage) {
  location.href = "index.html";
}

const defaultDB = {
  meta: { version: 0 },
  tournament: { name: "", ground: "", datetime: "" },
  tournaments: [],
  auction: { name: "", datetime: "", tournament: "", live: false, liveAt: null, soldPlayers: [], unsoldPlayers: [] },
  myTournament: { team: "", captain: "", budget: 0 },
  myAuction: { team: "", purse: 0, status: "Registered" },
  teams: [],   // { id, name, owner }
  players: [], // { id, name, role, basePrice }
  links: [],   // { id, title, url }
  notes: [],   // { id, owner, text, updatedAt }
  matches: [], // { id, team1, team2, date, overs, venue, status, innings, currentInnings }
};

function loadDB() {
  for (const key of [DB_KEY,BACKUP_DB_KEY]) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key));
      if (usableSnapshot(parsed)) return {...structuredClone(defaultDB),...parsed};
    } catch {}
  }
  return structuredClone(defaultDB);
}

/* Stable per-device id so a device can recognise (and ignore) the realtime echo
   of its OWN writes — on the scoring device the local state is the source of truth. */
const CLIENT_ID = (() => {
  try {
    let id = localStorage.getItem("kclwind_client_id");
    if (!id) { id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8); localStorage.setItem("kclwind_client_id", id); }
    return id;
  } catch { return "c" + Date.now().toString(36); }
})();

let upsertTimer = null;    // debounce: rapid balls coalesce into ONE write
let upsertBusy = false;    // serialize: only one write in flight at a time
let upsertQueued = false;  // a newer state arrived while a write was in flight
let activeRemoteWrites = 0;
let remoteWriteQueue = Promise.resolve();
let debouncedSaveWaiters = [];

// Three-way merge: unchanged fields come from Supabase. For lists of records,
// keep unrelated additions and edits and replay only locally edited IDs.
function replayDataChanges(base, local, remote) {
  if (JSON.stringify(base) === JSON.stringify(local)) return remote;
  if (Array.isArray(local) && Array.isArray(base) && Array.isArray(remote) &&
      [...base,...local,...remote].every(row => row && row.id != null)) {
    const byId = rows => new Map(rows.map(row => [String(row.id),row]));
    const before = byId(base), after = byId(local), latest = byId(remote);
    const merged = [];
    for (const [id,row] of latest) {
      if (before.has(id) && !after.has(id)) continue;
      const value = after.has(id) ? replayDataChanges(before.get(id),after.get(id),row) : row;
      if (value !== undefined) merged.push(value);
    }
    for (const [id,row] of after) {
      if (!latest.has(id) && JSON.stringify(row) !== JSON.stringify(before.get(id))) merged.push(row);
    }
    return merged;
  }
  if (local && typeof local === "object" && !Array.isArray(local) && base && !Array.isArray(base)) {
    const merged = {...remote};
    for (const key of new Set([...Object.keys(base),...Object.keys(local)])) {
      if (!(key in local)) delete merged[key];
      else {
        const value = replayDataChanges(base[key],local[key],remote?.[key]);
        if (value !== undefined) merged[key] = value;
      }
    }
    return merged;
  }
  return local;
}

async function pushRemoteOnce() {
  if (!remoteLoaded) return blockUnloadedSave();
  const role = session?.role;
  if (role !== "admin" && role !== "owner") return {ok:false,reason:"Read only"};
  const owner = session.email || session.name;
  const generation = saveGeneration;
  syncRolesFromTeams();
  const draft = structuredClone(db);
  let base = editBase;
  const client = sbClient || await getSupabaseClient();
  if (!client) throw new Error("Supabase unavailable");
  for (let attempt=0; attempt<4; attempt++) {
    const result = await fetchLatestAppStateFromSupabase();
    if (!result.ok) throw new Error(result.reason);
    const latest = result.data;
    if (recoverLegacyDraft && latest) {
      if (Number(draft.meta?.version) <= Number(latest.meta?.version) && role === "admin") {
        throw new Error("Legacy unsaved draft has no edit baseline; cannot safely overwrite newer shared data.");
      }
      base = latest;
    }
    if (!latest && role !== "admin") throw new Error("Cannot save notes without shared state");
    let payload;
    if (role === "owner") {
      if (!owner) throw new Error("Missing note owner");
      const own = notes => (notes || []).filter(n => n.owner === owner);
      const notes = replayDataChanges(own(base.notes),own(draft.notes),own(latest.notes));
      payload = {...latest,notes:[...(latest.notes || []).filter(n => n.owner !== owner),...notes]};
    } else {
      payload = latest ? replayDataChanges(base,draft,latest) : draft;
    }
    const version = latest?.meta?.version;
    payload = {...payload,meta:{...payload.meta,version:(Number(version)||0)+1},
      _ts:Math.max(Date.now(),(Number(latest?._ts)||0)+1),_client:CLIENT_ID};
    let query;
    if (!remoteLoaded) return blockUnloadedSave();
    if (!usableSnapshot(payload)) throw new Error("Refusing to replace shared data with an empty database");
    const removals = ["players","teams"].map(key => {
      const count = (latest[key]?.length || 0) - (payload[key]?.length || 0);
      return count > 0 ? count + " " + key : "";
    }).filter(Boolean);
    if (removals.length && (role !== "admin" || !confirm("This will remove " + removals.join(" and ") + ". Are you sure?"))) {
      if (generation === saveGeneration) {
        clearPendingLocalWrite();
        applyAuthoritativeRemoteData(latest);
      }
      return {ok:false,cancelled:true};
    }
    query = client.from("app_state").update({data:payload}).eq("id",1);
    query = version == null ? query.is("data->meta->>version",null) : query.eq("data->meta->>version",String(version));
    const {data,error} = await query.select("id").maybeSingle();
    if (error?.code === "23505" && !latest) continue;
    if (error) throw error;
    if (!data) continue;
    recoverLegacyDraft = false;
    if (generation === saveGeneration) {
      clearPendingLocalWrite();
      applyAuthoritativeRemoteData(payload);
      try { localStorage.removeItem(editBaseKey); } catch {}
    } else {
      const rebased = replayDataChanges(draft,db,payload);
      Object.assign(db,rebased);
      editBase = structuredClone(payload);
      try {
        localStorage.setItem(editBaseKey,JSON.stringify(editBase));
        localStorage.setItem(editBaseKey + ":draft",JSON.stringify(db));
        localStorage.setItem(DB_KEY,JSON.stringify(db));
      } catch {}
    }
    if (role === "admin" && remoteLoaded) {
      const signal = {type:"data",dataRev:payload._ts};
      liveAuctionBroadcastChannel?.send({type:"broadcast",event:"data",payload:signal}).catch(console.warn);
      const {error:signalError} = await client.from("live_auction").upsert({id:2,state:{dataRev:payload._ts}});
      if (signalError) console.warn("Data saved; revision notification failed",signalError);
    }
    return {ok:true,payload};
  }
  throw new Error("Shared data changed during save; retry");
}

function enqueueRemotePush(options = {}) {
  activeRemoteWrites++;
  upsertBusy = true;
  const run = async () => {
    try {
      const result = await pushRemoteOnce(options);
      saveStatus = !remoteLoaded ? SAVE_BLOCKED : result.ok ? "Saved ✓" : result.cancelled ? "" : "Not saved. Retry";
      return result;
    } catch (error) {
      saveStatus = "Not saved. Retry";
      console.warn("Shared data not saved",error);
      return {ok:false,error};
    } finally {
      showDataStatus();
      activeRemoteWrites = Math.max(0, activeRemoteWrites - 1);
      upsertBusy = activeRemoteWrites > 0;
    }
  };
  const next = remoteWriteQueue.then(run, run);
  remoteWriteQueue = next.catch(() => ({ ok: false }));
  return next;
}

function pushRemote() {
  upsertTimer = null;
  const waiters = debouncedSaveWaiters;
  debouncedSaveWaiters = [];
  enqueueRemotePush().then(result => {
    waiters.forEach(resolve => resolve(result));
    if (upsertQueued) {
      upsertQueued = false;
      pushRemote();
    }
  });
}

function saveDB(targetDb, options = {}) {
  syncRolesFromTeams();
  if (!remoteLoaded) return Promise.resolve(blockUnloadedSave());
  if (session?.role !== "admin" && !(session?.role === "owner" && options.section === "notes")) {
    return Promise.resolve({ok:false,reason:"Read only"});
  }
  if (!hasPendingLocalWrite(session.role)) {
    try { localStorage.setItem(editBaseKey,JSON.stringify(editBase)); } catch {}
  }
  saveGeneration++;
  saveStatus = "Saving…";
  showDataStatus();
  // Stamp WHO wrote it and WHEN so receivers can ignore this device's echo and
  // guard against stale writes.
  const meta = ensureDbMeta(targetDb);
  const nextVersion = Math.max(Number(meta.version) || 0, knownRemoteVersion ?? 0) + 1;
  targetDb.meta = { ...meta, version: nextVersion };
  targetDb._client = CLIENT_ID;
  targetDb._ts = Date.now();
  try {
    const serialized = JSON.stringify(targetDb);
    localStorage.setItem(DB_KEY, serialized);
    localStorage.setItem(editBaseKey + ":draft", serialized);
  } catch {}
  markPendingLocalWrite(session?.role, targetDb._ts);

  if (options && options.immediate) {
    clearTimeout(upsertTimer);
    upsertTimer = null;
    upsertQueued = false;
    const pendingWaiters = debouncedSaveWaiters;
    debouncedSaveWaiters = [];
    const p = enqueueRemotePush(options);
    p.then(res => pendingWaiters.forEach(resolve => resolve(res)));
    return p;
  }

  return new Promise(resolve => {
    debouncedSaveWaiters.push(resolve);
    clearTimeout(upsertTimer);
    upsertTimer = setTimeout(pushRemote, 300); // ~300ms debounce
  });
}

const db = loadDB();
const editBaseKey = DB_KEY + ":base:" + (session.email || session.name || session.role);
let editBase = structuredClone(db);
let recoverLegacyDraft = false;
if (hasPendingLocalWrite(session.role)) {
  try {
    const baseline = JSON.parse(localStorage.getItem(editBaseKey));
    recoverLegacyDraft = !baseline;
    editBase = baseline || editBase;
    Object.assign(db,JSON.parse(localStorage.getItem(editBaseKey + ":draft")) || {});
  } catch {}
}
ensureDbMeta(db);
let liveAuctionRevision = 0;
let liveAuctionRevisionInitialized = false;
let liveAuctionWriteQueue = Promise.resolve();
let liveAuctionPendingWrite = null;
let liveAuctionWriteDraining = false;
let liveAuctionRow = null;
let liveAuctionRowReadable = false;
let liveAuctionConnectionAvailable = false;
let liveAuctionStatusInitialReadComplete = false;
let liveAuctionStatusRevision = -1;
let liveAuctionStatusTimestamp = 0;
let liveAuctionStatusChannel = null;
let liveAuctionBroadcastChannel = null;
let liveAuctionLocalBroadcastChannel = null;
let liveAuctionBroadcastSetupPromise = null;
let liveAuctionBroadcastReady = false;
let liveAuctionPendingBroadcast = null;
let liveAuctionLastBroadcastRev = -1;
let liveAuctionLatestBroadcastPayload = null;
let liveAuctionLastMessageAt = Date.now();
let liveAuctionHeartbeatTimer = null;
let liveAuctionLastActionAt = 0;
const LIVE_AUCTION_SIGNAL_KEY = "kclwind_live_auction_signal";
let liveAuctionStatusRetryTimer = null;
let liveAuctionStatusFetch = null;
let liveAuctionKeepaliveTimer = null;
let liveAuctionSyncWarning = null;
let liveAuctionSyncWarningOptions = null;
let liveAuctionEvents = [];
// Health of the live_auction row reads: when the last successful read was, so a viewer
// that keeps failing to read the row can be told the auction may have ended.
let liveAuctionLastReadAt = 0;
let liveEndWarning = null;
const backgroundAuctionSaveKeys = new Set();

// One monotonic revision for EVERY publish to live_auction (start, next player, sale,
// end, reset) so a later write always carries a higher rev than any earlier one.
function nextLiveAuctionRevision() {
  return Math.max(
    Date.now(),
    Number(liveAuctionRevision) + 1,
    Number(liveAuctionStatusRevision) + 1,
    (Number(liveAuctionRow?.rev) || 0) + 1
  );
}

function liveCountsSnapshot() {
  return {
    sold: (db.auction.soldPlayers || []).length,
    left: pendingPlayers().length,
    unsold: (db.auction.unsoldPlayers || []).length,
  };
}

function broadcastPayloadBytes(payload) {
  try { return new Blob([JSON.stringify(payload)]).size; } catch { return 0; }
}

function markLiveAuctionAction() {
  liveAuctionLastActionAt = performance.now();
}

function broadcastEventId(event) {
  const matching = [...liveAuctionEvents].reverse().find(item =>
    liveAuctionEventKey(item) === liveAuctionEventKey(event));
  return matching?.id || `event-${Number(event?.ts) || Date.now()}`;
}

function buildLiveAuctionBroadcastPayload({ ended = false } = {}) {
  const event = db.auction.lastEvent || {};
  const currentPlayer = (db.players || []).find(player =>
    String(player.id) === String(db.auction.stagePlayerId));
  const changedTeam = event.team
    ? db.teams.find(team => team && team.name === event.team)
    : null;
  const changedTeamId = changedTeam?.id == null ? null : String(changedTeam.id);
  const teamRows = changedTeam
    ? sortTeamSquad(getTeamSquad(changedTeam.name), changedTeam.id, db).map(player => {
        const type = playerIsCaptainOf(player, changedTeam.id) ? "captain"
          : playerIsIconOf(player, changedTeam.id) ? "icon" : "player";
        return {
          id: player.id,
          name: player.name || "",
          role: player.role || "Player",
          type,
          price: type === "player" ? (Number(player.soldPrice) || 0) : 0,
        };
      })
    : [];
  const payload = {
    rev: Math.max(Date.now(), liveAuctionLastBroadcastRev + 1, Number(liveAuctionRevision) + 1),
    live: !!db.auction.live,
    ended: ended === true && !db.auction.live,
    sentAt: Date.now(),
    player: currentPlayer ? {
      id: currentPlayer.id,
      name: currentPlayer.name || "",
      role: currentPlayer.role || "Player",
      basePrice: Number(currentPlayer.basePrice) || 0,
      photoUrl: playerRemotePhotoUrl(currentPlayer) || null,
    } : null,
    counts: liveCountsSnapshot(),
    // The full team list (id + name only) so every viewer can fill the team dropdown even
    // before the shared snapshot arrives or when the live row was written without squads.
    teams: (Array.isArray(db.teams) ? db.teams : [])
      .filter(team => team && team.id != null)
      .map(team => ({ id: team.id, name: team.name || "" })),
    event: {
      id: broadcastEventId(event),
      type: String(event.type || "update"),
      team: event.team || null,
      player: event.player || null,
      price: event.price == null || !Number.isFinite(Number(event.price)) ? null : Number(event.price),
      ts: Number(event.ts) || Date.now(),
    },
    next: stageQueue.slice(0, 3).map(item => ({
      id: item?.id ?? null,
      photoUrl: playerRemotePhotoUrl(item) || null,
    })),
    squad: changedTeamId ? {
      teamId: changedTeamId,
      name: changedTeam.name || "",
      remaining: remainingPurse(db, changedTeam),
      count: teamRows.length,
      rows: teamRows,
    } : null,
  };
  payload.payloadBytes = broadcastPayloadBytes(payload);
  return payload;
}

function applyLiveAuctionBroadcast(payload) {
  if (!payload || typeof payload !== "object") return;
  const rev = Number(payload.rev) || 0;
  const isEnded = payload.ended === true || payload.event?.type === "ended";
  const isPhotoPatch = payload.photoPatch === true;
  if (!isEnded && !isPhotoPatch && rev <= liveAuctionLastBroadcastRev) return;
  liveAuctionLastBroadcastRev = Math.max(liveAuctionLastBroadcastRev, rev);
  liveAuctionLastMessageAt = Date.now();
  const current = liveAuctionRow && typeof liveAuctionRow === "object" ? liveAuctionRow : {};
  // A broadcast carries only the ONE team that just changed (payload.squad) and never the full
  // team list, so whatever squads/teams are already held must survive the merge. Building an
  // empty object here made viewers believe the auction had no teams at all (empty dropdown,
  // "No squad yet", no remaining points / player count).
  const currentSquads = current.squads && typeof current.squads === "object" && !Array.isArray(current.squads)
    ? current.squads : {};
  const squads = { ...currentSquads };
  if (payload.squad?.teamId != null) squads[String(payload.squad.teamId)] = payload.squad;
  const receivedAt = Date.now();
  const state = {
    ...current,
    ...payload,
    ts: receivedAt,
    rev,
    stagePlayerId: payload.player?.id ?? null,
    nextPlayerId: payload.next?.[0]?.id ?? null,
    nextPhotoUrl: payload.next?.[0]?.photoUrl || null,
    lastEvent: payload.event || current.lastEvent || { type: "update", ts: receivedAt },
    events: payload.event ? [payload.event] : (current.events || []),
    teams: Array.isArray(payload.teams) && payload.teams.length
      ? payload.teams
      : (Array.isArray(current.teams) ? current.teams : []),
  };
  if (Object.keys(squads).length) state.squads = squads;
  else delete state.squads;
  console.info("[auction-timing] broadcast received", {
    rev,
    receiveMs: Math.max(0, receivedAt - (Number(payload.sentAt) || receivedAt)),
    payloadBytes: Number(payload.payloadBytes) || broadcastPayloadBytes(payload),
  });
  acceptAuctionLiveStatus(state, true, true);
}

function sendLiveAuctionBroadcast(payload) {
  if (!payload) return;
  if (payload.event?.type !== "update" || payload.player?.id != null) {
    liveAuctionLatestBroadcastPayload = payload;
  }
  liveAuctionPendingBroadcast = payload;
  try { liveAuctionLocalBroadcastChannel?.postMessage({ payload }); } catch {}
  try {
    localStorage.setItem(LIVE_AUCTION_SIGNAL_KEY, JSON.stringify({ payload, sentAt: Date.now() }));
  } catch {}
  if (liveAuctionBroadcastChannel && liveAuctionBroadcastReady) {
    if (liveAuctionPendingBroadcast === payload) liveAuctionPendingBroadcast = null;
    const sentAt = performance.now();
    liveAuctionBroadcastChannel.send({ type: "broadcast", event: "stage", payload })
      .then(() => console.info("[auction-timing] broadcast send queued", {
        sendMs: performance.now() - sentAt,
        actionToSendMs: liveAuctionLastActionAt ? performance.now() - liveAuctionLastActionAt : null,
        rev: payload.rev,
        payloadBytes: payload.payloadBytes,
      }))
      .catch(error => console.warn("Could not send live auction broadcast.", error));
  }
}

function startLiveAuctionBroadcast() {
  if (!liveAuctionLocalBroadcastChannel && typeof BroadcastChannel !== "undefined") {
    try {
      liveAuctionLocalBroadcastChannel = new BroadcastChannel("kcl-live");
      liveAuctionLocalBroadcastChannel.addEventListener("message", event =>
        applyLiveAuctionBroadcast(event.data?.payload));
    } catch {}
  }
  if (liveAuctionBroadcastSetupPromise) return liveAuctionBroadcastSetupPromise;
  liveAuctionBroadcastSetupPromise = (async () => {
    try {
      const client = sbClient || await getSupabaseClient();
      if (!client) return;
      liveAuctionBroadcastChannel = client.channel("kcl-live", {
        config: { broadcast: { self: false, ack: false } },
      });
      liveAuctionBroadcastChannel
        .on("broadcast", {event:"data"}, ({payload}) => {
          if (!document.hidden && Number(payload?.dataRev) > appliedDataRev) initRemoteDB();
        })
        .on("broadcast", { event: "stage" }, ({ payload }) => applyLiveAuctionBroadcast(payload))
        .on("broadcast", { event: "ping" }, ({ payload }) => {
          liveAuctionLastReadAt = Date.now();
          liveAuctionLastMessageAt = Date.now();
          if (payload?.rev) liveAuctionLastBroadcastRev = Math.max(liveAuctionLastBroadcastRev, Number(payload.rev) || 0);
        })
        .subscribe(status => {
          if (status === "SUBSCRIBED") {
            liveAuctionBroadcastReady = true;
            if (session.role === "admin" && liveAuctionPendingBroadcast) {
              const pending = liveAuctionPendingBroadcast;
              liveAuctionPendingBroadcast = null;
              sendLiveAuctionBroadcast(pending);
            }
          } else if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(status)) {
            liveAuctionBroadcastReady = false;
            liveAuctionBroadcastChannel = null;
            liveAuctionBroadcastSetupPromise = null;
            refreshAuctionLiveStatus();
            setTimeout(startLiveAuctionBroadcast, 0);
          }
        });
    } catch (error) {
      liveAuctionBroadcastSetupPromise = null;
      console.warn("Could not subscribe to kcl-live broadcast.", error);
    }
  })();
  return liveAuctionBroadcastSetupPromise;
}

function sendLiveAuctionPing() {
  if (!liveAuctionBroadcastChannel || !liveAuctionBroadcastReady) return;
  const payload = { rev: Math.max(Date.now(), liveAuctionRevision), sentAt: Date.now() };
  liveAuctionBroadcastChannel.send({ type: "broadcast", event: "ping", payload })
    .catch(error => console.warn("Could not send live auction heartbeat.", error));
}

// Write ONLY the small live_auction row (no squads, no photos) so viewers learn live /
// ended within a second, independent of the heavy app_state save. Retries a few times
// and resolves with the row on success, rejects after the last attempt.
function writeLiveAuctionStatusRow(status, { retries = 3, intervalMs = 1000 } = {}) {
  if (!remoteLoaded) return Promise.resolve(blockUnloadedSave());
  const row = { ...status, rev: nextLiveAuctionRevision(), ts: Date.now() };
  liveAuctionRevision = row.rev;
  liveAuctionRevisionInitialized = true;
  liveAuctionLastReadAt = Date.now();
  // React locally at once; the network write may still be in flight.
  acceptAuctionLiveStatus(row, true, true);
  const statusPayload = {
    rev: row.rev,
    live: row.live === true,
    ended: row.ended === true,
    sentAt: Date.now(),
    player: null,
    counts: row.counts || liveCountsSnapshot(),
    event: {
      id: `status-${row.rev}`,
      type: row.ended ? "ended" : "update",
      team: null,
      player: null,
      price: null,
      ts: row.ts,
    },
    next: [],
    squad: null,
  };
  statusPayload.payloadBytes = broadcastPayloadBytes(statusPayload);
  sendLiveAuctionBroadcast(statusPayload);
  const run = async () => {
    const client = sbClient || await getSupabaseClient();
    if (!client) throw new Error("Supabase is unavailable. Check the connection and retry.");
    let lastError;
    for (let attempt = 0; attempt < retries; attempt++) {
      if (!remoteLoaded) return blockUnloadedSave();
      try {
        const { error } = await client.from("live_auction")
          .upsert({ id: 1, state: row, updated_at: new Date(row.ts).toISOString() });
        if (error) throw error;
        return row;
      } catch (error) {
        lastError = error;
        if (attempt < retries - 1) await new Promise(resolve => setTimeout(resolve, intervalMs));
      }
    }
    throw lastError;
  };
  return run();
}

// Defer heavy work (the big app_state save) off the click path and never run it twice
// for the same key (i.e. the same click).
function scheduleBackgroundAuctionSave(key, work) {
  if (backgroundAuctionSaveKeys.has(key)) return;
  backgroundAuctionSaveKeys.add(key);
  const run = () => {
    backgroundAuctionSaveKeys.delete(key);
    try { work(); } catch (error) { console.error("Background save failed.", error); }
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 1500 });
  } else {
    setTimeout(run, 800);
  }
}

function showLiveEndWarning() {
  if (session.role !== "admin") return;
  if (!liveEndWarning) {
    const banner = document.createElement("div");
    banner.setAttribute("role", "alert");
    banner.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);top:12px;z-index:11003;display:flex;align-items:center;gap:10px;padding:10px 14px;border:1px solid #dc2626;border-radius:10px;background:#7f1d1d;color:#fff;font:600 13px/1.3 sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.35)";
    const label = document.createElement("span");
    label.textContent = "Could not tell viewers the auction ended.";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "Retry";
    retry.style.cssText = "border:0;border-radius:7px;padding:5px 10px;background:#dc2626;color:#fff;font-weight:700;cursor:pointer";
    retry.addEventListener("click", () => { clearLiveEndWarning(); endLiveAuction(); });
    banner.append(label, retry);
    document.body.appendChild(banner);
    liveEndWarning = banner;
  }
  liveEndWarning.classList.remove("hidden");
}

function clearLiveEndWarning() {
  liveEndWarning?.remove();
  liveEndWarning = null;
}

function liveAuctionEventKey(event) {
  return [
    String(event?.type || ""),
    Number(event?.ts) || 0,
    String(event?.player || ""),
    String(event?.team || ""),
    event?.price == null ? "" : String(event.price),
  ].join("|");
}
const liveAuctionStatusListeners = new Set();
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function uniqueRecordId(records) {
  let id;
  do { id = uid(); }
  while ((records || []).some(record => record && String(record.id) === id));
  return id;
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function isAuctionLive() {
  // Once the live_auction row has been read, it is the ONLY source of truth (ignore
  // db.auction.live and any cached copy). The row means ended when `ended` is true OR
  // `live` is false.
  if (liveAuctionRowReadable) {
    return liveAuctionRow?.live === true && liveAuctionRow?.ended !== true;
  }
  if (document.getElementById("enter-auction")) return false;
  return !!db.auction.live;
}

function notifyAuctionLiveStatus() {
  refreshAuctionLiveUI();
  const status = liveAuctionRowReadable ? liveAuctionRow : null;
  const metadata = {
    connected: liveAuctionConnectionAvailable,
    initialReadComplete: liveAuctionStatusInitialReadComplete,
    readable: liveAuctionRowReadable,
  };
  liveAuctionStatusListeners.forEach(listener => listener(status, metadata));
}

// The live_auction row is published in two shapes: the full state (with `teams` and the
// `squads` snapshot) and the small start/reset/end status row, which deliberately carries
// neither. Because the status row has a newer rev it would otherwise replace a full state and
// leave every viewer with an empty dropdown and "No squad yet", so valid squad data is kept
// whenever the incoming state does not bring its own.
function mergeLiveAuctionSquadData(previous, incoming) {
  if (!previous || typeof previous !== "object") return incoming;
  if (!incoming || typeof incoming !== "object") return incoming;
  const hasEntries = value => !!value && typeof value === "object" &&
    !Array.isArray(value) && Object.keys(value).length > 0;
  const merged = { ...incoming };
  if (!hasEntries(merged.squads) && hasEntries(previous.squads)) merged.squads = previous.squads;
  if (!(Array.isArray(merged.teams) && merged.teams.length) &&
      Array.isArray(previous.teams) && previous.teams.length) {
    merged.teams = previous.teams;
  }
  return merged;
}

function acceptAuctionLiveStatus(state, readable, connected = readable) {
  liveAuctionConnectionAvailable = !!connected;
  const hasStatus = state && typeof state === "object" &&
    Object.keys(state).length > 0 &&
    ["live", "ended", "rev", "ts"].some(key =>
      Object.prototype.hasOwnProperty.call(state, key));
  if (readable && hasStatus) {
    if (connected) liveAuctionLastMessageAt = Date.now();
    const revision = Number.isFinite(Number(state.rev)) ? Number(state.rev) : 0;
    const timestamp = Number(state.ts) || 0;
    const isEnded = state.ended === true || state.live === false;
    const isNewAuction = state.live === true &&
      timestamp > liveAuctionStatusTimestamp && state.lastEvent?.type === "reset";
    // Accept genuinely newer revisions/timestamps. NEVER drop an ended row because its
    // rev is not newer: an ended row whose ts is not older than the last live update is
    // always honoured, so viewers cannot be stuck on the stage.
    const acceptEnded = isEnded && timestamp > 0 && timestamp >= liveAuctionStatusTimestamp;
    if (revision > liveAuctionStatusRevision || timestamp > liveAuctionStatusTimestamp ||
        acceptEnded || isNewAuction) {
      liveAuctionRow = mergeLiveAuctionSquadData(liveAuctionRow, state);
      liveAuctionRowReadable = true;
      liveAuctionStatusRevision = Math.max(liveAuctionStatusRevision, revision);
      liveAuctionStatusTimestamp = Math.max(liveAuctionStatusTimestamp, timestamp);
      if (Array.isArray(state.events)) liveAuctionEvents = state.events.slice(-5);
    } else {
      liveAuctionConnectionAvailable = !!connected;
    }
  } else {
    liveAuctionConnectionAvailable = false;
  }
  notifyAuctionLiveStatus();
}

async function refreshAuctionLiveStatus() {
  if (liveAuctionStatusFetch) return liveAuctionStatusFetch;
  liveAuctionStatusFetch = (async () => {
    try {
      let timeout;
      const readStatus = async () => {
        const client = sbClient || await getSupabaseClient();
        if (!client) throw new Error("Supabase client is unavailable.");
        const { data, error } = await client
          .from("live_auction").select("state").eq("id", 1).maybeSingle();
        if (error) throw error;
        return data;
      };
      const data = await Promise.race([
        readStatus(),
        new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Timed out reading live auction status.")), 4000);
        }),
      ]).finally(() => clearTimeout(timeout));
      // A successful read (even of an empty row) proves the connection works.
      liveAuctionLastReadAt = Date.now();
      acceptAuctionLiveStatus(data?.state || null,
        !!data?.state && typeof data.state === "object", true);
    } catch (error) {
      acceptAuctionLiveStatus(null, false, false);
      console.warn("Could not read live auction status; keeping the last known screen.", error);
    } finally {
      liveAuctionStatusFetch = null;
      liveAuctionStatusInitialReadComplete = true;
      notifyAuctionLiveStatus();
    }
  })();
  return liveAuctionStatusFetch;
}

function scheduleAuctionLiveStatusReconnect() {
  if (liveAuctionStatusRetryTimer) return;
  liveAuctionStatusRetryTimer = setTimeout(() => {
    liveAuctionStatusRetryTimer = null;
    subscribeAuctionLiveStatus();
  }, 250);
}

async function subscribeAuctionLiveStatus() {
  if (liveAuctionStatusChannel) return;
  try {
    const client = sbClient || await getSupabaseClient();
    if (!client) return;
    liveAuctionStatusChannel = client.channel("auction_live_status")
      .on("postgres_changes",
        { event: "*", schema: "public", table: "live_auction", filter: "id=eq.1" },
        payload => {
          if (payload.new?.state && typeof payload.new.state === "object") {
            const receivedAt = Date.now();
            liveAuctionLastReadAt = Date.now();
            console.info("[auction-timing] postgres realtime received", {
              receiveMs: Math.max(0, receivedAt - (Number(payload.new.state.ts) || receivedAt)),
              rev: payload.new.state.rev,
            });
            acceptAuctionLiveStatus(payload.new.state, true);
          } else {
            refreshAuctionLiveStatus();
          }
        })
      .subscribe(status => {
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          liveAuctionStatusChannel = null;
          liveAuctionConnectionAvailable = false;
          notifyAuctionLiveStatus();
          refreshAuctionLiveStatus();
          scheduleAuctionLiveStatusReconnect();
        }
      });
  } catch (error) {
    liveAuctionStatusChannel = null;
    console.warn("Could not subscribe to live auction status.", error);
    scheduleAuctionLiveStatusReconnect();
  }
}

let liveAuctionSyncStarted = false;

function startAuctionLiveStatusSync() {
  if (liveAuctionSyncStarted) return;
  liveAuctionSyncStarted = true;
  startLiveAuctionBroadcast();
  window.addEventListener("storage", event => {
    if (event.key !== LIVE_AUCTION_SIGNAL_KEY || !event.newValue) return;
    try {
      const saved = JSON.parse(event.newValue);
      applyLiveAuctionBroadcast(saved.payload || saved.state);
    } catch {}
  });
  refreshAuctionLiveStatus();
  subscribeAuctionLiveStatus();
  if (!liveAuctionHeartbeatTimer) {
    liveAuctionHeartbeatTimer = setInterval(() => {
      if (session.role === "admin") {
        if (db.auction.live) sendLiveAuctionPing();
      } else if (Date.now() - liveAuctionLastMessageAt >= 12000) {
        liveAuctionConnectionAvailable = false;
        notifyAuctionLiveStatus();
        refreshAuctionLiveStatus();
      }
    }, 5000);
  }
  // Poll frequently while the page is visible as a safety net for captain/viewer tabs
  // when the realtime channel is delayed or temporarily unavailable. The channel is
  // still the primary path; this only bounds the fallback latency.
  const liveStatusPollInterval = 1000;
  setInterval(() => {
    if (document.visibilityState === "hidden") return;
    refreshAuctionLiveStatus();
  }, liveStatusPollInterval);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshAuctionLiveStatus();
  });
}

function setLiveAuctionSyncWarning(visible, options = null) {
  if (session.role !== "admin") return;
  if (!visible && !liveAuctionSyncWarning) return;
  if (!liveAuctionSyncWarning) {
    const warning = document.createElement("div");
    warning.setAttribute("role", "status");
    warning.style.cssText = "position:fixed;top:12px;right:12px;z-index:11002;display:flex;align-items:center;gap:10px;padding:8px 12px;border:1px solid #f59e0b;border-radius:10px;background:#1f2937;color:#fff;font:600 13px/1.3 sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.3)";
    warning.classList.add("hidden");
    const label = document.createElement("span");
    label.textContent = "Live sync failed";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "Retry";
    retry.style.cssText = "border:0;border-radius:7px;padding:5px 10px;background:#f59e0b;color:#111827;font-weight:700;cursor:pointer";
    retry.addEventListener("click", () => {
      retry.disabled = true;
      retry.textContent = "Retrying…";
      publishLiveAuctionState(liveAuctionSyncWarningOptions || {});
    });
    warning.append(label, retry);
    document.body.appendChild(warning);
    liveAuctionSyncWarning = { element: warning, retry };
  }
  if (options) liveAuctionSyncWarningOptions = options;
  liveAuctionSyncWarning.element.classList.toggle("hidden", !visible);
  liveAuctionSyncWarning.retry.disabled = false;
  liveAuctionSyncWarning.retry.textContent = "Retry";
}

function startLiveAuctionKeepalive() {
  if (liveAuctionKeepaliveTimer) return;
  liveAuctionKeepaliveTimer = setInterval(() => {
    if (session.role === "admin" && db.auction.live &&
        overlay && !overlay.classList.contains("hidden")) {
      publishLiveAuctionState();
    }
  }, 10000);
}

function stopLiveAuctionKeepalive() {
  clearInterval(liveAuctionKeepaliveTimer);
  liveAuctionKeepaliveTimer = null;
}

function sortTeamSquad(players, teamId, data = db) {
  const soldOrder = new Map();
  const soldIds = Array.isArray(data?.auction?.soldPlayers) ? data.auction.soldPlayers : [];
  soldIds.forEach((id, idx) => {
    if (id != null) soldOrder.set(String(id), idx);
  });
  return (Array.isArray(players) ? players : []).slice().sort((a, b) => {
    const rank = player => playerIsCaptainOf(player, teamId) ? 0
      : playerIsIconOf(player, teamId) ? 1 : 2;
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 2) {
      const sa = soldOrder.has(String(a?.id)) ? soldOrder.get(String(a.id)) : -1;
      const sb = soldOrder.has(String(b?.id)) ? soldOrder.get(String(b.id)) : -1;
      if (sa !== sb) return sa - sb;
    }
    return 0;
  });
}

function buildLiveAuctionSquads() {
  const squads = {};
  (Array.isArray(db.teams) ? db.teams : []).forEach(team => {
    if (!team || team.id == null) return;
    const teamId = String(team.id);
    const rows = sortTeamSquad(getTeamSquad(team.name), team.id, db)
      .map(player => {
        const type = playerIsCaptainOf(player, team.id) ? "captain"
          : playerIsIconOf(player, team.id) ? "icon" : "player";
        return {
          id: player.id,
          name: player.name || "",
          role: player.role || "Player",
          type,
          price: type === "player" ? (Number(player.soldPrice) || 0) : 0,
          thumbUrl: playerThumbSrc(player),
        };
      });
    squads[teamId] = {
      name: team.name || "",
      remaining: remainingPurse(db, team),
      count: rows.length,
      rows,
    };
  });
  return squads;
}

function publishLiveAuctionState({ resetRevision = false, ended = false } = {}) {
  if (!remoteLoaded) return blockUnloadedSave();
  // Fast path: send only the changed stage/player/counts before any full squad build
  // or persistence work. The full row below remains the late-join backup.
  const fastPayload = buildLiveAuctionBroadcastPayload({ ended });
  liveAuctionRevision = Math.max(liveAuctionRevision, Number(fastPayload.rev) || 0);
  sendLiveAuctionBroadcast(fastPayload);
  const writeOptions = { resetRevision, ended };
  const auctionEvent = db.auction.lastEvent || {};
  const selectedTeam = db.teams.find(team => team.name === squadTeamName) ||
    db.teams.find(team => team.name === auctionEvent.team) || db.teams[0] || null;
  const currentPlayer = (db.players || []).find(player =>
    String(player.id) === String(db.auction.stagePlayerId));
  const nextStagePlayer = stageQueue[0] || null;
  const squads = buildLiveAuctionSquads();
  const selectedSquadEntry = selectedTeam && selectedTeam.id != null
    ? squads[String(selectedTeam.id)]
    : null;
  const squad = selectedSquadEntry
    ? selectedSquadEntry.rows.map(row => ({
        name: row.name,
        type: row.type === "captain" ? "Captain" : row.type === "icon" ? "Icon" : "Player",
        price: row.type === "player" ? fmtPoints(row.price || 0) : "Nil",
      }))
    : [];
  const events = resetRevision ? [] : [...liveAuctionEvents];
  const publishEventType = ended && !db.auction.live
    ? "ended"
    : ["sold", "unsold", "skip"].includes(String(auctionEvent.type))
      ? String(auctionEvent.type) : null;
  if (publishEventType) {
    const event = {
      type: publishEventType,
      player: String(auctionEvent.player || (publishEventType === "ended" ? currentPlayer?.name : "") || ""),
      team: auctionEvent.team || null,
      price: auctionEvent.price == null || !Number.isFinite(Number(auctionEvent.price))
        ? null : Number(auctionEvent.price),
      ts: Number(auctionEvent.ts) || Date.now(),
    };
    const eventKey = liveAuctionEventKey(event);
    if (!events.some(existing => liveAuctionEventKey(existing) === eventKey)) {
      events.push({ id: uid(), ...event });
    }
  }
  liveAuctionEvents = events.slice(-5);
  const state = {
    live: !!db.auction.live,
    stagePlayerId: db.auction.stagePlayerId ?? null,
    nextPlayerId: stageQueue[0]?.id ?? null,
    // Public Storage URL of the next player's photo (URL only, never the image).
    nextPhotoUrl: playerRemotePhotoUrl(nextStagePlayer) || null,
    // Next three players so viewers can preload their photos before they reach the stage.
    next: stageQueue.slice(0, 3).map(item => ({
      id: item?.id ?? null,
      photoUrl: playerRemotePhotoUrl(item) || null,
    })),
    ended: ended === true && !db.auction.live,
    startedAt: Number(db.auction.liveAt) || 0,
    player: currentPlayer ? {
      id: currentPlayer.id,
      name: currentPlayer.name || "",
      role: currentPlayer.role || "Player",
      basePrice: Number(currentPlayer.basePrice) || 0,
      // Storage URL so viewers render the stage photo without fetching app_state.
      photoUrl: playerRemotePhotoUrl(currentPlayer) || null,
    } : null,
    counts: {
      sold: (db.auction.soldPlayers || []).length,
      left: pendingPlayers().length,
      unsold: (db.auction.unsoldPlayers || []).length,
    },
    lastEvent: {
      type: String(auctionEvent.type || "update"),
      team: auctionEvent.team || null,
      player: auctionEvent.player || null,
      price: auctionEvent.price == null || !Number.isFinite(Number(auctionEvent.price))
        ? null : Number(auctionEvent.price),
      ts: Number(auctionEvent.ts) || Date.now(),
    },
    events: liveAuctionEvents,
    teams: (db.teams || []).map(team => ({ id: team.id, name: team.name || "" })),
    teamId: selectedTeam ? selectedTeam.id ?? null : null,
    squads,
    squad,
    remainingPurse: selectedSquadEntry ? selectedSquadEntry.remaining : (selectedTeam ? remainingPurse(db, selectedTeam) : 0),
    playersCount: selectedSquadEntry ? selectedSquadEntry.count : squad.length,
    ts: Date.now(),
  };
  // The full state is persisted as a backup after the small broadcast fast path.
  state.rev = nextLiveAuctionRevision();
  liveAuctionRevision = state.rev;
  liveAuctionRevisionInitialized = true;

  const write = async () => {
    let client;
    const writeStartedAt = performance.now();
    try {
      client = sbClient || await getSupabaseClient();
      if (!client) throw new Error("Supabase client is unavailable.");
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          if (!remoteLoaded) return blockUnloadedSave();
          const { error } = await client.from("live_auction").upsert({
            id: 1,
            state,
            updated_at: new Date(state.ts).toISOString(),
          });
          if (error) throw error;
          setLiveAuctionSyncWarning(false);
          liveAuctionLastReadAt = Date.now();
          console.info("[auction-timing] live_auction write finished", {
            writeMs: performance.now() - writeStartedAt,
            actionToWriteMs: liveAuctionLastActionAt ? performance.now() - liveAuctionLastActionAt : null,
            payloadBytes: JSON.stringify(state).length,
            rev: state.rev,
          });
          acceptAuctionLiveStatus(state, true, true);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      console.error("Could not sync live auction status after three attempts.", lastError);
      setLiveAuctionSyncWarning(true, writeOptions);
    } catch (error) {
      console.error("Could not sync live auction status.", error);
      setLiveAuctionSyncWarning(true, writeOptions);
    }
  };

  // The admin can produce a SOLD/UNSOLD state and a next-player state within a
  // fraction of a second. Do not make viewers wait for every intermediate payload:
  // keep the latest pending state, while retaining its event history for the toast.
  liveAuctionPendingWrite = write;
  if (liveAuctionWriteDraining) return;
  liveAuctionWriteDraining = true;
  liveAuctionWriteQueue = (async () => {
    while (liveAuctionPendingWrite) {
      const pendingWrite = liveAuctionPendingWrite;
      liveAuctionPendingWrite = null;
      try {
        await pendingWrite();
      } catch (error) {
        console.error("Could not drain live auction state write.", error);
      }
    }
  })().finally(() => {
    liveAuctionWriteDraining = false;
  });
}

function slugifyTournamentName(value) {
  return String(value || "").trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "tournament";
}

function uniqueTournamentSlug(value, tournaments, excludedId = "") {
  const base = slugifyTournamentName(value);
  const used = new Set((Array.isArray(tournaments) ? tournaments : [])
    .filter(tournament => tournament && String(tournament.id) !== String(excludedId))
    .map(tournament => String(tournament.slug || "").toLowerCase()));
  let slug = base;
  let suffix = 2;
  while (used.has(slug)) slug = `${base}-${suffix++}`;
  return slug;
}

function getTournamentSlugError(value, tournaments, excludedId = "") {
  const slug = String(value || "").trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    return "Use lowercase letters, numbers and single hyphens only.";
  }
  if ((Array.isArray(tournaments) ? tournaments : []).some(tournament =>
    String(tournament.id) !== String(excludedId) &&
    String(tournament.slug || "").toLowerCase() === slug.toLowerCase())) {
    return "This registration link name is already in use.";
  }
  return "";
}

function normalizeTournaments() {
  let changed = false;
  let migrated = false;
  if (!Array.isArray(db.tournaments)) {
    db.tournaments = [];
    changed = true;
  }

  const normalized = [];
  const ids = new Set();
  const slugs = new Set();
  db.tournaments.forEach(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      changed = true;
      return;
    }
    const updates = {};
    let id = raw.id == null || raw.id === "" ? uid() : String(raw.id);
    if (ids.has(id)) id = uid();
    ids.add(id);
    if (raw.id !== id) updates.id = id;
    ["name", "ground", "datetime", "registrationFees", "auctionDate", "note"].forEach(field => {
      const value = raw[field] == null ? "" : String(raw[field]);
      if (raw[field] !== value) updates[field] = value;
    });
    const slugBase = slugifyTournamentName(raw.name);
    let slug = String(raw.slug || "").trim().toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "") || slugBase;
    const baseSlug = slug;
    let suffix = 2;
    while (slugs.has(slug)) slug = `${baseSlug}-${suffix++}`;
    slugs.add(slug);
    if (raw.slug !== slug) updates.slug = slug;
    if (typeof raw.active !== "boolean") updates.active = normalized.length === 0;
    let tournament = Object.keys(updates).length ? { ...raw, ...updates } : raw;
    if (Object.keys(updates).length) changed = true;
    normalized.push(tournament);
  });

  if (!normalized.length && db.tournament && typeof db.tournament === "object" &&
      [db.tournament.name, db.tournament.ground, db.tournament.datetime].some(value => String(value || "").trim())) {
    const legacy = db.tournament;
    normalized.push({
      ...legacy,
      id: legacy.id == null || legacy.id === "" ? uid() : String(legacy.id),
      name: String(legacy.name || ""),
      ground: String(legacy.ground || ""),
      datetime: String(legacy.datetime || ""),
      registrationFees: String(legacy.registrationFees || ""),
      auctionDate: String(legacy.auctionDate || ""),
      note: String(legacy.note || ""),
      slug: uniqueTournamentSlug(legacy.slug || legacy.name, normalized),
      active: typeof legacy.active === "boolean" ? legacy.active : true,
    });
    changed = true;
    migrated = true;
  }

  if (changed) db.tournaments = normalized;

  const primary = normalized[0] || structuredClone(defaultDB.tournament);
  if (JSON.stringify(db.tournament || {}) !== JSON.stringify(primary)) changed = true;
  db.tournament = primary;
  return { changed, migrated };
}

function publicTournamentRow(tournament) {
  return {
    id: String(tournament.id),
    name: tournament.name || "",
    slug: tournament.slug || slugifyTournamentName(tournament.name),
    ground: tournament.ground || "",
    match_datetime: tournament.datetime || "",
    registration_fees: tournament.registrationFees || "",
    auction_date: tournament.auctionDate || "",
    note: tournament.note || "",
    is_active: tournament.active === true,
    updated_at: new Date().toISOString(),
  };
}

async function syncPublicTournaments(tournaments) {
  const client = sbClient || await getSupabaseClient();
  if (!client) throw new Error("Supabase is unavailable. Check the connection and retry.");
  if (!tournaments.length) return;
  const rows = tournaments.map(publicTournamentRow)
    .sort((left, right) => Number(left.is_active) - Number(right.is_active));
  const { error } = await client.from("registration_tournaments")
    .upsert(rows, { onConflict: "id" });
  if (error) throw error;
}

async function deletePublicTournament(id) {
  const client = sbClient || await getSupabaseClient();
  if (!client) throw new Error("Supabase is unavailable. Check the connection and retry.");
  const { error } = await client.from("registration_tournaments").delete().eq("id", id);
  if (error) throw error;
}

function getLastOpenTournamentId() {
  try { return localStorage.getItem("kclwind_last_open_tournament_id") || ""; }
  catch { return ""; }
}

function rememberOpenTournament(id) {
  try { localStorage.setItem("kclwind_last_open_tournament_id", String(id)); }
  catch {}
}

async function setTournamentRegistration(tournamentId, isOpen) {
  if (!session || session.role !== "admin") {
    throw new Error("Only an admin can change registration status.");
  }
  const selected = db.tournaments.find(tournament =>
    String(tournament.id) === String(tournamentId));
  if (!selected) throw new Error("Tournament not found. Refresh and retry.");

  const nextTournaments = db.tournaments.map(tournament => {
    const active = String(tournament.id) === String(selected.id)
      ? isOpen === true : tournament.active === true;
    return tournament.active === active ? tournament : { ...tournament, active };
  });
  const changedTournaments = nextTournaments.filter((tournament, index) =>
    tournament !== db.tournaments[index]);
  if (!changedTournaments.length) {
    if (isOpen) rememberOpenTournament(selected.id);
    return false;
  }

  await syncPublicTournaments(changedTournaments);
  db.tournaments = nextTournaments;
  db.tournament = db.tournaments[0] || structuredClone(defaultDB.tournament);
  if (isOpen) rememberOpenTournament(selected.id);
  saveDB(db);
  renderTournamentCards();
  window.__renderRegistrationSettings?.();
  return true;
}

async function reconcileTournamentRegistrationState(client) {
  const { data, error } = await client.from("registration_tournaments")
    .select("id,name,slug,ground,match_datetime,registration_fees,auction_date,note,is_active,updated_at");
  if (error) throw error;
  if (!Array.isArray(data) || !data.length) return false;

  const publicRows = new Map(data.filter(row => row && row.id != null)
    .map(row => [String(row.id), row]));
  let changed = false;
  const tournaments = (Array.isArray(db.tournaments) ? db.tournaments : []).map(tournament => {
    const row = publicRows.get(String(tournament.id));
    if (!row) return tournament;
    publicRows.delete(String(tournament.id));
    const active = row.is_active === true;
    if (tournament.active === active) return tournament;
    changed = true;
    return { ...tournament, active };
  });

  publicRows.forEach((row, id) => {
    if (row.is_active !== true) return;
    tournaments.push({
      id,
      name: String(row.name || ""),
      slug: String(row.slug || ""),
      ground: String(row.ground || ""),
      datetime: String(row.match_datetime || ""),
      registrationFees: String(row.registration_fees || ""),
      auctionDate: String(row.auction_date || ""),
      note: String(row.note || ""),
      active: true,
    });
    changed = true;
  });
  if (!changed) return false;

  db.tournaments = tournaments;
  db.tournament = db.tournaments[0] || structuredClone(defaultDB.tournament);
  saveDB(db);
  return true;
}

function getTeamSquad(teamName, data = db) {
  const team = data && Array.isArray(data.teams)
    ? data.teams.find(item => item && item.name === teamName)
    : null;
  return (data && Array.isArray(data.players) ? data.players : [])
    .filter(player => player && (
      player.soldTo === teamName ||
      (team && sameTeamReference(player.teamId || player.team, team.id || team.name)) ||
      (team && playerCaptainTeams(player)
        .some(captainTeam => String(captainTeam.id) === String(team.id)))
    ));
}

function normalizedTeamReference(value) {
  const reference = String(value == null ? "" : value).trim();
  return reference === "— None —" ? "" : reference.toLocaleLowerCase();
}

function isPlaceholderTeam(team) {
  const name = String(team && team.name || "").trim();
  return /^(?:team\s+(?:[a-z]|\d+)|default(?:\s+team)?|placeholder(?:\s+team)?|tbd|to be determined)$/i.test(name);
}

function tournamentKeyForTeam(team) {
  const reference = team && (team.tournamentId || team.tournament);
  const tournaments = Array.isArray(db.tournaments) ? db.tournaments : [];
  if (reference) {
    const tournament = tournaments.find(item =>
      String(item.id) === String(reference) ||
      normalizedTeamReference(item.name) === normalizedTeamReference(reference));
    if (tournament) return `id:${String(tournament.id)}`;
    return `name:${normalizedTeamReference(reference)}`;
  }
  const primary = db.tournament && (db.tournament.id || db.tournament.name);
  if (primary) {
    const tournament = tournaments.find(item =>
      String(item.id) === String(primary) ||
      normalizedTeamReference(item.name) === normalizedTeamReference(primary));
    if (tournament) return `id:${String(tournament.id)}`;
    return `name:${normalizedTeamReference(primary)}`;
  }
  return "default";
}

function sameTournament(firstTeam, secondTeam) {
  return !!firstTeam && !!secondTeam &&
    tournamentKeyForTeam(firstTeam) === tournamentKeyForTeam(secondTeam);
}

function teamForReference(reference) {
  if (reference && typeof reference === "object") {
    reference = reference.id != null ? reference.id : reference.name;
  }
  const normalized = normalizedTeamReference(reference);
  if (!normalized) return null;
  const teams = Array.isArray(db.teams) ? db.teams : [];
  const byId = teams.find(team => team &&
    String(team.id == null ? "" : team.id).trim() === String(reference).trim());
  if (byId) return byId;
  const byName = teams.filter(team => team &&
    normalizedTeamReference(team.name) === normalized);
  return byName.length === 1 ? byName[0] : null;
}

function teamSelectionValue(team) {
  return String(team && team.id != null ? team.id : team && team.name || "");
}

function sameTeamReference(first, second) {
  const firstKey = normalizedTeamReference(first);
  const secondKey = normalizedTeamReference(second);
  if (!firstKey || !secondKey) return firstKey === secondKey;
  const firstTeam = teamForReference(first);
  const secondTeam = teamForReference(second);
  if (firstTeam && secondTeam) {
    if (firstTeam.id != null && secondTeam.id != null) {
      return String(firstTeam.id) === String(secondTeam.id);
    }
    return normalizedTeamReference(firstTeam.name) === normalizedTeamReference(secondTeam.name);
  }
  return firstKey === secondKey;
}

function playerCaptainTeams(player) {
  if (!player) return [];
  const references = [
    ...(Array.isArray(player.captainTeamIds) ? player.captainTeamIds : []),
    player.captainTeamId,
    player.captainFor,
  ];
  const teams = [];
  references.forEach(reference => {
    const team = teamForReference(reference);
    if (team && !teams.some(item => String(item.id) === String(team.id))) teams.push(team);
  });
  return teams;
}

function playerIsCaptainOf(player, teamReference) {
  const team = teamForReference(teamReference);
  return !!team && playerCaptainTeams(player)
    .some(captainTeam => String(captainTeam.id) === String(team.id));
}

function playerIconTeam(player) {
  return player ? teamForReference(player.iconTeamId || player.iconFor) : null;
}

function playerIsIconOf(player, teamReference) {
  const team = teamForReference(teamReference);
  const iconTeam = playerIconTeam(player);
  return !!team && !!iconTeam && String(iconTeam.id) === String(team.id);
}

function teamCaptainPlayer(team) {
  return (db.players || []).find(player => playerIsCaptainOf(player, team)) || null;
}

function teamIconPlayer(team) {
  return (db.players || []).find(player => playerIsIconOf(player, team)) || null;
}

function updateTeamPreviewImage(imageId, placeholderId, source) {
  const image = document.getElementById(imageId);
  const placeholder = document.getElementById(placeholderId);
  if (!image || !placeholder) return;
  if (source) {
    image.src = source;
    image.classList.remove("hidden");
    placeholder.classList.add("hidden");
  } else {
    image.removeAttribute("src");
    image.classList.add("hidden");
    placeholder.classList.remove("hidden");
  }
}

function refreshTeamFormPreviews(team) {
  const currentTeam = team && (db.teams || []).find(item =>
    String(item.id) === String(team.id));
  // The preview must follow the player picked in the drop-down, so a team that only kept
  // the owner/icon NAME (no stored id) still shows the right photo and name below it.
  const form = document.getElementById("teams-form");
  const ownerSelect = form && form.elements.ownerPlayerId;
  const iconSelect = form && form.elements.iconPlayerId;
  const captain = (ownerSelect && ownerSelect.value && findPlayerById(ownerSelect.value)) ||
    (currentTeam ? teamCaptainPlayer(currentTeam) : null);
  const iconPlayer = (iconSelect && iconSelect.value && findPlayerById(iconSelect.value)) ||
    (currentTeam ? teamIconPlayer(currentTeam) : null);
  const ownerName = document.getElementById("team-owner-display");
  const iconName = document.getElementById("team-icon-player-display");
  if (ownerName) ownerName.textContent = captain ? captain.name || "Not Assigned" : "Not Assigned";
  if (iconName) iconName.textContent = iconPlayer ? iconPlayer.name || "Not Assigned" : "Not Assigned";
  updateTeamPreviewImage("logo-preview", "logo-placeholder", currentTeam && currentTeam.logo);
  updateTeamPreviewImage("owner-photo-preview", "owner-photo-placeholder", captain && playerPhotoSrc(captain));
  updateTeamPreviewImage("icon-player-photo-preview", "icon-player-photo-placeholder",
    iconPlayer && playerPhotoSrc(iconPlayer));
}

function setPlayerIconTeam(player, team) {
  if (!player) return;
  player.iconTeamId = team ? String(team.id) : "";
  player.iconFor = team ? String(team.name || "") : "";
}

function setPlayerTeam(player, team) {
  const teamId = team ? String(team.id) : "";
  const teamName = team ? String(team.name || "") : "";
  player.teamId = teamId;
  player.team = teamName;
  player.soldTo = teamName;
}

function setPlayerCaptainTeam(player, team, makePrimary = true) {
  if (!player || !team) return;
  const captainTeams = playerCaptainTeams(player);
  if (!captainTeams.some(item => String(item.id) === String(team.id))) {
    captainTeams.push(team);
  }
  player.captainTeamIds = captainTeams.map(item => String(item.id));
  const primary = makePrimary
    ? team
    : teamForReference(player.captainTeamId || player.captainFor) || team;
  player.captainTeamId = String(primary.id);
  player.captainFor = primary.name;
}

function removePlayerCaptainTeam(player, team) {
  if (!player || !team) return;
  const captainTeams = playerCaptainTeams(player)
    .filter(item => String(item.id) !== String(team.id));
  player.captainTeamIds = captainTeams.map(item => String(item.id));
  const primary = captainTeams[captainTeams.length - 1] || null;
  player.captainTeamId = primary ? String(primary.id) : "";
  player.captainFor = primary ? primary.name : "";
}

// Team records are the only persisted source for captain/icon assignments.
// Player role fields are a compatibility projection used by the existing renderers.
function syncRolesFromTeams() {
  const players = Array.isArray(db.players) ? db.players : [];
  const teams = Array.isArray(db.teams) ? db.teams : [];
  players.forEach(player => {
    player.captainFor = "";
    player.captainTeamId = "";
    player.captainTeamIds = [];
    player.iconFor = "";
    player.iconTeamId = "";
  });
  const usedCaptains = new Set();
  const usedIcons = new Set();
  teams.forEach(team => {
    if (!team || typeof team !== "object") return;
    const teamId = String(team.id || "");
    const squad = players.filter(player => sameTeamReference(
      player.teamId || player.soldTo || player.team, team.id || team.name));
    const captain = players.find(player => String(player.id) === String(team.ownerPlayerId || ""));
    const icon = players.find(player => String(player.id) === String(team.iconPlayerId || ""));
    if (captain && squad.includes(captain) && !usedCaptains.has(String(captain.id))) {
      captain.captainFor = String(team.name || "");
      captain.captainTeamId = teamId;
      captain.captainTeamIds = [teamId];
      usedCaptains.add(String(captain.id));
      team.owner = String(captain.name || "").trim();
      team.ownerPhoto = playerPhotoSrc(captain);
    }
    if (icon && squad.includes(icon) && !usedIcons.has(String(icon.id))) {
      icon.iconFor = String(team.name || "");
      icon.iconTeamId = teamId;
      usedIcons.add(String(icon.id));
      team.iconPlayer = String(icon.name || "").trim();
      team.iconPlayerPhoto = playerPhotoSrc(icon);
    }
  });
  return db;
}

let roleConflictReportShown = false;
function reportRoleConflicts(previousPlayers = []) {
  if (roleConflictReportShown || session?.role !== "admin") return;
  const conflicts = [];
  const oldById = new Map(previousPlayers.map(player => [String(player.id), player]));
  (db.teams || []).forEach(team => {
    const captain = findPlayerById(team.ownerPlayerId);
    if (captain && String(team.owner || "").trim() !== String(captain.name || "").trim()) {
      conflicts.push(`${team.name}: owner name does not match ${captain.name}`);
    }
    if (captain && team.email && captain.email &&
        String(team.email).trim().toLowerCase() !== String(captain.email).trim().toLowerCase()) {
      conflicts.push(`${team.name}: captain email does not match ${captain.name}`);
    }
  });
  oldById.forEach((old, id) => {
    const now = findPlayerById(id);
    if (!now) return;
    if (String(old.captainTeamId || "") !== String(now.captainTeamId || "") ||
        String(old.iconTeamId || "") !== String(now.iconTeamId || "")) {
      conflicts.push(`${now.name}: player role flags differ from the team record`);
    }
  });
  if (!conflicts.length) return;
  roleConflictReportShown = true;
  const panel = document.createElement("div");
  panel.id = "role-conflicts";
  panel.className = "registrations-load-error";
  panel.innerHTML = `<strong>Check these roles</strong><ul>${conflicts.map(item => `<li>${esc(item)}</li>`).join("")}</ul>`;
  (document.querySelector("main") || document.body).prepend(panel);
}

function syncCaptainToTeam(player, team) {
  if (!player || !team) return;
  const previousOwner = db.players.find(candidate =>
    String(candidate.id) === String(team.ownerPlayerId || ""));
  const previousOwnerMatches = String(team.owner || "").trim()
    ? db.players.filter(candidate => samePlayerName(candidate.name, team.owner))
    : [];
  const previousCaptain = previousOwner ||
    (previousOwnerMatches.length === 1 ? previousOwnerMatches[0] : null) ||
    db.players.find(candidate => candidate !== player && playerIsCaptainOf(candidate, team));
  if (previousCaptain && previousCaptain !== player) {
    removePlayerCaptainTeam(previousCaptain, team);
  }
  db.players.forEach(candidate => {
    if (candidate !== player && playerIsCaptainOf(candidate, team)) {
      removePlayerCaptainTeam(candidate, team);
    }
  });
  setPlayerCaptainTeam(player, team);
  setPlayerTeam(player, team);
  player.basePrice = 0;
  team.owner = String(player.name || "").trim();
  team.ownerPlayerId = String(player.id);
  team.ownerPhoto = playerPhotoSrc(player);
}

function clearCaptainFromTeam(player, team) {
  if (!player || !team) return;
  const ownsTeam = String(team.ownerPlayerId || "") === String(player.id) ||
    samePlayerName(team.owner, player.name);
  removePlayerCaptainTeam(player, team);
  if (!ownsTeam) return;
  const replacement = db.players.find(candidate =>
    candidate !== player && playerIsCaptainOf(candidate, team));
  team.owner = replacement ? String(replacement.name || "").trim() : "";
  team.ownerPlayerId = replacement ? String(replacement.id) : "";
  team.ownerPhoto = replacement ? playerPhotoSrc(replacement) : "";
}

function samePlayerName(first, second) {
  const firstName = String(first == null ? "" : first).trim().toLocaleLowerCase();
  const secondName = String(second == null ? "" : second).trim().toLocaleLowerCase();
  return !!firstName && firstName === secondName;
}

function duplicatePlayerName(name, excludedPlayer) {
  return db.players.find(player => player && player !== excludedPlayer &&
    samePlayerName(player.name, name)) || null;
}

function assignPlayerToTeam(playerId, teamName) {
  const player = (db.players || []).find(item => item.id === playerId);
  if (!player) return null;

  (db.teams || []).forEach(team => {
    team.players = (Array.isArray(team.players) ? team.players : [])
      .filter(id => id !== playerId);
  });

  const team = teamForReference(teamName);
  setPlayerTeam(player, team);
  if (!team) {
    player.soldPrice = 0;
    player.auctionBought = false;
    db.auction.soldPlayers = (db.auction.soldPlayers || []).filter(id => id !== playerId);
    db.auction.unsoldPlayers = (db.auction.unsoldPlayers || []).filter(id => id !== playerId);
    return player;
  }

  if (!Array.isArray(team.players)) team.players = [];
  if (!team.players.includes(playerId)) team.players.push(playerId);
  db.auction.unsoldPlayers = (db.auction.unsoldPlayers || []).filter(id => id !== playerId);
  return player;
}

function createPlayerRecord(data) {
  if (duplicatePlayerName(data.name)) {
    throw new Error(`A player named ${String(data.name || "").trim()} already exists.`);
  }
  const player = { id: uniqueRecordId(db.players), ...data };
  db.players.push(player);
  assignPlayerToTeam(player.id, data.team || "— None —");
  return player;
}

function normalizePlayerTeams() {
  const changedPlayerIds = new Set();
  let changed = false;
  if (!Array.isArray(db.players)) {
    db.players = [];
    changed = true;
  }
  if (!Array.isArray(db.teams)) {
    db.teams = [];
    changed = true;
  }
  if (!db.auction || typeof db.auction !== "object") {
    db.auction = structuredClone(defaultDB.auction);
    changed = true;
  }
  if (!Array.isArray(db.auction.soldPlayers)) {
    db.auction.soldPlayers = [];
    changed = true;
  }
  if (!Array.isArray(db.auction.unsoldPlayers)) {
    db.auction.unsoldPlayers = [];
    changed = true;
  }

  const originalTeamCount = db.teams.length;
  db.teams = db.teams.filter(team => team && typeof team === "object" && !isPlaceholderTeam(team));
  if (db.teams.length !== originalTeamCount) changed = true;
  const originalPlayerCount = db.players.length;
  db.players = db.players.filter(player => player && typeof player === "object");
  if (db.players.length !== originalPlayerCount) changed = true;

  const ensureUniqueIds = records => {
    const used = new Set();
    records.forEach(record => {
      if (!record || typeof record !== "object") return;
      let id = String(record.id == null ? "" : record.id).trim();
      if (!id || used.has(id)) {
        do { id = uid(); } while (used.has(id));
        record.id = id;
        changed = true;
      } else if (record.id !== id) {
        record.id = id;
        changed = true;
      }
      used.add(id);
    });
  };
  ensureUniqueIds(db.teams);
  ensureUniqueIds(db.players);

  db.players.forEach(player => {
    if (!player || typeof player !== "object") return;
    const previous = JSON.stringify(player);
    const assignedTeam = teamForReference(player.teamId) ||
      teamForReference(player.soldTo) || teamForReference(player.team);
    if (assignedTeam) {
      setPlayerTeam(player, assignedTeam);
    } else {
      player.teamId = "";
      player.team = "";
      player.soldTo = "";
    }

    if (JSON.stringify(player) !== previous) {
      changedPlayerIds.add(player.id);
      changed = true;
    }
  });

  db.teams.forEach(team => {
    if (!team || typeof team !== "object") return;
    const previous = JSON.stringify(team);
    const teamTournament = (Array.isArray(db.tournaments) ? db.tournaments : [])
      .find(tournament => String(tournament.id) ===
        String(team.tournamentId || team.tournament || "") ||
        normalizedTeamReference(tournament.name) ===
        normalizedTeamReference(team.tournament));
    if (teamTournament && String(team.tournamentId || "") !== String(teamTournament.id)) {
      team.tournamentId = String(teamTournament.id);
    }
    const expectedIds = [...new Set(getTeamSquad(team.name).map(player => player.id))];
    const currentIds = Array.isArray(team.players) ? team.players : [];
    const currentCounts = new Map();
    const expectedCounts = new Map();
    currentIds.forEach(id => currentCounts.set(id, (currentCounts.get(id) || 0) + 1));
    expectedIds.forEach(id => expectedCounts.set(id, (expectedCounts.get(id) || 0) + 1));
    const ids = new Set([...currentCounts.keys(), ...expectedCounts.keys()]);
    if (!Array.isArray(team.players) ||
        Array.from(ids).some(id => currentCounts.get(id) !== expectedCounts.get(id)) ||
        currentIds.some((id, index) => id !== expectedIds[index])) {
      ids.forEach(id => changedPlayerIds.add(id));
      team.players = expectedIds;
      changed = true;
    }
    if (JSON.stringify(team) !== previous) changed = true;
  });

  const beforeRoles = JSON.stringify(db.players.map(player => [
    player.id, player.captainFor, player.captainTeamId, player.captainTeamIds,
    player.iconFor, player.iconTeamId,
  ]));
  syncRolesFromTeams();
  if (beforeRoles !== JSON.stringify(db.players.map(player => [
    player.id, player.captainFor, player.captainTeamId, player.captainTeamIds,
    player.iconFor, player.iconTeamId,
  ]))) changed = true;
  db.teams.forEach(team => {
    const expectedIds = [...new Set(getTeamSquad(team.name).map(player => player.id))];
    if (JSON.stringify(team.players || []) !== JSON.stringify(expectedIds)) {
      team.players = expectedIds;
      changed = true;
    }
  });

  if (changed) {
    const changedPlayers = Array.from(changedPlayerIds).map(id => {
      const player = db.players.find(item => item && item.id === id);
      return player ? `${player.name || "Unnamed player"} (${id})` : id;
    });
    console.info("Player team cleanup updated:", changedPlayers);
    saveDB(db);
  }
  return changed;
}

function confirmPlayerMove(name, currentTeam, newTeam) {
  const message = `${name} is already in ${currentTeam}. Move to ${newTeam}?`;
  const dialog = document.createElement("dialog");
  dialog.className = "player-move-dialog";
  dialog.innerHTML = `
    <form method="dialog">
      <p>${esc(message)}</p>
      <div class="form-actions">
        <button class="btn btn-cancel" value="cancel">Cancel</button>
        <button class="btn btn-primary" value="move">Move</button>
      </div>
    </form>`;
  document.body.appendChild(dialog);
  if (typeof dialog.showModal !== "function") {
    dialog.remove();
    return Promise.resolve(window.confirm(message));
  }
  return new Promise(resolve => {
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue === "move");
      dialog.remove();
    }, { once: true });
    dialog.showModal();
  });
}

function confirmSlotSwap(slot, teamName) {
  const message = `Slot ${slot} is already used by ${teamName}`;
  const dialog = document.createElement("dialog");
  dialog.className = "player-move-dialog";
  dialog.innerHTML = `
    <form method="dialog">
      <p>${esc(message)}</p>
      <div class="form-actions">
        <button class="btn btn-cancel" value="cancel">Cancel</button>
        <button class="btn btn-primary" value="swap">Swap</button>
      </div>
    </form>`;
  document.body.appendChild(dialog);
  if (typeof dialog.showModal !== "function") {
    dialog.remove();
    return Promise.resolve(window.confirm(`${message}. Swap slots?`));
  }
  return new Promise(resolve => {
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue === "swap");
      dialog.remove();
    }, { once: true });
    dialog.showModal();
  });
}

/* Toast queue: one container under <body>, spring in, progress bar, quick exit.
   Toasts never stack or overlap and never delay the action that raised them. */
const toastQueue = [];
let toastActive = null;
let toastContainer = null;

function getToastContainer() {
  if (toastContainer && toastContainer.isConnected) return toastContainer;
  toastContainer = document.createElement("div");
  toastContainer.id = "app-toast-container";
  toastContainer.className = "app-toast-container";
  document.body.appendChild(toastContainer);
  return toastContainer;
}

function showToast(msg, options) {
  const opts = typeof options === "number" ? { duration: options } : (options || {});
  const text = String(msg == null ? "" : msg);
  // Collapse duplicate consecutive messages but always keep the newest.
  const last = toastQueue[toastQueue.length - 1] || toastActive;
  if (last && last.text === text && last.pending !== false) return;
  const duration = Number.isFinite(opts.duration) ? opts.duration
    : /sold/i.test(text) ? 4000 : 3000;
  toastQueue.push({ text, duration, kind: opts.kind || "" });
  if (toastActive) toastActive.exitEarly = true;
  else drainToastQueue();
}

function drainToastQueue() {
  if (toastActive || !toastQueue.length) return;
  const next = toastQueue.shift();
  const container = getToastContainer();
  const el = document.createElement("div");
  el.className = `app-toast show${next.kind ? ` is-${next.kind}` : ""}`;
  el.setAttribute("role", "status");
  const body = document.createElement("span");
  body.className = "app-toast-body";
  body.textContent = next.text;
  const bar = document.createElement("span");
  bar.className = "app-toast-bar";
  bar.style.animationDuration = `${next.duration}ms`;
  el.append(body, bar);
  container.appendChild(el);

  toastActive = { text: next.text, pending: false, el, exitEarly: false };
  let remaining = next.duration;
  let startedAt = Date.now();
  let timer = setTimeout(() => hide(), remaining);

  function pause() {
    clearTimeout(timer);
    remaining -= Date.now() - startedAt;
    el.classList.add("is-paused");
  }
  function resume() {
    startedAt = Date.now();
    timer = setTimeout(() => hide(), Math.max(400, remaining));
    el.classList.remove("is-paused");
  }
  el.addEventListener("pointerenter", pause);
  el.addEventListener("pointerleave", resume);

  const poll = setInterval(() => {
    // A newer toast arrived: leave quickly (120ms) so the next one can enter.
    if (toastActive && toastActive.exitEarly) hide(true);
  }, 80);

  function hide(quick) {
    clearTimeout(timer);
    clearInterval(poll);
    if (toastActive && toastActive.el === el) toastActive = null;
    el.classList.remove("show");
    el.classList.toggle("is-exiting", !!quick);
    const done = () => { el.remove(); drainToastQueue(); };
    el.addEventListener("transitionend", done, { once: true });
    setTimeout(done, quick ? 160 : 260);
  }
}

// Smoothly roll a number from its current value to a new one (200ms).
function animateNumber(el, value) {
  if (!el) return;
  const target = Number(value);
  if (!Number.isFinite(target)) { el.textContent = String(value ?? ""); return; }
  const from = Number(el.dataset.rollValue);
  const previous = Number.isFinite(from) ? from : target;
  el.dataset.rollValue = String(target);
  if (previous === target || prefersReducedMotion()) { el.textContent = String(target); return; }
  const startedAt = performance.now();
  const duration = 200;
  const step = now => {
    const p = Math.min(1, (now - startedAt) / duration);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = String(Math.round(previous + (target - previous) * eased));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

let reducedMotionQuery = null;
function prefersReducedMotion() {
  if (!reducedMotionQuery && typeof window.matchMedia === "function") {
    reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  }
  return !!(reducedMotionQuery && reducedMotionQuery.matches);
}

const celebrationLayer = document.getElementById("celebration-layer");
const celebrationSoundButton = document.querySelector("[data-celebration-sound]");
const seenCelebrationByMatch = new Map();
const activeCelebrationSources = new Set();
let celebrationAudioContext = null;
let celebrationSoundMuted = true;
let celebrationCleanupTimer = null;

function updateCelebrationSoundButton() {
  if (!celebrationSoundButton) return;
  const action = celebrationSoundMuted ? "Unmute" : "Mute";
  celebrationSoundButton.dataset.muted = String(celebrationSoundMuted);
  celebrationSoundButton.setAttribute("aria-label", `${action} celebration sound`);
  celebrationSoundButton.setAttribute("title", `${action} celebration sound`);
  celebrationSoundButton.setAttribute("aria-pressed", String(celebrationSoundMuted));
}

function unlockCelebrationAudio() {
  if (celebrationAudioContext) {
    try {
      if (celebrationAudioContext.state === "suspended") {
        celebrationAudioContext.resume().catch(() => {});
      }
    } catch {}
    return;
  }
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;
  try {
    celebrationAudioContext = new AudioContextClass();
    celebrationAudioContext.resume().catch(() => {});
  } catch {
    celebrationAudioContext = null;
  }
}

function initializeCelebrationAudio() {
  if (!celebrationSoundButton) return;
  const mode = celebrationSoundButton.dataset.celebrationSound || "score";
  const preferenceKey = `kclwind_celebration_muted_${mode}`;
  let savedPreference = null;
  try { savedPreference = localStorage.getItem(preferenceKey); } catch {}
  celebrationSoundMuted = savedPreference === null
    ? mode === "live" || session.role !== "admin"
    : savedPreference === "1";
  updateCelebrationSoundButton();

  celebrationSoundButton.addEventListener("click", () => {
    celebrationSoundMuted = !celebrationSoundMuted;
    try { localStorage.setItem(preferenceKey, celebrationSoundMuted ? "1" : "0"); } catch {}
    updateCelebrationSoundButton();
    if (celebrationSoundMuted) stopCelebrationAudio();
    else unlockCelebrationAudio();
  });
  document.addEventListener("pointerdown", unlockCelebrationAudio, { once: true, capture: true });
  document.addEventListener("click", unlockCelebrationAudio, { once: true, capture: true });
}

function trackCelebrationSource(source) {
  activeCelebrationSources.add(source);
  source.addEventListener("ended", () => {
    activeCelebrationSources.delete(source);
    try { source.disconnect(); } catch {}
  }, { once: true });
}

function stopCelebrationAudio() {
  activeCelebrationSources.forEach(source => {
    try { source.stop(); } catch {}
    try { source.disconnect(); } catch {}
  });
  activeCelebrationSources.clear();
}

function playNoiseCheer(duration, volume, delay, frequencyStart, frequencyEnd, filterType = "bandpass") {
  const context = celebrationAudioContext;
  if (!context) return;
  try {
    const now = context.currentTime + delay;
    const buffer = context.createBuffer(1, Math.ceil(context.sampleRate * duration), context.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    const gain = context.createGain();
    source.buffer = buffer;
    filter.type = filterType;
    filter.frequency.setValueAtTime(frequencyStart, now);
    filter.frequency.linearRampToValueAtTime(frequencyEnd, now + duration);
    filter.Q.value = 0.7;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(volume, now + Math.min(0.9, duration * 0.3));
    gain.gain.setValueAtTime(volume * 0.72, now + duration * 0.72);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    source.connect(filter).connect(gain).connect(context.destination);
    trackCelebrationSource(source);
    source.start(now);
    source.stop(now + duration);
  } catch {}
}

function playTone(startFrequency, endFrequency, duration, volume, delay = 0, wave = "triangle") {
  const context = celebrationAudioContext;
  if (!context) return;
  try {
    const now = context.currentTime + delay;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = wave;
    oscillator.frequency.setValueAtTime(startFrequency, now);
    if (startFrequency > 0 && endFrequency > 0) {
      oscillator.frequency.exponentialRampToValueAtTime(endFrequency, now + duration);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(volume, now + Math.min(0.015, duration * 0.2));
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    oscillator.connect(gain).connect(context.destination);
    trackCelebrationSource(oscillator);
    oscillator.start(now);
    oscillator.stop(now + duration + 0.01);
  } catch {}
}

function playBatHit(delay = 0) {
  playTone(175, 62, 0.14, 0.13, delay);
  playNoiseCheer(0.07, 0.065, delay, 1500, 360, "lowpass");
}

function playClaps(delay, count, volume) {
  for (let i = 0; i < count; i++) {
    playNoiseCheer(0.085, volume, delay + i * 0.17, 2600, 750, "highpass");
  }
}

function playFireworkPop(delay) {
  playNoiseCheer(0.13, 0.055, delay, 2400, 650, "highpass");
  playTone(820, 190, 0.16, 0.035, delay, "sine");
}

function playWicketClack(delay = 1.32) {
  playTone(1550, 240, 0.11, 0.12, delay, "square");
  playNoiseCheer(0.1, 0.07, delay, 2800, 600, "highpass");
}

function playCelebrationSound(type) {
  if (celebrationSoundMuted || !celebrationAudioContext) return;
  try {
    if (celebrationAudioContext.state === "suspended") {
      celebrationAudioContext.resume().catch(() => {});
    }
    if (type === "four") {
      playBatHit();
      playNoiseCheer(3, 0.095, 1.35, 430, 1450);
      playClaps(1.48, 4, 0.04);
    } else if (type === "six") {
      playBatHit();
      playNoiseCheer(1.35, 0.05, 0.12, 180, 1500, "bandpass");
      playNoiseCheer(4.5, 0.12, 1.4, 390, 1750);
      playTone(165, 360, 2.8, 0.035, 1.35, "sine");
      [1.55, 2.1, 2.65, 3.2].forEach(playFireworkPop);
      playClaps(1.5, 4, 0.035);
    } else if (type === "wicket") {
      playWicketClack();
      playNoiseCheer(2.5, 0.1, 1.4, 920, 430);
      playTone(190, 72, 1.6, 0.055, 2.15, "sine");
    }
  } catch {}
}

function wicketLabel(type) {
  const labels = {
    bowled: "Bowled",
    caught: "Caught",
    stumped: "Stumped",
    "run out": "Run out",
    other: "Other",
  };
  return labels[String(type || "other").toLowerCase()] || "Other";
}

function celebrationBallSvg(className = "celebration-ball") {
  return `<svg class="${className}" width="44" height="44" viewBox="0 0 44 44" aria-hidden="true">
    <circle cx="22" cy="22" r="20" fill="#c91f35"/>
    <path d="M10 3c6 6 9 12 12 19s6 13 12 19M5 11c7 6 11 12 14 19s7 11 14 14" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/>
    <path d="M14 2c6 6 9 12 12 19s6 13 13 20M3 15c7 6 11 12 15 19s8 9 14 12" fill="none" stroke="#fff" stroke-width="1.2" stroke-linecap="round" opacity=".72"/>
  </svg>`;
}

function celebrationBallFlight() {
  const ghosts = Array.from({ length: 6 }, (_, index) => {
    const trailIndex = index + 1;
    return `<span class="celebration-ball-ghost" style="--trail-x:${trailIndex * 4}px;--trail-y:${trailIndex * 6}px;--trail-scale:${(1 - trailIndex * 0.055).toFixed(2)};--trail-opacity:${(0.38 - trailIndex * 0.045).toFixed(3)}">${celebrationBallSvg()}</span>`;
  }).join("");
  return `<div class="celebration-ball-flight" aria-hidden="true">${ghosts}${celebrationBallSvg()}</div>`;
}

function celebrationParticles(type, count) {
  const colors = type === "four" ? ["#3b82f6", "#dbeafe", "#ffffff"]
    : type === "six" ? ["#f5c542", "#f59e0b", "#ef4444", "#ffffff"]
    : ["#c91f35", "#ef4444", "#fecaca", "#ffffff"];
  return Array.from({ length: count }, (_, index) => {
    const angle = (Math.PI * 2 * index) / count;
    const distance = 48 + (index % 6) * 16;
    const color = colors[index % colors.length];
    return `<i class="celebration-particle" style="left:0;top:0;width:8px;height:8px;--dx:${(Math.cos(angle) * distance).toFixed(1)}px;--dy:${(Math.sin(angle) * distance).toFixed(1)}px;--particle-color:${color};--particle-delay:${(index % 5) * 0.018}s"></i>`;
  }).join("");
}

function celebrationConfetti(type) {
  const mobile = window.matchMedia && window.matchMedia("(max-width: 700px)").matches;
  const count = mobile ? 40 : 60;
  const colors = type === "four" ? ["#ffffff", "#bfdbfe", "#60a5fa"]
    : type === "six" ? ["#f5c542", "#fbbf24", "#ef4444", "#ffffff"]
    : ["#ef4444", "#fecaca", "#ffffff"];
  return Array.from({ length: count }, (_, index) => {
    const left = (index * 47 + (index % 7) * 9) % 100;
    const delay = (index % 14) * 0.05;
    const sway = ((index % 9) - 4) * 18;
    const shape = type === "six" && index % 4 === 0 ? " streamer" : "";
    const width = shape ? 5 : 8;
    const height = shape ? 28 : 14;
    return `<i class="celebration-confetti${shape}" style="left:${left}%;top:-20px;width:${width}px;height:${height}px;--confetti-delay:${delay}s;--confetti-sway:${sway}px;--confetti-color:${colors[index % colors.length]}"></i>`;
  }).join("");
}

function celebrationFireworks() {
  const mobile = window.matchMedia && window.matchMedia("(max-width: 700px)").matches;
  const sparkCount = mobile ? 8 : 24;
  const colors = ["#f5c542", "#fbbf24", "#ef4444", "#ffffff"];
  return Array.from({ length: 5 }, (_, burstIndex) => {
    const left = 8 + Math.random() * 84;
    const top = 8 + Math.random() * 38;
    const sparks = Array.from({ length: sparkCount }, (_, sparkIndex) => {
      const angle = (Math.PI * 2 * sparkIndex) / sparkCount;
      const distance = 38 + Math.random() * 62;
      const color = colors[Math.floor(Math.random() * colors.length)];
      return `<i class="celebration-firework-spark" style="left:0;top:0;width:7px;height:7px;--dx:${(Math.cos(angle) * distance).toFixed(1)}px;--dy:${(Math.sin(angle) * distance).toFixed(1)}px;--particle-color:${color};--spark-delay:${(sparkIndex % 4) * 0.025}s"></i>`;
    }).join("");
    return `<div class="celebration-firework" aria-hidden="true" style="left:${left.toFixed(2)}%;top:${top.toFixed(2)}%;--firework-delay:${(burstIndex * 0.4).toFixed(1)}s">${sparks}</div>`;
  }).join("");
}

function celebrationWicketArt(wicketType) {
  const type = wicketLabel(wicketType).toLowerCase();
  if (type === "caught") {
    return `<svg class="celebration-wicket-art celebration-caught-art" width="190" height="150" viewBox="0 0 190 150" aria-hidden="true">
      <circle class="celebration-catch-ring" cx="95" cy="83" r="46" fill="none" stroke="#fecaca" stroke-width="4"/>
      <path class="celebration-glove" d="M61 91 67 62c1-5 8-5 9 1l2 14 4-36c1-6 9-5 9 1v34l4-45c1-6 9-5 9 1v44l5-35c1-6 9-4 8 2l-4 48c-2 17-13 28-29 28H77c-12 0-19-9-16-28z" fill="#fecaca" stroke="#fff" stroke-width="3" stroke-linejoin="round"/>
      <circle class="celebration-catch-ball" cx="96" cy="12" r="11" fill="#c91f35" stroke="#fff" stroke-width="2"/>
    </svg>`;
  }
  if (type === "stumped") {
    return `<svg class="celebration-wicket-art celebration-stumped-art" width="190" height="150" viewBox="0 0 190 150" aria-hidden="true">
      <path class="celebration-glove" d="M42 107 47 79c1-5 8-5 9 1l2 13 4-32c1-6 9-5 9 1v30l4-39c1-6 9-5 9 1v38l5-29c1-6 9-4 8 2l-4 39c-2 15-12 24-27 24H57c-11 0-17-8-15-21z" fill="#fecaca" stroke="#fff" stroke-width="3" stroke-linejoin="round"/>
      <g class="celebration-stumped-bails" fill="#fff">
        <rect x="108" y="48" width="33" height="6" rx="3"/><rect x="112" y="58" width="33" height="6" rx="3"/>
      </g>
      <circle cx="126" cy="91" r="10" fill="#c91f35" stroke="#fff" stroke-width="2"/>
    </svg>`;
  }
  return `<svg class="celebration-wicket-art celebration-stumps-art${type === "run out" ? " run-out-art" : ""}" width="200" height="160" viewBox="0 0 200 160" aria-hidden="true">
    <g class="celebration-stumps">
      <rect x="67" y="46" width="10" height="89" rx="3"/><rect x="95" y="46" width="10" height="89" rx="3"/><rect x="123" y="46" width="10" height="89" rx="3"/>
    </g>
    <g class="celebration-bails">
      <rect x="61" y="36" width="39" height="7" rx="3"/><rect x="100" y="36" width="39" height="7" rx="3"/>
    </g>
    <circle class="celebration-wicket-hit" cx="103" cy="24" r="11" fill="#c91f35" stroke="#fff" stroke-width="2"/>
  </svg>`;
}

function celebrationBatter(value) {
  if (!value) return { name: "", score: "" };
  if (typeof value === "string") return { name: value, score: "" };
  const name = String(value.name || value.batter || "");
  const score = value.score || (value.runs != null && value.balls != null
    ? `${value.runs} (${value.balls})` : "");
  return { name, score };
}

function celebrationMarkup(type, details = {}) {
  const reducedMotion = window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const batter = celebrationBatter(details.batter);
  const title = type === "four" ? "4" : type === "six" ? "6" : "WICKET!";
  const subtitle = type === "four" ? "FOUR!" : type === "six" ? "SIX!" : wicketLabel(details.wicketType);
  const particleCount = type === "wicket" ? 30 : type === "four" ? 24 : 0;
  const emojis = type === "four" ? ["👏", "👏", "👏", "🙌", "👏", "🙌"]
    : type === "six" ? ["🔥", "🎉", "🏆", "🔥", "🎉", "🏆"]
    : [];
  const floatingEmojis = emojis.map((emoji, index) => `<span class="celebration-emoji" aria-hidden="true" style="left:${8 + ((index * 17) % 84)}%;--emoji-delay:${(index % 5) * 0.18}s">${emoji}</span>`).join("");
  const stars = type === "six" ? Array.from({ length: 8 }, (_, index) => `<span class="celebration-star" aria-hidden="true" style="left:${7 + ((index * 23) % 86)}%;top:${12 + ((index * 19) % 70)}%;--star-delay:${(index % 4) * 0.24}s">✦</span>`).join("") : "";
  const batterDetails = type === "wicket" && batter.name
    ? `<div class="celebration-batter-chip">${esc(batter.name)} is OUT</div>${batter.score ? `<div class="celebration-batter-score">${esc(batter.score)}</div>` : ""}`
    : "";
  const wicketArt = type === "wicket" ? celebrationWicketArt(details.wicketType) : "";
  let effects = "";
  if (!reducedMotion) {
    const confetti = type === "four" || type === "six" ? celebrationConfetti(type) : "";
    const fireworks = type === "six" ? celebrationFireworks() : "";
    const beams = type === "four" ? `<div class="celebration-beams" aria-hidden="true"><i></i><i></i></div>` : "";
    const rope = type === "four" ? `<div class="celebration-rope" aria-hidden="true"><i></i><i></i><i></i></div>` : "";
    const cornerLights = type === "wicket" ? `<div class="celebration-alert-lights" aria-hidden="true"><i></i><i></i><i></i><i></i></div><div class="celebration-vignette" aria-hidden="true"></div>` : "";
    const burst = `<div class="celebration-burst" aria-hidden="true"><i class="celebration-shockwave"></i><i class="celebration-shockwave second"></i>${celebrationParticles(type, particleCount)}</div>`;
    effects = `<div class="celebration-background" aria-hidden="true"></div>
      <div class="celebration-flash" aria-hidden="true"></div>
      ${beams}${rope}${cornerLights}${confetti}${floatingEmojis}${stars}${fireworks}${burst}
      ${celebrationBallFlight()}
      `;
  }
  return `<button type="button" class="celebration-skip" aria-label="Skip celebration">Skip</button>
    <div class="celebration-stage">${effects}</div>
    <div class="celebration-result">
      <div class="celebration-banner">
        ${wicketArt}
        <div class="celebration-word">${title}</div>
        <div class="celebration-subtitle">${subtitle}</div>
        ${batterDetails}
      </div>
    </div>`;
}

function cancelCelebration() {
  if (celebrationCleanupTimer) clearTimeout(celebrationCleanupTimer);
  celebrationCleanupTimer = null;
  stopCelebrationAudio();
  if (!celebrationLayer) return;
  celebrationLayer.classList.remove("is-active");
  celebrationLayer.removeAttribute("data-type");
  celebrationLayer.setAttribute("aria-hidden", "true");
  celebrationLayer.innerHTML = "";
}

function showCelebration(type, details = {}) {
  if (!celebrationLayer || !["four", "six", "wicket"].includes(type)) return;
  cancelCelebration();
  celebrationLayer.dataset.type = type;
  celebrationLayer.innerHTML = celebrationMarkup(type, details);
  celebrationLayer.setAttribute("aria-hidden", "false");
  celebrationLayer.classList.add("is-active");
  celebrationLayer.querySelector(".celebration-skip")?.addEventListener("click", cancelCelebration);
  playCelebrationSound(type);
  const reducedMotion = window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const duration = reducedMotion ? 3000 : type === "six" ? 7000 : 6000;
  celebrationCleanupTimer = setTimeout(cancelCelebration, duration);
}

function initializeCelebrationSync() {
  seenCelebrationByMatch.clear();
  (db.matches || []).forEach(match => {
    const ts = Number(match.lastBall && match.lastBall.ts) || 0;
    if (match.id && ts) seenCelebrationByMatch.set(match.id, ts);
  });
}

function observeMatchCelebrations(matches) {
  (matches || []).forEach(match => {
    const lastBall = match && match.lastBall;
    const ts = Number(lastBall && lastBall.ts) || 0;
    if (!match || !match.id || !ts || ts <= (seenCelebrationByMatch.get(match.id) || 0)) return;
    seenCelebrationByMatch.set(match.id, ts);
    if (Date.now() - ts > 8000) return;
    if (["four", "six", "wicket"].includes(lastBall.type)) {
      showCelebration(lastBall.type, { wicketType: lastBall.wicketType, batter: lastBall.batter });
    } else if (lastBall.type === "cancel") {
      cancelCelebration();
    }
  });
}

const fmtDT = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(d) ? "—" : d.toLocaleString(undefined, {
    dateStyle: "medium", timeStyle: "short",
  });
};
const toLocalInput = (iso) => {
  if (!iso) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(iso))) return `${iso}T00:00`;
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/* ---------- Tournament & Auction sections ---------- */

function getTournamentRegistrationUrl(tournament) {
  const url = new URL("register.html", window.location.href);
  url.searchParams.set("t", String(tournament.slug || ""));
  return url.href;
}

function renderTournamentCards() {
  const list = document.getElementById("tournaments-list");
  if (!list) return;
  const canManage = session && session.role === "admin";
  list.replaceChildren();
  if (!db.tournaments.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No tournaments have been added yet.";
    list.appendChild(empty);
    return;
  }

  db.tournaments.forEach(tournament => {
    const card = document.createElement("article");
    card.className = "tournament-card";
    card.dataset.tournamentId = String(tournament.id);

    const header = document.createElement("div");
    header.className = "tournament-card-head";
    const title = document.createElement("h3");
    title.textContent = tournament.name || "Untitled tournament";
    const status = document.createElement("span");
    status.className = `tournament-status-badge ${tournament.active ? "is-open" : "is-closed"}`;
    status.textContent = tournament.active ? "Open for registration" : "Registration closed";
    header.append(title, status);
    card.appendChild(header);

    const details = document.createElement("dl");
    details.className = "tournament-card-details";
    [
      ["Ground", tournament.ground],
      ["Date & Time", tournament.datetime ? fmtDT(tournament.datetime) : ""],
      ["Registration Fees", tournament.registrationFees],
      ["Auction Date", tournament.auctionDate ? fmtDT(tournament.auctionDate) : ""],
      ["Additional Note", tournament.note],
    ].forEach(([labelText, valueText]) => {
      const row = document.createElement("div");
      const label = document.createElement("dt");
      label.textContent = labelText;
      const value = document.createElement("dd");
      value.textContent = valueText || "—";
      row.append(label, value);
      details.appendChild(row);
    });
    card.appendChild(details);

    const registrationLink = getTournamentRegistrationUrl(tournament);
    const linkPanel = document.createElement("div");
    linkPanel.className = `tournament-registration-link${tournament.active ? "" : " is-closed"}`;
    const linkLabel = document.createElement("span");
    linkLabel.className = "tournament-registration-link-label";
    linkLabel.textContent = "Registration link";
    const linkUrl = document.createElement("span");
    linkUrl.className = "tournament-registration-link-url";
    linkUrl.textContent = registrationLink;
    const linkActions = document.createElement("div");
    linkActions.className = "tournament-registration-link-actions";
    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.className = "btn btn-edit";
    copyButton.textContent = "Copy";
    copyButton.dataset.registrationLinkCopy = registrationLink;
    linkActions.appendChild(copyButton);
    let linkEditor = null;
    if (canManage) {
      const editLinkButton = document.createElement("button");
      editLinkButton.type = "button";
      editLinkButton.className = "btn btn-edit";
      editLinkButton.textContent = "Edit";
      editLinkButton.dataset.registrationLinkEdit = "";
      linkActions.appendChild(editLinkButton);
      linkEditor = document.createElement("form");
      linkEditor.className = "tournament-registration-link-editor hidden";
      linkEditor.noValidate = true;
      linkEditor.dataset.registrationLinkEditor = "";
      const slugLabel = document.createElement("label");
      slugLabel.textContent = "Registration Link Name";
      const slugInput = document.createElement("input");
      slugInput.type = "text";
      slugInput.maxLength = 100;
      slugInput.required = true;
      slugInput.autocomplete = "off";
      slugInput.value = tournament.slug || "";
      slugInput.dataset.registrationLinkSlug = "";
      slugLabel.appendChild(slugInput);
      const slugError = document.createElement("span");
      slugError.className = "tournament-slug-error";
      slugError.dataset.registrationLinkError = "";
      slugError.setAttribute("aria-live", "polite");
      const editorActions = document.createElement("div");
      editorActions.className = "tournament-registration-link-editor-actions";
      const saveLinkButton = document.createElement("button");
      saveLinkButton.type = "submit";
      saveLinkButton.className = "btn btn-primary";
      saveLinkButton.textContent = "Save Link";
      const cancelLinkButton = document.createElement("button");
      cancelLinkButton.type = "button";
      cancelLinkButton.className = "btn btn-cancel";
      cancelLinkButton.textContent = "Cancel";
      cancelLinkButton.dataset.registrationLinkCancel = "";
      editorActions.append(saveLinkButton, cancelLinkButton);
      linkEditor.append(slugLabel, slugError, editorActions);
    } else {
      const openLink = document.createElement("a");
      openLink.className = "btn btn-edit";
      openLink.href = registrationLink;
      openLink.target = "_blank";
      openLink.rel = "noopener noreferrer";
      openLink.textContent = "Open";
      linkActions.appendChild(openLink);
    }
    linkPanel.append(linkLabel, linkUrl, linkActions);
    if (linkEditor) linkPanel.appendChild(linkEditor);
    if (!tournament.active) {
      const closedNote = document.createElement("small");
      closedNote.className = "tournament-registration-closed-note";
      closedNote.textContent = "Closed: players will see 'Registration is closed'.";
      linkPanel.appendChild(closedNote);
    }
    card.appendChild(linkPanel);

    if (canManage) {
      const actions = document.createElement("div");
      actions.className = "tournament-card-actions";
      const toggleLabel = document.createElement("label");
      toggleLabel.className = "tournament-active-control";
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.role = "switch";
      toggle.checked = tournament.active === true;
      toggle.disabled = tournamentOperationBusy || tournamentRegistrationStateLoading;
      toggle.setAttribute("aria-label", `Open ${tournament.name || "tournament"} for registration`);
      toggle.dataset.tournamentActive = "";
      toggleLabel.append(toggle, document.createTextNode("Open for registration"));

      const buttons = document.createElement("div");
      buttons.className = "tournament-card-buttons";
      [["edit", "Edit", "btn-edit"], ["delete", "Delete", "btn-cancel"]].forEach(([action, text, className]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = `btn ${className}`;
        button.textContent = text;
        button.dataset.tournamentAction = action;
        button.disabled = tournamentOperationBusy;
        buttons.appendChild(button);
      });
      actions.append(toggleLabel, buttons);
      card.appendChild(actions);
    }
    list.appendChild(card);
  });
}

let tournamentOperationBusy = false;

function bindTournamentsPage() {
  const list = document.getElementById("tournaments-list");
  const form = document.getElementById("tournament-form");
  const addButton = document.getElementById("add-tournament");
  const cancelButton = document.getElementById("cancel-tournament");
  const message = document.getElementById("tournament-message");
  if (!list || !form || !addButton || !cancelButton || !message) return;

  const canManage = session && session.role === "admin";
  addButton.classList.toggle("hidden", !canManage);
  let editingTournamentId = "";

  const setMessage = (text, kind = "") => {
    message.textContent = text;
    message.className = `tournament-message${kind ? ` is-${kind}` : ""}`;
  };
  const closeForm = () => {
    editingTournamentId = "";
    form.elements.slug.setCustomValidity("");
    document.getElementById("tournament-slug-error").textContent = "";
    form.reset();
    form.classList.add("hidden");
    list.classList.remove("hidden");
    addButton.classList.toggle("hidden", !canManage);
  };
  const openForm = tournament => {
    if (!canManage || tournamentOperationBusy) return;
    form.reset();
    editingTournamentId = tournament ? String(tournament.id) : "";
    form.elements.name.value = tournament?.name || "";
    form.elements.slug.value = tournament?.slug ||
      uniqueTournamentSlug(tournament?.name || "", db.tournaments, tournament?.id || "");
    form.elements.ground.value = tournament?.ground || "";
    form.elements.datetime.value = toLocalInput(tournament?.datetime || "");
    form.elements.registrationFees.value = tournament?.registrationFees || "";
    form.elements.auctionDate.value = toLocalInput(tournament?.auctionDate || "");
    form.elements.note.value = tournament?.note || "";
    form.elements.slug.dataset.edited = tournament ? "true" : "false";
    validateSlug();
    form.querySelector('[type="submit"]').textContent = tournament ? "Save Changes" : "Save Tournament";
    form.classList.remove("hidden");
    list.classList.add("hidden");
    addButton.classList.add("hidden");
    setMessage("");
    form.elements.name.focus();
  };

  const validateSlug = () => {
    const slugInput = form.elements.slug;
    const errorEl = document.getElementById("tournament-slug-error");
    const error = getTournamentSlugError(slugInput.value, db.tournaments, editingTournamentId);
    slugInput.setCustomValidity(error);
    errorEl.textContent = error;
    return !error;
  };

  form.elements.name.addEventListener("input", () => {
    if (form.elements.slug.dataset.edited !== "true") {
      form.elements.slug.value = uniqueTournamentSlug(
        form.elements.name.value, db.tournaments, editingTournamentId
      );
    }
    validateSlug();
  });
  form.elements.slug.addEventListener("input", () => {
    form.elements.slug.dataset.edited = "true";
    validateSlug();
  });

  addButton.addEventListener("click", () => openForm(null));
  cancelButton.addEventListener("click", closeForm);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!canManage || tournamentOperationBusy) return;
    if (!validateSlug()) {
      form.elements.slug.focus();
      return;
    }
    const formData = new FormData(form);
    const existing = db.tournaments.find(tournament => String(tournament.id) === editingTournamentId);
    const toISO = value => value ? new Date(value).toISOString() : "";
    const tournament = {
      id: existing ? existing.id : uid(),
      name: String(formData.get("name") || "").trim(),
      slug: String(formData.get("slug") || "").trim(),
      ground: String(formData.get("ground") || "").trim(),
      datetime: toISO(formData.get("datetime")),
      registrationFees: String(formData.get("registrationFees") || "").trim(),
      auctionDate: toISO(formData.get("auctionDate")),
      note: String(formData.get("note") || "").trim(),
      active: existing ? existing.active === true : db.tournaments.length === 0,
    };

    tournamentOperationBusy = true;
    renderTournamentCards();
    form.querySelector('[type="submit"]').disabled = true;
    try {
      await syncPublicTournaments([tournament]);
      db.tournaments = existing
        ? db.tournaments.map(item => String(item.id) === editingTournamentId ? tournament : item)
        : [...db.tournaments, tournament];
      db.tournament = db.tournaments[0] || structuredClone(defaultDB.tournament);
      saveDB(db);
      closeForm();
      renderTournamentCards();
      setMessage(existing ? "Tournament updated." : "Tournament added.", "success");
    } catch (error) {
      setMessage(`Could not save tournament: ${error.message || "Please retry."}`, "error");
    } finally {
      tournamentOperationBusy = false;
      form.querySelector('[type="submit"]').disabled = false;
      renderTournamentCards();
    }
  });

  list.addEventListener("click", async event => {
    const copyButton = event.target.closest("[data-registration-link-copy]");
    if (copyButton) {
      const url = copyButton.dataset.registrationLinkCopy;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(url);
        } else {
          const input = document.createElement("textarea");
          input.value = url;
          input.style.position = "fixed";
          input.style.opacity = "0";
          document.body.appendChild(input);
          input.select();
          const copied = document.execCommand("copy");
          input.remove();
          if (!copied) throw new Error("Copy is unavailable in this browser.");
        }
        setMessage("Registration link copied.", "success");
      } catch (error) {
        setMessage(`Could not copy the registration link: ${error.message || "Please copy it manually."}`, "error");
      }
      return;
    }
    const editLinkButton = event.target.closest("[data-registration-link-edit]");
    if (editLinkButton && canManage && !tournamentOperationBusy) {
      const card = editLinkButton.closest("[data-tournament-id]");
      const editor = card && card.querySelector("[data-registration-link-editor]");
      if (editor) {
        const input = editor.querySelector("[data-registration-link-slug]");
        const error = editor.querySelector("[data-registration-link-error]");
        input.setCustomValidity("");
        error.textContent = "";
        editor.classList.remove("hidden");
        input.focus();
        input.select();
      }
      return;
    }
    const cancelLinkButton = event.target.closest("[data-registration-link-cancel]");
    if (cancelLinkButton) {
      const editor = cancelLinkButton.closest("[data-registration-link-editor]");
      if (editor) editor.classList.add("hidden");
      return;
    }
    const button = event.target.closest("[data-tournament-action]");
    if (!button || !canManage || tournamentOperationBusy) return;
    const card = button.closest("[data-tournament-id]");
    const tournament = card && db.tournaments.find(item => String(item.id) === card.dataset.tournamentId);
    if (!tournament) return;
    if (button.dataset.tournamentAction === "edit") {
      openForm(tournament);
      return;
    }
    if (button.dataset.tournamentAction !== "delete" ||
        !window.confirm(`Delete "${tournament.name || "this tournament"}"?`)) return;

    tournamentOperationBusy = true;
    renderTournamentCards();
    try {
      await deletePublicTournament(tournament.id);
      db.tournaments = db.tournaments.filter(item => String(item.id) !== String(tournament.id));
      db.tournament = db.tournaments[0] || structuredClone(defaultDB.tournament);
      saveDB(db);
      renderTournamentCards();
      setMessage("Tournament deleted.", "success");
    } catch (error) {
      setMessage(`Could not delete tournament: ${error.message || "Please retry."}`, "error");
    } finally {
      tournamentOperationBusy = false;
      renderTournamentCards();
    }
  });

  list.addEventListener("input", event => {
    const input = event.target.closest("[data-registration-link-slug]");
    if (!input) return;
    const card = input.closest("[data-tournament-id]");
    const tournament = card && db.tournaments.find(item =>
      String(item.id) === card.dataset.tournamentId);
    const error = getTournamentSlugError(input.value, db.tournaments, tournament?.id || "");
    input.setCustomValidity(error);
    const errorElement = card && card.querySelector("[data-registration-link-error]");
    if (errorElement) errorElement.textContent = error;
  });

  list.addEventListener("submit", async event => {
    const editor = event.target.closest("[data-registration-link-editor]");
    if (!editor) return;
    event.preventDefault();
    if (!canManage || tournamentOperationBusy) return;

    const card = editor.closest("[data-tournament-id]");
    const tournament = card && db.tournaments.find(item =>
      String(item.id) === card.dataset.tournamentId);
    const input = editor.querySelector("[data-registration-link-slug]");
    const errorElement = editor.querySelector("[data-registration-link-error]");
    const slug = String(input.value || "").trim();
    const error = getTournamentSlugError(slug, db.tournaments, tournament?.id || "");
    input.setCustomValidity(error);
    errorElement.textContent = error;
    if (!tournament || error) {
      input.focus();
      return;
    }
    if (slug === String(tournament.slug || "")) {
      editor.classList.add("hidden");
      return;
    }

    const updatedTournament = { ...tournament, slug };
    const saveButton = editor.querySelector('[type="submit"]');
    let saved = false;
    tournamentOperationBusy = true;
    input.disabled = true;
    saveButton.disabled = true;
    try {
      await syncPublicTournaments([updatedTournament]);
      db.tournaments = db.tournaments.map(item =>
        String(item.id) === String(updatedTournament.id) ? updatedTournament : item);
      db.tournament = db.tournaments[0] || structuredClone(defaultDB.tournament);
      saveDB(db);
      setMessage("Registration link updated.", "success");
      saved = true;
    } catch (error) {
      errorElement.textContent = `Could not save registration link: ${error.message || "Please retry."}`;
      setMessage("Could not save registration link. Please retry.", "error");
    } finally {
      tournamentOperationBusy = false;
      if (saved) {
        renderTournamentCards();
      } else {
        input.disabled = false;
        saveButton.disabled = false;
      }
    }
  });

  list.addEventListener("change", async event => {
    const toggle = event.target.closest("[data-tournament-active]");
    if (!toggle || !canManage || tournamentOperationBusy) return;
    const card = toggle.closest("[data-tournament-id]");
    const selected = card && db.tournaments.find(item => String(item.id) === card.dataset.tournamentId);
    if (!selected) return;

    const shouldActivate = toggle.checked;
    if (selected.active && !shouldActivate &&
        !window.confirm(`Close registration for "${selected.name || "this tournament"}"?`)) {
      toggle.checked = true;
      return;
    }

    tournamentOperationBusy = true;
    toggle.disabled = true;
    setMessage("");
    try {
      await setTournamentRegistration(selected.id, shouldActivate);
      const current = db.tournaments.find(item => String(item.id) === String(selected.id));
      setMessage(current && current.active
        ? "Registration opened for this tournament."
        : "Registration closed for this tournament.", "success");
    } catch (error) {
      setMessage(`Could not update registration status: ${error.message || "Please retry."}`, "error");
    } finally {
      tournamentOperationBusy = false;
      renderTournamentCards();
    }
  });

  window.__renderTournamentCards = renderTournamentCards;
  renderTournamentCards();
}

function renderDetails(section, dbKey, data) {
  const view = document.getElementById(`${section}-view`);
  if (!view) return;
  view.querySelectorAll(".value").forEach(el => {
    const f = el.dataset.field;
    const v = data[f];
    el.textContent = f === "datetime"
      ? fmtDT(v)
      : f === "budget" || f === "purse"
        ? fmtPoints(v)
        : (v === "" || v == null ? "—"
          : typeof v === "number" ? v.toLocaleString("en-IN") : v);
  });
}

function bindDetailSection(section, dbKey, fields) {
  const editBtn = document.querySelector(`[data-edit="${section}"]`);
  const form = document.getElementById(`${section}-form`);
  const view = document.getElementById(`${section}-view`);
  if (!editBtn || !form || !view) return;

  editBtn.addEventListener("click", () => {
    // populate form
    fields.forEach(f => {
      const input = form.elements[f];
      if (!input) return;
      input.value = f === "datetime" ? toLocalInput(db[dbKey][f]) : (db[dbKey][f] ?? "");
    });
    view.classList.add("hidden");
    form.classList.remove("hidden");
  });

  form.querySelector(`[data-cancel="${section}"]`).addEventListener("click", () => {
    form.classList.add("hidden");
    view.classList.remove("hidden");
  });

  form.addEventListener("submit", e => {
    e.preventDefault();
    const fd = new FormData(form);
    const data = {};
    const numericFields = ["budget", "purse"];
    fields.forEach(f => {
      if (f === "datetime" && fd.get(f)) {
        data[f] = new Date(fd.get(f)).toISOString();
      } else if (numericFields.includes(f)) {
        data[f] = Number(fd.get(f)) || 0;
      } else {
        data[f] = fd.get(f) || "";
      }
    });
    db[dbKey] = { ...db[dbKey], ...data };
    saveDB(db);
    renderDetails(section, dbKey, data);
    form.classList.add("hidden");
    view.classList.remove("hidden");
  });
}

/* ---------- Generic list sections (teams, players, links) ---------- */

const PLAYER_THUMB_SIZE = 96;
const PLAYER_THUMB_QUALITY = 0.7;
const PLAYER_THUMB_STORAGE_PREFIX = "kcl_thumb96_v1_";
const playerThumbMemoryCache = new Map();
const playerThumbQueue = new Map();
let playerThumbBatchScheduled = false;
let playerThumbCanvas = null;

function playerInitials(name) {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  if (words.length > 1) return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
  return words[0].slice(0, 2).toUpperCase();
}

function playerPhotoSignature(photo) {
  const src = String(photo || "");
  if (!src) return "";
  return `${src.length}:${src.slice(0, 32)}:${src.slice(-32)}`;
}

function findPlayerById(playerId) {
  if (playerId == null) return null;
  const key = String(playerId);
  return (Array.isArray(db.players) ? db.players : []).find(p => p && String(p.id) === key) || null;
}

function getCachedPlayerThumbnail(playerId, photo) {
  if (playerId == null) return "";
  const key = String(playerId);
  const hasExplicitPhoto = photo !== undefined;
  const expectedSig = hasExplicitPhoto ? playerPhotoSignature(photo) : "";
  if (hasExplicitPhoto && !expectedSig) return "";

  const mem = playerThumbMemoryCache.get(key);
  if (mem && (!hasExplicitPhoto || mem.sig === expectedSig)) {
    return mem.url || "";
  }
  try {
    const raw = sessionStorage.getItem(PLAYER_THUMB_STORAGE_PREFIX + key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.u === "string" && parsed.u &&
          (!hasExplicitPhoto || parsed.s === expectedSig)) {
        playerThumbMemoryCache.set(key, { sig: String(parsed.s || ""), url: parsed.u });
        return parsed.u;
      }
    }
  } catch {}
  return "";
}

function savePlayerThumbnail(playerId, sig, url) {
  if (playerId == null || !url) return;
  const key = String(playerId);
  playerThumbMemoryCache.set(key, { sig, url });
  try {
    sessionStorage.setItem(PLAYER_THUMB_STORAGE_PREFIX + key, JSON.stringify({ s: sig, u: url }));
  } catch {}
}

function generateSquareThumbnail(photo) {
  return new Promise(resolve => {
    if (!photo) { resolve(""); return; }
    const img = new Image();
    if (!/^data:/i.test(photo) && !/^blob:/i.test(photo)) img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) { resolve(""); return; }
        if (!playerThumbCanvas) {
          playerThumbCanvas = document.createElement("canvas");
          playerThumbCanvas.width = PLAYER_THUMB_SIZE;
          playerThumbCanvas.height = PLAYER_THUMB_SIZE;
        }
        const ctx = playerThumbCanvas.getContext("2d");
        if (!ctx) { resolve(""); return; }
        const side = Math.min(w, h);
        const sx = Math.max(0, Math.round((w - side) / 2));
        const sy = 0;
        ctx.clearRect(0, 0, PLAYER_THUMB_SIZE, PLAYER_THUMB_SIZE);
        ctx.drawImage(img, sx, sy, side, side, 0, 0, PLAYER_THUMB_SIZE, PLAYER_THUMB_SIZE);
        resolve(playerThumbCanvas.toDataURL("image/jpeg", PLAYER_THUMB_QUALITY));
      } catch {
        resolve("");
      }
    };
    img.onerror = () => resolve("");
    img.src = photo;
  });
}

function upgradeMountedPlayerThumbnails(playerId, thumbUrl) {
  if (playerId == null || !thumbUrl) return;
  const targetId = String(playerId);
  document.querySelectorAll("[data-thumb-player-id]").forEach(node => {
    if (node.getAttribute("data-thumb-player-id") !== targetId) return;
    const img = document.createElement("img");
    img.className = node.getAttribute("data-thumb-class") || "player-thumb";
    img.src = thumbUrl;
    img.alt = node.getAttribute("data-thumb-alt") || "Player";
    const size = Number(node.getAttribute("data-thumb-size")) || 64;
    img.width = size;
    img.height = size;
    img.loading = "lazy";
    img.decoding = "async";
    if (node.getAttribute("data-thumb-clickable") === "true") {
      img.setAttribute("role", "button");
      img.setAttribute("tabindex", "0");
    }
    node.replaceWith(img);
  });
}

function schedulePlayerThumbnailBatch() {
  if (playerThumbBatchScheduled || !playerThumbQueue.size) return;
  playerThumbBatchScheduled = true;
  const schedule = typeof window.requestIdleCallback === "function"
    ? cb => window.requestIdleCallback(cb, { timeout: 120 })
    : cb => window.requestAnimationFrame(cb);
  schedule(() => {
    playerThumbBatchScheduled = false;
    const batch = [];
    for (const [key, item] of playerThumbQueue) {
      playerThumbQueue.delete(key);
      batch.push(item);
      if (batch.length >= 3) break;
    }
    if (!batch.length) return;
    Promise.all(batch.map(async item => {
      const url = await generateSquareThumbnail(item.photo);
      if (url) {
        savePlayerThumbnail(item.id, item.sig, url);
        upgradeMountedPlayerThumbnails(item.id, url);
      }
    })).finally(() => {
      if (playerThumbQueue.size) schedulePlayerThumbnailBatch();
    });
  });
}

function enqueuePlayerThumbnail(playerId, photo) {
  if (playerId == null || !photo) return;
  // Storage photos are already served as ready-to-use thumbnails — no canvas work needed.
  if (isRemotePhotoSrc(photo)) return;
  const key = String(playerId);
  const sig = playerPhotoSignature(photo);
  if (!sig) return;
  if (getCachedPlayerThumbnail(key, photo)) return;
  const existing = playerThumbQueue.get(key);
  if (existing && existing.sig === sig) return;
  playerThumbQueue.set(key, { id: key, photo, sig });
  schedulePlayerThumbnailBatch();
}

function renderPlayerThumbHtml(playerId, photo, playerName, { className = "player-thumb", size = 64, clickable = true } = {}) {
  // Photos migrated to Supabase Storage render straight from their public URL
  // (no canvas thumbnail pipeline, no CORS-tainted image handling).
  if (isRemotePhotoSrc(photo)) {
    return `<img class="${esc(className)}" src="${esc(photo)}" alt="${esc(playerName || "Player")}" width="${size}" height="${size}" loading="lazy" decoding="async"${clickable ? ' role="button" tabindex="0"' : ""} />`;
  }
  const cached = getCachedPlayerThumbnail(playerId, photo);
  if (cached) {
    return `<img class="${esc(className)}" src="${esc(cached)}" alt="${esc(playerName || "Player")}" width="${size}" height="${size}" loading="lazy" decoding="async"${clickable ? ' role="button" tabindex="0"' : ""} />`;
  }
  const hasPhoto = typeof photo === "string" && !!photo;
  if (hasPhoto && playerId != null) enqueuePlayerThumbnail(playerId, photo);
  const pendingAttrs = playerId != null && (hasPhoto || photo === undefined)
    ? ` data-thumb-player-id="${esc(String(playerId))}" data-thumb-class="${esc(className)}" data-thumb-size="${size}" data-thumb-alt="${esc(playerName || "Player")}"${clickable ? ' data-thumb-clickable="true"' : ""}`
    : "";
  return `<div class="${esc(className)} player-thumb-empty" aria-hidden="true"${pendingAttrs}>${esc(playerInitials(playerName))}</div>`;
}

function refreshMountedThumbnailsFromDB() {
  document.querySelectorAll("[data-thumb-player-id]").forEach(node => {
    const id = node.getAttribute("data-thumb-player-id");
    if (!id) return;
    const player = findPlayerById(id);
    const src = player ? playerThumbSrc(player) : "";
    if (!src) return;
    const cached = getCachedPlayerThumbnail(id, src);
    if (cached) upgradeMountedPlayerThumbnails(id, cached);
    else enqueuePlayerThumbnail(id, src);
  });
}

function renderList(key, renderItem, filter) {
  const list = document.getElementById(`${key}-list`);
  if (!list) return;
  const sourceItems = filter ? db[key].filter(filter) : db[key];
  const items = key === "players"
    ? sourceItems.map((item, index) => ({
        item,
        index,
        priority: playerCaptainTeams(item).length ? 0 : playerIconTeam(item) ? 1 : 2,
      }))
      .sort((first, second) =>
        first.priority - second.priority || first.index - second.index)
      .map(entry => entry.item)
    : sourceItems;
  if (!items.length) {
    list.innerHTML = `<div class="empty-state">Nothing added yet — click "+ Add" to get started.</div>`;
    return;
  }
  if (key === "teams" && !filter && list.querySelector(".item.has-squad[data-team-id]")) {
    const existingById = new Map();
    Array.from(list.children).forEach(child => {
      if (child instanceof Element && child.matches(".item.has-squad[data-team-id]")) {
        existingById.set(String(child.dataset.teamId || ""), child);
      }
    });
    const nextNodes = items.map(team => {
      const teamId = String(team?.id ?? "");
      const existing = existingById.get(teamId);
      if (existing) {
        const squadSource = getTeamSquadSource(team);
        const nextSig = teamCardSignature(team, squadSource);
        if (existing.dataset.teamSig === nextSig) return existing;
        if (existing.dataset.teamMetaSig === teamMetaSignature(team)) {
          updateTeamCardInPlace(existing, team, squadSource);
          return existing;
        }
      }
      return renderItem(team);
    });
    const sameOrderAndNodes = nextNodes.length === list.children.length &&
      nextNodes.every((node, idx) => node === list.children[idx]);
    if (!sameOrderAndNodes) {
      const fragment = document.createDocumentFragment();
      nextNodes.forEach(node => fragment.appendChild(node));
      list.replaceChildren(fragment);
    }
    applyPermissions();
    return;
  }
  list.innerHTML = "";
  items.forEach(item => list.appendChild(renderItem(item)));
  applyPermissions();
}

const expandedTeamIds = new Set();

function toggleTeamSquad(target, list) {
  if (!(target instanceof Element) ||
      target.closest("button, a, select, input, textarea, .team-logo-clickable, .team-logo-sm")) return;
  const selection = window.getSelection();
  if (selection && selection.toString()) return;
  const card = target.closest(".item.has-squad");
  if (!card || !list.contains(card)) return;
  const squad = card?.querySelector(".team-squad");
  if (!card || !squad) return;

  const teamId = String(card.dataset.teamId || "");
  const isOpen = !card.classList.contains("expanded");
  if (isOpen) {
    expandedTeamIds.add(teamId);
    if (squad.dataset.squadRendered !== "true") {
      const team = (Array.isArray(db.teams) ? db.teams : []).find(t => String(t?.id ?? "") === teamId);
      if (team) {
        const squadSource = getTeamSquadSource(team);
        squad.innerHTML = buildTeamSquadInnerHtml(team, squadSource);
        squad.dataset.squadRendered = squadSource.pending ? "false" : "true";
      }
    }
  } else {
    expandedTeamIds.delete(teamId);
  }
  card.classList.toggle("expanded", isOpen);
  squad.classList.toggle("hidden", !isOpen);
  card.setAttribute("aria-expanded", String(isOpen));
  const hint = card.querySelector(".squad-hint");
  if (hint) hint.textContent = isOpen ? "▲ squad" : "▼ squad";
}

function bindTeamSquadInteractions() {
  const list = document.getElementById("teams-list");
  if (!list || list.dataset.squadToggleBound === "true") return;
  list.dataset.squadToggleBound = "true";
  list.addEventListener("click", event => toggleTeamSquad(event.target, list));
  list.addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
    const card = event.target instanceof Element ? event.target.closest(".item.has-squad") : null;
    if (!card || event.target !== card || !list.contains(card)) return;
    event.preventDefault();
    toggleTeamSquad(card, list);
  });
}

/* ---------- Photo helper: resize & compress to JPEG data URL ---------- */
function fileToDataURL(file, maxSize = 800, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", quality));
    };
    img.onerror = reject;
    img.src = url;
  });
}

function getTeamsSlotStatusHost() {
  const existing = document.getElementById("teams-slot-status");
  if (existing) return existing;
  const teamsSection = document.getElementById("teams");
  if (!teamsSection) return null;
  const host = document.createElement("div");
  host.id = "teams-slot-status";
  host.className = "hidden";
  host.setAttribute("role", "status");
  host.setAttribute("aria-live", "polite");
  const head = teamsSection.querySelector(".section-head");
  if (head) head.insertAdjacentElement("afterend", host);
  else teamsSection.prepend(host);
  return host;
}

function showTeamsSlotStatus(message, kind = "info", onRetry = null) {
  const host = getTeamsSlotStatusHost();
  if (!host) {
    if (message) showToast(message);
    return;
  }
  if (!message || kind === "clear") {
    host.className = "hidden";
    host.removeAttribute("style");
    host.replaceChildren();
    return;
  }
  if (kind === "error") {
    host.className = "registrations-load-error";
    host.removeAttribute("style");
    const text = document.createElement("span");
    text.textContent = message;
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn btn-edit";
    retryBtn.textContent = "Retry";
    retryBtn.addEventListener("click", async () => {
      if (!onRetry) return;
      retryBtn.disabled = true;
      retryBtn.textContent = "Retrying…";
      try {
        await onRetry();
      } finally {
        if (retryBtn.isConnected) {
          retryBtn.disabled = false;
          retryBtn.textContent = "Retry";
        }
      }
    });
    host.replaceChildren(text, retryBtn);
    return;
  }
  host.className = "";
  host.style.cssText = kind === "success"
    ? "margin:4px 0 12px;font-size:.84rem;font-weight:700;color:var(--green);"
    : "margin:4px 0 12px;font-size:.84rem;font-weight:600;color:var(--muted);";
  host.textContent = message;
  if (kind === "success") showToast(message);
}

function applyTeamSlotChangeToDB(slotChange) {
  if (!Array.isArray(db.teams)) db.teams = [];
  const teamId = String(slotChange.teamId || "");
  const targetSlot = normalizeSlot(slotChange.targetSlot);
  const previousSlot = normalizeSlot(slotChange.previousSlot);
  const teamData = { ...slotChange.teamData, slot: targetSlot };
  let targetTeam = db.teams.find(t => t && String(t.id) === teamId) || null;
  let swappedTeam = null;

  if (targetSlot) {
    const occupant = db.teams.find(t => t && String(t.id) !== teamId && normalizeSlot(t.slot) === targetSlot);
    if (occupant) {
      const canReturnPrevious = previousSlot && previousSlot !== targetSlot &&
        !db.teams.some(t => t && String(t.id) !== teamId && String(t.id) !== String(occupant.id) &&
          normalizeSlot(t.slot) === previousSlot);
      occupant.slot = canReturnPrevious ? previousSlot : "";
      swappedTeam = occupant;
    }
  }

  if (targetTeam) {
    Object.assign(targetTeam, teamData);
  } else if (slotChange.isNew) {
    targetTeam = { id: teamId, ...teamData };
    db.teams.push(targetTeam);
  }

  normalizePlayerTeams();
  const expectedSlots = new Map();
  if (targetTeam) expectedSlots.set(String(targetTeam.id), normalizeSlot(targetTeam.slot));
  if (swappedTeam) expectedSlots.set(String(swappedTeam.id), normalizeSlot(swappedTeam.slot));
  if (!swappedTeam && slotChange.occupyingTeamId) {
    const prevOcc = db.teams.find(t => t && String(t.id) === String(slotChange.occupyingTeamId));
    if (prevOcc) expectedSlots.set(String(prevOcc.id), normalizeSlot(prevOcc.slot));
  }
  return { expectedSlots, targetTeam, swappedTeam };
}

function verifyExpectedSlots(remoteTeams, expectedSlots) {
  if (!Array.isArray(remoteTeams)) return false;
  for (const [teamId, expectedSlot] of expectedSlots.entries()) {
    const found = remoteTeams.find(t => t && String(t.id) === String(teamId));
    if (!found) return false;
    if (normalizeSlot(found.slot) !== normalizeSlot(expectedSlot)) return false;
  }
  return true;
}

async function saveSlotsWithConfirmation(slotChange, baseVersion, baseTs, initialExpectedSlots) {
  let attemptVersion = baseVersion;
  let attemptTs = baseTs;
  let expectedSlots = initialExpectedSlots;
  showTeamsSlotStatus("Saving slots…", "saving");
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await saveDB(db, {
        immediate: true,
        checkStale: true,
        expectedVersion: attemptVersion,
        expectedTs: attemptTs,
      });
      if (res?.stale && res.remoteData) {
        applyAuthoritativeRemoteData(res.remoteData, { render: false });
        const reapplied = applyTeamSlotChangeToDB(slotChange);
        expectedSlots = reapplied.expectedSlots;
        attemptVersion = Number(res.remoteData.meta?.version) || 0;
        attemptTs = Number(res.remoteData._ts) || 0;
        continue;
      }
      if (!res?.ok) {
        throw res?.error || new Error(res?.reason || "Could not save slots to app_state.");
      }

      const client = sbClient || await getSupabaseClient();
      if (!client) throw new Error("Supabase is unavailable. Check the connection and retry.");
      const { data: verifyRow, error: verifyErr } = await client
        .from("app_state").select("data").eq("id", 1).maybeSingle();
      if (verifyErr) throw verifyErr;
      const remoteTeams = verifyRow?.data?.teams;
      if (!verifyExpectedSlots(remoteTeams, expectedSlots)) {
        throw new Error("Could not verify slot assignments in app_state.");
      }

      applyAuthoritativeRemoteData(verifyRow.data, { render: false });
      renderList("teams", teamItem);
      window.__renderMatches?.(true);
      showTeamsSlotStatus("Slots saved", "success");
      return true;
    }
    throw new Error("Could not save slots after concurrent updates. Please retry.");
  } catch (error) {
    console.warn("Slot save confirmation failed.", error);
    clearPendingLocalWrite();
    showTeamsSlotStatus(
      `Could not confirm slots saved: ${error?.message || "Please retry."}`,
      "error",
      async () => {
        const retryBaseVersion = knownRemoteVersion !== null ? knownRemoteVersion : (Number(db.meta?.version) || 0);
        const retryBaseTs = knownRemoteTs || Number(db._ts) || 0;
        const applied = applyTeamSlotChangeToDB(slotChange);
        renderList("teams", teamItem);
        await saveSlotsWithConfirmation(slotChange, retryBaseVersion, retryBaseTs, applied.expectedSlots);
      }
    );
    return false;
  }
}

function bindListSection(key, fields, renderItem, filter) {
  const addBtn = document.getElementById(`add-${key}`);
  const form = document.getElementById(`${key}-form`);
  const listEl = document.getElementById(`${key}-list`);
  if (!addBtn || !form || !listEl) return;
  let editingId = null;
  const playerPhotoInput = key === "players" ? form.elements.photo : null;
  const playerPhotoPreview = key === "players" ? form.querySelector("#photo-preview") : null;
  const playerPhotoPlaceholder = key === "players" ? form.querySelector("#photo-placeholder") : null;
  const playerPhotoRemove = key === "players" ? form.querySelector("#photo-remove") : null;
  const playerRoleError = key === "players" ? form.querySelector("#player-role-error") : null;
  const teamLogoInput = key === "teams" ? form.elements.logo : null;
  let photoRemoved = false;
  let originalPhoto = "";
  let newPlayerPhotoSelected = false;
  let previewObjectUrl = null;
  let teamLogoPreviewObjectUrl = null;

  function clearPlayerRoleError() {
    if (!playerRoleError) return;
    playerRoleError.textContent = "";
    playerRoleError.classList.add("hidden");
  }

  function showPlayerRoleError(message) {
    if (!playerRoleError) {
      showToast(message);
      return;
    }
    playerRoleError.textContent = message;
    playerRoleError.classList.remove("hidden");
  }

  function releasePreviewObjectUrl() {
    if (!previewObjectUrl) return;
    URL.revokeObjectURL(previewObjectUrl);
    previewObjectUrl = null;
  }

  function releaseTeamLogoPreviewObjectUrl() {
    if (!teamLogoPreviewObjectUrl) return;
    URL.revokeObjectURL(teamLogoPreviewObjectUrl);
    teamLogoPreviewObjectUrl = null;
  }

  function setPlayerPhotoPreview(source) {
    if (!playerPhotoPreview || !playerPhotoPlaceholder || !playerPhotoRemove) return;
    if (source) {
      playerPhotoPreview.src = source;
      playerPhotoPreview.classList.remove("hidden");
      playerPhotoPlaceholder.classList.add("hidden");
      playerPhotoRemove.classList.remove("hidden");
    } else {
      playerPhotoPreview.removeAttribute("src");
      playerPhotoPreview.classList.add("hidden");
      playerPhotoPlaceholder.classList.remove("hidden");
      playerPhotoRemove.classList.add("hidden");
    }
  }

  addBtn.addEventListener("click", () => {
    editingId = null;
    clearPlayerRoleError();
    releaseTeamLogoPreviewObjectUrl();
    form.reset();
    photoRemoved = false;
    originalPhoto = "";
    releasePreviewObjectUrl();
    setPlayerPhotoPreview("");
    form.querySelectorAll("select").forEach(s => s.dispatchEvent(new Event("change")));
    listEl.classList.add("hidden");
    form.classList.remove("hidden");
    if (key === "players") refreshPlayerRoleSelects(null);
    if (key === "teams") { refreshTeamRoleSelects(null); refreshTeamFormPreviews(null); }
  });

  if (playerPhotoInput) {
    playerPhotoInput.addEventListener("change", () => {
      releasePreviewObjectUrl();
      const file = playerPhotoInput.files && playerPhotoInput.files[0];
      if (!file) {
        setPlayerPhotoPreview(photoRemoved ? "" : originalPhoto);
        return;
      }
      photoRemoved = false;
      previewObjectUrl = URL.createObjectURL(file);
      setPlayerPhotoPreview(previewObjectUrl);
    });
    playerPhotoRemove?.addEventListener("click", () => {
      playerPhotoInput.value = "";
      photoRemoved = true;
      releasePreviewObjectUrl();
      setPlayerPhotoPreview("");
    });
  }

  if (teamLogoInput) {
    teamLogoInput.addEventListener("change", () => {
      releaseTeamLogoPreviewObjectUrl();
      const file = teamLogoInput.files && teamLogoInput.files[0];
      if (!file) {
        const team = editingId
          ? db.teams.find(item => String(item.id) === String(editingId))
          : null;
        refreshTeamFormPreviews(team);
        return;
      }
      teamLogoPreviewObjectUrl = URL.createObjectURL(file);
      updateTeamPreviewImage("logo-preview", "logo-placeholder", teamLogoPreviewObjectUrl);
    });
  }

  // Floating action button — mirrors Add (no-op when hidden by permissions)
  const fab = document.createElement("button");
  fab.type = "button";
  fab.className = "fab";
  fab.textContent = "+";
  fab.setAttribute("aria-label", "Add new");
  fab.addEventListener("click", () => { if (addBtn.offsetParent !== null) addBtn.click(); });
  document.body.appendChild(fab);

  // Role picker buttons → hidden select (players form)
  const rolePicker = form.querySelector(".role-picker");
  const roleSelect = form.querySelector('select[name="role"]');
  function syncRoleBtns() {
    if (!rolePicker || !roleSelect) return;
    rolePicker.querySelectorAll(".role-btn").forEach(b => {
      b.classList.toggle("active", b.dataset.role === roleSelect.value);
    });
  }
  if (rolePicker && roleSelect) {
    rolePicker.querySelectorAll(".role-btn").forEach(b => {
      b.addEventListener("click", () => {
        roleSelect.value = b.dataset.role;
        syncRoleBtns();
      });
    });
    roleSelect.addEventListener("change", syncRoleBtns);
    syncRoleBtns();
  }

  if (key === "players") {
    form.querySelectorAll('select[name="team"], select[name="iconFor"], select[name="captainFor"]')
      .forEach(select => select.addEventListener("change", clearPlayerRoleError));
    form.elements.captainFor?.addEventListener("change", () => {
      const selectedTeam = teamForReference(form.elements.captainFor.value);
      if (!selectedTeam) return;
      form.elements.team.value = teamSelectionValue(selectedTeam);
      if (form.elements.basePrice) form.elements.basePrice.value = "0";
    });
    form.elements.name?.addEventListener("input", clearPlayerRoleError);
  }

  form.querySelector(`[data-cancel="${key}"]`).addEventListener("click", () => {
    clearPlayerRoleError();
    releaseTeamLogoPreviewObjectUrl();
    if (teamLogoInput) teamLogoInput.value = "";
    form.classList.add("hidden");
    listEl.classList.remove("hidden");
    editingId = null;
    if (playerPhotoInput) {
      playerPhotoInput.value = "";
      photoRemoved = false;
      originalPhoto = "";
      newPlayerPhotoSelected = false;
      releasePreviewObjectUrl();
      setPlayerPhotoPreview("");
    }
  });

  form.addEventListener("submit", async e => {
    e.preventDefault();
    if (key === "players") clearPlayerRoleError();
    const fd = new FormData(form);
    const data = {};
    let teamBeingEdited = null;
    let playerRoleStateBeforeSave = null;
    fields.forEach(f => {
      data[f] = ["basePrice", "budget", "purse"].includes(f)
        ? Number(fd.get(f)) || 0
        : (fd.get(f) || "");
    });

    // Player photo upload (players only)
    if (key === "players") {
      const fileInput = form.elements.photo;
      const file = fileInput && fileInput.files && fileInput.files[0];
      if (file) {
        data.photo = await fileToDataURL(file);
        newPlayerPhotoSelected = true;
      } else if (photoRemoved) {
        data.photo = "";
      } else if (editingId) {
        const existing = db.players.find(p => p.id === editingId);
        if (existing && existing.photo) data.photo = existing.photo;
      }
    }

    // Team role IDs are persisted on the team; player role flags are projected later.
    let slotChangeToConfirm = null;
    const baseVersionForSave = knownRemoteVersion !== null ? knownRemoteVersion : (Number(db.meta?.version) || 0);
    const baseTsForSave = knownRemoteTs || Number(db._ts) || 0;
    if (key === "teams") {
      teamBeingEdited = editingId
        ? db.teams.find(team => String(team.id) === String(editingId))
        : null;
      const logoFile = teamLogoInput && teamLogoInput.files && teamLogoInput.files[0];
      if (logoFile) data.logo = await fileToDataURL(logoFile);

      const selectedTournament = (Array.isArray(db.tournaments) ? db.tournaments : [])
        .find(tournament => normalizedTeamReference(tournament.name) ===
          normalizedTeamReference(data.tournament));
      data.tournamentId = selectedTournament
        ? String(selectedTournament.id)
        : teamBeingEdited &&
          normalizedTeamReference(teamBeingEdited.tournament) === normalizedTeamReference(data.tournament)
          ? String(teamBeingEdited.tournamentId || "")
          : "";
      data.ownerPlayerId = String(form.elements.ownerPlayerId
        ? form.elements.ownerPlayerId.value : (teamBeingEdited?.ownerPlayerId || ""));
      data.iconPlayerId = String(form.elements.iconPlayerId
        ? form.elements.iconPlayerId.value : (teamBeingEdited?.iconPlayerId || ""));
      const captain = findPlayerById(data.ownerPlayerId);
      if (captain) {
        const typedEmail = String(data.email || "").trim().toLowerCase();
        // Player records never stored an owner email, so the captain's registered email is
        // resolved from the existing team records: the captain's own field first, then the
        // team already owned by this captain. Only a genuine mismatch is blocked; a captain
        // with no recorded email (a first-time assignment) is allowed through.
        const teamRows = Array.isArray(db.teams) ? db.teams : [];
        const knownEmail = String(captain.email || captain.emailId || "").trim().toLowerCase() ||
          String((teamRows.find(team => team && team.email &&
            String(team.ownerPlayerId || "") === String(captain.id)) || {}).email || "").trim().toLowerCase();
        if (typedEmail && knownEmail && typedEmail !== knownEmail) {
          showToast("Owner email must belong to the selected captain.");
          return;
        }
        data.owner = String(captain.name || "").trim();
        data.ownerPhoto = playerPhotoSrc(captain);
      } else {
        data.owner = String(form.elements.owner?.value || teamBeingEdited?.owner || "").trim();
        data.ownerPhoto = teamBeingEdited?.ownerPhoto || "";
      }
      const icon = findPlayerById(data.iconPlayerId);
      if (icon) {
        data.iconPlayer = String(icon.name || "").trim();
        data.iconPlayerPhoto = playerPhotoSrc(icon);
      } else {
        data.iconPlayer = String(form.elements.iconPlayer?.value || teamBeingEdited?.iconPlayer || "").trim();
        data.iconPlayerPhoto = teamBeingEdited?.iconPlayerPhoto || "";
      }

      data.slot = normalizeSlot(data.slot);
      const previousSlot = normalizeSlot(teamBeingEdited?.slot);
      const occupyingTeam = data.slot
        ? db.teams.find(team => String(team.id) !== String(editingId) && normalizeSlot(team.slot) === data.slot)
        : null;
      if (occupyingTeam && !await confirmSlotSwap(data.slot, occupyingTeam.name || "Unnamed team")) return;
      if (occupyingTeam) occupyingTeam.slot = previousSlot;
      if (teamBeingEdited && previousSlot !== data.slot) {
        showToast("Changing slots only affects fixtures that are not yet added.");
      } else if (occupyingTeam) {
        showToast("Changing slots only affects fixtures that are not yet added.");
      }
      const slotTouched = editingId
        ? (previousSlot !== data.slot || !!occupyingTeam || data.slot !== "")
        : (data.slot !== "" || !!occupyingTeam);
      if (slotTouched) {
        slotChangeToConfirm = {
          isNew: !editingId,
          teamId: editingId ? String(editingId) : "",
          teamData: { ...data },
          targetSlot: data.slot,
          previousSlot,
          occupyingTeamId: occupyingTeam ? String(occupyingTeam.id) : "",
          occupyingTeamSlot: occupyingTeam ? normalizeSlot(occupyingTeam.slot) : "",
        };
      }
    }

    if (key === "notes") {
      data.owner = session.email || session.name;
      data.updatedAt = Date.now();
    }

    // Validate team roles against current, ID-backed team records.
    if (key === "players") {
      const players = Array.isArray(db.players) ? db.players.filter(Boolean) : [];
      const existingPlayer = editingId != null
        ? players.find(player => String(player.id) === String(editingId))
        : null;
      playerRoleStateBeforeSave = existingPlayer ? {
        captainTeamIds: playerCaptainTeams(existingPlayer).map(team => String(team.id)),
        primaryCaptainId: String(existingPlayer.captainTeamId ||
          (teamForReference(existingPlayer.captainFor) || {}).id || ""),
      } : { captainTeamIds: [], primaryCaptainId: "" };
      const duplicatePlayer = duplicatePlayerName(data.name, existingPlayer);
      if (duplicatePlayer &&
          !(existingPlayer && samePlayerName(existingPlayer.name, data.name))) {
        showPlayerRoleError(`A player named ${duplicatePlayer.name} already exists. Edit that player instead.`);
        return;
      }

      const associatedTeam = teamForReference(data.team);
      const selectedIconTeam = teamForReference(data.iconFor);
      const selectedCaptainTeam = teamForReference(data.captainFor);
      data.team = associatedTeam ? associatedTeam.name : "";
      data.teamId = associatedTeam ? String(associatedTeam.id) : "";
      data.iconFor = selectedIconTeam ? selectedIconTeam.name : "";
      data.iconTeamId = selectedIconTeam ? String(selectedIconTeam.id) : "";
      data.captainFor = selectedCaptainTeam ? selectedCaptainTeam.name : "";
      data.captainTeamId = selectedCaptainTeam ? String(selectedCaptainTeam.id) : "";

      if (selectedCaptainTeam) {
        data.team = selectedCaptainTeam.name;
        data.teamId = String(selectedCaptainTeam.id);
        data.basePrice = 0;
      }

      // Associated Team is mandatory when any special role is assigned
      if ((data.iconFor || data.captainFor) && !data.team) {
        showPlayerRoleError("Associated Team is required when Icon / Captain is set");
        return;
      }
      if ((selectedIconTeam && !sameTeamReference(selectedIconTeam.id, data.teamId)) ||
          (selectedCaptainTeam && !sameTeamReference(selectedCaptainTeam.id, data.teamId))) {
        showPlayerRoleError("A player must belong to the same team they represent as captain or icon.");
        return;
      }
      if (selectedIconTeam) {
        const flaggedIcon = players.find(player => player !== existingPlayer &&
          (player.iconTeamId || player.iconFor) &&
          sameTeamReference(player.iconTeamId || player.iconFor, selectedIconTeam.id));
        if (flaggedIcon && !confirm(`${selectedIconTeam.name} already has ${flaggedIcon.name} as icon. Replace?`)) return;
      }

      const currentTeam = existingPlayer
        ? teamForReference(existingPlayer.teamId || existingPlayer.soldTo || existingPlayer.team)
        : null;
      const newTeam = teamForReference(data.teamId);
      if (existingPlayer && !selectedCaptainTeam && currentTeam && newTeam &&
          String(currentTeam.id) !== String(newTeam.id) &&
          !await confirmPlayerMove(data.name || existingPlayer.name, currentTeam.name, newTeam.name)) {
        return;
      }
    }

    let savedItem = null;
    if (editingId) {
      const idx = db[key].findIndex(i => String(i.id) === String(editingId));
      if (idx > -1) {
        db[key][idx] = { ...db[key][idx], ...data };
        savedItem = db[key][idx];
      }
    } else if (key === "players") {
      savedItem = createPlayerRecord(data);
    } else {
      savedItem = { id: key === "teams" ? uniqueRecordId(db.teams) : uid(), ...data };
      db[key].push(savedItem);
    }

    // Keep team and player captain records synchronized by their stable IDs.
    if (key === "players" && savedItem) {
      const requestedCaptainTeam = teamForReference(data.captainTeamId || data.captainFor);
      const requestedIconTeam = teamForReference(data.iconTeamId || data.iconFor);
      const captainOccupant = requestedCaptainTeam && findPlayerById(requestedCaptainTeam.ownerPlayerId);
      const iconOccupant = requestedIconTeam && findPlayerById(requestedIconTeam.iconPlayerId);
      if (captainOccupant && String(captainOccupant.id) !== String(savedItem.id) &&
          !confirm(`${requestedCaptainTeam.name} already has ${captainOccupant.name} as captain. Replace?`)) return;
      if (iconOccupant && String(iconOccupant.id) !== String(savedItem.id) &&
          !confirm(`${requestedIconTeam.name} already has ${iconOccupant.name} as icon. Replace?`)) return;
      const previousCaptainTeams = (playerRoleStateBeforeSave.captainTeamIds || [])
        .map(teamForReference).filter(Boolean);
      const previousPrimaryCaptain = teamForReference(
        playerRoleStateBeforeSave.primaryCaptainId
      );
      if (editingId) assignPlayerToTeam(savedItem.id, data.teamId || data.team || "— None —");

      const selectedCaptainTeam = teamForReference(data.captainTeamId || data.captainFor);
      let captainTeams = previousCaptainTeams;
      if (selectedCaptainTeam) {
        captainTeams = captainTeams.filter(team =>
          !sameTournament(team, selectedCaptainTeam) ||
          String(team.id) === String(selectedCaptainTeam.id));
        if (!captainTeams.some(team => String(team.id) === String(selectedCaptainTeam.id))) {
          captainTeams.push(selectedCaptainTeam);
        }
      } else if (previousPrimaryCaptain) {
        captainTeams = captainTeams.filter(team =>
          String(team.id) !== String(previousPrimaryCaptain.id));
      }
      savedItem.captainTeamIds = captainTeams.map(team => String(team.id));
      const primaryCaptain = selectedCaptainTeam || captainTeams[captainTeams.length - 1] || null;
      savedItem.captainTeamId = primaryCaptain ? String(primaryCaptain.id) : "";
      savedItem.captainFor = primaryCaptain ? primaryCaptain.name : "";

      previousCaptainTeams.forEach(previousTeam => {
        if (!captainTeams.some(team => String(team.id) === String(previousTeam.id))) {
          clearCaptainFromTeam(savedItem, previousTeam);
        }
      });
      if (selectedCaptainTeam) syncCaptainToTeam(savedItem, selectedCaptainTeam);

      setPlayerIconTeam(savedItem, teamForReference(data.iconTeamId || data.iconFor));
      // Re-apply the team source fields after legacy compatibility helpers run.
      (db.teams || []).forEach(team => {
        if (String(team.ownerPlayerId || "") === String(savedItem.id) &&
            (!requestedCaptainTeam || String(team.id) !== String(requestedCaptainTeam.id))) {
          team.ownerPlayerId = ""; team.owner = ""; team.ownerPhoto = "";
        }
        if (String(team.iconPlayerId || "") === String(savedItem.id) &&
            (!requestedIconTeam || String(team.id) !== String(requestedIconTeam.id))) {
          team.iconPlayerId = ""; team.iconPlayer = ""; team.iconPlayerPhoto = "";
        }
      });
      if (requestedCaptainTeam) {
        requestedCaptainTeam.ownerPlayerId = String(savedItem.id);
        requestedCaptainTeam.owner = String(savedItem.name || "").trim();
        requestedCaptainTeam.ownerPhoto = playerPhotoSrc(savedItem);
      }
      if (requestedIconTeam) {
        requestedIconTeam.iconPlayerId = String(savedItem.id);
        requestedIconTeam.iconPlayer = String(savedItem.name || "").trim();
        requestedIconTeam.iconPlayerPhoto = playerPhotoSrc(savedItem);
      }
      syncRolesFromTeams();
      if (requestedCaptainTeam && requestedIconTeam && String(requestedCaptainTeam.id) === String(requestedIconTeam.id)) {
        showToast(`${savedItem.name} is both captain and icon of ${requestedCaptainTeam.name}`);
      }
    }

    // Move a newly chosen player photo to Supabase Storage and store its public URL.
    // The original data URL is only dropped once the upload has succeeded.
    if (key === "players" && savedItem) {
      if (newPlayerPhotoSelected) {
        try {
          const { photoUrl, thumbUrl } = await uploadPlayerPhotoPair(savedItem.id, data.photo);
          savedItem.photoUrl = photoUrl;
          savedItem.thumbUrl = thumbUrl || "";
          savedItem.photo = "";
        } catch (error) {
          console.error("Could not upload the player photo to storage.", error);
          savedItem.photo = data.photo;
          showToast("The photo could not be uploaded. The original photo is still saved — retry with \"Move photos to storage\".");
        }
      } else if (photoRemoved) {
        savedItem.photo = "";
        savedItem.photoUrl = "";
        savedItem.thumbUrl = "";
      }
    }
    if (key === "teams" || key === "players") normalizePlayerTeams();
    if (key === "teams" && slotChangeToConfirm && savedItem) {
      slotChangeToConfirm.teamId = String(savedItem.id);
      const expectedSlots = new Map();
      expectedSlots.set(String(savedItem.id), normalizeSlot(savedItem.slot));
      if (slotChangeToConfirm.occupyingTeamId) {
        const occ = db.teams.find(t => t && String(t.id) === slotChangeToConfirm.occupyingTeamId);
        expectedSlots.set(slotChangeToConfirm.occupyingTeamId, normalizeSlot(occ?.slot));
      }
      renderList(key, renderItem, filter);
      form.classList.add("hidden");
      listEl.classList.remove("hidden");
      releaseTeamLogoPreviewObjectUrl();
      if (teamLogoInput) teamLogoInput.value = "";
      editingId = null;
      clearPlayerRoleError();
      saveSlotsWithConfirmation(slotChangeToConfirm, baseVersionForSave, baseTsForSave, expectedSlots);
      return;
    }
    saveDB(db,{section:key});
    renderList(key, renderItem, filter);
    form.classList.add("hidden");
    listEl.classList.remove("hidden");
    releaseTeamLogoPreviewObjectUrl();
    if (teamLogoInput) teamLogoInput.value = "";
    editingId = null;
    clearPlayerRoleError();
    if (playerPhotoInput) {
      playerPhotoInput.value = "";
      photoRemoved = false;
      originalPhoto = "";
      newPlayerPhotoSelected = false;
      releasePreviewObjectUrl();
      setPlayerPhotoPreview("");
    }
  });

  // Edit/delete via event delegation
  listEl.addEventListener("click", e => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;
    const item = db[key].find(i => String(i.id) === String(id));
    if (!item) return;

    if (action === "delete") {
      if (confirm(`Delete "${item.name || item.title}"?`)) {
        if (key === "teams") {
          db.players.forEach(player => {
            if (playerIsCaptainOf(player, item)) removePlayerCaptainTeam(player, item);
            if (sameTeamReference(player.teamId || player.soldTo || player.team, item.id)) {
              setPlayerTeam(player, null);
            }
          });
        } else if (key === "players") {
          db.teams.forEach(team => {
            if (String(team.ownerPlayerId || "") === String(item.id)) {
              team.ownerPlayerId = "";
              if (samePlayerName(team.owner, item.name)) team.owner = "";
            }
          });
        }
        db[key] = db[key].filter(i => String(i.id) !== String(id));
        if (key === "teams" || key === "players") normalizePlayerTeams();
        saveDB(db,{section:key});
        renderList(key, renderItem, filter);
      }
    } else if (action === "edit") {
      editingId = id;
      clearPlayerRoleError();
      if (key === "teams") {
        releaseTeamLogoPreviewObjectUrl();
        if (teamLogoInput) teamLogoInput.value = "";
      }
      fields.forEach(f => {
        const input = form.elements[f];
        if (!input) return;
        if (key === "players" && f === "team") {
          const assignedTeam = teamForReference(item.teamId || item.team || item.soldTo);
          input.value = assignedTeam ? teamSelectionValue(assignedTeam) : "";
        } else if (key === "players" && f === "captainFor") {
          input.value = item.captainTeamId || item.captainFor || "";
        } else if (key === "players" && f === "iconFor") {
          input.value = item.iconTeamId || item.iconFor || "";
        } else if (key === "teams" && f === "slot") {
          input.value = normalizeSlot(item[f]);
        } else {
          input.value = item[f] ?? "";
        }
      });
      form.querySelectorAll("select").forEach(s => s.dispatchEvent(new Event("change")));
      listEl.classList.add("hidden");
      form.classList.remove("hidden");
      if (key === "players") refreshPlayerRoleSelects(id);
      // Show existing photo preview when editing a player
      if (playerPhotoInput) {
        playerPhotoInput.value = "";
        photoRemoved = false;
        originalPhoto = playerPhotoSrc(item);
        releasePreviewObjectUrl();
        setPlayerPhotoPreview(originalPhoto);
      }
      if (key === "teams") {
        releaseTeamLogoPreviewObjectUrl();
        refreshTeamRoleSelects(item);
        refreshTeamFormPreviews(item);
      }
      form.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });
}

/* ---------- Renderers ---------- */

function getTeamSquadSource(team, liveStatusOverride = null) {
  const t = team && typeof team === "object" ? team : {};
  const teamName = String(t.name || "");
  const teamId = String(t.id ?? "");
  const statusObj = liveStatusOverride || (liveAuctionRowReadable ? liveAuctionRow : null);
  // While an auction is live the published live squads are the source of truth. The admin
  // publishes purse-left, squad count and rows on every sale, and the heavy app_state save
  // is deferred, so a JSON timestamp comparison against knownRemoteTs would wrongly ignore
  // the fresh live squad and leave the page stuck on the pre-sale numbers.
  const liveSquads = isAuctionLive() && statusObj?.squads &&
    typeof statusObj.squads === "object" && !Array.isArray(statusObj.squads)
    ? statusObj.squads
    : null;
  if (liveSquads && Object.prototype.hasOwnProperty.call(liveSquads, teamId)) {
    const entry = liveSquads[teamId];
    const entryRows = Array.isArray(entry?.rows) ? entry.rows : [];
    const rows = entryRows.map(row => {
      const dbPlayer = findPlayerById(row?.id);
      const rowType = String(row?.type || "player").toLowerCase();
      return {
        id: row?.id ?? dbPlayer?.id ?? "",
        name: String(row?.name || dbPlayer?.name || ""),
        photo: row?.thumbUrl ? String(row.thumbUrl) : (dbPlayer ? playerThumbSrc(dbPlayer) : undefined),
        role: String(row?.role || dbPlayer?.role || "Player"),
        isCaptain: rowType === "captain" || (dbPlayer ? playerIsCaptainOf(dbPlayer, t.id) : false),
        isIcon: rowType === "icon" || (dbPlayer ? playerIsIconOf(dbPlayer, t.id) : false),
        price: rowType === "captain" || rowType === "icon" ? 0 : (Number(row?.price) || 0),
      };
    });
    const count = entry && Number.isFinite(Number(entry.count)) ? Number(entry.count) : rows.length;
    const remaining = entry && Number.isFinite(Number(entry.remaining))
      ? Number(entry.remaining)
      : remainingPurse(db, t);
    return { pending: false, fromLive: true, count, remaining, rows };
  }

  const hasCachedPlayers = Array.isArray(db.players) && db.players.length > 0;
  if (appStateSnapshotLoading && !hasCachedPlayers) {
    return { pending: true, fromLive: false, count: 0, remaining: remainingPurse(db, t), rows: [] };
  }
  const rows = sortTeamSquad(getTeamSquad(teamName), t.id, db)
    .map(p => ({
      id: p.id,
      name: p.name || "",
      photo: playerThumbSrc(p),
      role: p.role || "Player",
      isCaptain: playerIsCaptainOf(p, t.id),
      isIcon: playerIsIconOf(p, t.id),
      price: Number(p.soldPrice) || 0,
    }));
  return { pending: false, fromLive: false, count: rows.length, remaining: remainingPurse(db, t), rows };
}

function teamMetaSignature(team) {
  const t = team && typeof team === "object" ? team : {};
  const captainPlayer = teamCaptainPlayer(t);
  const iconPlayer = teamIconPlayer(t);
  return [
    String(t.id ?? ""),
    String(t.name || ""),
    normalizeSlot(t.slot),
    String(t.email || ""),
    String(t.tournament || ""),
    String(t.auction || ""),
    String(t.budget || 0),
    String(t.purse || 0),
    String(t.status || ""),
    playerPhotoSignature(t.logo),
    String(captainPlayer?.name || ""),
    String(iconPlayer?.name || ""),
  ].join("::");
}

function teamCardSignature(team, squadSource) {
  const rowsSig = (squadSource?.rows || [])
    .map(r => `${r.id}:${r.name}:${r.isCaptain ? 1 : 0}:${r.isIcon ? 1 : 0}:${r.price}:${r.role}:${playerPhotoSignature(r.photo)}`)
    .join("|");
  return [
    teamMetaSignature(team),
    squadSource?.pending ? "P" : "R",
    String(squadSource?.remaining ?? 0),
    String(squadSource?.count ?? 0),
    rowsSig,
  ].join("::");
}

function buildTeamSquadRowHtml(teamName, r, index, isNew = false) {
  const tags = [
    r.isCaptain && `<span class="role-tag role-captain" title="Captain: ${esc(teamName)}">C</span>`,
    r.isIcon && `<span class="role-tag role-icon" title="Icon: ${esc(teamName)}">I</span>`,
  ].filter(Boolean).join("");
  const thumbHtml = renderPlayerThumbHtml(r.id, r.photo, r.name, {
    className: "player-thumb",
    size: 64,
    clickable: true,
  });
  return `
      <div class="squad-row${isNew ? " row-new" : ""}" data-player-id="${esc(String(r.id ?? ""))}">
        <span class="squad-number">${index + 1}.</span>
        ${thumbHtml}
        <span class="squad-name">${esc(r.name)}${tags}</span>
        <span class="badge">${esc(r.role || "Player")}</span>
        <span class="squad-price">${fmtPoints(r.price)}</span>
      </div>`;
}

function buildTeamSquadInnerHtml(team, squadSource, newRowIds = null) {
  const teamName = String(team?.name || "");
  if (squadSource.pending) {
    return `<div class="squad-empty" role="status">Loading squad...</div>`;
  }
  if (!squadSource.rows.length) {
    return `<div class="squad-empty">No players in this squad yet.</div>`;
  }
  return squadSource.rows.map((r, index) =>
    buildTeamSquadRowHtml(teamName, r, index, !!newRowIds?.has(String(r.id)))
  ).join("");
}

function updateTeamCardInPlace(card, team, squadSource, { prevRowIds = null, prevCount = undefined } = {}) {
  if (!card || !team) return;
  const teamId = String(team.id ?? "");
  const teamName = String(team.name || "");
  const nextSig = teamCardSignature(team, squadSource);
  if (card.dataset.teamSig === nextSig) return;
  card.dataset.teamSig = nextSig;

  const pointsEl = card.querySelector("[data-team-points]");
  if (pointsEl) {
    pointsEl.textContent = `Purse left ${fmtPoints(squadSource.remaining)}`;
  }

  const countGroupEl = card.querySelector("[data-team-squad-group]");
  const countEl = card.querySelector("[data-team-squad-count]");
  const showCount = !squadSource.pending && squadSource.count > 0;
  if (countEl) countEl.textContent = `Squad: ${squadSource.count}`;
  if (countGroupEl) countGroupEl.classList.toggle("hidden", !showCount);

  const squadEl = card.querySelector(".team-squad");
  if (!squadEl) return;
  const isOpen = expandedTeamIds.has(teamId) && card.classList.contains("expanded");

  if (!isOpen) {
    if (countEl && prevCount !== undefined && prevCount !== squadSource.count && showCount) {
      countEl.classList.remove("is-pulsing");
      void countEl.offsetWidth;
      countEl.classList.add("is-pulsing");
    }
    squadEl.dataset.squadRendered = "false";
    return;
  }

  squadEl.classList.remove("hidden");
  if (squadSource.pending || !squadSource.rows.length) {
    squadEl.innerHTML = buildTeamSquadInnerHtml(team, squadSource);
    squadEl.dataset.squadRendered = squadSource.pending ? "false" : "true";
    return;
  }

  const existingRows = Array.from(squadEl.querySelectorAll(".squad-row[data-player-id]"));
  const canAppend = squadEl.dataset.squadRendered === "true" &&
    existingRows.length > 0 &&
    existingRows.length <= squadSource.rows.length &&
    existingRows.every((el, idx) => el.getAttribute("data-player-id") === String(squadSource.rows[idx].id ?? ""));

  if (canAppend && squadSource.rows.length > existingRows.length) {
    const fragment = document.createDocumentFragment();
    const tpl = document.createElement("template");
    for (let i = existingRows.length; i < squadSource.rows.length; i++) {
      tpl.innerHTML = buildTeamSquadRowHtml(teamName, squadSource.rows[i], i, true);
      while (tpl.content.firstChild) fragment.appendChild(tpl.content.firstChild);
    }
    squadEl.appendChild(fragment);
    squadEl.dataset.squadRendered = "true";
    return;
  }
  if (canAppend && squadSource.rows.length === existingRows.length) {
    existingRows.forEach((rowEl, i) => {
      const r = squadSource.rows[i];
      const priceEl = rowEl.querySelector(".squad-price");
      if (priceEl) priceEl.textContent = fmtPoints(r.price);
      const badgeEl = rowEl.querySelector(".badge");
      if (badgeEl) badgeEl.textContent = r.role || "Player";
    });
    refreshMountedThumbnailsFromDB();
    squadEl.dataset.squadRendered = "true";
    return;
  }

  const newRowIds = new Set();
  if (prevRowIds) {
    squadSource.rows.forEach(r => {
      if (r.id != null && !prevRowIds.has(String(r.id))) newRowIds.add(String(r.id));
    });
  }
  squadEl.innerHTML = buildTeamSquadInnerHtml(team, squadSource, newRowIds);
  squadEl.dataset.squadRendered = "true";
}

function teamItem(team) {
  const t = team && typeof team === "object" ? team : {};
  const teamName = String(t.name || "");
  const teamId = String(t.id ?? "");
  const captainPlayer = teamCaptainPlayer(t);
  const iconPlayer = teamIconPlayer(t);
  const isExpanded = expandedTeamIds.has(teamId);
  const squadSource = getTeamSquadSource(t);
  const el = document.createElement("div");
  el.className = `item has-squad${isExpanded ? " expanded" : ""}`;
  el.setAttribute("data-team-id", teamId);
  el.dataset.teamMetaSig = teamMetaSignature(t);
  el.dataset.teamSig = teamCardSignature(t, squadSource);
  el.setAttribute("role", "button");
  el.setAttribute("tabindex", "0");
  el.setAttribute("aria-expanded", String(isExpanded));
  el.setAttribute("aria-label", `Toggle ${teamName} squad`);

  const detailGroups = [[
    `Owner / Captain: ${esc(captainPlayer ? captainPlayer.name : "Not Assigned")}`,
    ...(t.email && session.role === "admin" ? [`✉️ ${esc(t.email)}`] : []),
    `Icon: ${esc(iconPlayer ? iconPlayer.name : "Not Assigned")}`,
  ]];
  const tournamentDetails = [];
  if (t.tournament) tournamentDetails.push(`🏆 ${esc(t.tournament)}`);
  if (t.auction) tournamentDetails.push(`🔨 ${esc(t.auction)}`);
  if (tournamentDetails.length) detailGroups.push(tournamentDetails);
  const auctionDetails = [];
  if (t.budget) auctionDetails.push(`Budget ${fmtPoints(t.budget)}`);
  if (t.purse) auctionDetails.push(`Purse ${fmtPoints(t.purse)}`);
  if (t.purse || t.budget || squadSource.fromLive) {
    auctionDetails.push(`<span data-team-points>Purse left ${fmtPoints(squadSource.remaining)}</span>`);
  }
  if (t.status) auctionDetails.push(esc(t.status));
  if (auctionDetails.length) detailGroups.push(auctionDetails);

  const showSquadCount = !squadSource.pending && squadSource.count > 0;
  const squadCountHtml = `<div class="team-details-group${showSquadCount ? "" : " hidden"}" data-team-squad-group><span class="team-detail team-detail-squad" data-team-squad-count>Squad: ${squadSource.count}</span></div>`;
  const initials = teamName.trim().split(/\s+/).slice(0, 2).map(part => part[0] || "").join("").toUpperCase();
  const teamLogo = t.logo
    ? `<img class="team-logo team-logo-clickable" src="${esc(t.logo)}" alt="${esc(teamName)} logo" aria-label="Enlarge ${esc(teamName)} logo" role="button" tabindex="0" data-logo-caption="${esc(teamName)}" />`
    : `<div class="team-logo team-logo-empty" aria-hidden="true">${esc(initials || "?")}</div>`;

  const squadHtml = isExpanded ? buildTeamSquadInnerHtml(t, squadSource) : "";
  const squadRendered = isExpanded && !squadSource.pending ? "true" : "false";

  el.innerHTML = `
    <div class="item-main">
      <div class="team-header-row">
        ${teamLogo}
        <div class="team-header-content">
          <div class="item-title team-header-title">
            <span class="team-name-toggle">${esc(teamName)}</span>
            ${normalizeSlot(t.slot) ? `<span class="team-slot-chip">Slot ${esc(normalizeSlot(t.slot))}</span>` : ""}
            <span class="squad-hint" aria-hidden="true">${isExpanded ? "▲" : "▼"} squad</span>
          </div>
          <div class="team-details">${detailGroups.map(group => `<div class="team-details-group">${group.map(detail => `<span class="team-detail">${detail}</span>`).join("")}</div>`).join("")}${squadCountHtml}</div>
        </div>
      </div>
    </div>
    <div class="item-actions">
      <button class="btn btn-edit" data-action="edit" data-id="${t.id}">Edit</button>
      <button class="btn btn-danger" data-action="delete" data-id="${t.id}">Delete</button>
    </div>
    <div class="team-squad${isExpanded ? "" : " hidden"}" data-squad-rendered="${squadRendered}">${squadHtml}</div>`;
  return el;
}

function playerItem(p) {
  const el = document.createElement("div");
  el.className = "item";
  const thumb = renderPlayerThumbHtml(p.id, playerThumbSrc(p), p.name, {
    className: "player-thumb",
    size: 64,
    clickable: true,
  });
  const subs = [`Base points: ${fmtPoints(p.basePrice)}`];
  if (p.soldTo) subs.push(`Team: ${esc(p.soldTo)}`);
  if (p.iconFor) subs.push(`Icon: ${esc(p.iconFor)}`);
  const captainTeams = playerCaptainTeams(p);
  if (captainTeams.length) subs.push(`Captain: ${captainTeams.map(team => esc(team.name)).join(", ")}`);
  if (p.soldTo && p.soldPrice) subs.push(`Sold @ ${fmtPoints(p.soldPrice)}`);
  const roleTags = [
    captainTeams.length && `<span class="role-tag role-captain" title="Captain: ${captainTeams.map(team => esc(team.name)).join(", ")}">C</span>`,
    p.iconFor && `<span class="role-tag role-icon" title="Icon: ${esc(p.iconFor)}">I</span>`,
  ].filter(Boolean).join("");
  el.innerHTML = `
    ${thumb}
    <div class="item-main">
      <div class="item-title">${esc(p.name)} <span class="badge">${esc(p.role)}</span>${roleTags}</div>
      <div class="item-sub">${subs.join(" · ")}</div>
    </div>
    <div class="item-actions">
      <button class="btn btn-edit" data-action="edit" data-id="${p.id}">Edit</button>
      <button class="btn btn-danger" data-action="delete" data-id="${p.id}">Delete</button>
    </div>`;
  return el;
}

function noteItem(n) {
  const el = document.createElement("div");
  el.className = "item note-item";
  const when = n.updatedAt ? new Date(n.updatedAt).toLocaleString() : "";
  el.innerHTML = `
    <div class="item-main">
      <div class="item-title note-text"></div>
      <div class="item-sub">Updated ${esc(when)}</div>
    </div>
    <div class="item-actions">
      <button class="btn btn-edit" data-action="edit" data-id="${n.id}">Edit</button>
      <button class="btn btn-danger" data-action="delete" data-id="${n.id}">Delete</button>
    </div>`;
  el.querySelector(".note-text").textContent = n.text || "";
  return el;
}

function linkItem(l) {
  const el = document.createElement("div");
  el.className = "item link-item";
  el.innerHTML = `
    <div class="item-main">
      <div class="item-title">${esc(l.title)}</div>
      <a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.url)}</a>
    </div>
    <div class="item-actions">
      <button class="btn btn-edit" data-action="edit" data-id="${l.id}">Edit</button>
      <button class="btn btn-danger" data-action="delete" data-id="${l.id}">Delete</button>
    </div>`;
  return el;
}

/* ---------- Permission gating ---------- */
function applyPermissions() {
  const allowed = ROLE_PERMS[session?.role] || [];

  // Detail sections: hide Edit buttons
  document.querySelectorAll("[data-edit]").forEach(btn => {
    if (!allowed.includes(btn.dataset.edit)) btn.style.display = "none";
  });

  // List sections: hide Add buttons and per-item Edit/Delete buttons
  ["teams", "players", "links", "notes"].forEach(key => {
    const addBtn = document.getElementById(`add-${key}`);
    const canEdit = allowed.includes(key);
    if (addBtn) addBtn.style.display = canEdit ? "" : "none";
    document.querySelectorAll(`#${key}-list [data-action="edit"], #${key}-list [data-action="delete"]`)
      .forEach(button => { button.style.display = canEdit ? "" : "none"; });
  });
}

/* ---------- User chip + logout in nav ---------- */
(function injectUserChip() {
  const header = document.querySelector(".header-inner");
  if (!header || !session) return;

  const userWrap = document.createElement("div");
  userWrap.className = "header-user";

  const chip = document.createElement("span");
  chip.className = "user-chip";
  chip.textContent = session.name;
  chip.title = `Logged in as ${session.role}`;
  userWrap.appendChild(chip);

  const logout = document.createElement("a");
  logout.href = "#";
  logout.className = "logout-link";
  logout.textContent = "Logout";
  logout.addEventListener("click", e => {
    e.preventDefault();
    localStorage.removeItem(SESSION_KEY);
    location.href = "login.html";
  });
  userWrap.appendChild(logout);
  header.appendChild(userWrap);
})();

/* ---------- Dynamic dropdown helpers ---------- */
// Fill a <select> with options; keeps current selection if still valid.
function fillSelect(el, options) {
  if (!el) return;
  const current = el.value;
  el.innerHTML = `<option value="">— None —</option>` +
    options.filter(Boolean).map(o =>
      `<option value="${esc(o)}">${esc(o)}</option>`).join("");
  if (current && options.includes(current)) el.value = current;
}

function refreshPlayerTeamSelect() {
  const select = document.querySelector('#players-form select[name="team"]');
  if (!select) return;
  const current = select.value;
  const teams = (Array.isArray(db.teams) ? db.teams : [])
    .filter(team => team && team.name && !isPlaceholderTeam(team));
  select.innerHTML = `<option value="">— None —</option>` +
    teams.map(team =>
      `<option value="${esc(teamSelectionValue(team))}">${esc(team.name)}</option>`).join("");
  const selected = teams.find(team =>
    sameTeamReference(team.id, current) || sameTeamReference(team.name, current));
  select.value = selected ? teamSelectionValue(selected) : "";
}

// Captain/Icon dropdowns: hide teams that already have that role;
// hide the whole field once every team is filled for that role.
function refreshPlayerRoleSelects(excludeId) {
  const form = document.getElementById("players-form");
  if (!form) return;
  const teams = Array.isArray(db.teams) ? db.teams.filter(team => team && team.name) : [];
  const players = Array.isArray(db.players) ? db.players.filter(Boolean) : [];
  [["captainFor", "f-captain"], ["iconFor", "f-icon"]]
    .forEach(([field, labelId]) => {
      const sel = form.elements[field];
      const label = document.getElementById(labelId);
      if (!sel) return;
      const existingPlayer = excludeId != null
        ? players.find(player => String(player.id) === String(excludeId))
        : null;
      const available = field === "captainFor" ? teams : teams.filter(team =>
        !players.some(player => player !== existingPlayer &&
          sameTeamReference(player.iconTeamId || player.iconFor, team.id)));
      const current = sel.value || (existingPlayer && (
        field === "captainFor"
          ? existingPlayer.captainTeamId || existingPlayer.captainFor
          : existingPlayer.iconTeamId || existingPlayer.iconFor
      )) || "";
      const currentTeam = teamForReference(current);
      if (existingPlayer && currentTeam &&
          !available.some(team => sameTeamReference(team.id, currentTeam.id))) {
        available.push(currentTeam);
      }
      sel.innerHTML = `<option value="">— None —</option>` +
        available.map(team =>
          `<option value="${esc(teamSelectionValue(team))}">${esc(team.name)}</option>`).join("");
      const selected = available.find(team => sameTeamReference(team.id, current));
      sel.value = selected ? teamSelectionValue(selected) : "";
      if (label) label.classList.toggle("hidden", available.length === 0);
    });
}

function refreshTeamRoleSelects(team = null) {
  const form = document.getElementById("teams-form");
  if (!form) return;
  const current = team || (form.elements.name?.value
    ? (db.teams || []).find(item => samePlayerName(item.name, form.elements.name.value)) : null);
  const players = (db.players || []).filter(player => player &&
    sameTeamReference(player.teamId || player.soldTo || player.team, current?.id || current?.name));
  [
    ["ownerPlayerId", "Owner / Captain", current?.ownerPlayerId || "", "owner"],
    ["iconPlayerId", "Icon Player", current?.iconPlayerId || "", "iconPlayer"],
  ].forEach(([name, labelText, selected, textName]) => {
    let select = form.elements[name];
    if (!select) {
      const label = Array.from(form.querySelectorAll("label")).find(item =>
        item.textContent.trim().startsWith(labelText));
      if (!label) return;
      select = document.createElement("select");
      select.name = name;
      select.innerHTML = `<option value="">Free text / None</option>`;
      // Insert between the label text and the photo/name preview so the "Owner / Captain"
      // (and "Icon Player") label sits above the drop-down and the preview stays below it.
      const preview = label.querySelector(".team-source-preview");
      label.insertBefore(select, preview || label.firstChild);
      select.addEventListener("change", () => refreshTeamFormPreviews(current));
    }
    let textInput = form.elements[textName];
    if (!textInput) {
      // Kept hidden so the old free-text value is preserved for save, but the visible
      // form shows only the drop-down.
      textInput = document.createElement("input");
      textInput.type = "hidden";
      textInput.name = textName;
      select.closest("label")?.appendChild(textInput);
    }
    // A stored id that no longer resolves (or a team that only kept the owner/icon NAME)
    // is re-linked to the matching player inside this team's own squad.
    const storedId = String(select.value || selected || "");
    const byId = players.find(player => String(player.id) === storedId);
    const nameRef = current?.[textName];
    const byName = !byId && nameRef
      ? players.filter(player => samePlayerName(player.name, nameRef))
      : [];
    const resolved = byId ? storedId : byName.length === 1 ? String(byName[0].id) : "";
    select.innerHTML = `<option value="">Free text / None</option>` +
      players.map(player => `<option value="${esc(String(player.id))}">${esc(player.name || "Unnamed player")}</option>`).join("");
    select.value = resolved;
    textInput.value = current?.[textName] || "";
  });
}

const q = sel => document.querySelector(sel);

/* ---------- Auction live controls (admin) ---------- */
const startAuctionBtn = document.getElementById("start-auction");
const endAuctionBtn = document.getElementById("end-auction");
const liveBadge = document.getElementById("live-badge");
const resetAuctionBtn = document.getElementById("reset-auction");

// ---- Auction stage (full-screen random player draw) ----
const overlay = document.getElementById("auction-overlay");
const aoPhoto = document.getElementById("ao-photo");
const aoName = document.getElementById("ao-name");
const aoDetails = document.getElementById("ao-details");
const aoCounter = document.getElementById("ao-counter");
const aoSoldBtn = document.getElementById("ao-sold");
const aoUnsoldBtn = document.getElementById("ao-unsold");
const aoSkipBtn = document.getElementById("ao-skip");
const aoUndoSaleBtn = document.getElementById("ao-undo-sale");
const aoCloseBtn = document.getElementById("ao-close");
const aoTeamPicker = document.getElementById("ao-team-picker");
const aoTeamSelect = document.getElementById("ao-team-select");
const aoConfirmBtn = document.getElementById("ao-confirm-sold");
const aoSoldPanelUnsoldBtn = document.getElementById("ao-sold-panel-unsold");
const aoPriceInput = document.getElementById("ao-price");
const aoPriceError = document.getElementById("ao-price-error");
const aoUnsoldConfirm = document.getElementById("ao-unsold-confirm");
const aoUnsoldConfirmPlayer = document.getElementById("ao-unsold-confirm-player");
const aoUnsoldConfirmYes = document.getElementById("ao-unsold-confirm-yes");
const aoUnsoldConfirmCancel = document.getElementById("ao-unsold-confirm-cancel");
const aoSquadTeam = document.getElementById("ao-squad-team");
const aoSquadBody = document.getElementById("ao-squad-body");
const aoSquadPurse = document.getElementById("ao-squad-purse");
const aoSquadCount = document.getElementById("ao-squad-count");
const confettiLayer = document.getElementById("ao-confetti");
let stageQueue = [];
let stageCurrent = null;
let celebrating = false;
let confirmingSoldPanelUnsold = false;
let squadTeamName = null;
let lastSoldRowId = null;

/* ---------- Team squad panel (admin stage + live viewer) ---------- */

function teamSoldSum(data, t) {
  return getTeamSquad(t.name, data)
    .reduce((sum, player) => sum + (player.soldPrice || 0), 0);
}
function remainingPurse(data, t) {
  return Math.max(0, (t.purse || t.budget || 0) - teamSoldSum(data, t));
}

function formatSquadTypeLabel(type) {
  const normalized = String(type || "player").toLowerCase();
  if (normalized === "captain") return "Captain";
  if (normalized === "icon") return "Icon";
  return "Player";
}

function renderSquadTableRowHtml(row, index, isNew) {
  const thumbHtml = renderPlayerThumbHtml(row.id, row.photo, row.name, {
    className: "squad-table-thumb",
    size: 36,
    clickable: true,
  });
  return `<tr class="${isNew ? "row-new" : ""}">
    <td>${index + 1}</td>
    <td><div class="squad-player-cell">${thumbHtml}<span class="squad-player-name">${esc(row.name)}</span></div></td>
    <td class="squad-type">${esc(row.typeLabel)}</td>
    <td>${esc(row.priceText)}</td>
  </tr>`;
}

const squadViews = new WeakMap();
function drawStageSquad(body, teamId, rows) {
  if (!body) return;
  let view = squadViews.get(body);
  if (!view) {
    view = {teamId, entries:new Map(), frame:0, exit:null};
    squadViews.set(body,view);
  }
  view.draw = () => {
    const switched = view.teamId !== teamId;
    const highlight = !switched && view.drawn;
    view.teamId = teamId;
    view.drawn = true;
    if (switched || !view.entries.size) body.replaceChildren();
    if (switched) view.entries.clear();
    const fresh = new Map();
    rows.forEach((row,index) => {
      const key = String(row.id || row.name);
      const sig = JSON.stringify([row.name,row.typeLabel,row.priceText]);
      let entry = view.entries.get(key);
      if (!entry || entry.sig !== sig || entry.photo !== row.photo) {
        const template = document.createElement("template");
        template.innerHTML = renderSquadTableRowHtml(row,index,highlight && !entry);
        const node = template.content.firstElementChild;
        entry?.node.remove();
        entry = {node,sig,photo:row.photo};
      }
      if (entry.node !== body.children[index]) body.insertBefore(entry.node,body.children[index] || null);
      if (entry.node.cells[0].textContent !== String(index+1)) entry.node.cells[0].textContent = index+1;
      fresh.set(key,entry);
    });
    view.entries.forEach((entry,key) => { if (!fresh.has(key)) entry.node.remove(); });
    view.entries = fresh;
    if (!rows.length) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = 4;
      cell.className = "squad-empty";
      cell.textContent = "No squad yet";
    }
    if (switched) auctionMotion(body,[{opacity:0},{opacity:1}],160);
  };
  if (view.frame || view.exit) return;
  view.frame = requestAnimationFrame(() => {
    view.frame = 0;
    if (view.teamId === teamId) return view.draw();
    view.exit = auctionMotion(body,[{opacity:1},{opacity:0}],120);
    view.exit.onfinish = () => { view.exit = null; view.draw(); };
  });
}

function rollStageLabel(node,text) {
  if (!node || node.textContent === text) return;
  const previous = node.textContent.match(/[\d,]+/g) || [];
  const parts = document.createDocumentFragment();
  let index = 0;
  for (const part of text.split(/([\d,]+)/)) {
    if (!/^\d/.test(part)) { parts.append(part); continue; }
    const digit = document.createElement("span");
    digit.className = "auction-number";
    digit.textContent = part;
    parts.append(digit);
    if (previous[index] && previous[index] !== part) {
      auctionMotion(digit,[{opacity:.4,transform:"translateY(6px)"},{opacity:1,transform:"none"}],200);
      if (node.closest(".squad-foot")) auctionMotion(node,[{boxShadow:"0 0 7px #eaba5588"},{boxShadow:"0 0 0 transparent"}],200);
    }
    index++;
  }
  node.replaceChildren(parts);
}

function renderSquadPanel(data) {
  if (!aoSquadBody || !data) return;
  const teams = data.teams || [];
  if (aoSquadTeam) {
    const cur = squadTeamName || aoSquadTeam.value;
    const optionsHtml = teams.map(t =>
      `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("");
    if (aoSquadTeam.innerHTML !== optionsHtml) aoSquadTeam.innerHTML = optionsHtml;
    if (cur && teams.some(t => t.name === cur)) aoSquadTeam.value = cur;
    else if (teams.length) aoSquadTeam.value = teams[0].name;
    squadTeamName = aoSquadTeam.value || null;
  }
  const team = teams.find(t => t.name === squadTeamName);
  if (!team) {
    aoSquadBody.innerHTML = "";
    if (aoSquadPurse) aoSquadPurse.textContent = "";
    if (aoSquadCount) aoSquadCount.textContent = "";
    return;
  }
  const rows = sortTeamSquad(getTeamSquad(team.name, data), team.id, data)
    .map(player => {
      const typeLabel = playerIsCaptainOf(player, team.id) ? "Captain"
        : playerIsIconOf(player, team.id) ? "Icon" : "Player";
      return {
        id: player.id,
        name: player.name || "",
        photo: playerThumbSrc(player),
        typeLabel,
        priceText: typeLabel === "Player" ? fmtPoints(player.soldPrice || 0) : "Nil",
      };
    });
  drawStageSquad(aoSquadBody,team.id,rows);
  rollStageLabel(aoSquadPurse,`Remaining Points: ${fmtPoints(remainingPurse(data, team))}`);
  rollStageLabel(aoSquadCount,`Players: ${rows.length}`);
}

function renderViewerSquadFromData(data, teamId, prevRowIdsMap = null, teamSwitched = false) {
  const teamSelect = document.getElementById("ao-squad-team");
  const squadBody = document.getElementById("ao-squad-body");
  const squadPurse = document.getElementById("ao-squad-purse");
  const squadCount = document.getElementById("ao-squad-count");
  if (!teamSelect || !squadBody) return;
  const teams = Array.isArray(data?.teams)
    ? data.teams.filter(team => team && typeof team === "object" && team.id != null)
    : [];
  const optionsSig = teams.map(team => `${team.id}:${team.name}`).join("|");
  if (teamSelect.dataset.optionsSig !== optionsSig) {
    teamSelect.innerHTML = teams.map(team =>
      `<option value="${esc(team.id)}">${esc(team.name)}</option>`).join("");
    teamSelect.dataset.optionsSig = optionsSig;
  }
  teamSelect.value = teamId == null ? "" : String(teamId);
  const team = teams.find(item => String(item.id) === String(teamSelect.value));
  if (!team) {
    squadBody.innerHTML = "";
    if (squadPurse) squadPurse.textContent = "";
    if (squadCount) squadCount.textContent = "";
    return;
  }
  const hasCachedPlayers = Array.isArray(data?.players) && data.players.length > 0;
  if (appStateSnapshotLoading && !hasCachedPlayers) {
    squadBody.innerHTML = `<tr><td colspan="4" class="squad-empty">Loading squad...</td></tr>`;
    if (squadPurse) squadPurse.textContent = "";
    if (squadCount) squadCount.textContent = "";
    return;
  }
  const rows = sortTeamSquad(getTeamSquad(team.name, data), team.id, data)
    .map(player => {
      const typeLabel = playerIsCaptainOf(player, team.id) ? "Captain"
        : playerIsIconOf(player, team.id) ? "Icon" : "Player";
      return {
        id: player.id,
        name: player.name || "",
        photo: playerThumbSrc(player),
        typeLabel,
        priceText: typeLabel === "Player" ? fmtPoints(player.soldPrice || 0) : "Nil",
      };
    });
  const selectedKey = String(team.id);
  const previousIds = !teamSwitched && prevRowIdsMap ? prevRowIdsMap.get(selectedKey) : null;
  const newRowIds = new Set();
  if (previousIds) {
    rows.forEach(row => {
      if (row.id != null && !previousIds.has(String(row.id))) newRowIds.add(String(row.id));
    });
  }
  if (prevRowIdsMap) {
    prevRowIdsMap.set(selectedKey, new Set(rows.map(row => String(row.id))));
  }
  drawStageSquad(squadBody,team.id,rows);
  rollStageLabel(squadPurse,`Remaining Points: ${fmtPoints(remainingPurse(data, team))}`);
  rollStageLabel(squadCount,`Players: ${rows.length}`);
}

function donePlayerIds() {
  return [...(db.auction.soldPlayers || []), ...(db.auction.unsoldPlayers || [])];
}

function pendingPlayers() {
  const done = donePlayerIds();
  return db.players.filter(p => !done.includes(p.id) && !p.soldTo && !p.iconFor &&
    playerCaptainTeams(p).length === 0);
}

function resetAuctionAssignments() {
  const recordedSales = new Set(db.auction.soldPlayers || []);
  const boughtIds = new Set((db.players || [])
    .filter(player => player.auctionBought ||
      (recordedSales.has(player.id) && Number(player.soldPrice) > 0))
    .map(player => player.id));
  boughtIds.forEach(id => {
    const player = db.players.find(item => item.id === id);
    if (player && playerCaptainTeams(player).length === 0 && !player.iconFor) {
      assignPlayerToTeam(id, "— None —");
    }
  });
  db.auction.soldPlayers = [];
  db.auction.unsoldPlayers = [];
  db.auction.stagePlayerId = null;
  db.auction.lastSale = null;
  db.auction.lastEvent = { type: "reset", ts: Date.now() };
}

function updateUndoSaleButton() {
  if (!aoUndoSaleBtn) return;
  const sale = db.auction.lastSale;
  aoUndoSaleBtn.classList.toggle("hidden", !sale || sale.undone || session.role !== "admin");
  aoUndoSaleBtn.disabled = celebrating;
}

const auctionReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function auctionMotion(node, frames, duration, delay = 0) {
  if (!node) return;
  const reduced = auctionReducedMotion();
  return node.animate(reduced ? frames.map(({opacity = 1}) => ({opacity})) : frames,
    {duration: reduced ? 120 : duration, delay: reduced ? 0 : delay, easing: "ease-out", fill: "backwards"});
}

function prepareStageLayer(playerId) {
  const wrap = aoPhoto.parentElement;
  let layer = wrap.closest(".auction-player-layer");
  if (!layer) {
    const stack = document.createElement("div");
    stack.className = "auction-player-stack";
    layer = document.createElement("div");
    layer.className = "auction-player-layer";
    wrap.before(stack);
    stack.append(layer);
    layer.append(wrap, aoName, aoDetails);
  }
  if (layer.dataset.player === String(playerId)) return false;
  layer.parentElement.querySelector(".auction-outgoing")?.remove();
  if (layer.dataset.player) {
    const ghost = layer.cloneNode(true);
    ghost.classList.add("auction-outgoing");
    ghost.inert = true;
    ghost.setAttribute("aria-hidden", "true");
    ghost.querySelectorAll("[id]").forEach(n => n.removeAttribute("id"));
    layer.before(ghost);
    auctionMotion(ghost, [{opacity:1,transform:"translateX(0)"},{opacity:0,transform:"translateX(-24px)"}],180)
      .onfinish = () => ghost.remove();
  }
  layer.dataset.player = String(playerId);
  layer.getAnimations().forEach(a => a.cancel());
  auctionMotion(layer,[{opacity:0,transform:"translateX(24px)"},{opacity:1,transform:"none"}],280);
  return true;
}

function enterStageLabels() {
  [aoName,...aoDetails.children].forEach((node,i) =>
    auctionMotion(node,[{opacity:0,transform:"translateY(8px)"},{opacity:1,transform:"none"}],200,i*40));
}

async function decodedStagePhoto(src, onLateDecode) {
  const image = new Image();
  image.src = src;
  let timer;
  try {
    const decoded = image.decode().then(() => true, () => false);
    const result = await Promise.race([decoded,
      new Promise(resolve => { timer = setTimeout(() => resolve(null),600); })]);
    if (result === null) decoded.then(ready => { if (ready) onLateDecode(); });
    return result === true;
  } catch { return false; }
  finally { clearTimeout(timer); }
}

function showConfetti() {
  if (!confettiLayer) return;
  const old = confettiLayer.lastElementChild;
  if (old) auctionMotion(old,[{opacity:1},{opacity:0}],150).onfinish = () => old.remove();
  const batch = document.createElement("div");
  const pieces = document.createDocumentFragment();
  confettiLayer.classList.remove("hidden");
  const colors = ["#d90429", "#16a34a", "#f59e0b", "#3b82f6", "#a855f7", "#facc15", "#ec4899"];
  const count = auctionReducedMotion() ? 1 : matchMedia("(max-width: 700px)").matches ? 40 : 60;
  for (let i = 0; i < count; i++) {
    const p = document.createElement("div");
    p.className = "confetti-piece";
    p.style.left = Math.random() * 100 + "%";
    p.style.background = colors[i % colors.length];
    p.style.animationDelay = (Math.random() * 70) + "ms";
    p.style.transform = `rotate(${Math.random() * 360}deg)`;
    pieces.appendChild(p);
  }
  batch.append(pieces);
  batch.addEventListener("animationend", event => {
    event.target.remove();
    if (!batch.children.length) batch.remove();
  });
  confettiLayer.append(batch);
  auctionMotion(aoPhoto.closest(".stage-main"), [{boxShadow:"inset 0 0 0 transparent"},
    {boxShadow:"inset 0 0 16px #eab84a66"}, {boxShadow:"inset 0 0 0 transparent"}],400);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function showStagePlayer(p) {
  stageCurrent = p;
  requestAnimationFrame(() => {
    if (stageCurrent === p && isStagePlayerId(p.id)) renderAdminStagePlayer(p);
  });
  db.auction.stagePlayerId = p.id;
  publishLiveAuctionState();
  saveDB(db);
  scheduleStagePhotoWork(p, stageQueue.slice(0, 3));
  for (const next of stageQueue.slice(0,3)) {
    if (isRemotePhotoSrc(next?.photoUrl)) new Image().src = next.photoUrl;
  }
}

function renderAdminStagePlayer(p) {
  const changed = prepareStageLayer(p.id);
  aoSoldBtn.classList.remove("hidden");
  aoUnsoldBtn?.classList.remove("hidden");
  aoSkipBtn?.classList.remove("hidden");
  aoTeamPicker?.classList.add("hidden");
  updateUndoSaleButton();
  if (p.photoUrl || p.photo) {
    const stagePhotoSrc = playerPhotoSrc(p);
    aoPhoto.dataset.playerId = String(p.id ?? "");
    if (changed) aoPhoto.classList.add("hidden");
    const reveal = () => requestAnimationFrame(() => {
      if (stageCurrent !== p || !isStagePlayerId(p.id)) return;
      aoPhoto.src = stagePhotoSrc;
      aoPhoto.classList.remove("hidden");
      auctionMotion(aoPhoto,[{opacity:0},{opacity:1}],250);
    });
    decodedStagePhoto(stagePhotoSrc,reveal).then(ready => { if (ready) reveal(); });
  } else {
    aoPhoto.removeAttribute("src");
    aoPhoto.classList.add("hidden");
  }
  aoName.textContent = p.name || "—";
  const sold = (db.auction.soldPlayers || []).length;
  const unsold = (db.auction.unsoldPlayers || []).length;
  rollStageLabel(aoCounter,`${sold} sold · ${pendingPlayers().length} left · ${unsold} unsold`);
  aoDetails.innerHTML = `
    <span class="badge">${esc(p.role || "Player")}</span>
    <span class="stage-price">Base: ${fmtPoints(p.basePrice)}</span>
    ${p.soldTo ? `<div class="stage-team">${esc(p.soldTo)}</div>` : ""}`;

  if (changed) enterStageLabels();
}

function showUnsoldSummary() {
  const unsoldList = db.players.filter(p =>
    (db.auction.unsoldPlayers || []).includes(p.id));
  aoPhoto.classList.add("hidden");
  aoCounter.textContent = "";
  aoSoldBtn.classList.add("hidden");
  aoUnsoldBtn?.classList.add("hidden");
  aoSkipBtn?.classList.add("hidden");
  updateUndoSaleButton();
  if (unsoldList.length) {
    aoName.textContent = "Unsold Players";
    aoDetails.innerHTML = unsoldList.map(p =>
      `<div class="unsold-row"><span>${esc(p.name)}</span><span class="badge">${esc(p.role || "Player")}</span></div>`
    ).join("");
  } else {
    aoName.textContent = "All players sold! 🎉";
    aoDetails.innerHTML = "<div class='stage-team'>No unsold players.</div>";
  }
  db.auction.stagePlayerId = null;
  db.auction.lastEvent = { type: "done", ts: Date.now() };
  publishLiveAuctionState();
    saveDB(db);
}

function showNextStagePlayer() {
  if (!stageQueue.length) {
    // Recursion: unsold players go back into the draw for another round,
    // one after another, until a full pass sells everyone or admin ends it.
    const unsoldIds = db.auction.unsoldPlayers || [];
    if (unsoldIds.length) {
      const again = db.players.filter(p => unsoldIds.includes(p.id));
      db.auction.unsoldPlayers = [];
      stageQueue = shuffle(again);
      db.auction.lastEvent = { type: "reauction", ts: Date.now(), count: again.length };
      publishLiveAuctionState();
      saveDB(db);
      renderSquadPanel(db);
      stageToast(`🔁 ${again.length} unsold player(s) back in the draw`, "skip");
      showStagePlayer(stageQueue.shift());
      return;
    }
    // 4-second transition screen before the unsold summary
    aoPhoto.classList.add("hidden");
    aoCounter.textContent = "";
    aoSoldBtn.classList.add("hidden");
    aoUnsoldBtn?.classList.add("hidden");
    aoSkipBtn?.classList.add("hidden");
    updateUndoSaleButton();
    aoName.textContent = "Unsold Players appearing…";
    aoDetails.innerHTML = "<div class='stage-team'>Get ready 👀</div>";
    db.auction.stagePlayerId = null;
    db.auction.lastEvent = { type: "unsold-soon", ts: Date.now() };
    publishLiveAuctionState();
    saveDB(db);
    setTimeout(() => {
      if (!stageQueue.length && overlay && !overlay.classList.contains("hidden")) {
        showUnsoldSummary();
      }
    }, 4000);
    return;
  }
  showStagePlayer(stageQueue.shift());
}

function undoLastAuctionSale() {
  const sale = db.auction.lastSale;
  if (!sale || sale.undone || celebrating) return;
  const player = db.players.find(item => item.id === sale.pid);
  if (!player) {
    showToast("The player from the last sale could not be found.");
    return;
  }
  if (!confirm(`Undo ${player.name}'s sale to ${sale.team}?`)) return;

  const currentPlayer = stageCurrent;
  const currentIsPending = currentPlayer && currentPlayer.id !== player.id &&
    pendingPlayers().some(item => item.id === currentPlayer.id);
  assignPlayerToTeam(player.id, "— None —");
  sale.undone = true;
  db.auction.lastEvent = {
    type: "undo-sold", team: sale.team, player: player.name, pid: player.id, ts: Date.now(),
  };
  stageQueue = stageQueue.filter(item => item.id !== player.id);
  if (currentIsPending && !stageQueue.some(item => item.id === currentPlayer.id)) {
    stageQueue.unshift(currentPlayer);
  }
  stageQueue.unshift(player);
  squadTeamName = sale.team;
  updateUndoSaleButton();
  renderSquadPanel(db);
  stageToast(`Sale undone — ${player.name} returned to the auction`, "skip");
  showNextStagePlayer();
}

function openAuctionStage() {
  if (!overlay) return;
  if (!overlay.classList.contains("hidden")) return; // already open — don't rebuild queue
  stageQueue = shuffle(pendingPlayers());
  aoSoldBtn.classList.remove("hidden");
  aoUnsoldBtn?.classList.remove("hidden");
  aoSkipBtn?.classList.remove("hidden");
  if (aoTeamPicker) aoTeamPicker.classList.add("hidden");
  overlay.classList.remove("hidden");
  startLiveAuctionKeepalive();
  renderSquadPanel(db);
  showNextStagePlayer();
}

function closeAuctionStage() {
  stopLiveAuctionKeepalive();
  if (overlay) overlay.classList.add("hidden");
}

// Admin stage toast (viewport-fixed, same look as viewer)
const stageMessages = [];
let activeStageToast = false, stageToastLeaving = false, stageToastTimer;
function stageToast(text, type, sale = null) {
  stageMessages.push({text,type,sale});
  if (!activeStageToast) {
    activeStageToast = true;
    requestAnimationFrame(presentStageToast);
  } else if (!stageToastLeaving && document.querySelector("#live-auction-toast.is-visible")) {
    dismissStageToast(120);
  }
}

function dismissStageToast(ms) {
  if (stageToastLeaving) return;
  stageToastLeaving = true;
  clearTimeout(stageToastTimer);
  const el = document.getElementById("live-auction-toast");
  auctionMotion(el,[{opacity:1},{opacity:0,transform:"translate(-50%,-20px)"}],ms).onfinish = () => {
    el.classList.add("hidden");
    el.classList.remove("is-visible");
    stageToastLeaving = false;
    if (stageMessages.length) presentStageToast();
    else activeStageToast = false;
  };
}

function presentStageToast() {
  let el = document.getElementById("live-auction-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "live-auction-toast";
    el.setAttribute("role","status");
    document.body.append(el);
  }
  const {text,type,sale} = stageMessages.shift();
  const duration = type === "sold" ? 4000 : 3000;
  const bar = document.createElement("i");
  bar.className = "auction-toast-progress";
  const label = document.createElement("span");
  label.textContent = text;
  if (type === "sold" && sale) {
    const badge = document.createElement("strong");
    badge.className = "auction-sale-badge";
    badge.textContent = "★ SOLD";
    const player = document.createElement("b");
    player.textContent = sale.player;
    const destination = document.createElement("span");
    destination.textContent = "To " + sale.team + (sale.points ? " · " + sale.points : "");
    label.className = "auction-sale-announcement";
    label.replaceChildren(badge,player,destination);
  }
  el.replaceChildren(label,bar);
  el.className = "live-auction-toast is-visible " + type;
  if (!auctionReducedMotion()) bar.animate([{transform:"scaleX(1)"},{transform:"scaleX(0)"}],{duration,fill:"forwards"});
  if (type === "sold") {
    auctionMotion(label,[{transform:"scale(1)"},{transform:"scale(1.04)"},{transform:"scale(1)"}],300);
    requestAnimationFrame(showConfetti);
  }
  stageToastTimer = setTimeout(() => dismissStageToast(stageMessages.length ? 120 : 220),stageMessages.length ? 120 : duration);
}

function markStagePlayerUnsold() {
  if (!stageCurrent || celebrating) return false;
  markLiveAuctionAction();
  const player = stageCurrent;
  assignPlayerToTeam(player.id, "— None —");
  db.auction.unsoldPlayers = db.auction.unsoldPlayers || [];
  if (!db.auction.unsoldPlayers.includes(player.id)) {
    db.auction.unsoldPlayers.push(player.id);
  }
  db.auction.lastEvent = { type: "unsold", player: player.name, ts: Date.now() };
  publishLiveAuctionState();
  saveDB(db);
  renderSquadPanel(db);
  stageToast(`${player.name} — UNSOLD`, "unsold");
  showNextStagePlayer();
  return true;
}

if (overlay) {
  // SOLD → pick team → confirm → confetti → next player
  aoSoldBtn?.addEventListener("click", () => {
    if (!stageCurrent || celebrating) return;
    if (aoTeamSelect) {
      aoTeamSelect.innerHTML = `<option value="">— Select team —</option>` +
        db.teams.map(t => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("");
    }
    if (aoPriceInput) aoPriceInput.value = stageCurrent.basePrice || 0;
    aoTeamPicker?.classList.remove("hidden");
    aoSoldBtn.classList.add("hidden");
    aoUnsoldBtn?.classList.add("hidden");
    aoSkipBtn?.classList.add("hidden");
  });

  aoConfirmBtn?.addEventListener("click", () => {
    const teamName = aoTeamSelect?.value;
    if (!teamName || !stageCurrent || celebrating) return;
    const soldPrice = Math.max(0, Number(aoPriceInput?.value) || stageCurrent.basePrice || 0);

    // Validate: points cannot exceed team's remaining points
    const team = db.teams.find(t => t.name === teamName);
    if (team && soldPrice > remainingPurse(db, team)) {
      if (aoPriceError) {
        aoPriceError.textContent = "Points cannot be more than the team's remaining points";
        aoPriceError.classList.remove("hidden");
      }
      return;
    }
    if (aoPriceError) aoPriceError.classList.add("hidden");
    markLiveAuctionAction();
    celebrating = true;

    // Mark sold + record team + price
    db.auction.soldPlayers = db.auction.soldPlayers || [];
    if (!db.auction.soldPlayers.includes(stageCurrent.id)) {
      db.auction.soldPlayers.push(stageCurrent.id);
    }
    const player = assignPlayerToTeam(stageCurrent.id, teamName);
    if (player) {
      player.soldPrice = soldPrice;
      player.auctionBought = true;
    }
    db.auction.lastSale = {
      pid: stageCurrent.id, player: stageCurrent.name, team: teamName,
      price: soldPrice, ts: Date.now(), undone: false,
    };
    updateUndoSaleButton();
    squadTeamName = teamName;
    lastSoldRowId = stageCurrent.id;
    db.auction.lastEvent = { type: "sold", team: teamName, player: stageCurrent.name, price: soldPrice, pid: stageCurrent.id, ts: Date.now() };
    publishLiveAuctionState();
    saveDB(db);
    renderSquadPanel(db);
    stageToast(`SOLD to ${teamName}`, "sold", {
      player: stageCurrent.name, team: teamName, points: fmtPoints(soldPrice),
    });

    // Keep the celebration visible, but publish the next player almost immediately so
    // captain/viewer tabs do not wait for the admin animation before updating.
    aoConfirmBtn.disabled = true;
    aoTeamPicker?.classList.add("hidden");
    setTimeout(() => {
      celebrating = false;
      aoConfirmBtn.disabled = false;
      updateUndoSaleButton();
      showNextStagePlayer();
    }, 150);
  });

  aoUndoSaleBtn?.addEventListener("click", undoLastAuctionSale);

  // UNSOLD → mark unsold → next player
  aoUnsoldBtn?.addEventListener("click", () => {
    aoUnsoldBtn.disabled = true;
    try { markStagePlayerUnsold(); }
    finally { aoUnsoldBtn.disabled = false; }
  });

  aoSoldPanelUnsoldBtn?.addEventListener("click", () => {
    if (!stageCurrent || celebrating || confirmingSoldPanelUnsold) return;
    if (aoUnsoldConfirmPlayer) aoUnsoldConfirmPlayer.textContent = stageCurrent.name || "player";
    aoUnsoldConfirm?.classList.remove("hidden");
    aoUnsoldConfirmCancel?.focus();
  });
  aoUnsoldConfirmCancel?.addEventListener("click", () => {
    if (confirmingSoldPanelUnsold) return;
    aoUnsoldConfirm?.classList.add("hidden");
    aoSoldPanelUnsoldBtn?.focus();
  });
  aoUnsoldConfirm?.addEventListener("click", event => {
    if (event.target === aoUnsoldConfirm && !confirmingSoldPanelUnsold) {
      aoUnsoldConfirm.classList.add("hidden");
      aoSoldPanelUnsoldBtn?.focus();
    }
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || aoUnsoldConfirm?.classList.contains("hidden") ||
        confirmingSoldPanelUnsold) return;
    event.preventDefault();
    aoUnsoldConfirm.classList.add("hidden");
    aoSoldPanelUnsoldBtn?.focus();
  });
  aoUnsoldConfirmYes?.addEventListener("click", () => {
    if (confirmingSoldPanelUnsold || !stageCurrent || celebrating) return;
    confirmingSoldPanelUnsold = true;
    aoUnsoldConfirmYes.disabled = true;
    if (aoUnsoldConfirmCancel) aoUnsoldConfirmCancel.disabled = true;
    aoUnsoldConfirm?.classList.add("hidden");
    aoTeamPicker?.classList.add("hidden");
    try {
      markStagePlayerUnsold();
    } finally {
      confirmingSoldPanelUnsold = false;
      aoUnsoldConfirmYes.disabled = false;
      if (aoUnsoldConfirmCancel) aoUnsoldConfirmCancel.disabled = false;
    }
  });

  if (aoSquadTeam && aoSoldBtn && session.role === "admin") aoSquadTeam.addEventListener("change", () => {
    squadTeamName = aoSquadTeam.value;
    renderSquadPanel(db);
    publishLiveAuctionState();
  });
  aoTeamSelect?.addEventListener("change", () => {
    if (aoTeamSelect.value) {
      squadTeamName = aoTeamSelect.value;
      renderSquadPanel(db);
      publishLiveAuctionState();
    }
  });

  aoCloseBtn?.addEventListener("click", () => {
    // The stage "End Auction" button uses the same instant fast path as the page button.
    aoCloseBtn.disabled = true;
    try { endLiveAuction(); }
    finally { aoCloseBtn.disabled = false; }
  });
}

/* ---------- Viewer mirror stage (live.html — read-only) ---------- */
function initViewerStage() {
  // The viewer-only Exit button identifies the read-only mirror page.
  if (!document.getElementById("ao-exit")) return;
  const vOverlay = document.getElementById("auction-overlay");
  const vPhoto = document.getElementById("ao-photo");
  const vPhotoPlaceholder = document.getElementById("ao-photo-placeholder");
  const vPhotoInitials = document.getElementById("ao-photo-initials");
  const vName = document.getElementById("ao-name");
  const vDetails = document.getElementById("ao-details");
  const vCounter = document.getElementById("ao-counter");
  const vSquadTeam = document.getElementById("ao-squad-team");
  const vExit = document.getElementById("ao-exit");
  const vRejoin = document.getElementById("ao-rejoin");
  const vEnter = document.getElementById("enter-auction");
  const vSyncStatus = document.getElementById("live-auction-sync-status");
  const vEnded = document.getElementById("auction-ended-screen");
  const vEndedCount = document.getElementById("auction-ended-count");
  const vEndedTitle = document.getElementById("auction-ended-title");
  const vConnLost = document.getElementById("live-connection-lost");
  const vConnRefresh = document.getElementById("live-connection-refresh");
  const viewerOpenedAt = Date.now();
  let lastPlayerId = null, lastEventTs = 0, firstState = true, firstEventsState = true;
  const shownEventIds = new Set();
  const shownEventKeys = new Set();
  let currentLiveState = null;
  let currentLiveMetadata = {
    connected: liveAuctionConnectionAvailable,
    initialReadComplete: liveAuctionStatusInitialReadComplete,
    readable: liveAuctionRowReadable,
  };
  let lastResetEventTs = 0;
  let photoRequestGeneration = 0;
  let stagePhotoToken = 0;
  const photoCache = new Map();
  const photoRequests = new Map();
  const photoFallbackTimers = new Map();
  const missingPlayerFetches = new Set();
  // Storage URLs that failed to load twice — never retried again, only the placeholder.
  const failedPhotoUrls = new Set();
  let viewerExited = false;
  let viewerJoined = false;
  let viewerSelectedTeamId = "";
  let lastRenderedSquadKey = "";
  let lastRenderedViewerTeamId = "";
  const prevViewerSquadRowIds = new Map();

  const nav = document.querySelector(".site-header");
  const updateNavHeight = () => {
    if (nav) document.documentElement.style.setProperty("--nav-h", `${nav.getBoundingClientRect().height}px`);
  };
  updateNavHeight();
  window.addEventListener("resize", updateNavHeight, { passive: true });
  if (window.ResizeObserver && nav) new ResizeObserver(updateNavHeight).observe(nav);

  vEnter?.addEventListener("click", () => {
    if (!isAuctionLive()) return;
    viewerJoined = true;
    viewerExited = false;
    renderCurrentState();
  });
  vExit?.addEventListener("click", () => {
    viewerExited = true;
    vOverlay.classList.add("hidden");
    vRejoin?.classList.remove("hidden");
  });
  vRejoin?.addEventListener("click", () => {
    viewerExited = false;
    vRejoin.classList.add("hidden");
    renderCurrentState();
  });
  vSquadTeam?.addEventListener("change", () => {
    viewerSelectedTeamId = vSquadTeam.value;
    if (currentLiveState) renderSquadFromStatus(currentLiveState, true);
  });

  function showMsg(text, type) {
    stageToast(text,type);
  }

  function enqueueToast(toast) {
    stageToast(toast.text,toast.type,toast.sale);
  }

  function processLiveAuctionEvents(state) {
    if (!state || typeof state !== "object") return;
    const hasEventList = Array.isArray(state.events);
    const sourceEvents = hasEventList ? state.events : [state.lastEvent].filter(Boolean);
    const events = sourceEvents.slice().sort((a, b) =>
      (Number(a?.ts) || 0) - (Number(b?.ts) || 0));
    const isInitialState = firstEventsState;
    firstEventsState = false;
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      const id = String(event.id || `legacy-${liveAuctionEventKey(event)}`);
      const eventKey = liveAuctionEventKey(event);
      if (shownEventIds.has(id) || shownEventKeys.has(eventKey)) continue;
      shownEventIds.add(id);
      shownEventKeys.add(eventKey);
      if (isInitialState && (Number(event.ts) || 0) < viewerOpenedAt - 20000) continue;

      const type = String(event.type || "");
      const player = String(event.player || "Player");
      if (type === "sold") {
        const parts = [`SOLD to ${event.team || "team"}`, player];
        if (event.price != null && event.price !== "" && Number.isFinite(Number(event.price))) {
          parts.push(fmtPoints(Number(event.price)));
        }
        enqueueToast({
          text: parts.join(" · "),
          type: "sold",
          duration: 4000,
          sale: { player, team: event.team || "team", points: parts[2] || "" },
        });
      } else if (type === "unsold") {
        enqueueToast({ text: `${player} is UNSOLD`, type: "unsold", duration: 3000 });
      } else if (type === "skip") {
        enqueueToast({ text: `${player} skipped`, type: "skip", duration: 3000 });
      } else if (type === "ended") {
        enqueueToast({ text: "Auction has ended", type: "ended", duration: 3000 });
      }
    }
  }

  function clearPlayer() {
    lastPlayerId = null;
    const layer = vName.closest(".auction-player-layer");
    if (layer) delete layer.dataset.player;
    stagePhotoToken++;
    vPhoto?.removeAttribute("src");
    vPhoto?.classList.add("hidden");
    vPhoto?.classList.remove("is-preview");
    vPhoto?.classList.remove("is-fading");
    vPhoto?.removeAttribute("data-player-id");
    vPhotoPlaceholder?.classList.add("hidden");
    if (vName) vName.textContent = "Waiting for players…";
    if (vDetails) vDetails.innerHTML = "";
    if (vCounter) vCounter.textContent = "";
  }

  function showEnded(state) {
    const sold = Number(state?.counts?.sold) || 0;
    const ended = state?.ended === true;
    if (vEndedTitle) vEndedTitle.textContent = ended ? "Auction has ended" : "Auction is not live yet";
    if (vEndedCount) {
      vEndedCount.textContent = ended ? `${sold} player${sold === 1 ? "" : "s"} sold` : "Check back when the auction starts.";
    }
    vEnded?.classList.remove("hidden");
    vOverlay.classList.add("hidden");
    vExit?.classList.add("hidden");
    vEnter?.classList.add("hidden");
    vRejoin?.classList.add("hidden");
    viewerJoined = false;
    viewerExited = false;
    clearPlayer();
  }

  function updateSyncStatus(metadata, stale = false) {
    if (!vSyncStatus) return;
    // Treat a gap of 12s+ since the last successful row read as "Reconnecting...".
    const age = liveAuctionLastReadAt ? Date.now() - liveAuctionLastReadAt : Infinity;
    const staleRead = stale || age >= 12000;
    if (metadata?.connected && metadata?.readable && !staleRead) {
      vSyncStatus.classList.add("hidden");
      return;
    }
    vSyncStatus.textContent = metadata?.initialReadComplete ? "Reconnecting..." : "Connecting...";
    vSyncStatus.classList.remove("hidden");
  }

  // If the viewer cannot read the row for 15s in a row, it may have ended — say so
  // instead of leaving the stage looking live.
  function updateConnectionLost() {
    if (!vConnLost) return;
    const age = liveAuctionLastMessageAt ? Date.now() - liveAuctionLastMessageAt : Infinity;
    const lost = liveAuctionStatusInitialReadComplete && liveAuctionLastMessageAt > 0 &&
      age >= 12000 && isAuctionLive();
    vConnLost.classList.toggle("hidden", !lost);
  }

  function showPhotoPlaceholder(player) {
    if (!vPhotoPlaceholder) return;
    vPhoto?.removeAttribute("src");
    vPhoto?.classList.add("hidden");
    vPhoto?.classList.remove("is-preview");
    vPhoto?.classList.remove("is-fading");
    vPhotoPlaceholder.classList.remove("hidden");
    const words = String(player?.name || "").trim().split(/\s+/).filter(Boolean);
    const initials = words.length > 1
      ? `${words[0][0]}${words[words.length - 1][0]}`
      : (words[0] || "??").slice(0, 2);
    if (vPhotoInitials) vPhotoInitials.textContent = initials.toUpperCase();
  }

  const preloadedPhotoUrls = new Set();
  // Warm the browser cache for an upcoming Storage photo URL so the stage swaps instantly.
  function preloadPhoto(src) {
    if (!isRemotePhotoSrc(src) || preloadedPhotoUrls.has(src)) return;
    preloadedPhotoUrls.add(src);
    const img = new Image();
    img.decoding = "async";
    img.src = src;
  }

  function withCacheBuster(src) {
    return /([?&])v=\d+/.test(src)
      ? src.replace(/([?&])v=\d+/, `$1v=${Date.now()}`)
      : `${src}${src.includes("?") ? "&" : "?"}retry=${Date.now()}`;
  }

  // Try a Storage URL; on failure retry twice, one second apart, with a cache-buster.
  function loadRemotePhoto(url, attempt = 0) {
    return new Promise(resolve => {
      const startedAt = performance.now();
      const candidate = attempt === 0 ? url : withCacheBuster(url);
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        console.info("[auction-timing] photo loaded", {
          photoMs: performance.now() - startedAt,
          attempt,
          url: candidate,
        });
        resolve(candidate);
      };
      img.onerror = () => {
        if (attempt >= 2) { resolve(""); return; }
        setTimeout(() => resolve(loadRemotePhoto(url, attempt + 1)), 1000);
      };
      img.src = candidate;
    });
  }

  // Blur the inline preview in while the real photo loads.
  function showStagePreview(src, token) {
    if (!vPhoto || token !== stagePhotoToken) return;
    if (vPhoto.getAttribute("src") !== src) vPhoto.src = src;
    vPhoto.classList.add("is-preview");
    vPhoto.classList.remove("is-fading");
    vPhoto.classList.remove("hidden");
    vPhotoPlaceholder?.classList.add("hidden");
  }

  // Swap in the loaded photo with a short fade.
  async function revealStagePhoto(src, token, decoded = false) {
    if (!vPhoto || token !== stagePhotoToken) return;
    if (!decoded) {
      const reveal = () => requestAnimationFrame(() => revealStagePhoto(src,token,true));
      if (await decodedStagePhoto(src,reveal)) reveal();
      return;
    }
    vPhoto.classList.remove("is-preview");
    vPhoto.classList.remove("hidden");
    vPhotoPlaceholder?.classList.add("hidden");
    if (vPhoto.getAttribute("src") !== src) {
      vPhoto.classList.add("is-fading");
      vPhoto.src = src;
    }
    const settle = () => {
      if (!vPhoto || vPhoto.getAttribute("src") !== src) return;
      requestAnimationFrame(() => vPhoto.classList.remove("is-fading"));
    };
    if (vPhoto.complete && vPhoto.naturalWidth > 0) settle();
    else vPhoto.addEventListener("load", settle, { once: true });
  }

  // Show the stage photo straight from the published live state: the Storage URL,
  // the inline preview (blurred) while it loads, placeholder only as a last resort.
  function showPlayerPhoto(playerId, player) {
    if (!vPhoto) return;
    const key = String(playerId);
    const token = ++stagePhotoToken;
    vPhoto.dataset.playerId = key;

    const url = player && isRemotePhotoSrc(player.photoUrl) ? String(player.photoUrl) : "";
    const preview = player && typeof player.preview === "string" && player.preview
      ? player.preview : "";
    const cached = photoCache.get(key) || "";

    if (!url) {
      if (preview) showStagePreview(preview, token);
      else if (cached) revealStagePhoto(cached, token);
      else showPhotoPlaceholder(player);
      if (!cached) schedulePhotoFallback(key);
      return;
    }

    if (failedPhotoUrls.has(url)) { showPhotoPlaceholder(player); return; }
    if (vPhoto.getAttribute("src") !== url) {
      if (preview) showStagePreview(preview, token);
      else showPhotoPlaceholder(player);
    }

    loadRemotePhoto(url).then(finalUrl => {
      if (token !== stagePhotoToken) return;
      if (!finalUrl) {
        // Keep the placeholder only once every retry has failed.
        failedPhotoUrls.add(url);
        showPhotoPlaceholder(player);
        return;
      }
      preloadedPhotoUrls.add(finalUrl);
      if (vPhoto.getAttribute("src") === finalUrl) {
        vPhoto.classList.remove("is-preview");
        vPhoto.classList.remove("hidden");
        vPhotoPlaceholder?.classList.add("hidden");
        return;
      }
      revealStagePhoto(finalUrl, token);
    });
  }

  // Last-resort fallback: 10s after a player appears with no Storage URL, fetch the
  // photo from app_state ONCE (10s timeout, no repeated retries).
  function schedulePhotoFallback(playerId) {
    if (playerId == null) return;
    const key = String(playerId);
    if (photoFallbackTimers.has(key)) return;
    const timer = setTimeout(() => {
      photoFallbackTimers.delete(key);
      const state = currentLiveState;
      if (!state || String(state.stagePlayerId) !== key) return;
      if (isRemotePhotoSrc(state.player?.photoUrl)) return;
      if (photoCache.has(key)) return;
      requestPlayerPhoto(key);
    }, 10000);
    photoFallbackTimers.set(key, timer);
  }

  function withTimeout(promise, ms, message) {
    let timer;
    return Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  async function fetchPlayersForPhoto() {
    const client = sbClient || await getSupabaseClient();
    if (!client) throw new Error("Supabase client is unavailable.");
    const { data, error } = await withTimeout(
      client.from("app_state").select("players:data->players").eq("id", 1).maybeSingle(),
      10000,
      "Timed out loading player photos."
    );
    if (error) throw error;
    const players = data?.players || data?.["data->players"];
    if (!Array.isArray(players)) throw new Error("Player data is unavailable for photo loading.");
    return players;
  }

  // Single app_state fetch as a last-resort fallback (10s timeout, no repeated retries).
  function requestPlayerPhoto(playerId) {
    if (playerId == null) return Promise.resolve(null);
    const key = String(playerId);
    if (photoCache.has(key)) return Promise.resolve(photoCache.get(key));
    if (photoRequests.has(key)) return photoRequests.get(key);
    const generation = photoRequestGeneration;
    let request;
    request = (async () => {
      try {
        const players = await fetchPlayersForPhoto();
        const player = players.find(item => String(item.id) === key);
        if (player?.photo) {
          if (generation === photoRequestGeneration) photoCache.set(key, player.photo);
          if (String(currentLiveState?.stagePlayerId) === key) {
            showPlayerPhoto(key, currentLiveState.player);
          }
          return player.photo;
        }
        if (!player) throw new Error("Player photo record was not found.");
      } catch (error) {
        console.warn(`Could not load the photo for player ${key}.`, error);
      }
      return null;
    })().finally(() => {
      if (photoRequests.get(key) === request) photoRequests.delete(key);
    });
    photoRequests.set(key, request);
    return request;
  }

  async function fetchMissingPlayerOnce(playerId) {
    const key = String(playerId);
    if (missingPlayerFetches.has(key)) return;
    missingPlayerFetches.add(key);
    const generation = photoRequestGeneration;
    try {
      const client = sbClient || await getSupabaseClient();
      if (!client) throw new Error("Supabase client is unavailable.");
      const { data, error } = await withTimeout(
        client.from("app_state").select("data").eq("id", 1).maybeSingle(),
        10000,
        "Timed out loading player data."
      );
      if (error) throw error;
      const player = (data?.data?.players || []).find(item => String(item.id) === key);
      if (!player) throw new Error(`Player ${key} was not found in app_state.`);
      if (player.photo && generation === photoRequestGeneration) {
        photoCache.set(key, player.photo);
        if (String(currentLiveState?.stagePlayerId) === key) {
          showPlayerPhoto(key, currentLiveState.player);
        }
      }
    } catch (error) {
      console.warn("Could not refresh missing live player data.", error);
    }
  }

  function renderSquadFromStatus(state, force = false) {
    const squadsObj = state && state.squads && typeof state.squads === "object" &&
      !Array.isArray(state.squads) ? state.squads : {};
    // An EMPTY squads object must be treated as "no live squads". A broadcast payload only
    // carries the one team that changed (and the small start/reset/end row carries none),
    // so an empty object here would otherwise leave the viewer with an empty dropdown and
    // "No squad yet" instead of the real squads.
    const hasStateSquads = Object.keys(squadsObj).length > 0;
    const statusTeams = Array.isArray(state?.teams)
      ? state.teams.filter(team => team && typeof team === "object" && team.id != null)
      : [];
    const squadObjectTeams = Object.entries(squadsObj)
      .map(([id, entry]) => ({ id, name: entry?.name || "" }));
    const dbTeams = Array.isArray(db.teams)
      ? db.teams.filter(team => team && typeof team === "object" && team.id != null)
      : [];
    // One dropdown for every role: the published live teams, the teams inside the live
    // squads object and the teams already in the shared snapshot, de-duplicated by id. The
    // snapshot team object is preferred so the remaining points are computed exactly like
    // the Admin screen (it needs `purse`/`budget`).
    const teams = [];
    const seenTeamIds = new Set();
    const addTeam = team => {
      const key = String(team.id);
      if (seenTeamIds.has(key)) return;
      seenTeamIds.add(key);
      const snapshotTeam = dbTeams.find(item => String(item.id) === key);
      teams.push(snapshotTeam || { id: team.id, name: team.name || "" });
    };
    [statusTeams, squadObjectTeams, dbTeams].forEach(list => list.forEach(addTeam));

    if (teams.length && !viewerSelectedTeamId) {
      // First look for the owner's own team, then the team the admin is showing, then the
      // first team in the list — never leave the dropdown without a selection.
      const ownerTeam = session.role === "owner"
        ? (Array.isArray(db.teams) ? db.teams : []).find(t =>
            (t.email || "").trim().toLowerCase() === (session.email || "").toLowerCase())
        : null;
      if (ownerTeam && teams.some(team => String(team.id) === String(ownerTeam.id))) {
        viewerSelectedTeamId = String(ownerTeam.id);
      } else if (state?.teamId != null && teams.some(team => String(team.id) === String(state.teamId))) {
        viewerSelectedTeamId = String(state.teamId);
      } else {
        viewerSelectedTeamId = String(teams[0].id);
      }
    }

    if (!teams.some(team => String(team.id) === viewerSelectedTeamId)) {
      const defaultTeam = teams.find(team => String(team.id) === String(state?.teamId));
      viewerSelectedTeamId = defaultTeam ? String(defaultTeam.id)
        : teams.length ? String(teams[0].id) : "";
    }
    if (vSquadTeam) vSquadTeam.disabled = false;

    const teamSwitched = lastRenderedViewerTeamId !== "" && lastRenderedViewerTeamId !== viewerSelectedTeamId;
    const squadBody = document.getElementById("ao-squad-body");
    const squadPurse = document.getElementById("ao-squad-purse");
    const squadCount = document.getElementById("ao-squad-count");
    if (vSquadTeam) {
      const optionsSig = teams.map(team => `${team.id}:${team.name}`).join("|");
      if (vSquadTeam.dataset.optionsSig !== optionsSig) {
        vSquadTeam.innerHTML = teams.map(team =>
          `<option value="${esc(team.id)}">${esc(team.name)}</option>`).join("");
        vSquadTeam.dataset.optionsSig = optionsSig;
      }
      vSquadTeam.value = viewerSelectedTeamId;
    }

    const squadEntry = hasStateSquads ? squadsObj[viewerSelectedTeamId] : null;

    if (squadEntry && typeof squadEntry === "object") {
      const renderKey = `squads|${JSON.stringify(squadEntry)}|${viewerSelectedTeamId}`;
      if (!force && renderKey === lastRenderedSquadKey && squadBody && squadBody.children.length > 0) {
        return;
      }
      lastRenderedSquadKey = renderKey;
      lastRenderedViewerTeamId = viewerSelectedTeamId;

      const rawRows = Array.isArray(squadEntry.rows) ? squadEntry.rows : [];
      const rows = rawRows.map(row => {
        const dbPlayer = findPlayerById(row?.id);
        const rawType = String(row?.type || "player").toLowerCase();
        const typeLabel = formatSquadTypeLabel(rawType);
        const priceText = rawType === "captain" || rawType === "icon" || row?.price === "Nil"
          ? "Nil"
          : fmtPoints(row?.price || 0);
        return {
          id: row?.id ?? dbPlayer?.id ?? "",
          name: String(row?.name || dbPlayer?.name || ""),
          photo: row?.thumbUrl ? String(row.thumbUrl) : (dbPlayer ? playerThumbSrc(dbPlayer) : undefined),
          typeLabel,
          priceText,
        };
      });
      const previousIds = !teamSwitched ? prevViewerSquadRowIds.get(viewerSelectedTeamId) : null;
      const newRowIds = new Set();
      if (previousIds) {
        rows.forEach(row => {
          if (row.id != null && !previousIds.has(String(row.id))) newRowIds.add(String(row.id));
        });
      }
      prevViewerSquadRowIds.set(viewerSelectedTeamId, new Set(rows.map(row => String(row.id))));
      drawStageSquad(squadBody,viewerSelectedTeamId,rows);
      rollStageLabel(squadPurse,`Remaining Points: ${fmtPoints(squadEntry.remaining || 0)}`);
      const countVal = Number.isFinite(Number(squadEntry.count)) ? Number(squadEntry.count) : rows.length;
      rollStageLabel(squadCount,`Players: ${countVal}`);
      return;
    }

    // No live squad for this team (yet, or ever) — the small start/reset/end row carries no
    // squads and a sale only ships the one team that changed. Render from the shared snapshot
    // so Captain, Icon and bought players are always listed, with the same remaining points
    // and player count the Admin screen computes.
    const fallbackKey = `db|${db._ts ?? 0}|${appStateSnapshotLoading ? 1 : 0}|${viewerSelectedTeamId}`;
    if (!force && fallbackKey === lastRenderedSquadKey) return;
    lastRenderedSquadKey = fallbackKey;
    lastRenderedViewerTeamId = viewerSelectedTeamId;
    renderViewerSquadFromData({ ...db, teams }, viewerSelectedTeamId, prevViewerSquadRowIds, teamSwitched);
  }

  window.__renderLiveAuctionSquad = () => {
    if (!viewerJoined || !currentLiveState) return;
    const liveSquads = currentLiveState.squads;
    if (liveSquads && typeof liveSquads === "object" && !Array.isArray(liveSquads) &&
        Object.keys(liveSquads).length > 0) {
      refreshMountedThumbnailsFromDB();
      return;
    }
    renderSquadFromStatus(currentLiveState, true);
  };

  let renderedPhotoUrl, renderedPreview;
  function renderPlayerFromStatus(state) {
    const changed = prepareStageLayer(state.stagePlayerId);
    const player = state.player && String(state.player.id) === String(state.stagePlayerId)
      ? state.player : null;
    if (!player) {
      if (changed) stagePhotoToken++;
      delete vName.dataset.signature;
      renderedPhotoUrl = renderedPreview = undefined;
      vName.textContent = "Loading player...";
      vDetails.innerHTML = "";
      showPhotoPlaceholder(null);
      fetchMissingPlayerOnce(state.stagePlayerId);
    } else {
      const signature = JSON.stringify([player.id,player.name,player.role,player.basePrice]);
      if (changed || vName.dataset.signature !== signature) {
        vName.dataset.signature = signature;
        vName.textContent = player.name || "Loading player...";
        vDetails.innerHTML = `
          <span class="badge">${esc(player.role || "Player")}</span>
          <span class="stage-price">Base: ${fmtPoints(player.basePrice)}</span>`;
        enterStageLabels();
      }
      if (changed || vPhoto.dataset.playerId !== String(player.id) ||
          renderedPhotoUrl !== player.photoUrl || renderedPreview !== player.preview) {
        renderedPhotoUrl = player.photoUrl;
        renderedPreview = player.preview;
        showPlayerPhoto(state.stagePlayerId, player);
      }
    }
    const counts = state.counts || {};
    rollStageLabel(vCounter,`${Number(counts.sold) || 0} sold · ${Number(counts.left) || 0} left · ${Number(counts.unsold) || 0} unsold`);
  }

  function showStageEvent(state) {
    const event = state.lastEvent || {};
    if (!event.ts || event.ts <= lastEventTs) return;
    lastEventTs = event.ts;
    if (["sold", "unsold", "skip", "ended"].includes(event.type)) {
      return;
    } else if (event.type === "unsold-soon") {
      showMsg("Unsold players appearing…", "unsold");
    } else if (event.type === "reauction") {
      showMsg("Unsold players back in the draw", "skip");
    } else if (event.type === "undo-sold") {
      showMsg(`${event.player || "Player"} returned to the auction`, "skip");
    } else if (event.type === "done") {
      showMsg("Auction finished", "done");
    }
  }

  function renderCurrentState() {
    const state = currentLiveState;
    const metadata = currentLiveMetadata;
    if (!state || !metadata.readable) {
      updateSyncStatus(metadata);
      return;
    }
    if (isAuctionLive()) {
      updateSyncStatus(metadata);
      vEnded?.classList.add("hidden");
      if (!viewerExited) viewerJoined = true;
    } else {
      updateSyncStatus(metadata);
      showEnded(state);
      return;
    }
    const inStage = viewerJoined && !viewerExited;
    vOverlay.classList.toggle("hidden", !inStage);
    vExit?.classList.toggle("hidden", !inStage);
    vEnter?.classList.toggle("hidden", inStage);
    if (viewerExited) vRejoin?.classList.remove("hidden");
    else vRejoin?.classList.add("hidden");

    // Storage photos are served straight from the published URLs and preloaded here
    // (the next two players too). No app_state fetch on the viewer path.
    preloadPhoto(state.player?.photoUrl);
    (Array.isArray(state.next) ? state.next : []).forEach(item => preloadPhoto(item?.photoUrl));
    preloadPhoto(state.nextPhotoUrl);
    if (!inStage) return;

    showStageEvent(state);
    renderSquadFromStatus(state);
    const playerId = state.stagePlayerId;
    if (playerId !== lastPlayerId) {
      lastPlayerId = playerId;
      if (playerId == null) clearPlayer();
    }
    if (playerId != null) renderPlayerFromStatus(state);
  }

  let renderFrame = 0;
  function acceptLiveState(state, metadata = currentLiveMetadata) {
    currentLiveMetadata = metadata || currentLiveMetadata;
    processLiveAuctionEvents(state);
    const wasOnEndedScreen = !!vEnded && !vEnded.classList.contains("hidden");
    if (state?.live === true && wasOnEndedScreen) {
      viewerJoined = true;
      viewerExited = false;
    }
    if (state?.live === true && state.lastEvent?.type === "reset" &&
        state.lastEvent.ts && state.lastEvent.ts !== lastResetEventTs) {
      lastResetEventTs = state.lastEvent.ts;
      photoRequestGeneration++;
      stagePhotoToken++;
      photoCache.clear();
      photoRequests.clear();
      photoFallbackTimers.forEach(timer => clearTimeout(timer));
      photoFallbackTimers.clear();
      missingPlayerFetches.clear();
      preloadedPhotoUrls.clear();
      failedPhotoUrls.clear();
      prevViewerSquadRowIds.clear();
      lastRenderedSquadKey = "";
      lastPlayerId = null;
      vPhoto?.removeAttribute("data-player-id");
      vPhoto?.removeAttribute("src");
      vPhoto?.classList.add("hidden");
      vPhotoPlaceholder?.classList.add("hidden");
    }
    if (firstState && state) {
      lastEventTs = Number(state.lastEvent?.ts) || 0;
      firstState = false;
    }
    currentLiveState = state;
    if (!renderFrame) renderFrame = requestAnimationFrame(() => {
      renderFrame = 0;
      renderCurrentState();
    });
  }
  liveAuctionStatusListeners.add(acceptLiveState);
  // Health checks every 2s: keep the sync chip and the "connection lost" notice current.
  setInterval(() => {
    if (document.visibilityState === "hidden") return;
    updateSyncStatus(currentLiveMetadata);
    updateConnectionLost();
  }, 2000);
  vConnRefresh?.addEventListener("click", () => location.reload());
  acceptLiveState(liveAuctionRowReadable ? liveAuctionRow : null, currentLiveMetadata);
  updateConnectionLost();
}

function refreshAuctionLiveUI() {
  const live = isAuctionLive();
  const isAdmin = session.role === "admin";

  if (liveBadge) liveBadge.classList.toggle("hidden", !live);
  document.querySelectorAll(".scorecard-header-actions .live-badge")
    .forEach(badge => badge.classList.toggle("hidden", !live));
  if (startAuctionBtn) startAuctionBtn.classList.toggle("hidden", live || !isAdmin);
  if (endAuctionBtn) endAuctionBtn.classList.toggle("hidden", !live || !isAdmin);
  if (resetAuctionBtn) resetAuctionBtn.classList.toggle("hidden", live || !isAdmin);

  const heroChip = document.getElementById("hero-live-chip");
  if (heroChip) {
    heroChip.classList.toggle("hidden", !live);
    heroChip.toggleAttribute("hidden", !live);
  }

  // "View Auction" links show for admin, owners and audience only while the auction is
  // live. Toggle the existing element (never re-create it, never touch its href): the
  // `hidden` attribute is the source of truth; the class keeps older markup in sync.
  document.querySelectorAll(".view-auction-btn").forEach(btn => {
    btn.classList.toggle("hidden", !live);
    btn.toggleAttribute("hidden", !live);
  });

}

startAuctionBtn?.addEventListener("click", () => {
  markLiveAuctionAction();
  resetAuctionAssignments();
  db.auction.live = true;
  db.auction.liveAt = Date.now();
  stageQueue = [];
  stageCurrent = null;
  celebrating = false;
  updateUndoSaleButton();
  publishLiveAuctionState({ resetRevision: true });
  // Tell viewers at once with the small live_auction row, then persist the big
  // app_state in the background and publish the full stage state.
  writeLiveAuctionStatusRow({
    live: true,
    ended: false,
    stagePlayerId: null,
    startedAt: db.auction.liveAt,
    counts: liveCountsSnapshot(),
  }).catch(error => console.error("Could not tell viewers the auction started.", error));
  scheduleBackgroundAuctionSave("auction-start", () => saveDB(db));
  refreshAuctionLiveUI();
  // Full-screen player draw appears after a short delay
  setTimeout(() => { if (db.auction.live) openAuctionStage(); }, 4000);
});
resetAuctionBtn?.addEventListener("click", () => {
  if (!confirm("Reset the auction and return auction-bought players to the pool?")) return;
  markLiveAuctionAction();
  resetAuctionAssignments();
  db.auction.live = false;
  db.auction.liveAt = null;
  stageQueue = [];
  stageCurrent = null;
  celebrating = false;
  closeAuctionStage();
  updateUndoSaleButton();
  publishLiveAuctionState();
  // Fast path: leave the stage at once, tell viewers with the small row, save later.
  writeLiveAuctionStatusRow({
    live: false,
    ended: false,
    stagePlayerId: null,
    counts: liveCountsSnapshot(),
  }).catch(error => {
    console.error("Could not tell viewers the auction was reset.", error);
    showToast("Could not reach viewers. Check the connection and retry.");
  });
  scheduleBackgroundAuctionSave("auction-reset", () => saveDB(db));
  refreshAuctionLiveUI();
});

// End Auction — instant fast path: leave the stage and tell viewers first, persist later.
function endLiveAuction() {
  markLiveAuctionAction();
  // (a) React immediately; nothing here is awaited.
  if (endAuctionBtn) {
    endAuctionBtn.disabled = true;
    if (endAuctionBtn.dataset.idleLabel == null) endAuctionBtn.dataset.idleLabel = endAuctionBtn.textContent;
    endAuctionBtn.textContent = "Ending...";
  }
  if (aoCloseBtn) aoCloseBtn.disabled = true;

  db.auction.live = false;
  db.auction.lastEvent = { type: "ended", ts: Date.now() };
  closeAuctionStage();
  publishLiveAuctionState({ ended: true });

  // (b) Write ONLY the small live_auction row (no squads, no photos), with retries.
  writeLiveAuctionStatusRow({
    live: false,
    ended: true,
    stagePlayerId: null,
    counts: liveCountsSnapshot(),
  }).then(() => {
    clearLiveEndWarning();
    showToast("Auction ended");
  }).catch(error => {
    console.error("Could not tell viewers the auction ended.", error);
    showLiveEndWarning();
  }).finally(() => {
    if (endAuctionBtn) {
      endAuctionBtn.disabled = false;
      endAuctionBtn.textContent = endAuctionBtn.dataset.idleLabel || "■ End Auction";
      delete endAuctionBtn.dataset.idleLabel;
    }
    if (aoCloseBtn) aoCloseBtn.disabled = false;
  });

  // (c) Persist to app_state afterwards, off the click path, once per click.
  scheduleBackgroundAuctionSave("auction-end", () => saveDB(db));
}
endAuctionBtn?.addEventListener("click", () => endLiveAuction());

/* ---------- Matches / Scorecards ---------- */
function squadForTeam(teamName) {
  return getTeamSquad(teamName);
}
function squadNames(teamName) {
  return [...new Set(squadForTeam(teamName).map(p => p.name))];
}
function findMatch(id) { return (db.matches || []).find(m => m.id === id); }
function newMatch(team1, team2, date, overs, venue, tournament) {
  const inn = t => ({ batting: t, bowling: t === team1 ? team2 : team1, balls: [], striker: "", nonStriker: "", bowler: "", out: [], batters: [], bowlers: [], retired: [] });
  // Manually-added matches are always league matches. Playoff matches are created
  // by the app (createPlayoffs) and carry their own stage. Old saved matches have
  // no `stage` — matchStage() treats those as "league" so nothing crashes.
  return { id: uid(), team1, team2, date, overs, venue, tournament: tournament || "", status: "upcoming", stage: "league", innings: [inn(team1), inn(team2)], currentInnings: 0 };
}
function oversText(legal) { return `${Math.floor(legal / 6)}.${legal % 6}`; }
function isLegalBall(b) { return !(b.wide || b.noBall || b.extra === "wide" || b.extra === "noball"); }
function extrasBreakdown(inn) {
  const map = { wide: [0, 0], noball: [0, 0], bye: [0, 0], legbye: [0, 0], widebye: [0, 0] }; // [count, declared]
  (inn.balls || []).forEach(b => {
    if (b.extra && map[b.extra]) { map[b.extra][0]++; if (b.declared) map[b.extra][1]++; }
  });
  return map;
}
function inningsScore(inn) {
  let runs = 0, wkts = 0, legal = 0;
  (inn.balls || []).forEach(b => {
    runs += (b.runs || 0) + (b.wide ? 1 : 0) + (b.noBall ? 1 : 0);
    if (isLegalBall(b)) legal++;
    if (b.wicket) wkts++;
  });
  return { runs, wkts, legal, overs: oversText(legal) };
}
function inningsDone(m, inn, idx, firstInn) {
  const s = inningsScore(inn);
  const isSuper = !!inn.super;
  const maxBalls = isSuper ? 6 : (m.overs || 20) * 6;
  const maxWkts = isSuper ? 2 : Math.min(10, Math.max(1, squadNames(inn.batting).length - 1));
  if (s.legal >= maxBalls || s.wkts >= maxWkts) return true;
  // Chase: 2nd innings ends when target reached
  if (idx === 1) {
    const first = firstInn || m.innings[0];
    const target = inningsScore(first).runs + 1;
    if (s.runs >= target) return true;
  }
  return false;
}
let requiredRunsCollapsed = false;
function requiredRunsState(match) {
  if (!match) return null;
  const isSuperOver = !!(match.superOver && Array.isArray(match.superOver.innings));
  let firstInn, chaseInn, totalBalls;
  if (isSuperOver) {
    const superInnings = match.superOver.innings;
    if (superInnings.length < 2 || Number(match.superOver.current || 0) !== 1) return null;
    [firstInn, chaseInn] = superInnings;
    totalBalls = 6;
  } else {
    if (String(match.status || "").toLowerCase() !== "live" || Number(match.currentInnings) !== 1) return null;
    if (!Array.isArray(match.innings) || match.innings.length < 2) return null;
    [firstInn, chaseInn] = match.innings;
    const overs = Number(match.overs || 20);
    if (!Number.isFinite(overs) || overs <= 0) return null;
    totalBalls = overs * 6;
  }
  if (!firstInn || !chaseInn || !Array.isArray(firstInn.balls) || !Array.isArray(chaseInn.balls)) return null;
  if (!inningsDone(match, firstInn, 0, firstInn)) return null;
  if (isSuperOver && inningsDone(match, chaseInn, 1, firstInn)) return null;

  const firstScore = inningsScore(firstInn);
  const chaseScore = inningsScore(chaseInn);
  const firstRuns = Number(firstScore.runs);
  const scored = Math.max(0, Number(chaseScore.runs));
  const legalBalls = Number(chaseScore.legal);
  if (![firstRuns, scored, legalBalls].every(Number.isFinite)) return null;

  const target = Math.max(1, Math.floor(firstRuns) + 1);
  const runsNeeded = Math.max(0, target - scored);
  const ballsLeft = Math.max(0, totalBalls - legalBalls);
  const squadSize = squadNames(chaseInn.batting).length;
  const wicketLimit = isSuperOver ? 2 : squadSize ? Math.min(10, Math.max(1, squadSize - 1)) : null;
  const wicketsLeft = wicketLimit === null
    ? null
    : Number.isFinite(Number(chaseScore.wkts))
      ? Math.max(0, wicketLimit - Number(chaseScore.wkts))
      : null;
  const allOut = wicketsLeft === 0;
  const chaseFinished = inningsDone(match, chaseInn, 1, firstInn);
  if (isSuperOver && chaseFinished) return null;
  if (allOut && runsNeeded > 0) return null;
  if (runsNeeded > 0 && ballsLeft > 0 && chaseFinished) return null;

  const requiredRate = ballsLeft ? (runsNeeded / ballsLeft) * 6 : null;
  let state = "green";
  let main = `Need ${runsNeeded} run${runsNeeded === 1 ? "" : "s"} from ${ballsLeft} ball${ballsLeft === 1 ? "" : "s"}`;
  if (runsNeeded === 0) {
    main = "Target reached";
  } else if (ballsLeft === 0) {
    main = "Innings over";
    state = "red";
  } else if (runsNeeded > 6 * ballsLeft || requiredRate > 12) {
    state = "red";
  } else if (requiredRate > 8) {
    state = "amber";
  }
  return {
    main,
    collapsed: runsNeeded === 0 ? "Target reached" : ballsLeft === 0 ? "Innings over" : `Need ${runsNeeded} from ${ballsLeft} ${ballsLeft === 1 ? "ball" : "balls"}`,
    target,
    scored,
    requiredRate,
    ballsLeft,
    wicketsLeft,
    state,
  };
}
function setRequiredRunsText(element, value) {
  if (!element || element.textContent === value) return;
  element.textContent = value;
  element.classList.remove("is-changing");
  void element.offsetWidth;
  element.classList.add("is-changing");
}
function updateRequiredRunsTracker(matches = db.matches) {
  const tracker = document.querySelector(".required-runs-tracker");
  if (!tracker) return;
  const matchList = Array.isArray(matches) ? matches : [];
  let state = null;
  if (document.getElementById("scorecard")) {
    const matchId = new URLSearchParams(location.search).get("id");
    const match = matchList.find(item => item && item.id === matchId);
    state = requiredRunsState(match);
  } else {
    for (const match of matchList) {
      state = requiredRunsState(match);
      if (state) break;
    }
  }

  if (!state) {
    tracker.hidden = true;
    tracker._requiredRunsState = null;
    tracker.classList.remove("state-green", "state-amber", "state-red");
    return;
  }
  tracker.hidden = false;
  tracker._requiredRunsState = state;
  tracker.classList.remove("state-green", "state-amber", "state-red");
  tracker.classList.add(`state-${state.state}`);
  tracker.classList.toggle("is-collapsed", requiredRunsCollapsed);
  setRequiredRunsText(tracker.querySelector("[data-required-runs-main]"),
    requiredRunsCollapsed ? state.collapsed : state.main);
  setRequiredRunsText(tracker.querySelector("[data-required-runs-target]"),
    `Target ${state.target} · Scored ${state.scored}`);
  setRequiredRunsText(tracker.querySelector("[data-required-runs-rate]"),
    `Req RR ${state.requiredRate === null ? "--" : state.requiredRate.toFixed(2)} · Overs ${Math.floor(state.ballsLeft / 6)}.${state.ballsLeft % 6} left`);
  const wickets = tracker.querySelector("[data-required-runs-wickets]");
  if (wickets) {
    wickets.hidden = state.wicketsLeft === null;
    if (state.wicketsLeft !== null) setRequiredRunsText(wickets, `Wkts left: ${state.wicketsLeft}`);
  }
  const toggle = tracker.querySelector(".required-runs-toggle");
  if (toggle) {
    toggle.setAttribute("aria-expanded", String(!requiredRunsCollapsed));
    toggle.setAttribute("aria-label", requiredRunsCollapsed ? "Expand chase tracker" : "Collapse chase tracker");
    toggle.textContent = requiredRunsCollapsed ? "⌃" : "⌄";
  }
}
function initializeRequiredRunsTracker() {
  const tracker = document.querySelector(".required-runs-tracker");
  if (!tracker) return;
  const toggle = tracker.querySelector(".required-runs-toggle");
  if (toggle && !tracker._requiredRunsBound) {
    tracker._requiredRunsBound = true;
    toggle.addEventListener("click", () => {
      requiredRunsCollapsed = !requiredRunsCollapsed;
      tracker.classList.toggle("is-collapsed", requiredRunsCollapsed);
      toggle.setAttribute("aria-expanded", String(!requiredRunsCollapsed));
      toggle.setAttribute("aria-label", requiredRunsCollapsed ? "Expand chase tracker" : "Collapse chase tracker");
      toggle.textContent = requiredRunsCollapsed ? "⌃" : "⌄";
      const state = tracker._requiredRunsState;
      if (state) setRequiredRunsText(tracker.querySelector("[data-required-runs-main]"),
        requiredRunsCollapsed ? state.collapsed : state.main);
    });
    window.addEventListener("resize", () => {
      if (requiredRunsCollapsed && !window.matchMedia("(max-width: 700px)").matches) {
        requiredRunsCollapsed = false;
        updateRequiredRunsTracker();
      }
    }, { passive: true });
  }
  updateRequiredRunsTracker();
}
function matchResult(m) {
  if (!m || m.innings.length < 2) return "";
  // Super over decides a tied match
  if (m.superOver && m.superOver.innings && m.superOver.innings.length === 2) {
    const so = m.superOver.innings;
    const done = inningsDone(m, so[0], 0, so[0]) && inningsDone(m, so[1], 1, so[0]);
    if (!done) return "Super Over in progress";
    const a = inningsScore(so[0]), b = inningsScore(so[1]);
    if (a.runs === b.runs) return "Super Over tied";
    const w2 = b.runs > a.runs;
    const w = w2 ? b : a, l = w2 ? a : b;
    const winner = w2 ? so[1].batting : so[0].batting;
    const wktsLeft = 2 - w.wkts;
    if (w2 && wktsLeft > 0 && w.runs >= a.runs + 1) {
      return `${winner} won the Super Over by ${wktsLeft} wicket${wktsLeft === 1 ? "" : "s"}`;
    }
    const margin = w.runs - l.runs;
    return `${winner} won the Super Over by ${margin} run${margin === 1 ? "" : "s"}`;
  }
  if (m.status !== "completed") return "";
  const a = inningsScore(m.innings[0]), b = inningsScore(m.innings[1]);
  if (a.runs === b.runs) return "Match Tied";
  const w2 = b.runs > a.runs;
  const w = w2 ? b : a, l = w2 ? a : b;
  const winner = w2 ? m.team2 : m.team1;
  const target = a.runs + 1;
  const wktsAvail = squadNames(m.innings[1].batting).length - 1;
  const wktsLeft = wktsAvail - w.wkts;
  if (w2 && wktsLeft > 0 && w.runs >= target) {
    return `${winner} won by ${wktsLeft} wicket${wktsLeft === 1 ? "" : "s"}`;
  }
  const margin = w.runs - l.runs;
  return `${winner} won by ${margin} run${margin === 1 ? "" : "s"}`;
}
function playerName(id) { const p = db.players.find(x => x.id === id); return p ? p.name : "—"; }
function teamLogo(name) { const t = (db.teams || []).find(x => x.name === name); return t ? (t.logo || "") : ""; }
function playerPhoto(name) { const p = (db.players || []).find(x => x.name === name); return p ? playerPhotoSrc(p) : ""; }
function avatarImg(src, cls) { return src ? `<img class="${cls}" src="${src}" alt="" />` : ""; }
function playerTeam(name) { const p = (db.players || []).find(x => x.name === name); return p ? (p.soldTo || "") : ""; }
function capBadge(name, team) {
  const cap = (db.players || []).find(p => p.name === name && playerCaptainTeams(p).length);
  if (!cap) return "";
  if (team && !playerIsCaptainOf(cap, team)) return "";
  return `<span class="cap-c" title="Captain">c</span>`;
}

function bowlerWickets(match, bowlerName) {
  if (!match || typeof bowlerName !== "string" || !bowlerName.trim()) return 0;
  const innings = Array.isArray(match.innings) ? [...match.innings] : [];
  if (match.superOver && Array.isArray(match.superOver.innings)) innings.push(...match.superOver.innings);
  return innings.reduce((total, inn) => total + (Array.isArray(inn && inn.balls) ? inn.balls : [])
    .filter(ball => {
      if (!ball || !ball.wicket || String(ball.bowler || "").trim() !== bowlerName.trim()) return false;
      const type = String(ball.wicketType || "").trim().toLowerCase().replace(/[-_]/g, " ");
      return type !== "retired hurt" && type !== "retiredhurt";
    }).length, 0);
}

// Man of the Match — winning team only; falls back to both teams when no winner.
function manOfTheMatch(m) {
  if (!m || m.status !== "completed") return null;
  const innList = Array.isArray(m.innings) ? m.innings.filter(inn => inn && typeof inn === "object") : [];
  if (m.superOver && Array.isArray(m.superOver.innings)) {
    innList.push(...m.superOver.innings.filter(inn => inn && typeof inn === "object"));
  }
  // Winner: super-over winner if decided there, else main innings; "" / "tie" → no winner
  const winner = (Array.isArray(m.innings) && m.innings.length >= 2) ? matchWinnerTeam(m) : null;
  const eligibleTeam = (winner && winner !== "tie") ? winner : null;
  const stats = new Map();
  const ensurePlayer = (name, team) => {
    if (typeof name !== "string" || !name.trim()) return null;
    const key = `${team || ""}\u0000${name}`;
    if (!stats.has(key)) {
      stats.set(key, {
        name, team, runs: 0, balls: 0, fours: 0, sixes: 0, batted: false,
        wkts: 0, bowlRuns: 0, bowlBalls: 0, catches: 0, runOuts: 0, stumpings: 0,
      });
    }
    return stats.get(key);
  };
  innList.forEach(inn => {
    (Array.isArray(inn.balls) ? inn.balls : []).forEach(b => {
      const extra = String(b.extra || "").toLowerCase();
      const noBall = !!b.noBall || extra === "noball";
      const wide = !!b.wide || extra === "wide" || extra === "widebye";
      const runs = Number(b.runs) || 0;
      if (b.batter && (!extra || noBall)) {
        const p = ensurePlayer(b.batter, inn.batting);
        if (p) {
          p.batted = true;
          p.runs += runs;
          if (isLegalBall(b)) p.balls++;
          if (runs === 4) p.fours++;
          if (runs === 6) p.sixes++;
        }
      }
      const wicketType = String(b.wicketType || "").toLowerCase().replace(/[-_]/g, " ");
      if (b.bowler) {
        const bowlingTeam = inn.bowling || (inn.batting === m.team1 ? m.team2 : m.team1);
        const p = ensurePlayer(b.bowler, bowlingTeam);
        if (p) {
          if (extra !== "bye" && extra !== "legbye") {
            p.bowlRuns += extra === "widebye" ? (wide ? 1 : 0)
              : runs + (wide ? 1 : 0) + (noBall ? 1 : 0);
          }
          if (isLegalBall(b)) p.bowlBalls++;
        }
      }
      const fieldingCategory = wicketType === "caught" ? "catches"
        : wicketType === "run out" ? "runOuts"
          : wicketType === "stumped" ? "stumpings" : "";
      if (b.wicket && fieldingCategory) {
        const bowlingTeam = inn.bowling || (inn.batting === m.team1 ? m.team2 : m.team1);
        const recordedFielders = [
          b.fielder, b.fielderName, b.caughtBy, b.runOutBy, b.stumpedBy, b.fielders,
        ].flatMap(value => Array.isArray(value) ? value : [value])
          .map(value => typeof value === "string" ? value.trim()
            : value && typeof value.name === "string" ? value.name.trim() : "")
          .filter(Boolean);
        new Set(recordedFielders).forEach(name => {
          const fielder = ensurePlayer(name, bowlingTeam);
          if (fielder) fielder[fieldingCategory]++;
        });
      }
    });
  });
  stats.forEach(s => { s.wkts = bowlerWickets(m, s.name); });
  let best = null;
  stats.forEach(s => {
    if (eligibleTeam && s.team !== eligibleTeam) return; // losing team never eligible
    const strikeRateBonus = s.balls >= 3 && (s.runs / s.balls) * 100 > 200 ? 10 : 0;
    const oversBowled = s.bowlBalls / 6;
    const economy = oversBowled ? s.bowlRuns / oversBowled : 0;
    const economyPoints = oversBowled ? (6 - economy) * 3 * oversBowled : 0;
    const allRounderBonus = s.runs >= 10 && s.wkts >= 2 ? 15 : 0;
    const fieldingPoints = (s.catches + s.runOuts + s.stumpings) * 10;
    const pts = s.runs + s.fours + s.sixes * 2 + strikeRateBonus
      + s.wkts * 20 + economyPoints + allRounderBonus + fieldingPoints;
    if (!best || pts > best.pts ||
        (pts === best.pts && (s.wkts > best.s.wkts || (s.wkts === best.s.wkts && s.runs > best.s.runs)))) {
      best = { s, pts };
    }
  });
  if (!best) return null;
  const bits = [];
  if (best.s.batted) bits.push(`${best.s.runs} runs`);
  if (best.s.wkts) bits.push(`${best.s.wkts} wkt${best.s.wkts === 1 ? "" : "s"}`);
  return { name: best.s.name, team: best.s.team, why: bits.join(", "), points: best.pts };
}

/* ---------- standings.html — points table + man of the matches ---------- */
function completedMatches() {
  return (db.matches || []).filter(m => m.status === "completed");
}

// Returns winning team name, "tie", or "" (undecided super over)
function matchWinnerTeam(m) {
  if (m.superOver && m.superOver.innings && m.superOver.innings.length === 2) {
    const so = m.superOver.innings;
    const done = inningsDone(m, so[0], 0, so[0]) && inningsDone(m, so[1], 1, so[0]);
    if (!done) return "";
    const a = inningsScore(so[0]), b = inningsScore(so[1]);
    if (a.runs === b.runs) return "tie";
    return b.runs > a.runs ? so[1].batting : so[0].batting;
  }
  const a = inningsScore(m.innings[0]), b = inningsScore(m.innings[1]);
  if (a.runs === b.runs) return "tie";
  return b.runs > a.runs ? m.innings[1].batting : m.innings[0].batting;
}

// Points: win=2, tie=1, loss=0. NRR across all completed matches; super over excluded.
// All-out innings count as the full overs quota for both batting and bowling.
function pointsTable() {
  const rows = {};
  const ensure = name => rows[name] = rows[name] || { played: 0, pts: 0, runsFor: 0, oversFor: 0, runsAgainst: 0, oversAgainst: 0 };
  completedMatches().forEach(m => {
    const quota = m.overs || 20;
    ensure(m.team1); ensure(m.team2);
    const winner = matchWinnerTeam(m);
    if (winner === "tie") { rows[m.team1].pts += 1; rows[m.team2].pts += 1; }
    else if (winner) rows[winner].pts += 2;
    rows[m.team1].played++; rows[m.team2].played++;
    (m.innings || []).forEach(inn => {
      const s = inningsScore(inn);
      const overs = s.wkts >= 10 ? quota : s.legal / 6;
      const bat = ensure(inn.batting), bowl = ensure(inn.bowling);
      bat.runsFor += s.runs; bat.oversFor += overs;
      bowl.runsAgainst += s.runs; bowl.oversAgainst += overs;
    });
  });
  return Object.entries(rows).map(([team, r]) => {
    const rrFor = r.oversFor ? r.runsFor / r.oversFor : 0;
    const rrAg = r.oversAgainst ? r.runsAgainst / r.oversAgainst : 0;
    const nrr = rrFor - rrAg;
    return { team, played: r.played, pts: r.pts, nrr };
  }).sort((a, b) => b.pts - a.pts || b.nrr - a.nrr);
}

/* ============================================================
 * FIXTURES + AUTOMATIC PLAYOFFS
 * 4 teams (first four in db.teams) → 10-match league (each team plays 5)
 * → 3 playoffs created by the app (Qualifier, Semi-final, Final).
 * ============================================================ */

// Every match carries a stage: league | qualifier | semifinal | final.
// Old saved matches have no stage → they count as league (no crash).
function matchStage(m) { return (m && m.stage) || "league"; }
function leagueMatches() { return (db.matches || []).filter(m => matchStage(m) === "league"); }
function findPlayoff(stage) { return (db.matches || []).find(m => matchStage(m) === stage); }
// A playoff match's teams may be edited only until it has actually started.
function playoffStarted(m) {
  if (!m) return false;
  if (m.status === "live" || m.status === "completed") return true;
  return (m.innings || []).some(i => (i.balls || []).length > 0);
}

// The four competing teams — T1..T4 = first four teams in db.teams
function topTeams() { return (db.teams || []).slice(0, 4).map(t => t.name); }

// Fixture positions are stable slot pairs; assigned teams can change before a match is added.
const FIXTURE_TEMPLATE = [
  ["A", "B"], ["C", "D"], ["A", "D"], ["B", "C"], ["A", "C"],
  ["B", "D"], ["A", "B"], ["C", "D"], ["A", "D"], ["B", "C"],
];
const FIXTURE_LIMIT = 10;   // league matches
const TEAM_LIMIT = 5;       // league matches per team
const pairKey = (a, b) => [a, b].sort().join("|");
function teamsBySlot() {
  const teams = new Map();
  (Array.isArray(db.teams) ? db.teams : []).forEach(team => {
    if (!team || typeof team !== "object") return;
    const slot = normalizeSlot(team.slot);
    if (slot && !teams.has(slot)) {
      teams.set(slot, team);
    }
  });
  return teams;
}

// The league stage is complete ONLY when all 10 league matches exist and are all
// completed. Single gate for: playoff creation, the rank tags/highlights in the points
// table, and the Playoffs bracket/section (on both the points and matches pages).
function leagueComplete() {
  const league = leagueMatches();
  return league.length === FIXTURE_LIMIT && league.every(m => m.status === "completed");
}
// True once any playoff match has actually started — once started, the playoffs stay
// visible even if the league is later reset/edited so leagueComplete() becomes false.
function anyPlayoffStarted() {
  return ["qualifier", "semifinal", "final"].some(s => playoffStarted(findPlayoff(s)));
}

// Map each planned slot pair to a saved match, retaining old matches that lack slot fields.
function fixtureStatuses() {
  const teams = teamsBySlot();
  const league = leagueMatches();
  const assignedMatchIds = new Set();

  return FIXTURE_TEMPLATE.map(([slotA, slotB], i) => {
    const n = i + 1;
    const teamA = teams.get(slotA) || null, teamB = teams.get(slotB) || null;
    const sameTeams = m => teamA && teamB && pairKey(m.team1, m.team2) === pairKey(teamA.name, teamB.name);
    const hasFixtureNo = m => m.fixtureNo !== undefined && m.fixtureNo !== null && m.fixtureNo !== "";
    let match = league.find(m => !assignedMatchIds.has(m.id) &&
      Number(m.fixtureNo) === n && normalizeSlot(m.slotA) === slotA && normalizeSlot(m.slotB) === slotB);
    if (!match) {
      match = league.find(m => !assignedMatchIds.has(m.id) &&
        Number(m.fixtureNo) === n && !normalizeSlot(m.slotA) && !normalizeSlot(m.slotB));
    }
    if (!match && teamA && teamB) {
      const candidates = league.filter(m => !assignedMatchIds.has(m.id) &&
        !normalizeSlot(m.slotA) && !normalizeSlot(m.slotB) && !hasFixtureNo(m) && sameTeams(m));
      match = candidates[0] || null;
    }
    if (match) assignedMatchIds.add(match.id);
    let st = "Planned";
    if (match) {
      if (match.status === "completed") st = "Completed";
      else if (match.status === "live") st = "Live";
      else st = "Upcoming";
    }
    return {
      n, slotA, slotB, teamA, teamB,
      t1: match ? match.team1 : teamA ? teamA.name : `Team ${slotA}`,
      t2: match ? match.team2 : teamB ? teamB.name : `Team ${slotB}`,
      match: match || null, status: st,
    };
  });
}
// League matches in fixture-plan order, with any extra league matches appended.
function orderedLeagueMatches() {
  const fx = fixtureStatuses();
  const ordered = [], seen = new Set();
  fx.forEach(f => { if (f.match && !seen.has(f.match.id)) { ordered.push(f.match); seen.add(f.match.id); } });
  const rest = leagueMatches().filter(m => !seen.has(m.id))
    .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  return [...ordered, ...rest];
}

// Full squad for a team, matching the auction table. Used to preload playoff matches.
function teamFullSquad(teamName) {
  return squadNames(teamName);
}
function refreshPlayoffSquads(m) {
  (m.innings || []).forEach(inn => {
    inn.batters = inn.batting ? teamFullSquad(inn.batting) : [];
    inn.bowlers = inn.bowling ? teamFullSquad(inn.bowling) : [];
    inn.striker = ""; inn.nonStriker = ""; inn.bowler = "";
  });
  m.currentInnings = 0;
}
// Keep team + innings batting/bowling pairs in sync, then reload the squads.
function applyPlayoffTeams(m, t1, t2) {
  m.team1 = t1; m.team2 = t2;
  if (!Array.isArray(m.innings) || m.innings.length < 2) {
    const inn = t => ({ batting: t, bowling: t === t1 ? t2 : t1, balls: [], striker: "", nonStriker: "", bowler: "", out: [], batters: [], bowlers: [], retired: [] });
    m.innings = [inn(t1), inn(t2)];
  }
  m.innings[0].batting = t1; m.innings[0].bowling = t2;
  m.innings[1].batting = t2; m.innings[1].bowling = t1;
  refreshPlayoffSquads(m);
}
function makePlayoffMatch(stage, team1, team2, def) {
  const m = newMatch(team1, team2, def.date, def.overs, def.venue, def.tournament);
  m.stage = stage;
  m.status = "upcoming";
  refreshPlayoffSquads(m); // load both squads so scoring can start without picking players
  return m;
}
function playoffDefaults() {
  const league = leagueMatches();
  const dates = league.map(m => m.date).filter(Boolean).sort();
  return {
    overs: league.length ? (league[0].overs || 20) : 20,
    venue: db.tournament.ground || (league.length ? (league[league.length - 1].venue || "") : ""),
    date: dates.length ? dates[dates.length - 1] : "",
    tournament: db.tournament.name || (league.length ? (league[0].tournament || "") : ""),
  };
}

// League-only points table: win=2, tie=1; super over counts as a win/loss for the
// result but its runs are excluded from NRR; a team bowled out bats the full quota.
function leaguePointsTable() {
  const rows = {};
  const ensure = name => rows[name] = rows[name] || { played: 0, won: 0, lost: 0, tied: 0, pts: 0, runsFor: 0, oversFor: 0, runsAgainst: 0, oversAgainst: 0 };
  leagueMatches().filter(m => m.status === "completed").forEach(m => {
    const quota = m.overs || 20;
    ensure(m.team1); ensure(m.team2);
    const winner = matchWinnerTeam(m);
    if (winner === "tie") {
      rows[m.team1].tied++; rows[m.team2].tied++; rows[m.team1].pts++; rows[m.team2].pts++;
    } else if (winner) {
      rows[winner].won++; rows[winner].pts += 2;
      const loser = winner === m.team1 ? m.team2 : m.team1;
      rows[loser].lost++;
    }
    rows[m.team1].played++; rows[m.team2].played++;
    (m.innings || []).forEach(inn => {
      const s = inningsScore(inn);
      const overs = s.wkts >= 10 ? quota : s.legal / 6;
      const bat = ensure(inn.batting), bowl = ensure(inn.bowling);
      bat.runsFor += s.runs; bat.oversFor += overs;
      bowl.runsAgainst += s.runs; bowl.oversAgainst += overs;
    });
  });
  return Object.entries(rows).map(([team, r]) => {
    const rrFor = r.oversFor ? r.runsFor / r.oversFor : 0;
    const rrAg = r.oversAgainst ? r.runsAgainst / r.oversAgainst : 0;
    return { team, played: r.played, won: r.won, lost: r.lost, tied: r.tied, pts: r.pts, nrr: rrFor - rrAg };
  }).sort((a, b) => b.pts - a.pts || b.nrr - a.nrr)
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

// Create/fill the 3 playoff matches once the league is complete. Idempotent:
// never duplicates; refreshes the Qualifier teams while it hasn't started.
// Returns true when db was mutated (so the caller can persist via saveDB).
function createPlayoffs() {
  if (session.role !== "admin") return false;             // only the admin device writes
  if (!leagueComplete()) return false;                    // never before all 10 league matches are done
  const ranks = leaguePointsTable();
  if (ranks.length < 4) return false;
  const r = ranks.map(x => x.team);
  db.matches = db.matches || [];
  const def = playoffDefaults();
  let changed = false;

  // Match 11 — Qualifier: rank 3 vs rank 4
  let q = findPlayoff("qualifier");
  if (!q) { q = makePlayoffMatch("qualifier", r[2], r[3], def); db.matches.push(q); changed = true; }
  else if (!playoffStarted(q) && (q.team1 !== r[2] || q.team2 !== r[3])) { applyPlayoffTeams(q, r[2], r[3]); changed = true; }

  const qw = q.status === "completed" ? matchWinnerTeam(q) : "";
  const qwName = (qw && qw !== "tie") ? qw : "";

  // Match 12 — Semi-final: rank 2 vs Winner of Qualifier
  let sf = findPlayoff("semifinal");
  const sfT2 = qwName || "Winner of Qualifier";
  if (!sf) { sf = makePlayoffMatch("semifinal", r[1], sfT2, def); db.matches.push(sf); changed = true; }
  else if (!playoffStarted(sf) && (sf.team1 !== r[1] || sf.team2 !== sfT2)) { applyPlayoffTeams(sf, r[1], sfT2); changed = true; }

  const sfw = sf.status === "completed" ? matchWinnerTeam(sf) : "";
  const sfwName = (sfw && sfw !== "tie") ? sfw : "";

  // Match 13 — Final: rank 1 vs Winner of Semi-final
  let fin = findPlayoff("final");
  const finT2 = sfwName || "Winner of Semi-final";
  if (!fin) { fin = makePlayoffMatch("final", r[0], finT2, def); db.matches.push(fin); changed = true; }
  else if (!playoffStarted(fin) && (fin.team1 !== r[0] || fin.team2 !== finT2)) { applyPlayoffTeams(fin, r[0], finT2); changed = true; }

  return changed;
}

// Remove playoff matches created prematurely (league no longer complete) — but only if
// they have no scores and have not started. Tombstoned so the removal syncs everywhere.
function pruneStalePlayoffs() {
  if (leagueComplete()) return false;
  const stale = (db.matches || []).filter(m => matchStage(m) !== "league" && !playoffStarted(m));
  if (!stale.length) return false;
  const ids = new Set(stale.map(m => m.id));
  db.matches = (db.matches || []).filter(m => !ids.has(m.id));
  db.deletedMatches = mergeTombstones(db.deletedMatches, [...ids]);
  return true;
}

// Run from render/after scoring. Admin-only, re-entrancy-guarded, and only
// persists when something actually changed. Creates the playoffs only once the league is
// complete; otherwise prunes any premature placeholders.
let playoffsBusy = false;
function syncPlayoffs() {
  if (playoffsBusy || session.role !== "admin") return;
  playoffsBusy = true;
  try {
    const changed = leagueComplete() ? createPlayoffs() : pruneStalePlayoffs();
    if (changed) saveDB(db);
  } finally { playoffsBusy = false; }
}

// Bracket + champion data for the points page.
function bracketData() {
  const ranks = leaguePointsTable();
  const team = i => ranks[i] ? ranks[i].team : "";
  const fin = findPlayoff("final");
  const champion = (fin && fin.status === "completed" && matchWinnerTeam(fin) && matchWinnerTeam(fin) !== "tie")
    ? { team: matchWinnerTeam(fin), motm: manOfTheMatch(fin) } : null;
  return {
    rank1: team(0), rank2: team(1), rank3: team(2), rank4: team(3),
    qualifier: findPlayoff("qualifier"), semifinal: findPlayoff("semifinal"), final: fin,
    champion,
  };
}

// Per-player batting + bowling aggregates across all completed matches (incl. super overs)
function playerTournamentStats() {
  const players = {}; // name -> { bat:{...}, bowl:{...} }
  const ensure = n => players[n] = players[n] || {
    bat: { runs: 0, balls: 0, fours: 0, sixes: 0, inns: 0, bestScore: 0, bestSR: 0 },
    bowl: { wkts: 0, runs: 0, balls: 0, bestW: 0, bestR: Infinity, bestEcon: Infinity }
  };
  completedMatches().forEach(m => {
    const inns = Array.isArray(m.innings) ? m.innings.filter(inn => inn && typeof inn === "object") : [];
    if (m.superOver && Array.isArray(m.superOver.innings)) {
      inns.push(...m.superOver.innings.filter(inn => inn && typeof inn === "object"));
    }
    inns.forEach(inn => {
      const batIn = {}, bowlIn = {};
      const balls = Array.isArray(inn.balls) ? inn.balls : [];
      balls.forEach(b => {
        if (b.batter && !b.extra) {
          const s = batIn[b.batter] = batIn[b.batter] || { runs: 0, balls: 0, fours: 0, sixes: 0 };
          s.runs += b.runs || 0;
          if (b.runs === 4) s.fours++;
          if (b.runs === 6) s.sixes++;
          if (isLegalBall(b)) s.balls++;
        }
        if (b.bowler && b.extra !== "bye" && b.extra !== "legbye") {
          const s = bowlIn[b.bowler] = bowlIn[b.bowler] || { wkts: 0, runs: 0, balls: 0 };
          s.runs += (b.runs || 0) + (b.wide ? 1 : 0) + (b.noBall ? 1 : 0);
          if (isLegalBall(b)) s.balls++;
        }
      });
      const inningsMatch = { innings: [inn] };
      const bowlersInInn = new Set([
        ...Object.keys(bowlIn),
        ...balls.map(b => b && b.bowler).filter(Boolean),
      ]);
      bowlersInInn.forEach(name => {
        const wickets = bowlerWickets(inningsMatch, name);
        if (bowlIn[name] || wickets) {
          bowlIn[name] = bowlIn[name] || { wkts: 0, runs: 0, balls: 0 };
          bowlIn[name].wkts = wickets;
        }
      });
      Object.entries(batIn).forEach(([n, s]) => {
        const p = ensure(n).bat;
        p.runs += s.runs; p.balls += s.balls; p.fours += s.fours; p.sixes += s.sixes; p.inns++;
        if (s.runs > p.bestScore) p.bestScore = s.runs;
        if (s.balls) { const sr = (s.runs / s.balls) * 100; if (sr > p.bestSR) p.bestSR = sr; }
      });
      Object.entries(bowlIn).forEach(([n, s]) => {
        const p = ensure(n).bowl;
        p.wkts += s.wkts; p.runs += s.runs; p.balls += s.balls;
        if (s.wkts > 0 && (s.wkts > p.bestW || (s.wkts === p.bestW && s.runs < p.bestR))) { p.bestW = s.wkts; p.bestR = s.runs; }
        if (s.balls) { const e = s.runs / (s.balls / 6); if (e < p.bestEcon) p.bestEcon = e; }
      });
    });
  });
  return players;
}

// Every player in the tournament — all players merged with stats (zeros if none)
function tournamentPlayerRows() {
  const st = playerTournamentStats();
  const names = new Set([...Object.keys(st), ...(db.players || []).map(p => p.name).filter(Boolean)]);
  const zeroBat = { runs: 0, balls: 0, fours: 0, sixes: 0, inns: 0, bestScore: 0, bestSR: 0 };
  const zeroBowl = { wkts: 0, runs: 0, balls: 0, bestW: 0, bestR: Infinity, bestEcon: Infinity };
  return [...names].map(name => {
    const s = st[name] || {};
    return { name, bat: s.bat || { ...zeroBat }, bowl: s.bowl || { ...zeroBowl } };
  });
}

(function initStandingsPage() {
  const pointsEl = document.getElementById("points-table");
  const motmEl = document.getElementById("motm-list");
  const batEl = document.getElementById("bat-table");
  const bowlEl = document.getElementById("bowl-table");
  const allroundEl = document.getElementById("allround-table");
  const iconEl = document.getElementById("icon-table");
  const iconTabButton = document.querySelector('.standings-tab[data-tab="icon"]');
  const iconSection = document.getElementById("tab-icon");
  const bracketEl = document.getElementById("playoff-bracket");
  const champEl = document.getElementById("champion-banner");
  if (!pointsEl && !motmEl && !batEl && !bowlEl && !allroundEl && !(FEATURE_BEST_ICON && iconEl)) return;
  if (iconTabButton) iconTabButton.hidden = !FEATURE_BEST_ICON;
  if (iconSection) iconSection.hidden = !FEATURE_BEST_ICON;
  document.body.classList.toggle("best-icon-enabled", FEATURE_BEST_ICON);

  // Rank → route: 1 = Final, 2 = Semi-final, 3 & 4 = Qualifier
  const rankTag = i => i === 0 ? `<span class="rank-tag rank-final" title="Goes straight to the Final">Final</span>`
    : i === 1 ? `<span class="rank-tag rank-semi" title="Semi-final">Semi</span>`
    : i <= 3 ? `<span class="rank-tag rank-qual" title="Qualifier">Qual</span>` : "";

  function renderPoints() {
    if (!pointsEl) return;
    const rows = leaguePointsTable();   // league matches only
    if (!rows.length) { pointsEl.innerHTML = `<div class="empty-state">No completed league matches yet.</div>`; return; }
    const complete = leagueComplete();  // Final/Semi/Qual tags + row highlights only once all 10 league matches are done
    pointsEl.innerHTML = `
      <table class="score-table standings-table">
        <thead><tr><th>#</th><th>Team</th><th>P</th><th>W</th><th>L</th><th>T/NR</th><th>Pts</th><th>NRR</th></tr></thead>
        <tbody>${rows.map((r, i) => `
          <tr class="${complete ? `rank-${i + 1}` : ""}">
            <td>${i + 1}</td>
            <td><b>${esc(r.team)}</b> ${complete ? rankTag(i) : ""}</td>
            <td>${r.played}</td>
            <td>${r.won}</td>
            <td>${r.lost}</td>
            <td>${r.tied}</td>
            <td><b>${r.pts}</b></td>
            <td class="${r.nrr >= 0 ? "nrr-pos" : "nrr-neg"}">${r.nrr >= 0 ? "+" : ""}${r.nrr.toFixed(3)}</td>
          </tr>`).join("")}
        </tbody>
      </table>`;
  }

  // Trophy banner once the Final is decided
  function renderChampion() {
    if (!champEl) return;
    const bd = bracketData();
    if (bd.champion) {
      const motm = bd.champion.motm;
      champEl.classList.remove("hidden");
      champEl.innerHTML = `🏆 Champions: <b>${esc(bd.champion.team)}</b>` +
        (motm ? `<span class="champ-motm">Man of the Match - <b>${esc(motm.name)}</b>${motm.why ? ` <span class="motm-why">(${esc(motm.why)})</span>` : ""}</span>` : "");
    } else {
      champEl.classList.add("hidden");
      champEl.innerHTML = "";
    }
  }

  // Qualifier → Semi-final → Final; rank 1 feeds straight into the Final.
  // Hidden (heading + bracket + qualification line) until the league is complete,
  // unless a playoff has already started.
  function renderBracket() {
    if (!bracketEl) return;
    const showPlayoffs = leagueComplete() || anyPlayoffStarted();
    document.querySelector(".bracket-head")?.classList.toggle("hidden", !showPlayoffs);
    if (!showPlayoffs) {
      const done = leagueMatches().filter(m => m.status === "completed").length;
      bracketEl.innerHTML = `<div class="empty-state bracket-pending">Playoffs will appear after all 10 league matches are completed (${done} / ${FIXTURE_LIMIT} done).</div>`;
      return;
    }
    const bd = bracketData();
    const slot = (name, sub) => name
      ? `<span class="br-team">${esc(name)}</span>`
      : `<span class="br-team br-tbd">${esc(sub)}</span>`;
    const card = (label, t1, t2, m, sub2) => {
      const st = m ? m.status : "upcoming";
      return `<div class="br-card">
        <div class="br-label">${esc(label)}<span class="badge match-status ${st === "completed" ? "done" : st === "live" ? "live" : ""}">${st}</span></div>
        <div class="br-slot">${slot(t1, "To be decided")}</div>
        <div class="br-vs">vs</div>
        <div class="br-slot">${slot(t2, sub2)}</div>
      </div>`;
    };
    const q = bd.qualifier, sf = bd.semifinal, fin = bd.final;
    bracketEl.innerHTML = `
      <div class="bracket-row">
        ${card("Qualifier", q ? q.team1 : bd.rank3, q ? q.team2 : bd.rank4, q, "To be decided")}
        <div class="br-arrow">→</div>
        ${card("Semi-final", sf ? sf.team1 : bd.rank2, sf ? sf.team2 : "", sf, "Winner of Qualifier")}
        <div class="br-arrow">→</div>
        ${card("Final", fin ? fin.team1 : bd.rank1, fin ? fin.team2 : "", fin, "Winner of Semi-final")}
      </div>
      <div class="bracket-note">Rank 1 (${esc(bd.rank1 || "—")}) goes straight to the Final · Rank 2 (${esc(bd.rank2 || "—")}) to the Semi-final · Ranks 3 &amp; 4 (${esc(bd.rank3 || "—")} / ${esc(bd.rank4 || "—")}) to the Qualifier.</div>`;
  }

  function renderMotm() {
    if (!motmEl) return;
    const list = completedMatches().sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    if (!list.length) { motmEl.innerHTML = `<div class="empty-state">No completed matches yet.</div>`; return; }
    motmEl.innerHTML = "";
    list.forEach(m => {
      const motm = manOfTheMatch(m);
      const el = document.createElement("a");
      el.className = "item motm-match-link";
      el.href = `match.html?id=${encodeURIComponent(m.id)}`;
      el.setAttribute("aria-label", `Open scorecard: ${m.team1} vs ${m.team2}`);
      el.innerHTML = `
        <div class="item-main">
          <div class="item-title">${esc(m.team1)} <span class="vs">vs</span> ${esc(m.team2)}</div>
          <div class="item-sub">${esc(m.date || "—")} · ${esc(m.venue || "—")}</div>
        </div>
        <div class="item-actions">
          <span class="motm-badge">🏆 ${motm ? `${avatarImg(playerPhoto(motm.name), "tbl-avatar")}${esc(motm.name)}${motm.team ? ` <span class="motm-team">(${esc(motm.team)})</span>` : ""}${motm.why ? ` <span class="motm-why">(${esc(motm.why)})</span>` : ""}` : "—"}</span>
        </div>`;
      motmEl.appendChild(el);
    });
  }

  function renderBat() {
    if (!batEl) return;
    const rows = tournamentPlayerRows()
      .map(r => ({ name: r.name, ...r.bat }))
      .sort((a, b) => b.runs - a.runs || b.bestSR - a.bestSR);
    if (!rows.length) { batEl.innerHTML = `<div class="empty-state">No players in this tournament yet.</div>`; return; }
    batEl.innerHTML = `
      <table class="score-table standings-table">
        <thead><tr><th>#</th><th>Player</th><th>Inns</th><th>Runs</th><th>4s</th><th>6s</th><th>Avg</th><th>SR</th><th>Best</th><th>Best SR</th></tr></thead>
        <tbody>${rows.map((r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><div class="player-cell">${avatarImg(playerPhoto(r.name), "tbl-avatar")}<div class="player-info"><div class="player-name-row">${capBadge(r.name, playerTeam(r.name))}${esc(r.name)}</div>${playerTeam(r.name) ? `<div class="player-team">${esc(playerTeam(r.name))}</div>` : ""}</div></div></td>
            <td>${r.inns}</td>
            <td>${r.runs}</td>
            <td>${r.fours}</td>
            <td>${r.sixes}</td>
            <td>${r.inns ? (r.runs / r.inns).toFixed(2) : "—"}</td>
            <td>${r.balls ? ((r.runs / r.balls) * 100).toFixed(1) : "—"}</td>
            <td>${r.bestScore || "—"}</td>
            <td>${r.bestSR ? r.bestSR.toFixed(1) : "—"}</td>
          </tr>`).join("")}
        </tbody>
      </table>`;
  }

  function renderBowl() {
    if (!bowlEl) return;
    const rows = tournamentPlayerRows()
      .map(r => ({ name: r.name, ...r.bowl }))
      .sort((a, b) => b.wkts - a.wkts || (a.wkts ? a.runs / a.wkts : Infinity) - (b.wkts ? b.runs / b.wkts : Infinity));
    if (!rows.length) { bowlEl.innerHTML = `<div class="empty-state">No players in this tournament yet.</div>`; return; }
    bowlEl.innerHTML = `
      <table class="score-table standings-table">
        <thead><tr><th>#</th><th>Player</th><th>Overs</th><th>Wkts</th><th>Runs</th><th>Avg</th><th>Econ</th><th>Best Fig</th><th>Best Econ</th></tr></thead>
        <tbody>${rows.map((r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><div class="player-cell">${avatarImg(playerPhoto(r.name), "tbl-avatar")}<div class="player-info"><div class="player-name-row">${capBadge(r.name, playerTeam(r.name))}${esc(r.name)}</div>${playerTeam(r.name) ? `<div class="player-team">${esc(playerTeam(r.name))}</div>` : ""}</div></div></td>
            <td>${oversText(r.balls)}</td>
            <td>${r.wkts}</td>
            <td>${r.runs}</td>
            <td>${r.wkts ? (r.runs / r.wkts).toFixed(2) : "—"}</td>
            <td>${r.balls ? (r.runs / (r.balls / 6)).toFixed(2) : "—"}</td>
            <td>${r.bestW ? `${r.bestW}/${r.bestR}` : "—"}</td>
            <td>${r.bestEcon === Infinity ? "—" : r.bestEcon.toFixed(2)}</td>
          </tr>`).join("")}
        </tbody>
      </table>`;
  }

  function renderAllround() {
    if (!allroundEl) return;
    const rows = tournamentPlayerRows()
      .map(r => ({ name: r.name, bat: r.bat, bowl: r.bowl, impact: r.bat.runs + r.bowl.wkts * 25 }))
      .sort((a, b) => b.impact - a.impact);
    if (!rows.length) { allroundEl.innerHTML = `<div class="empty-state">No players in this tournament yet.</div>`; return; }
    allroundEl.innerHTML = `
      <table class="score-table standings-table">
        <thead><tr><th>#</th><th>Player</th><th>Runs</th><th>4s</th><th>6s</th><th>Avg</th><th>SR</th><th>Wkts</th><th>Best Fig</th><th>Avg Econ</th></tr></thead>
        <tbody>${rows.map((r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><div class="player-cell">${avatarImg(playerPhoto(r.name), "tbl-avatar")}<div class="player-info"><div class="player-name-row">${capBadge(r.name, playerTeam(r.name))}${esc(r.name)}</div>${playerTeam(r.name) ? `<div class="player-team">${esc(playerTeam(r.name))}</div>` : ""}</div></div></td>
            <td>${r.bat.runs || "—"}</td>
            <td>${r.bat.fours || "—"}</td>
            <td>${r.bat.sixes || "—"}</td>
            <td>${r.bat.inns ? (r.bat.runs / r.bat.inns).toFixed(2) : "—"}</td>
            <td>${r.bat.balls ? ((r.bat.runs / r.bat.balls) * 100).toFixed(1) : "—"}</td>
            <td>${r.bowl.wkts || "—"}</td>
            <td>${r.bowl.bestW ? `${r.bowl.bestW}/${r.bowl.bestR}` : "—"}</td>
            <td>${r.bowl.balls ? (r.bowl.runs / (r.bowl.balls / 6)).toFixed(2) : "—"}</td>
          </tr>`).join("")}
        </tbody>
      </table>`;
  }

  function renderIcon() {
    if (!FEATURE_BEST_ICON || !iconEl) return;
    const iconNames = new Set((db.players || [])
      .filter(player => playerIconTeam(player))
      .map(player => player.name));
    const rows = tournamentPlayerRows()
      .filter(r => iconNames.has(r.name))
      .map(r => ({ name: r.name, bat: r.bat, bowl: r.bowl, impact: r.bat.runs + r.bowl.wkts * 25 }))
      .sort((a, b) => b.impact - a.impact);
    if (!rows.length) { iconEl.innerHTML = `<div class="empty-state">No icon players assigned yet.</div>`; return; }
    iconEl.innerHTML = `
      <table class="score-table standings-table">
        <thead><tr><th>#</th><th>Player</th><th>Runs</th><th>4s</th><th>6s</th><th>Avg</th><th>SR</th><th>Wkts</th><th>Best Fig</th><th>Avg Econ</th></tr></thead>
        <tbody>${rows.map((r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><div class="player-cell">${avatarImg(playerPhoto(r.name), "tbl-avatar")}<div class="player-info"><div class="player-name-row">${capBadge(r.name, playerTeam(r.name))}${esc(r.name)}</div>${playerTeam(r.name) ? `<div class="player-team">${esc(playerTeam(r.name))}</div>` : ""}</div></div></td>
            <td>${r.bat.runs || "—"}</td>
            <td>${r.bat.fours || "—"}</td>
            <td>${r.bat.sixes || "—"}</td>
            <td>${r.bat.inns ? (r.bat.runs / r.bat.inns).toFixed(2) : "—"}</td>
            <td>${r.bat.balls ? ((r.bat.runs / r.bat.balls) * 100).toFixed(1) : "—"}</td>
            <td>${r.bowl.wkts || "—"}</td>
            <td>${r.bowl.bestW ? `${r.bowl.bestW}/${r.bowl.bestR}` : "—"}</td>
            <td>${r.bowl.balls ? (r.bowl.runs / (r.bowl.balls / 6)).toFixed(2) : "—"}</td>
          </tr>`).join("")}
        </tbody>
      </table>`;
  }

  function render() {
    syncPlayoffs();  // admin: create/fill playoffs as soon as the league completes
    renderPoints(); renderChampion(); renderBracket();
    renderMotm(); renderBat(); renderBowl(); renderAllround();
    if (FEATURE_BEST_ICON) renderIcon();
  }

  const TABS = ["points", "motm", "bat", "bowl", "allround", ...(FEATURE_BEST_ICON ? ["icon"] : [])];
  function activateTab(t) {
    if (!TABS.includes(t)) t = "points";
    document.querySelectorAll(".standings-tab").forEach(b => b.classList.toggle("active", b.dataset.tab === t));
    TABS.forEach(x => document.getElementById(`tab-${x}`)?.classList.toggle("hidden", x !== t));
    if (location.hash !== `#${t}`) history.replaceState(null, "", `#${t}`);
  }
  document.querySelectorAll(".standings-tab").forEach(btn => btn.addEventListener("click", () => activateTab(btn.dataset.tab)));
  activateTab((location.hash || "").replace("#", ""));

  window.__renderStandings = render;
  render();
})();

/* ---------- matches.html ---------- */
(function initMatchesPage() {
  const listEl = document.getElementById("matches-list");
  const myListEl = document.getElementById("my-matches-list");
  const playoffsEl = document.getElementById("playoffs-list");
  const fixturesEl = document.getElementById("fixtures-list");
  const fixturesCounterEl = document.getElementById("fixtures-counter");
  const addBtn = document.getElementById("add-match");
  const form = document.getElementById("match-form");
  if (!listEl && !myListEl) return;

  // Role gating: Add Match = admin only; My Matches = owners only
  addBtn?.classList.toggle("hidden", session.role !== "admin");
  document.getElementById("my-matches-section")?.classList.toggle("hidden", session.role !== "owner");

  const STAGE_LABEL = { league: "League", qualifier: "Qualifier", semifinal: "Semi-final", final: "Final" };
  let matchesPageHydrated = false;
  let lastMatchesRenderSig = "";
  let matchesPollTimer = null;
  let matchesRefreshInFlight = null;

  function matchesSyncSignature() {
    const teamSlots = (Array.isArray(db.teams) ? db.teams : []).map(t => [
      String(t?.id ?? ""),
      String(t?.name || ""),
      normalizeSlot(t?.slot),
      String(t?.email || "").trim().toLowerCase(),
    ]);
    return JSON.stringify({
      teamSlots,
      matches: Array.isArray(db.matches) ? db.matches : [],
    });
  }

  function showMatchesLoadingState() {
    if (fixturesEl) {
      document.getElementById("fixtures-card")?.classList.remove("hidden");
      if (fixturesCounterEl) fixturesCounterEl.textContent = "";
      fixturesEl.innerHTML = `<div class="empty-state">Loading latest fixtures…</div>`;
    }
    if (listEl) listEl.innerHTML = `<div class="empty-state">Loading matches…</div>`;
    if (myListEl && session.role === "owner") {
      myListEl.innerHTML = `<div class="empty-state">Loading your matches…</div>`;
    }
    document.getElementById("playoffs-section")?.classList.add("hidden");
  }

  function plannedMatchCard(f) {
    const el = document.createElement("div");
    el.className = "item match-item";
    el.innerHTML = `
      <div class="item-main">
        <div class="item-title">Match ${f.n}: ${esc(f.t1)} <span class="vs">vs</span> ${esc(f.t2)}
          <span class="badge stage-badge stage-league">League</span>
          <span class="fixture-status fx-planned">Planned</span></div>
        <div class="item-sub">Slot ${esc(f.slotA)} vs Slot ${esc(f.slotB)}</div>
      </div>`;
    return el;
  }

  function matchCard(m, opts = {}) {
    const el = document.createElement("div");
    el.className = "item match-item";
    el.dataset.matchId = m.id;
    el.tabIndex = 0;
    el.setAttribute("role", "link");
    el.setAttribute("aria-label", `Open scorecard: ${m.team1} vs ${m.team2}`);
    const stage = matchStage(m);
    const scores = (m.innings || []).map(inningsScore);
    const scoreLine = scores.map((s, i) =>
      `${esc(m.innings[i].batting)} ${s.runs}/${s.wkts} (${s.overs})`).join(" vs ");
    const statusCls = { upcoming: "", live: "live", completed: "done" }[m.status] || "";
    const stageBadge = `<span class="badge stage-badge stage-${stage}">${STAGE_LABEL[stage] || "League"}</span>`;
    // Playoff matches are created/removed by the app only — no manual Delete.
    const canDelete = session.role === "admin" && stage === "league" && !opts.noDelete;
    el.innerHTML = `
      <div class="item-main">
        <div class="item-title">${esc(m.team1)} <span class="vs">vs</span> ${esc(m.team2)}
          ${stageBadge}
          <span class="badge match-status ${statusCls}">${m.status}</span></div>
        <div class="item-sub">${esc(m.date || "—")} · ${esc(m.venue || "—")} · ${m.overs || 20} overs${m.tournament ? ` · 🏆 ${esc(m.tournament)}` : ""}</div>
        ${m.status !== "upcoming" ? `<div class="item-sub score-line">${scoreLine}</div>` : ""}
        ${m.status === "completed" ? `<div class="item-sub result-line">${esc(matchResult(m))}</div>` : ""}
      </div>
      <div class="item-actions">
        <a class="btn btn-edit" href="match.html?id=${m.id}">Scorecard</a>
        ${canDelete ? `<button class="btn btn-danger" data-del-match="${m.id}">Delete</button>` : ""}
      </div>`;
    return el;
  }

  // Ensure the Team 1 / Team 2 and tournament selects stay in sync (db may arrive after load).
  function fillMatchFormTeams() {
    if (!form) return;
    const teams = Array.isArray(db.teams) ? db.teams : [];
    const teamOpts = teams.map(t => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("");
    const nextHtml = `<option value="">— Select —</option>` + teamOpts;
    form.querySelectorAll('select[name="team1"], select[name="team2"]').forEach(s => {
      if (s.dataset.optionsHtml === nextHtml) return;
      const prev = s.value;
      s.innerHTML = nextHtml;
      s.dataset.optionsHtml = nextHtml;
      if (prev && teams.some(t => t.name === prev)) s.value = prev;
    });
    const tournSel = form.querySelector('select[name="tournament"]');
    if (tournSel) {
      const names = new Set();
      if (db.tournament?.name) names.add(db.tournament.name);
      (Array.isArray(db.tournaments) ? db.tournaments : []).forEach(tr => tr?.name && names.add(tr.name));
      (db.matches || []).forEach(m => m?.tournament && names.add(m.tournament));
      (db.teams || []).forEach(t => t?.tournament && names.add(t.tournament));
      const cur = tournSel.value;
      const nextTournHtml = `<option value="">— None —</option>` +
        [...names].map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
      if (tournSel.dataset.optionsHtml !== nextTournHtml) {
        tournSel.innerHTML = nextTournHtml;
        tournSel.dataset.optionsHtml = nextTournHtml;
        if (cur && names.has(cur)) tournSel.value = cur;
        else if (!cur && db.tournament?.name) tournSel.value = db.tournament.name;
      }
    }
  }

  // Fixtures checklist — the plan the admin follows, with an "Add" button per row.
  function renderFixtures() {
    if (!fixturesEl) return;
    document.getElementById("fixtures-card")?.classList.remove("hidden");
    const fx = fixtureStatuses();
    fixturesEl.innerHTML = fx.map(f => {
      const result = f.status === "Completed" && Array.isArray(f.match?.innings)
        ? matchResult(f.match)
        : "";
      const waiting = !f.match && (!f.teamA || !f.teamB);
      return `
      <div class="fixture-row ${f.match ? "is-added is-clickable" : ""}"${f.match ? ` data-match-id="${esc(f.match.id)}" tabindex="0" role="link" aria-label="View scorecard: Match ${f.n}, ${esc(f.t1)} vs ${esc(f.t2)}"` : ""}>
        <span class="fixture-num">${f.n}</span>
        <span class="fixture-teams">
          <span class="fixture-side">${esc(f.t1)} <span class="team-slot-chip">Slot ${f.slotA}</span></span>
          <span class="vs">vs</span>
          <span class="fixture-side">${esc(f.t2)} <span class="team-slot-chip">Slot ${f.slotB}</span></span>
        </span>
        <span class="fixture-status fx-${f.status.toLowerCase()}">${f.status}</span>
        ${f.status === "Completed" || f.status === "Live" ? `<span class="fixture-hint">View scorecard ›</span>` : ""}
        ${result ? `<span class="fixture-result">${esc(result)}</span>` : ""}
        ${session.role === "admin" && !f.match
          ? `<button class="btn btn-edit fixture-add" data-fx-add="${f.n}"${waiting ? ` disabled title="Waiting for the draw"` : ""}>Add</button>${waiting ? `<span class="fixture-hint">Waiting for the draw</span>` : ""}`
          : ""}
      </div>`;
    }).join("");
    if (fixturesCounterEl) {
      const league = leagueMatches();
      const slotTeams = teamsBySlot();
      const per = ["A", "B", "C", "D"].map(slot => {
        const team = slotTeams.get(slot);
        const name = team ? team.name : `Team ${slot}`;
        const count = team
          ? league.filter(m => m.team1 === team.name || m.team2 === team.name).length
          : fx.filter(f => f.match && (f.slotA === slot || f.slotB === slot)).length;
        return `${esc(name)}: ${count}/${TEAM_LIMIT}`;
      }).join(" · ");
      fixturesCounterEl.innerHTML = `League matches added: <b>${league.length} / ${FIXTURE_LIMIT}</b><span class="fx-per">${per}</span>`;
    }
  }

  function render(force = false) {
    if (!matchesPageHydrated && !force) return;
    const nextSig = matchesSyncSignature();
    if (!force && nextSig === lastMatchesRenderSig) return;
    lastMatchesRenderSig = nextSig;

    syncPlayoffs();  // admin: create/fill playoffs the moment the league completes
    fillMatchFormTeams(); // re-fill the form team selects if db.teams arrived after load
    const all = [...(db.matches || [])].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    // Re-resolve owner team on every render — db.teams may arrive via Supabase after page load
    const ownerTeam = getOwnerTeam();
    if (listEl) {
      listEl.innerHTML = "";
      const league = orderedLeagueMatches();   // league section, in fixture order (Matches 1..10)
      if (!league.length) listEl.innerHTML = `<div class="empty-state">No league matches yet.${session.role === "admin" ? " Use the Fixtures list above to add them." : ""}</div>`;
      league.forEach(m => listEl.appendChild(matchCard(m)));
    }
    // Playoffs section is hidden entirely until the league is complete (or a playoff has
    // already started) — so no playoff cards appear after only a few league matches.
    const showPlayoffs = leagueComplete() || anyPlayoffStarted();
    document.getElementById("playoffs-section")?.classList.toggle("hidden", !showPlayoffs);
    if (playoffsEl) {
      playoffsEl.innerHTML = "";
      if (showPlayoffs) {
        const playoffs = ["qualifier", "semifinal", "final"].map(findPlayoff).filter(Boolean);
        // Champion banner once the Final is decided (visible to everyone)
        const bd = bracketData();
        if (bd.champion) {
          const motm = bd.champion.motm;
          playoffsEl.insertAdjacentHTML("beforeend",
            `<div class="champion-banner">🏆 Champions: <b>${esc(bd.champion.team)}</b>` +
            (motm ? `<span class="champ-motm">Man of the Match - <b>${esc(motm.name)}</b>${motm.why ? ` <span class="motm-why">(${esc(motm.why)})</span>` : ""}</span>` : "") + `</div>`);
        }
        if (!playoffs.length) {
          playoffsEl.insertAdjacentHTML("beforeend",
            `<div class="empty-state">Playoffs appear automatically once all 10 league matches are completed.</div>`);
        }
        playoffs.forEach(m => playoffsEl.appendChild(matchCard(m, { noDelete: true })));
      }
    }
    renderFixtures();
    if (myListEl) {
      myListEl.innerHTML = "";
      if (!ownerTeam) {
        myListEl.innerHTML = `<div class="empty-state">No matches for your team yet.</div>`;
      } else {
        const ownerTeamId = String(ownerTeam.id ?? "");
        const ownerTeamName = String(ownerTeam.name || "");
        const isOwnerTeam = team => !!team && (
          (ownerTeamId && String(team.id ?? "") === ownerTeamId) ||
          (ownerTeamName && String(team.name || "") === ownerTeamName)
        );
        const isOwnerMatch = m => !!m && ownerTeamName && (m.team1 === ownerTeamName || m.team2 === ownerTeamName);

        const fx = fixtureStatuses();
        const shownMatchIds = new Set();
        const myItems = [];

        fx.forEach(f => {
          if (!isOwnerTeam(f.teamA) && !isOwnerTeam(f.teamB) && !isOwnerMatch(f.match)) return;
          if (f.match) {
            shownMatchIds.add(String(f.match.id));
            myItems.push(matchCard(f.match));
          } else {
            myItems.push(plannedMatchCard(f));
          }
        });

        all.forEach(m => {
          if (!m || shownMatchIds.has(String(m.id)) || !isOwnerMatch(m)) return;
          shownMatchIds.add(String(m.id));
          myItems.push(matchCard(m));
        });

        if (!myItems.length) {
          myListEl.innerHTML = `<div class="empty-state">No matches for your team yet.</div>`;
        } else {
          myItems.forEach(node => myListEl.appendChild(node));
        }
      }
    }
    lastMatchesRenderSig = matchesSyncSignature();
  }

  // Team dropdowns in the add form
  if (form) {
    fillMatchFormTeams(); // populate team1/team2 (shared with render)
    // Tournament dropdown — all known tournaments (main tournament + match/ team associations)
    const tournSel = form.querySelector('select[name="tournament"]');
    if (tournSel) {
      const names = new Set();
      if (db.tournament.name) names.add(db.tournament.name);
      (db.matches || []).forEach(m => m.tournament && names.add(m.tournament));
      (db.teams || []).forEach(t => t.tournament && names.add(t.tournament));
      const cur = tournSel.value;
      tournSel.innerHTML = `<option value="">— None —</option>` +
        [...names].map(n => `<option ${n === cur ? "selected" : ""}>${esc(n)}</option>`).join("");
      if (!cur && db.tournament.name) tournSel.value = db.tournament.name;
    }
  }

  form?.querySelectorAll('select[name="team1"], select[name="team2"]').forEach(select => {
    select.addEventListener("change", () => { delete form.dataset.fixtureNo; });
  });
  addBtn?.addEventListener("click", () => {
    if (form) delete form.dataset.fixtureNo;
    form.classList.toggle("hidden");
    listEl?.classList.toggle("hidden", !form.classList.contains("hidden"));
    myListEl?.classList.toggle("hidden", !form.classList.contains("hidden"));
  });
  form?.querySelector("[data-cancel]")?.addEventListener("click", () => {
    delete form.dataset.fixtureNo;
    form.classList.add("hidden");
    listEl?.classList.remove("hidden");
    myListEl?.classList.remove("hidden");
  });

  // Fixtures "Add" → open the existing + Add Match form with the two teams pre-filled
  // (the admin still enters date / time / ground / overs and saves it manually).
  document.addEventListener("click", e => {
    const btn = e.target.closest("[data-fx-add]");
    if (!btn || session.role !== "admin" || !form) return;
    const n = Number(btn.dataset.fxAdd);
    const fixture = fixtureStatuses().find(item => item.n === n);
    if (!fixture || !fixture.teamA || !fixture.teamB || fixture.match) return;
    form.querySelector('select[name="team1"]').value = fixture.teamA.name;
    form.querySelector('select[name="team2"]').value = fixture.teamB.name;
    form.dataset.fixtureNo = String(n);
    form.classList.remove("hidden");
    listEl?.classList.add("hidden");
    myListEl?.classList.add("hidden");
    form.scrollIntoView({ behavior: "smooth", block: "center" });
  });
  form?.addEventListener("submit", e => {
    e.preventDefault();
    const fd = new FormData(form);
    const team1 = fd.get("team1"), team2 = fd.get("team2");
    if (!team1 || !team2) { showToast("Select both teams"); return; }
    if (team1 === team2) { showToast("Teams must be different"); return; }
    // League-stage limits: max 10 league matches, max 5 per team.
    const leagueNow = leagueMatches();
    if (leagueNow.length >= FIXTURE_LIMIT) { showToast(`League stage is full — all ${FIXTURE_LIMIT} league matches are already added`); return; }
    const overQuota = [team1, team2].find(t => leagueNow.filter(m => m.team1 === t || m.team2 === t).length >= TEAM_LIMIT);
    if (overQuota) { showToast(`${overQuota} already has ${TEAM_LIMIT} league matches`); return; }
    db.matches = db.matches || [];
    const createdMatch = newMatch(team1, team2, fd.get("date") || "", Number(fd.get("overs")) || 20, fd.get("venue") || "", fd.get("tournament") || "");
    const fixtureNo = Number(form.dataset.fixtureNo);
    const fixturePair = FIXTURE_TEMPLATE[fixtureNo - 1];
    const assigned = teamsBySlot();
    if (fixturePair && assigned.get(fixturePair[0]) && assigned.get(fixturePair[1]) &&
        pairKey(team1, team2) === pairKey(assigned.get(fixturePair[0]).name, assigned.get(fixturePair[1]).name)) {
      createdMatch.fixtureNo = fixtureNo;
      createdMatch.slotA = fixturePair[0];
      createdMatch.slotB = fixturePair[1];
    }
    db.matches.push(createdMatch);
    saveDB(db);
    form.reset();
    delete form.dataset.fixtureNo;
    const tournSel2 = form.querySelector('select[name="tournament"]');
    if (tournSel2 && db.tournament.name) tournSel2.value = db.tournament.name;
    form.classList.add("hidden");
    listEl?.classList.remove("hidden");
    myListEl?.classList.remove("hidden");
    render(true);
    showToast("Match created");
  });

  document.addEventListener("click", e => {
    const del = e.target.closest("[data-del-match]");
    if (del && session.role === "admin") {
      const delId = del.dataset.delMatch;
      const m = (db.matches || []).find(x => x.id === delId);
      if (m && matchStage(m) !== "league") { showToast("Playoff matches cannot be deleted"); return; }
      const label = m ? `${m.team1} vs ${m.team2}` : "this match";
      if (!confirm(`Delete ${label}? All scorecard data and stats will be removed.`)) return;
      db.matches = (db.matches || []).filter(x => x.id !== delId);
      db.deletedMatches = mergeTombstones(db.deletedMatches, [delId]);
      saveDB(db);                       // localStorage + Supabase upsert (tombstone included)
      render(true);
      window.__renderStandings?.();     // standings/batting/bowling revert immediately
      window.__renderMatch?.();
      showToast("Match deleted — stats reverted");
    }
  });

  // Whole match card is clickable → opens its scorecard (single delegated listener).
  // Buttons/links inside a card (Scorecard, Delete, admin actions) keep their own behaviour.
  const cardHost = (listEl || myListEl).closest("main") || document;
  const scorecardUrl = id => `match.html?id=${encodeURIComponent(id)}`;
  const isCardControl = t => !!t.closest("button, a, select, input, textarea, label");
  const isFixtureControl = t => !!t.closest("button, a, select, input");
  fixturesEl?.addEventListener("click", e => {
    if (isFixtureControl(e.target)) return;
    const row = e.target.closest(".fixture-row[data-match-id]");
    if (!row) return;
    const url = scorecardUrl(row.dataset.matchId);
    if (e.metaKey || e.ctrlKey) window.open(url, "_blank");
    else location.href = url;
  });
  fixturesEl?.addEventListener("auxclick", e => {
    if (e.button !== 1 || isFixtureControl(e.target)) return;
    const row = e.target.closest(".fixture-row[data-match-id]");
    if (row) window.open(scorecardUrl(row.dataset.matchId), "_blank");
  });
  fixturesEl?.addEventListener("keydown", e => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const row = e.target.closest(".fixture-row[data-match-id]");
    if (!row || e.target !== row) return;
    e.preventDefault();
    location.href = scorecardUrl(row.dataset.matchId);
  });
  cardHost.addEventListener("click", e => {
    if (isCardControl(e.target)) return;
    const card = e.target.closest(".match-item[data-match-id]");
    if (!card) return;
    const url = scorecardUrl(card.dataset.matchId);
    if (e.metaKey || e.ctrlKey) window.open(url, "_blank");   // Ctrl/Cmd+click → new tab
    else location.href = url;                                 // normal click → same tab
  });
  cardHost.addEventListener("auxclick", e => {                // middle click → new tab
    if (e.button !== 1 || isCardControl(e.target)) return;
    const card = e.target.closest(".match-item[data-match-id]");
    if (card) window.open(scorecardUrl(card.dataset.matchId), "_blank");
  });
  cardHost.addEventListener("keydown", e => {                 // Enter / Space on a focused card
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest(".match-item[data-match-id]");
    if (!card || e.target !== card) return;                   // ignore keys inside inner controls
    e.preventDefault();
    location.href = scorecardUrl(card.dataset.matchId);
  });

  async function refreshMatchesFromRemote({ forceRender = false } = {}) {
    if (matchesRefreshInFlight) return matchesRefreshInFlight;
    matchesRefreshInFlight = (async () => {
      try {
        if (session?.role === "admin" && (upsertTimer || upsertBusy || hasPendingLocalWrite("admin"))) {
          return false;
        }
        const result = await fetchLatestAppStateFromSupabase(8000);
        if (result.ok && result.data) {
          applyRemoteData(result.data,"fetch");
          return true;
        }
        return false;
      } catch (error) {
        console.warn("Could not refresh fixtures from app_state.", error);
        return false;
      } finally {
        matchesRefreshInFlight = null;
        if (matchesPageHydrated) {
          render(forceRender);
        }
      }
    })();
    return matchesRefreshInFlight;
  }

  function stopMatchesPolling() {
    if (matchesPollTimer) {
      clearInterval(matchesPollTimer);
      matchesPollTimer = null;
    }
  }

  function startMatchesPolling() {
    stopMatchesPolling();
    if (document.hidden || document.visibilityState === "hidden") return;
    matchesPollTimer = setInterval(() => {
      if (document.hidden || document.visibilityState === "hidden") {
        stopMatchesPolling();
        return;
      }
      refreshMatchesFromRemote();
    }, 10000);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden || document.visibilityState === "hidden") {
      stopMatchesPolling();
    } else if (matchesPageHydrated) {
      refreshMatchesFromRemote();
      startMatchesPolling();
    }
  });

  window.__renderMatches = (force = false) => render(force);
  window.__onAppStateRealtime = () => {
    if (matchesPageHydrated) refreshMatchesFromRemote();
  };
  showMatchesLoadingState();
  const initialHydrationFallbackTimer = setTimeout(() => {
    if (matchesPageHydrated) return;
    matchesPageHydrated = true;
    render(true);
    startMatchesPolling();
  }, 7000);
  // Fixtures must always render from the NEWEST app_state (never a cached copy), so
  // re-read it on open before the first paint — even when the boot sync reported success.
  window.__onMatchesAppStateLoaded = async () => {
    clearTimeout(initialHydrationFallbackTimer);
    await refreshMatchesFromRemote({ forceRender: false });
    matchesPageHydrated = true;
    render(true);
    startMatchesPolling();
  };
})();

/* ---------- match.html — scorecard + admin ball entry ---------- */
(function initMatchPage() {
  const scorecardEl = document.getElementById("scorecard");
  if (!scorecardEl) return;
  const params = new URLSearchParams(location.search);
  const matchId = params.get("id");
  let m = findMatch(matchId);
  // m may be null until Supabase syncs — renderAll() re-resolves and shows "not found" only then

  const isAdmin = session.role === "admin";
  const entryEl = document.getElementById("ball-entry");
  const inn = m && Array.isArray(m.innings) ? m.innings[m.currentInnings] : null;

  /* ---------- Mini ball animations inside scoring buttons + viewer badge ---------- */
  const WICONS = {
    bowled: `<svg class="wicon" viewBox="0 0 26 20"><g class="wstumps"><rect x="8" y="7" width="2.2" height="11"/><rect x="12" y="7" width="2.2" height="11"/><rect x="16" y="7" width="2.2" height="11"/></g><g class="wbails"><rect x="7" y="5" width="13" height="1.7"/><rect x="7" y="8.6" width="13" height="1.7"/></g><circle class="wball" cx="12" cy="19.5" r="2.8"/></svg>`,
    runout: `<svg class="wicon" viewBox="0 0 26 20"><g class="wstumps"><rect x="8" y="7" width="2.2" height="11"/><rect x="12" y="7" width="2.2" height="11"/><rect x="16" y="7" width="2.2" height="11"/></g><g class="wbails"><rect x="7" y="5" width="13" height="1.7"/><rect x="7" y="8.6" width="13" height="1.7"/></g><circle class="wball" cx="23.5" cy="12" r="2.8"/></svg>`,
    stumped: `<svg class="wicon" viewBox="0 0 26 20"><g class="wstumps"><rect x="8" y="7" width="2.2" height="11"/><rect x="12" y="7" width="2.2" height="11"/><rect x="16" y="7" width="2.2" height="11"/></g><g class="wbails"><rect x="7" y="5" width="13" height="1.7"/><rect x="7" y="8.6" width="13" height="1.7"/></g><path class="wglove" d="M20 9c3.5-1 4.5 2.5 2.2 4.6-1.2 1.1-3.4 1-4.4-.2l2.2-4.4z"/></svg>`,
    caught: `<svg class="wicon" viewBox="0 0 26 20"><circle class="wball" cx="8" cy="5.5" r="2.8"/><path class="wglove" d="M13 11c4.5-1 6.5 2.5 4.2 5.6-1.3 1.7-4.6 1.8-5.9.2l1.7-5.8z"/></svg>`,
    other: `<svg class="wicon" viewBox="0 0 26 20"><g class="wstumps"><rect x="8" y="7" width="2.2" height="11"/><rect x="12" y="7" width="2.2" height="11"/><rect x="16" y="7" width="2.2" height="11"/></g><circle class="wflash" cx="12" cy="13" r="3.2"/></svg>`,
  };
  const badgeEl = document.getElementById("last-ball-badge");
  const wicketUI = {}; // P → {type, open, out, newName, runs, ends} — survives renderAll rebuilds
  let lastBallTs = 0;
  let stagePrimed = false; // first renderAll = page load → prime ts, never replay

  function classifyDelivery(b) {
    if (b.wicket) return "wicket-" + String(b.wicketType || "other").toLowerCase().replace(/\s+/g, "-");
    if (b.extra === "widebye") return "widebye";
    if (b.extra === "wide" || b.wide) return "wide";
    if (b.extra === "noball" || b.noBall) return "noball";
    if (b.extra === "bye") return "bye";
    if (b.extra === "legbye") return "legbye";
    const r = b.runs || 0;
    if (r === 4) return "four";
    if (r === 6) return "six";
    return "runs" + r;
  }
  function labelFor(b, kind) {
    const dec = b.declared ? " ✦DECLARED" : "";
    if (kind.startsWith("wicket-")) {
      const t = kind.slice(7);
      const map = { bowled: "BOWLED!", caught: "CAUGHT!", stumped: "STUMPED!", "run-out": "RUN OUT!", other: `OUT! ${b.wicketType || ""}`.trim() };
      return { text: (map[t] || "OUT!") + dec, cls: "wicket" };
    }
    if (kind === "four") return { text: "FOUR!" + dec, cls: "four" };
    if (kind === "six") return { text: "SIX!" + dec, cls: "six" };
    if (kind === "wide") return { text: "WD" + dec, cls: "extra" };
    if (kind === "noball") return { text: "NB" + (b.declared ? "" : (b.runs ? "+" + b.runs : "")) + dec, cls: "extra" };
    if (kind === "bye") return { text: "B" + dec, cls: "extra" };
    if (kind === "legbye") return { text: "LB" + dec, cls: "extra" };
    const r = b.runs || 0;
    return { text: (r === 0 ? "•" : String(r)) + dec, cls: "run" };
  }
  // Spawn ball(s) that fly up out of the button and fade — never blocks scoring
  function flyBall(btn, variant = "", count = 1) {
    const reduced = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (let i = 0; i < count; i++) {
      setTimeout(() => {
        const b = document.createElement("i");
        b.className = "btn-ball fly" + (variant ? " fly-" + variant : "") + (reduced ? " fly-fade" : "");
        btn.appendChild(b);
        b.addEventListener("animationend", () => b.remove());
      }, i * 80);
    }
  }
  // Fires once per new delivery: viewer badge + admin button micro-animation
  function animateDeliveryUI(lb) {
    const kind = classifyDelivery(lb);
    const lbl = labelFor(lb, kind);
    const reduced = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Viewer badge (everyone sees it — same delivery indicator)
    if (badgeEl) {
      badgeEl.classList.remove("hidden");
      badgeEl.dataset.anim = reduced ? "static" : kind;
      const t = badgeEl.querySelector(".lb-text");
      if (t) t.textContent = lbl.text;
      clearTimeout(badgeEl._t);
      badgeEl._t = setTimeout(() => { badgeEl.dataset.anim = ""; }, 1400);
    }
    // Admin pad: animate the exact button that was used
    if (isAdmin && entryEl && lb.super !== undefined) {
      const pad = document.getElementById(`${lb.super ? "so" : "inn"}-entry-${lb.idx}`);
      if (!pad) return;
      let btn = null, animCls = "";
      if (lb.wicket) {
        const wt = String(lb.wicketType || "other");
        btn = pad.querySelector(`.wicket-pill[data-wtype="${wt}"]`);
        animCls = "anim-w-" + wt.toLowerCase().replace(/\s+/g, "-");
      } else if (lb.extra || lb.wide || lb.noBall) {
        const ex = lb.extra || (lb.wide ? "wide" : "noball");
        btn = pad.querySelector(`.extra-pill[data-extra="${ex}"][data-declared="${lb.declared ? 1 : 0}"]`);
        animCls = "anim-ex-" + ex;
      } else {
        btn = pad.querySelector(`.run-btn[data-runs="${lb.runs || 0}"]`);
        animCls = "anim-r" + (lb.runs || 0);
      }
      if (btn) {
        if (!reduced) btn.classList.add(animCls);
        // Ball fly happens AFTER renderAll rebuilt the pad — click-time spawn would be wiped
        const r = lb.wicket ? 0 : (lb.extra || lb.wide || lb.noBall ? -1 : (lb.runs || 0));
        const variant = lb.wicket ? "" : r === 0 ? "dot" : r === 4 ? "four" : r === 6 ? "six" : "";
        const count = lb.wicket || r === -1 ? 1 : r === 0 ? 1 : (r === 2 || r === 3 || r === 5 ? r : 1);
        flyBall(btn, variant, count);
        if (!reduced) setTimeout(() => btn.classList.remove(animCls), 1300);
      }
    }
  }

  function batsmanOptions(innObj, excludeOut = true) {
    const squad = squadNames(innObj.batting);
    const active = [innObj.striker, innObj.nonStriker].filter(Boolean);
    const out = excludeOut ? (innObj.out || []) : [];
    return squad.filter(n => !active.includes(n) && !out.includes(n));
  }
  function nameOptions(innObj, current, exclude = "") {
    const squad = squadNames(innObj.batting);
    const out = innObj.out || [];
    return squad.filter(n => (!out.includes(n) || n === current) && n !== exclude);
  }
  function bowlerOptions(innObj) {
    return squadNames(innObj.bowling);
  }

  function renderScorecard() {
    const result = matchResult(m);
    const motm = manOfTheMatch(m);
    let html = `
      ${result ? `<div class="result-banner">${esc(result)}</div>` : ""}
      ${motm ? `<div class="motm-line">🏆 Man of the Match - <b>${esc(motm.name)}</b>${motm.why ? ` <span class="motm-why">(${esc(motm.why)})</span>` : ""}</div>` : ""}
      <div class="match-header">
        <div class="match-teams">${esc(m.team1)} <span class="vs">vs</span> ${esc(m.team2)}</div>
        <div class="item-sub">${esc(m.date || "—")} · ${esc(m.venue || "—")} · ${m.overs || 20} overs${m.tournament ? ` · 🏆 ${esc(m.tournament)}` : ""} · <span class="badge match-status ${m.status}">${m.status}</span></div>
        ${m.toss ? `<div class="item-sub">🏏 Toss: ${esc(m.toss.winner)} won, chose to ${m.toss.decision === "bat" ? "bat" : "field"} first</div>` : ""}
      </div>`;
    const cards = (m.innings || []).map((innObj, idx) => ({ innObj, idx, super: false }));
    if (m.superOver && m.superOver.innings) m.superOver.innings.forEach((innObj, idx) => cards.push({ innObj, idx, super: true }));
    cards.forEach(({ innObj, idx, super: isSuper }) => {
      const curIdx = isSuper ? (m.superOver.current || 0) : m.currentInnings;
      const firstInn = isSuper ? m.superOver.innings[0] : m.innings[0];
      const s = inningsScore(innObj);
      const done = inningsDone(m, innObj, idx, firstInn);
      const legalN = (innObj.balls || []).filter(isLegalBall).length;
      const rrTxt = legalN ? ((s.runs / legalN) * 6).toFixed(2) : "0.00";
      const firstInnDone = isSuper
        ? (m.superOver.current > 0 || inningsDone(m, firstInn, 0, firstInn))
        : (m.currentInnings > 0 || inningsDone(m, firstInn, 0, firstInn));
      const tgt = idx === 1 && firstInnDone ? inningsScore(firstInn).runs + 1 : null;
      const ex = extrasBreakdown(innObj);
      const exTxt = [["Wide", ex.wide], ["NoBall", ex.noball], ["Byes", ex.bye], ["LegByes", ex.legbye], ["Wide+Bye", ex.widebye]]
        .filter(([, v]) => v[0] > 0)
        .map(([lbl, v]) => `${lbl} ${v[0]}${v[1] ? ` (${v[1]} decl)` : ""}`)
        .join(" · ");
      html += `${isSuper && idx === 0 ? `<div class="super-over-divider"><span class="super-over-divider-line"></span><span class="super-over-divider-text">🏏 SUPER OVER</span><span class="super-over-divider-line"></span></div>` : ""}
      <div class="innings-card">
        <div class="innings-head pad-score-head">
          <div class="pad-score-main">
            <span class="pad-team">${esc(innObj.batting)} batting</span>
            <span class="pad-bigscore">${s.runs}<span class="pad-bigscore-wkts">/${s.wkts}</span></span>
            <span class="pad-overs">(${s.overs} ov)</span>
          </div>
          <div class="pad-chips">
            ${isSuper ? '<span class="badge">SUPER OVER</span>' : ""}
            ${done || idx < curIdx ? '<span class="badge">Done</span>' : '<span class="badge live">Innings ' + (idx + 1) + '</span>'}
            <span class="item-sub">Bowling: ${esc(innObj.bowling)}</span>
            <span class="pad-chip">RR ${rrTxt}</span>
            ${tgt ? `<span class="pad-target-big">🎯 Target ${tgt}</span>` : ""}
            ${exTxt ? `<span class="pad-chip pad-chip-extras">Extras: ${esc(exTxt)}</span>` : ""}
          </div>
        </div>`;
      // Batsmen — pre-registered players show 0/0 before their first ball
      const batMap = {};
      (innObj.batters || []).forEach(n => { batMap[n] = { runs: 0, balls: 0, fours: 0, sixes: 0, out: (innObj.out || []).includes(n), retired: (innObj.retired || []).includes(n) }; });
      // Safety: striker/non-striker must always appear (covers matches where a
      // wicket replacement was never registered before this fix)
      [innObj.striker, innObj.nonStriker].forEach(n => {
        if (n && !batMap[n]) batMap[n] = { runs: 0, balls: 0, fours: 0, sixes: 0, out: (innObj.out || []).includes(n), retired: (innObj.retired || []).includes(n) };
      });
      (innObj.balls || []).forEach(b => {
        if (b.extra && !b.noBall) return; // non-NoBall extras go to team, not any player
        if (!batMap[b.batter]) batMap[b.batter] = { runs: 0, balls: 0, fours: 0, sixes: 0, out: (innObj.out || []).includes(b.batter), retired: (innObj.retired || []).includes(b.batter) };
        const r = b.runs || 0;
        batMap[b.batter].runs += r; // No Ball + N runs are credited to the batter
        if (r === 4) batMap[b.batter].fours++;
        if (r === 6) batMap[b.batter].sixes++;
        if (isLegalBall(b)) batMap[b.batter].balls++;
      });
      // Dismissal info per out batsman — the Nth dismissed name lines up with the
      // Nth wicket ball (out[] and wicket balls are recorded in the same order);
      // shows how they got out plus the bowler whose over it was.
      const wktBalls = (innObj.balls || []).filter(b => b.wicket);
      const dismissals = {};
      (innObj.out || []).forEach((nm, i) => {
        const b = wktBalls[i];
        if (!b) return;
        const t = String(b.wicketType || "out").trim();
        const normalizedType = t.toLowerCase().replace(/[-_]/g, " ");
        dismissals[nm] = normalizedType === "run out" || normalizedType === "runout"
          ? `Run out${b.bowler ? ` · b ${b.bowler}` : ""}`
          : t.charAt(0).toUpperCase() + t.slice(1) + (b.bowler ? ` · b ${b.bowler}` : "");
      });
      // Batting card on top, Bowling card below (stacked)
      const batRows = Object.entries(batMap).map(([name, st]) => {
        const atCrease = !isAdmin && (name === innObj.striker || name === innObj.nonStriker);
        const label = `${atCrease ? "*" : ""}${capBadge(name, innObj.batting)}${esc(name)}`;
        const howOut = st.out && dismissals[name] ? `<span class="how-out">${esc(dismissals[name])}</span>` : "";
        return `<tr><td>${label}${st.out ? " †" : st.retired ? " <span class='retired-tag'>RH</span>" : ""}${howOut}</td><td>${st.runs}</td><td>${st.balls}</td><td>${st.fours}</td><td>${st.sixes}</td><td>${st.balls ? ((st.runs / st.balls) * 100).toFixed(1) : "0.0"}</td></tr>`;
      }).join("");
      // Bowlers — pre-registered bowlers show 0/0 before their first over
      const bowlMap = {};
      (innObj.bowlers || []).forEach(n => { bowlMap[n] = { runs: 0, balls: 0, wkts: 0 }; });
      (innObj.balls || []).forEach(b => {
        if (b.extra) return; // extras are team figures, not bowler's
        if (!bowlMap[b.bowler]) bowlMap[b.bowler] = { runs: 0, balls: 0, wkts: 0 };
        bowlMap[b.bowler].runs += (b.runs || 0) + (b.wide ? 1 : 0) + (b.noBall ? 1 : 0);
        if (isLegalBall(b)) bowlMap[b.bowler].balls++;
      });
      const inningsMatch = { innings: [innObj] };
      const bowlersInInn = new Set([
        ...Object.keys(bowlMap),
        ...(innObj.balls || []).map(b => b && b.bowler).filter(Boolean),
      ]);
      bowlersInInn.forEach(name => {
        const wickets = bowlerWickets(inningsMatch, name);
        if (bowlMap[name] || wickets) {
          bowlMap[name] = bowlMap[name] || { runs: 0, balls: 0, wkts: 0 };
          bowlMap[name].wkts = wickets;
        }
      });
      const bowlRows = Object.entries(bowlMap).map(([name, st]) => {
        const o = Math.floor(st.balls / 6), bb = st.balls % 6;
        const econ = st.balls ? (st.runs / (st.balls / 6)).toFixed(2) : "0.00";
        return `<tr><td>${capBadge(name, innObj.bowling)}${esc(name)}</td><td>${o}.${bb}</td><td>${st.runs}</td><td>${st.wkts}</td><td>${econ}</td></tr>`;
      }).join("");
      // Over-by-over — single pass: legal balls advance the over, extras join current
      const overs = {};
      let legalSoFar = 0;
      (innObj.balls || []).forEach(b => {
        const o = Math.floor(legalSoFar / 6);
        if (!overs[o]) overs[o] = [];
        overs[o].push(b);
        if (isLegalBall(b)) legalSoFar++;
      });
      const overKeys = Object.keys(overs).sort((a, b) => a - b);
      const lastBallObj = (innObj.balls || [])[innObj.balls.length - 1];
      const overCards = overKeys.map(o => {
        const cells = overs[o].map(b => {
          let cls = "ball", txt;
          if (b === lastBallObj) cls += " ball-pop";
          if (b.wicket) { cls += " wicket"; txt = "W"; }
          else if (b.extra) {
            const lbl = { wide: "wd", noball: "nb", bye: "b", legbye: "lb", widebye: "wd+b" }[b.extra] || "ex";
            if (b.extra === "bye" || b.extra === "legbye") {
              // Legal extras — show runs scored (b, b2, b4…)
              const r = b.runs || 1;
              txt = lbl + (r > 1 ? r : "");
              cls += r === 4 ? " b4" : r === 6 ? " b6" : " ex-" + b.extra;
            } else if (b.extra === "noball") {
              // No Ball + N — show the runs the batter scored off it
              txt = lbl + (b.declared ? "+2" : (b.runs ? "+" + b.runs : ""));
              cls += " ex-noball";
            } else {
              txt = lbl + (b.declared ? "+2" : "");
              cls += " ex-" + b.extra;
            }
          }
          else if (b.wide) { cls += " wide"; txt = `wd${b.runs ? "+" + b.runs : ""}`; }
          else if (b.noBall) { cls += " noball"; txt = `nb${b.runs ? "+" + b.runs : ""}`; }
          else { txt = b.runs; if (b.runs === 4) cls += " b4"; else if (b.runs === 6) cls += " b6"; }
          return `<span class="${cls}">${txt}</span>`;
        }).join("");
        const isCurrent = o === overKeys[overKeys.length - 1] && !done && idx === curIdx;
        return `<div class="over-row${isCurrent ? " over-current" : ""}"><span class="over-num">Over ${Number(o) + 1}</span>${cells}</div>`;
      }).join("");
      html += `
        <div class="innings-tables">
          <div class="innings-table-card">
            <div class="innings-table-title">Batting — ${esc(innObj.batting)}</div>
            <table class="score-table"><thead><tr><th>Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th><th>SR</th></tr></thead><tbody>${batRows || `<tr><td colspan="6">—</td></tr>`}</tbody></table>
          </div>
          <div class="innings-table-card">
            <div class="innings-table-title">Bowling — ${esc(innObj.bowling)}</div>
            <table class="score-table"><thead><tr><th>Bowler</th><th>O</th><th>R</th><th>W</th><th>Econ</th></tr></thead><tbody>${bowlRows || `<tr><td colspan="5">—</td></tr>`}</tbody></table>
          </div>
        </div>
        ${overCards ? `<div class="overs-log">${overCards}</div>` : ""}
        <div class="innings-entry" id="${isSuper ? "so" : "inn"}-entry-${idx}"></div>
      </div>`;
    });
    // Super Over button — shown when match is tied and no decided super over yet
    const tied = m.status === "completed" && m.innings.length >= 2 &&
      inningsScore(m.innings[0]).runs === inningsScore(m.innings[1]).runs;
    const soDecided = m.superOver && m.superOver.innings && m.superOver.innings.length === 2 &&
      inningsDone(m, m.superOver.innings[0], 0, m.superOver.innings[0]) &&
      inningsDone(m, m.superOver.innings[1], 1, m.superOver.innings[0]) &&
      inningsScore(m.superOver.innings[0]).runs !== inningsScore(m.superOver.innings[1]).runs;
    if (isAdmin && tied && !soDecided) {
      html += `<div class="pad super-over-pad"><button id="btn-super-over" class="btn btn-primary">🏏 ${m.superOver ? "Super Over tied — Play again" : "Play Super Over"}</button></div>`;
    }
    // Preserve the live scoring pads across this rebuild. innerHTML would
    // destroy the buttons, the open wicket panel and any in-flight ball
    // animation — re-attach the very same nodes into the fresh slots.
    const keepPads = new Map();
    scorecardEl.querySelectorAll(".innings-entry").forEach(el => { if (el.id) keepPads.set(el.id, el); });
    scorecardEl.innerHTML = html;
    if (keepPads.size) {
      scorecardEl.querySelectorAll(".innings-entry").forEach(slot => {
        const old = slot.id && keepPads.get(slot.id);
        if (old) slot.replaceWith(old);
      });
    }
  }

  // Scoring pad rendered inside EACH innings card — active only for the
  // current innings; future innings show a lock until their turn.
  function renderEntry() {
    const soDone = m.superOver && m.superOver.innings &&
      inningsDone(m, m.superOver.innings[0], 0, m.superOver.innings[0]) &&
      inningsDone(m, m.superOver.innings[1], 1, m.superOver.innings[0]);
    const groups = [];
    if (m.status === "live") groups.push({ arr: m.innings, cur: m.currentInnings, isSuper: false, prefix: "inn" });
    if (m.superOver && m.superOver.innings && !soDone) groups.push({ arr: m.superOver.innings, cur: m.superOver.current || 0, isSuper: true, prefix: "so" });
    // Match completed → wipe any stale pads so the "Complete Match" button disappears
    if (m.status === "completed") {
      scorecardEl.querySelectorAll(".innings-entry").forEach(el => { el.innerHTML = ""; el.dataset.sig = ""; });
    }
    groups.forEach(g => {
    for (let idx = 0; idx < g.arr.length; idx++) {
      const box = document.getElementById(`${g.prefix}-entry-${idx}`);
      if (!box) continue;
      if (!isAdmin) { box.innerHTML = ""; continue; }
      const innObj = g.arr[idx];
      if (idx > g.cur) {
        box.innerHTML = `<div class="innings-locked">🔒 Yet to bat — opens after previous innings completes</div>`;
        continue;
      }
      if (idx < g.cur) { box.innerHTML = ""; continue; }
      const firstInn = g.isSuper ? g.arr[0] : m.innings[0];
      const done = inningsDone(m, innObj, idx, firstInn);
      const s = inningsScore(innObj);
      const target = idx === 1 ? inningsScore(firstInn).runs + 1 : null;
      const P = g.isSuper ? `-so${idx}` : `-${idx}`; // id suffix keeps pads unique per innings
      // Over boundary: after every 6 legal balls a NEW bowler must bowl
      const legalBalls = (innObj.balls || []).filter(isLegalBall).length;
      const atOverStart = legalBalls > 0 && legalBalls % 6 === 0;
      const prevBowler = atOverStart
        ? [...(innObj.balls || [])].reverse().find(isLegalBall)?.bowler
        : null;
      // Bowling quota: only ONE bowler may bowl 2 overs (12 legal balls);
      // every other bowler is capped at 1 over (6 legal balls) once that slot is taken
      const bowlCount = {};
      (innObj.balls || []).forEach(b => { if (isLegalBall(b) && b.bowler) bowlCount[b.bowler] = (bowlCount[b.bowler] || 0) + 1; });
      const twoOverTaken = Object.values(bowlCount).some(c => c >= 12);
      const bowlOpts = bowlerOptions(innObj).filter(n => {
        const c = bowlCount[n] || 0;
        if (c >= 12) return false;            // already bowled 2 overs
        if (c >= 6 && twoOverTaken) return false; // has 1 over but 2-over slot is gone
        return true;
      });
      // All out = no available new batsman (not out, not at crease, not yet batted, not retired)
      const retiredNames = innObj.retired || [];
      const newBatsmanOpts = batsmanOptions(innObj).filter(n => !retiredNames.includes(n));
      const allOut = newBatsmanOpts.length === 0;
      // Striker/Non-striker lock once both are on the scorecard — change only via wicket
      const battersReg = innObj.batters || [];
      const strikeLocked = !!(innObj.striker && innObj.nonStriker && battersReg.includes(innObj.striker) && battersReg.includes(innObj.nonStriker));
      const bowlSelect = atOverStart
        ? `<option value="" ${innObj.bowler ? "" : "selected"}>— New bowler (over ${legalBalls / 6 + 1}) —</option>` +
          bowlOpts.filter(n => n !== prevBowler).map(n => `<option ${n === innObj.bowler ? "selected" : ""}>${esc(n)}</option>`).join("")
        : bowlOpts.map(n => `<option ${n === innObj.bowler ? "selected" : ""}>${esc(n)}</option>`).join("");
      // Once both batsmen are on the scorecard, dropdowns show ONLY the current pair
      const strikerOpts = strikeLocked ? [innObj.striker] : nameOptions(innObj, innObj.striker, innObj.nonStriker);
      const nonStrikerOpts = strikeLocked ? [innObj.nonStriker] : nameOptions(innObj, innObj.nonStriker, innObj.striker);
      // Add button: visible at innings start OR when an active batter isn't registered yet
      const unregistered = [innObj.striker, innObj.nonStriker].some(n => n && !(innObj.batters || []).includes(n));
      const showAddBtn = (innObj.balls || []).length === 0 || unregistered;
      // Retired hurt: active player + replacement
      const retired = innObj.retired || [];
      const rhOptions = [innObj.striker, innObj.nonStriker].filter(Boolean);
      const rhNewOpts = batsmanOptions(innObj).filter(n => !retired.includes(n));
      // Structure signature — the pad is rebuilt ONLY when its structure
      // changes (players / bowler options / over boundary / wicket limits).
      // A plain ball must never rebuild the button area.
      const structSig = [
        g.isSuper ? "so" : "inn", idx, isAdmin ? "a" : "v",
        innObj.batting, innObj.bowling, innObj.striker, innObj.nonStriker, innObj.bowler,
        legalBalls, bowlOpts.join(">"), showAddBtn ? 1 : 0, strikeLocked ? 1 : 0, allOut ? 1 : 0, done ? 1 : 0,
        (innObj.batters || []).join("|"), (innObj.out || []).join("|"), (innObj.retired || []).join("|"),
      ].join("~");
      if (box.dataset.sig === structSig) continue; // unchanged → keep the live buttons/handlers
      box.dataset.sig = structSig;
      box.innerHTML = `
      ${done ? `<div class="pad"><button id="end-innings${P}" class="btn btn-primary">${idx === 0 ? "End Innings → Start 2nd" : g.isSuper ? "Complete Super Over" : "Complete Match"}</button></div>` : `
      <div class="pad pad-players">
        <div class="strike-line">Striker <b>${esc(innObj.striker || "—")}</b> &nbsp;·&nbsp; Non-striker <b>${esc(innObj.nonStriker || "—")}</b></div>
        <label class="pad-label">Bowler<select id="e-bowler${P}" class="pad-select">${bowlSelect}</select></label>
        <label class="pad-label">Striker<select id="e-striker${P}" class="pad-select">${strikerOpts.map(n => `<option ${n === innObj.striker ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></label>
        <button type="button" class="swap-btn" id="swap-strike${P}" title="Swap strike">⇄</button>
        <label class="pad-label">Non-striker<select id="e-nonstriker${P}" class="pad-select">${nonStrikerOpts.map(n => `<option ${n === innObj.nonStriker ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></label>
        ${showAddBtn ? `<button type="button" id="add-players${P}" class="btn btn-primary add-players-btn">+ Add to Scorecard</button>` : ""}
      </div>
      <div class="pad-grid">
      <div class="pad pad-runs">
        <div class="pad-label">Runs</div>
        <div class="run-pad">
          <button class="run-btn" data-runs="0">•<i class="btn-ball"></i></button>
          ${[1,2,3,4,5,6].map(r => `<button class="run-btn" data-runs="${r}">${r}<i class="btn-ball"></i></button>`).join("")}
        </div>
      </div>
      <div class="pad pad-wicket">
        <div class="pad-label">Wicket</div>
        <div class="wicket-pad">
          ${[["bowled","bowled"],["run out","runout"],["stumped","stumped"],["caught","caught"],["other","other"]].map(([t, k]) => `<button class="wicket-pill" data-wtype="${t}">${WICONS[k]}<span>${t}</span></button>`).join("")}
        </div>
      </div>
      <div class="pad wicket-details hidden" id="wicket-panel${P}">
        <div class="wd-chip" id="wicket-type-tag${P}"></div>
        <div class="wd-grid">
          <label class="pad-label">Out<select id="w-out${P}" class="pad-select"><option value="striker">${esc(innObj.striker || "Striker")}</option><option value="nonStriker">${esc(innObj.nonStriker || "Non-striker")}</option></select></label>
          ${!allOut ? `<label class="pad-label">New batsman<select id="w-new${P}" class="pad-select">${newBatsmanOpts.map(n => `<option>${esc(n)}</option>`).join("")}</select></label>` : `<div class="pad-label" style="color:var(--danger);font-weight:700;">All out: no new batsman</div>`}
          <div class="wd-runout hidden" id="wd-runout${P}">
            <label class="pad-label">Runs completed<input id="w-runs${P}" type="number" min="0" max="6" value="0" class="pad-input" /></label>
            <label class="pad-label">Ends<select id="w-ends${P}" class="pad-select">
              <option value="striker">Striker</option>
              <option value="nonStriker" selected>Non-striker</option>
            </select></label>
          </div>
        </div>
        <div class="wd-actions">
          <button id="w-cancel${P}" class="btn-outline">Cancel</button>
          <button id="w-confirm${P}" class="btn-solid-red">Confirm wicket</button>
        </div>
      </div>
      <div class="pad pad-extras">
        <div class="pad-label">Extras <span class="pad-label-sub">(+1 team run · declared +2)</span></div>
        <div class="extra-pad">
          <button class="extra-pill" data-extra="wide" data-declared="0">Wide<i class="btn-ball sm"></i></button>
          <button class="extra-pill extra-declared" data-extra="wide" data-declared="1">Wide + Declared<i class="btn-ball sm"></i><i class="decl-dot"></i></button>
          <button class="extra-pill extra-declared" data-extra="widebye" data-declared="0">Wide + Bye<i class="btn-ball sm"></i></button>
          <div class="extra-pill nb-pill" id="nb-pill${P}" data-extra="noball" data-declared="0" data-nbruns="0">
            <button type="button" class="nb-main" id="nb-main${P}">No Ball</button>
            <button type="button" class="nb-minus" id="nb-minus${P}" aria-label="Remove a run from the No Ball">−</button>
            <span class="nb-count" id="nb-count${P}">0</span>
            <button type="button" class="nb-plus" id="nb-plus${P}" aria-label="Add a run to the No Ball">+</button>
            <button type="button" class="nb-ok" id="nb-ok${P}" aria-label="Confirm No Ball">✓</button>
          </div>
          <button class="extra-pill extra-declared" data-extra="noball" data-declared="1">No Ball + Declared<i class="btn-ball sm"></i><i class="decl-dot"></i></button>
          <button class="extra-pill" data-extra="bye" data-declared="0">Bye<i class="btn-ball sm"></i></button>
          <button class="extra-pill extra-declared" data-extra="bye" data-declared="1">Bye + Declared<i class="btn-ball sm"></i><i class="decl-dot"></i></button>
          <button class="extra-pill" data-extra="legbye" data-declared="0">Leg Bye<i class="btn-ball sm"></i></button>
          <button class="extra-pill extra-declared" data-extra="legbye" data-declared="1">Leg Bye + Declared<i class="btn-ball sm"></i><i class="decl-dot"></i></button>
        </div>
        <div class="pad-label rh-label">Retired Hurt <span class="pad-label-sub">(not out — can return)</span></div>
        <div class="rh-row">
          <select id="rh-player${P}" class="pad-select">${rhOptions.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join("")}</select>
          <select id="rh-new${P}" class="pad-select">${rhNewOpts.map(n => `<option>${esc(n)}</option>`).join("")}</select>
          <button type="button" id="rh-confirm${P}" class="btn-solid-red rh-confirm">Confirm</button>
        </div>
        ${retired.length ? `<div class="rh-list">Retired: ${retired.map(esc).join(", ")}</div>` : ""}
      </div>
      </div>`}`;

      // Restore wicket panel if a re-render wiped it mid-entry
      const ws = wicketUI[P];
      if (ws && ws.open) {
        box.querySelectorAll(".wicket-pill").forEach(p => p.classList.toggle("selected", p.dataset.wtype === ws.type));
        const tag = box.querySelector(`#wicket-type-tag${P}`);
        if (tag) tag.textContent = ws.type === "run out"
          ? `run out (credited to ${innObj.bowler || "bowler"})`
          : `${ws.type} · credited to ${innObj.bowler || "bowler"}`;
        box.querySelector(`#wd-runout${P}`)?.classList.toggle("hidden", !(ws.type === "run out" || ws.type === "other"));
        box.querySelector(`#wicket-panel${P}`)?.classList.remove("hidden");
        const wo = box.querySelector(`#w-out${P}`); if (wo && ws.out) wo.value = ws.out;
        const wn = box.querySelector(`#w-new${P}`); if (wn && ws.newName) wn.value = ws.newName;
        const wr = box.querySelector(`#w-runs${P}`); if (wr && ws.runs != null) wr.value = ws.runs;
        const we = box.querySelector(`#w-ends${P}`); if (we && ws.ends) we.value = ws.ends;
      }
      // All pad interactions are handled by the single delegated listener on
      // #scorecard (onScorecardClick/Change/Input) — never re-bound per render.
    }
    });
  }

  /* ---------- Scoring pad: ONE delegated listener set on #scorecard ----------
     Buttons are no longer bound one-by-one on every render, so re-rendering
     can never drop a handler or swallow a click (button replaced between
     mousedown and mouseup). */
  let lastScEl = null, lastScTs = 0;
  function dupClick(el) {
    // Short 150ms lock on the SAME control: guards against a click being
    // recorded twice (e.g. a duplicate/double-fired event), while never
    // dropping a press on a DIFFERENT button.
    const now = Date.now();
    if (el && el === lastScEl && now - lastScTs < 150) return true;
    lastScEl = el; lastScTs = now;
    return false;
  }
  function padCtx(el) {
    if (!el || !el.closest) return null;
    const entry = el.closest(".innings-entry");
    if (!entry || !entry.id) return null;
    const hit = entry.id.match(/^(inn|so)-entry-(\d+)$/);
    if (!hit) return null;
    const isSuper = hit[1] === "so";
    const idx = Number(hit[2]);
    return { super: isSuper, idx, entry, P: isSuper ? `-so${idx}` : `-${idx}` };
  }
  function padInnings(cur) {
    m = findMatch(matchId);
    if (!m) return null;
    if (cur.super) return (m.superOver && m.superOver.innings && m.superOver.innings[cur.idx]) || null;
    return m.innings[cur.idx] || null;
  }
  function rememberWicketField(t, P) {
    const ws = wicketUI[P] = wicketUI[P] || {};
    if (t.id === `w-out${P}`) { ws.out = t.value; return true; }
    if (t.id === `w-new${P}`) { ws.newName = t.value; return true; }
    if (t.id === `w-ends${P}`) { ws.ends = t.value; return true; }
    if (t.id === `w-runs${P}`) { ws.runs = Number(t.value) || 0; return true; }
    return false;
  }
  function openWicketPanel(cur, box, type) {
    const innObj = padInnings(cur); if (!innObj) return;
    const ws = wicketUI[cur.P] = wicketUI[cur.P] || {};
    ws.type = type; ws.open = true;
    box.querySelectorAll(".wicket-pill").forEach(p => p.classList.toggle("selected", p.dataset.wtype === type));
    const tag = box.querySelector(`#wicket-type-tag${cur.P}`);
    if (tag) tag.textContent = type === "run out"
      ? `run out (credited to ${innObj.bowler || "bowler"})`
      : `${type} · credited to ${innObj.bowler || "bowler"}`;
    box.querySelector(`#wd-runout${cur.P}`)?.classList.toggle("hidden", !(type === "run out" || type === "other"));
    const panel = box.querySelector(`#wicket-panel${cur.P}`);
    if (panel) {
      panel.classList.remove("hidden");
      // Pull the Out / New batsman / Confirm card into view automatically
      requestAnimationFrame(() => panel.scrollIntoView({ behavior: "smooth", block: "center" }));
    }
  }
  function closeWicketPanel(cur, box) {
    if (wicketUI[cur.P]) wicketUI[cur.P].open = false;
    box.querySelector(`#wicket-panel${cur.P}`)?.classList.add("hidden");
    box.querySelectorAll(".wicket-pill").forEach(p => p.classList.remove("selected"));
  }
  function endInnings(cur) {
    m = findMatch(matchId); if (!m) return;
    const seed = inn => {
      const bs = squadNames(inn.batting), bw = squadNames(inn.bowling);
      inn.striker = bs[0] || ""; inn.nonStriker = bs[1] || ""; inn.bowler = bw[0] || "";
    };
    if (cur.super) {
      if (m.superOver && cur.idx === 0) { m.superOver.current = 1; seed(m.superOver.innings[1]); }
    } else if (cur.idx === 0) {
      m.currentInnings = 1;
      seed(m.innings[1]);
    } else {
      m.status = "completed";
    }
    saveDB(db);
    renderAll();
  }
  function confirmWicket(cur, box) {
    const P = cur.P;
    const innObj = padInnings(cur);
    if (!innObj) return;
    const ws = wicketUI[P];
    if (!ws || !ws.open || !ws.type) return;
    if (!innObj.bowler) { showToast("Set bowler first"); return; }
    // Mirror addBall's legality guards BEFORE mutating so a rejected wicket
    // can never half-apply (ball pushed but batsman not dismissed, or vice-versa).
    const legalBalls = (innObj.balls || []).filter(isLegalBall).length;
    if (legalBalls > 0 && legalBalls % 6 === 0) {
      const prevBowler = [...(innObj.balls || [])].reverse().find(isLegalBall)?.bowler;
      if (innObj.bowler === prevBowler) { showToast("Over finished — select a new bowler"); return; }
    }
    const bc = {};
    (innObj.balls || []).forEach(b => { if (isLegalBall(b) && b.bowler) bc[b.bowler] = (bc[b.bowler] || 0) + 1; });
    const bowled = bc[innObj.bowler] || 0;
    const twoOverTaken = Object.values(bc).some(c => c >= 12);
    if (bowled >= 12 || (bowled >= 6 && twoOverTaken)) { showToast("Bowling quota reached for this innings"); return; }
    const outSel = box.querySelector(`#w-out${P}`)?.value || "striker";
    const outName = outSel === "nonStriker" ? innObj.nonStriker : innObj.striker;
    if (!outName) { showToast("No batsman to dismiss"); return; }
    const newName = box.querySelector(`#w-new${P}`)?.value || "";
    let runs = 0, ends = "nonStriker";
    if (ws.type === "run out" || ws.type === "other") {
      runs = Number(box.querySelector(`#w-runs${P}`)?.value || 0) || 0;
      ends = box.querySelector(`#w-ends${P}`)?.value || "nonStriker";
    }
    const facedBy = innObj.striker;
    snapshotInnings(innObj, { super: cur.super, idx: cur.idx }); // wickets snapshot before out/replacement mutation
    innObj.out = innObj.out || [];
    innObj.out.push(outName);
    let striker = innObj.striker, nonStriker = innObj.nonStriker;
    if (ws.type === "run out" || ws.type === "other") {
      if (runs % 2 === 1) { const tmp = striker; striker = nonStriker; nonStriker = tmp; }
      if (ends === "striker") striker = newName || striker; else nonStriker = newName || nonStriker;
    } else if (outSel === "nonStriker") {
      nonStriker = newName || nonStriker;
    } else {
      striker = newName || striker;
    }
    innObj.striker = striker; innObj.nonStriker = nonStriker;
    if (newName) { innObj.batters = innObj.batters || []; if (!innObj.batters.includes(newName)) innObj.batters.push(newName); }
    ws.open = false;
    addBall({ super: cur.super, idx: cur.idx }, { batter: facedBy, bowler: innObj.bowler, wicket: true, wicketType: ws.type, runs });
  }

  function batterCelebrationData(innObj, name) {
    if (!name) return null;
    const summary = { name, runs: 0, balls: 0 };
    (innObj.balls || []).forEach(b => {
      if (b.batter !== name || (b.extra && !b.noBall)) return;
      summary.runs += b.runs || 0;
      if (isLegalBall(b)) summary.balls++;
    });
    return summary;
  }

  function onScorecardClick(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest("#btn-super-over")) { startSuperOver(); return; }
    const cur = padCtx(t);
    if (!cur) return;
    const innObj = padInnings(cur);
    if (!innObj) return;
    const box = cur.entry, P = cur.P;
    if (t.closest(`#end-innings${P}`)) { endInnings(cur); return; }
    const runBtn = t.closest(".run-btn");
    if (runBtn) {
      if (dupClick(runBtn)) return;
      addBall({ super: cur.super, idx: cur.idx }, { batter: innObj.striker, bowler: innObj.bowler, runs: Number(runBtn.dataset.runs) });
      return;
    }
    // No Ball "+" / "−" stepper — tap "No Ball" to arm, + / − to adjust runs, ✓ to record
    const nbMinus = t.closest(".nb-minus");
    if (nbMinus) {
      const pill = nbMinus.closest(".nb-pill");
      const next = Math.max(0, (Number(pill.dataset.nbruns) || 0) - 1);
      pill.dataset.nbruns = String(next);
      const c = pill.querySelector(".nb-count"); if (c) c.textContent = String(next);
      pill.classList.add("armed");
      return;
    }
    const nbPlus = t.closest(".nb-plus");
    if (nbPlus) {
      const pill = nbPlus.closest(".nb-pill");
      const next = Math.min(6, (Number(pill.dataset.nbruns) || 0) + 1);
      pill.dataset.nbruns = String(next);
      const c = pill.querySelector(".nb-count"); if (c) c.textContent = String(next);
      pill.classList.add("armed");
      return;
    }
    if (t.closest(".nb-main")) { t.closest(".nb-pill").classList.add("armed"); return; }
    if (t.closest(".nb-ok")) {
      const pill = t.closest(".nb-pill");
      if (dupClick(pill)) return;
      const runs = Number(pill.dataset.nbruns) || 0;
      pill.dataset.nbruns = "0";
      const c = pill.querySelector(".nb-count"); if (c) c.textContent = "0";
      pill.classList.remove("armed");
      addBall({ super: cur.super, idx: cur.idx }, { batter: innObj.striker, bowler: innObj.bowler, extra: "noball", noBall: true, runs });
      return;
    }
    const exBtn = t.closest(".extra-pill");
    if (exBtn) {
      if (dupClick(exBtn)) return;
      const ex = exBtn.dataset.extra, declared = exBtn.dataset.declared === "1";
      const ball = { batter: innObj.striker, bowler: innObj.bowler, extra: ex, declared };
      if (ex === "wide") { ball.wide = true; ball.runs = declared ? 1 : 0; }        // +1 wide (declared → +2 team runs)
      else if (ex === "widebye") { ball.wide = true; ball.runs = 1; }               // wide + 1 bye = 2 team runs (illegal ball)
      else if (ex === "noball") { ball.noBall = true; ball.runs = declared ? 1 : 0; }
      else { ball.runs = declared ? 2 : 1; }                                        // bye / leg bye (legal)
      addBall({ super: cur.super, idx: cur.idx }, ball);
      return;
    }
    const wPill = t.closest(".wicket-pill");
    if (wPill) { openWicketPanel(cur, box, wPill.dataset.wtype); return; }
    if (t.closest(`#w-confirm${P}`)) { if (dupClick(t.closest(`#w-confirm${P}`))) return; confirmWicket(cur, box); return; }
    if (t.closest(`#w-cancel${P}`)) { closeWicketPanel(cur, box); return; }
    if (t.closest(`#swap-strike${P}`)) {
      const a = innObj.striker; innObj.striker = innObj.nonStriker; innObj.nonStriker = a;
      saveDB(db); renderAll(); return;
    }
    if (t.closest(`#add-players${P}`)) {
      innObj.batters = innObj.batters || [];
      [innObj.striker, innObj.nonStriker].forEach(n => { if (n && !innObj.batters.includes(n)) innObj.batters.push(n); });
      innObj.bowlers = innObj.bowlers || [];
      if (innObj.bowler && !innObj.bowlers.includes(innObj.bowler)) innObj.bowlers.push(innObj.bowler);
      saveDB(db); renderAll(); return;
    }
    if (t.closest(`#rh-confirm${P}`)) {
      const player = box.querySelector(`#rh-player${P}`)?.value;
      if (!player) return;
      const repl = box.querySelector(`#rh-new${P}`)?.value || "";
      innObj.retired = innObj.retired || [];
      if (!innObj.retired.includes(player)) innObj.retired.push(player);
      if (innObj.striker === player) innObj.striker = repl;
      else if (innObj.nonStriker === player) innObj.nonStriker = repl;
      if (repl) { innObj.batters = innObj.batters || []; if (!innObj.batters.includes(repl)) innObj.batters.push(repl); }
      saveDB(db); renderAll(); return;
    }
  }
  function onScorecardChange(e) {
    const t = e.target;
    const cur = padCtx(t);
    if (!cur) return;
    if (rememberWicketField(t, cur.P)) return; // wicket-panel fields live in wicketUI, no re-render
    const innObj = padInnings(cur);
    if (!innObj) return;
    if (t.id === `e-bowler${cur.P}`) innObj.bowler = t.value;
    else if (t.id === `e-striker${cur.P}`) innObj.striker = t.value;
    else if (t.id === `e-nonstriker${cur.P}`) innObj.nonStriker = t.value;
    else return;
    saveDB(db); renderAll();
  }
  function onScorecardInput(e) {
    const cur = padCtx(e.target);
    if (!cur) return;
    rememberWicketField(e.target, cur.P);
  }

  function snapshotInnings(innObj, cur) {
    m.ballHistory = m.ballHistory || [];
    m.ballHistory.push({
      idx: cur.idx, super: !!cur.super, striker: innObj.striker, nonStriker: innObj.nonStriker,
      bowler: innObj.bowler, out: [...(innObj.out || [])], balls: innObj.balls.length,
    });
    if (m.ballHistory.length > 200) m.ballHistory.shift();
  }

  function addBall(cur, ball) {
    m = findMatch(matchId); if (!m) return;
    const innObj = cur.super ? (m.superOver && m.superOver.innings && m.superOver.innings[cur.idx]) : m.innings[cur.idx];
    if (!innObj) return;
    if ((!ball.batter && !ball.extra) || !ball.bowler) { showToast(ball.extra ? "Set bowler first" : "Set striker & bowler first"); return; }
    // Over rule: a new over (every 6 legal balls) needs a different bowler
    const legalBalls = (innObj.balls || []).filter(isLegalBall).length;
    if (legalBalls > 0 && legalBalls % 6 === 0) {
      const prevBowler = [...(innObj.balls || [])].reverse().find(isLegalBall)?.bowler;
      if (ball.bowler === prevBowler) { showToast("Over finished — select a new bowler"); return; }
    }
    // Bowling quota: one bowler max 2 overs; others max 1 once that slot is taken
    const bc = {};
    (innObj.balls || []).forEach(b => { if (isLegalBall(b) && b.bowler) bc[b.bowler] = (bc[b.bowler] || 0) + 1; });
    const bowled = bc[ball.bowler] || 0;
    const twoOverTaken = Object.values(bc).some(c => c >= 12);
    if (bowled >= 12 || (bowled >= 6 && twoOverTaken)) { showToast("Bowling quota reached for this innings"); return; }
    if (!ball.wicket) snapshotInnings(innObj, cur); // wickets snapshot earlier (before out/replacement mutation)
    innObj.balls.push(ball);
    // Last-ball marker for live animation sync (viewers replay once via ts)
    const celebrationType = ball.wicket ? "wicket"
      : !ball.extra && !ball.wide && !ball.noBall && ball.runs === 4 ? "four"
      : !ball.extra && !ball.wide && !ball.noBall && ball.runs === 6 ? "six"
      : "";
    const celebrationBatterData = celebrationType ? batterCelebrationData(innObj, ball.batter) : null;
    const ballTs = Math.max(Date.now(), (Number(m.lastBall && m.lastBall.ts) || 0) + 1);
    m.lastBall = {
      runs: ball.runs || 0, wicket: !!ball.wicket, wicketType: ball.wicketType || "",
      extra: ball.extra || "", wide: !!ball.wide, noBall: !!ball.noBall,
      declared: !!ball.declared, extraRuns: ball.extraRuns || 0, ts: ballTs,
      ...(celebrationType ? { type: celebrationType, batter: celebrationBatterData } : {}),
    };
    // Strike rotation — driven by the runs credited to the delivery
    // (batter runs, byes / leg-byes and No-Ball + N all count; a plain Wide or
    // plain No Ball contributes 0):
    //   • odd runs  → swap striker / non-striker (1, 3, 5 …)
    //   • even runs → no swap               (2, 4, 6 …)
    //   • LAST delivery of an over (LEGAL balls only) is inverted — odd keeps
    //     strike, even swaps.
    // This reproduces every requested case automatically:
    //   Wide 0 → no swap · Wide+Declared 1 → swap · Wide+Bye 1 → swap
    //   NoBall+N → parity of N · NoBall+Declared 1 → swap
    //   Bye/LegBye 1 → swap · Bye+Declared/LegBye+Declared 2 → no swap
    const legalCount = innObj.balls.filter(isLegalBall).length;
    const isLastBallOfOver = isLegalBall(ball) && legalCount % 6 === 0;
    if (!ball.wicket) {
      const odd = (ball.runs || 0) % 2 === 1;
      const shouldSwap = isLastBallOfOver ? !odd : odd;
      if (shouldSwap) {
        const t = innObj.striker; innObj.striker = innObj.nonStriker; innObj.nonStriker = t;
      }
    }
    saveDB(db);
    if (celebrationType) {
      seenCelebrationByMatch.set(m.id, ballTs);
      showCelebration(celebrationType, { wicketType: ball.wicketType, batter: celebrationBatterData });
    }
    renderAll();
  }

  function undoBall() {
    cancelCelebration();
    m = findMatch(matchId); if (!m) return;
    m.ballHistory = m.ballHistory || [];
    const h = m.ballHistory.pop();
    if (!h) { showToast("Nothing to undo"); return; }
    const innObj = h.super && m.superOver ? m.superOver.innings[h.idx] : m.innings[h.idx];
    if (!innObj) { showToast("Nothing to undo"); return; }
    innObj.striker = h.striker; innObj.nonStriker = h.nonStriker;
    innObj.bowler = h.bowler; innObj.out = h.out;
    innObj.balls.length = h.balls;
    if (h.super && m.superOver) m.superOver.current = h.idx; else m.currentInnings = h.idx;
    const cancelTs = Math.max(Date.now(), (Number(m.lastBall && m.lastBall.ts) || 0) + 1);
    m.lastBall = { ...(m.lastBall || {}), type: "cancel", wicketType: "", batter: null, ts: cancelTs };
    seenCelebrationByMatch.set(m.id, cancelTs);
    lastBallTs = cancelTs;
    saveDB(db);
    renderAll();
    showToast("Undone");
  }

  function startSuperOver() {
    m = findMatch(matchId); if (!m) return;
    // Super over: team that batted FIRST in the match bowls FIRST → they bat SECOND in SO
    const bat1 = m.innings[1].batting, bat2 = m.innings[0].batting;
    const soInn = t => ({ batting: t, bowling: t === bat1 ? bat2 : bat1, balls: [], striker: "", nonStriker: "", bowler: "", out: [], batters: [], bowlers: [], retired: [], super: true });
    m.superOver = { innings: [soInn(bat1), soInn(bat2)], current: 0 };
    const i1 = m.superOver.innings[0];
    const batSquad = squadNames(i1.batting), bowlSquad = squadNames(i1.bowling);
    i1.striker = batSquad[0] || ""; i1.nonStriker = batSquad[1] || ""; i1.bowler = bowlSquad[0] || "";
    saveDB(db); renderAll();
    showToast("Super Over started — 1 over each, max 2 wickets");
  }

  function resetMatch() {
    m = findMatch(matchId); if (!m) return;
    if (!confirm("Reset this match? All score data will be erased and it returns to Upcoming.")) return;
    m.status = "upcoming";
    delete m.toss;
    delete m.superOver;
    m.currentInnings = 0;
    m.ballHistory = [];
    m.innings[0].batting = m.team1; m.innings[0].bowling = m.team2;
    m.innings[1].batting = m.team2; m.innings[1].bowling = m.team1;
    m.innings.forEach(i => { i.balls = []; i.out = []; i.striker = ""; i.nonStriker = ""; i.bowler = ""; i.batters = []; i.bowlers = []; i.retired = []; });
    saveDB(db);
    renderAll();
    showToast("Match reset");
  }

  function renderAll() {
    m = findMatch(matchId);           // re-resolve after remote sync replaces db.matches
    if (!m || !Array.isArray(m.innings) || m.innings.length < 2) {
      scorecardEl.innerHTML = `<div class="empty-state">No match selected or match data is incomplete. <a href="matches.html">Back to Matches</a></div>`;
      updateRequiredRunsTracker();
      return;
    }
    // One-time fix: super over batting order must be reversed vs main match innings
    if (m.superOver && m.superOver.innings && m.superOver.innings.length === 2 &&
        m.innings.length >= 2 && m.superOver.innings[0].batting === m.innings[0].batting) {
      m.superOver.innings.reverse();
      saveDB(db);
    }
    renderScorecard(); renderEntry(); renderTossPanel();
    // Admin: once the 10th league match completes (or a playoff completes) create/fill
    // the Qualifier → Semi-final → Final chain. Idempotent; persists via saveDB only on change.
    syncPlayoffs();
    // Play ball animation once per new delivery (ts-guarded; no replay on load)
    if (!stagePrimed) { stagePrimed = true; lastBallTs = (m.lastBall && m.lastBall.ts) || 0; }
    if (m.lastBall && m.lastBall.ts && m.lastBall.ts > lastBallTs) {
      lastBallTs = m.lastBall.ts;
      animateDeliveryUI(m.lastBall);
    }
    updateRequiredRunsTracker();
  }
  window.__renderMatch = renderAll;

  // Reset / Undo controls (admin only)
  const controlsEl = document.getElementById("match-controls");
  if (controlsEl && isAdmin) {
    controlsEl.classList.remove("hidden");
    controlsEl.innerHTML = `
      <button id="btn-undo" class="btn btn-cancel">↩ Undo</button>
      <button id="btn-reset" class="btn btn-danger">Reset Match</button>`;
    controlsEl.querySelector("#btn-undo").addEventListener("click", undoBall);
    controlsEl.querySelector("#btn-reset").addEventListener("click", resetMatch);
  }

  // Toss panel (admin, upcoming only) — rendered at top, removed once live
  function renderTossPanel() {
    document.querySelector(".toss-panel")?.remove();
    if (!isAdmin || m.status !== "upcoming") return;
    const tossEl = document.createElement("div");
    tossEl.className = "toss-panel";
    tossEl.innerHTML = `
      <div class="pad-label">🏏 Toss</div>
      <div class="toss-grid">
        <label class="pad-label">Toss winner<select id="toss-winner" class="pad-select">
          <option value="${esc(m.team1)}">${esc(m.team1)}</option>
          <option value="${esc(m.team2)}">${esc(m.team2)}</option>
        </select></label>
        <label class="pad-label">Decision<select id="toss-decision" class="pad-select">
          <option value="bat">Bat first</option>
          <option value="field">Field first</option>
        </select></label>
      </div>
      <button id="start-match" class="btn btn-live">▶ Start Match</button>`;
    scorecardEl.insertAdjacentElement("beforebegin", tossEl);
    tossEl.querySelector("#start-match").addEventListener("click", () => {
      const winner = tossEl.querySelector("#toss-winner").value;
      const decision = tossEl.querySelector("#toss-decision").value;
      const other = winner === m.team1 ? m.team2 : m.team1;
      const batFirst = decision === "bat" ? winner : other;
      const bowlFirst = batFirst === m.team1 ? m.team2 : m.team1;
      m.toss = { winner, decision };
      m.innings[0].batting = batFirst; m.innings[0].bowling = bowlFirst;
      m.innings[1].batting = bowlFirst; m.innings[1].bowling = batFirst;
      m.status = "live";
      const i1 = m.innings[0];
      const batSquad = squadNames(i1.batting);
      const bowlSquad = squadNames(i1.bowling);
      i1.striker = batSquad[0] || ""; i1.nonStriker = batSquad[1] || ""; i1.bowler = bowlSquad[0] || "";
      saveDB(db);
      renderAll();
    });
  }

  // ONE delegated listener set — attached exactly once, so re-rendering the
  // pad never loses a click and no button is ever bound twice.
  scorecardEl.addEventListener("click", onScorecardClick);
  scorecardEl.addEventListener("change", onScorecardChange);
  scorecardEl.addEventListener("input", onScorecardInput);
  if (isAdmin) {
    document.addEventListener("keydown", e => {
      const type = { t: "four", y: "six", u: "wicket" }[e.key.toLowerCase()];
      if (!type || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target;
      if (target && target.closest && target.closest("input,textarea,select,button,a,[contenteditable='true']")) return;
      e.preventDefault();
      showCelebration(type, {
        wicketType: type === "wicket" ? "bowled" : "",
        batter: type === "wicket" ? { name: "Test Batter", runs: 23, balls: 11 } : null,
      });
    });
  }

  renderAll();
})();

/* ---------- Live sync: viewers/owners see updates without refresh ---------- */
function applyRemoteData(data, source = "remote") {
  if (!remoteLoaded || !usableSnapshot(data)) return;
  if (!data || typeof data !== "object") return;
  if (hasPendingLocalWrite(session.role)) return;
  if (source === "remote" && data._client === CLIENT_ID && lastRemoteJSON === JSON.stringify(data)) {
    if (!((data._ts || 0) && (db._ts || 0) > (data._ts || 0))) {
      observeMatchCelebrations(data.matches);
      updateRequiredRunsTracker(data.matches);
    }
    return;
  }
  const incomingVer = Number(data.meta?.version) || 0;
  const incomingTs = Number(data._ts) || 0;
  if (source === "storage") {
    if (incomingTs && (db._ts || 0) > incomingTs) return;
  } else {
    // Protect active local admin writes in flight on the scoring/editing device.
    const adminWriteInFlight = session?.role === "admin" &&
      (upsertTimer || upsertBusy || hasPendingLocalWrite("admin"));
    if (adminWriteInFlight && incomingVer <= (Number(db.meta?.version) || 0) &&
        incomingTs && (db._ts || 0) > incomingTs) {
      return;
    }
    // Reject out-of-order older remote snapshots without comparing viewer clock against admin clock.
    if (knownRemoteVersion !== null && incomingVer > 0 && incomingVer < knownRemoteVersion) return;
    if (knownRemoteVersion !== null && incomingVer === knownRemoteVersion &&
        incomingTs > 0 && incomingTs < knownRemoteTs) {
      return;
    }
  }
  const j = JSON.stringify(data);
  if (j === lastRemoteJSON) return;          // skip identical payloads (no flicker)
  applyAuthoritativeRemoteData(data, { render: true });
  readFailed = false;
  showDataStatus();
}

function scheduleLiveSyncReconnect() {
  if (liveSyncRetryTimer) return;
  liveSyncRetryTimer = setTimeout(() => {
    liveSyncRetryTimer = null;
    liveSyncChannel = null;
    subscribeAppStateLiveSync();
  }, 2000);
}

async function subscribeAppStateLiveSync() {
  if (liveSyncChannel) return;
  try {
    const client = sbClient || await getSupabaseClient();
    if (!client) return;
    liveSyncChannel = client
      .channel("app_state_global")
      .on("postgres_changes",
        { event: "*", schema: "public", table: "app_state", filter:"id=eq.1" },
        payload => {
          if (payload?.new?.data) applyRemoteData(payload.new.data, "remote");
          window.__onAppStateRealtime?.(payload);
        })
      .subscribe(status => {
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          liveSyncChannel = null;
          scheduleLiveSyncReconnect();
        }
      });
  } catch (error) {
    liveSyncChannel = null;
    console.warn("Could not subscribe to app_state realtime updates.", error);
    scheduleLiveSyncReconnect();
  }
}

function startLiveSync() {
  if (liveSyncStarted) return;
  liveSyncStarted = true;
  if (sbClient || (SUPABASE_CONFIG.url && !SUPABASE_CONFIG.url.startsWith("PASTE"))) {
    subscribeAppStateLiveSync();
  }
  let polling = false;
  async function checkRevision() {
    if (document.hidden || polling || !remoteLoaded) return;
    polling = true;
    try {
      const client = sbClient || await getSupabaseClient();
      const {data,error} = await client.from("live_auction").select("state").eq("id",2).maybeSingle();
      if (error) throw error;
      if (readFailed || !data || Number(data.state?.dataRev) > appliedDataRev) await initRemoteDB();
    } catch {
      await initRemoteDB();
    } finally { polling = false; }
  }
  setInterval(checkRevision,5000);
  document.addEventListener("visibilitychange",checkRevision);
  window.addEventListener("storage", event => {
    if (event.key === DB_KEY && !document.hidden && !hasPendingLocalWrite(session.role)) checkRevision();
  });
}

function initializePlayerRegistrationReview() {
  const section = document.getElementById("registrations-section");
  if (!section || !session || session.role !== "admin") return;

  const countEl = document.getElementById("registration-count");
  const listEl = document.getElementById("registrations-list");
  const messageEl = document.getElementById("registration-message");
  const refreshButton = document.getElementById("refresh-registrations");
  const approveAllButton = document.getElementById("approve-all-registrations");
  const recoverApprovedButton = document.getElementById("recover-approved-players");
  const recoveryResults = document.getElementById("approved-player-recovery-results");
  const recoveryNamesList = document.getElementById("approved-player-recovery-names");
  const recoveryWarning = document.getElementById("approved-player-recovery-warning");
  const recoveryChecklist = document.getElementById("approved-player-recovery-checklist");
  const recoveryAddButton = document.getElementById("add-selected-recovery");
  const recoveryCancelButton = document.getElementById("cancel-recovery");
  const recoveryAdded = document.getElementById("approved-player-recovery-added");
  const linkInput = document.getElementById("registration-share-link");
  const copyButton = document.getElementById("copy-registration-link");
  const skeletonEl = document.getElementById("registrations-loading-skeleton");
  const loadErrorEl = document.getElementById("registrations-load-error");
  const retryButton = document.getElementById("retry-registrations");
  const registrationToggle = document.getElementById("registration-open-toggle");
  const registrationBadge = document.getElementById("registration-status-badge");
  const openForEl = document.getElementById("registration-open-for");
  const tournamentSelect = document.getElementById("registration-tournament-select");
  const tournamentPicker = document.getElementById("registration-tournament-picker");
  const noTournamentsEl = document.getElementById("registration-no-tournaments");
  const toggleMessageEl = document.getElementById("registration-toggle-message");
  const roles = ["Batsman", "Bowler", "Wicket-Keeper", "All-Rounder"];
  const roleAliases = { "Wicket Keeper": "Wicket-Keeper", "All Rounder": "All-Rounder" };
  const addedPlayers = new Map();
  let registrations = [];
  let recoveryItems = [];
  let reviewBusy = false;
  let registrationToggleBusy = false;
  let requestGeneration = 0;

  section.classList.remove("hidden");
  linkInput.value = new URL("register.html", window.location.href).href;

  const readCachedRegistrations = () => {
    if (Array.isArray(registrationRowsMemoryCache)) {
      return registrationRowsMemoryCache.filter(row => row && typeof row === "object" && row.id != null);
    }
    try {
      const cached = JSON.parse(sessionStorage.getItem(REGISTRATION_CACHE_KEY) || "null");
      if (Array.isArray(cached)) {
        registrationRowsMemoryCache = cached.filter(row => row && typeof row === "object" && row.id != null);
        return registrationRowsMemoryCache;
      }
    } catch {}
    return null;
  };
  const cacheRegistrations = rows => {
    registrationRowsMemoryCache = rows;
    try { sessionStorage.setItem(REGISTRATION_CACHE_KEY, JSON.stringify(rows)); } catch {}
  };
  const cachedRegistrations = readCachedRegistrations();
  if (cachedRegistrations) registrations = cachedRegistrations;

  const canonicalRole = role => roleAliases[role] || (roles.includes(role) ? role : "");
  const recoveryRole = role => {
    const key = String(role || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
    return ({
      batsman: "Batsman",
      bowler: "Bowler",
      wicketkeeper: "Wicket-Keeper",
      allrounder: "All-Rounder",
      coach: "Coach",
    })[key] || "";
  };
  const safePhoto = photo => typeof photo === "string" &&
    /^data:image\/(?:jpeg|png|webp|gif);base64,/i.test(photo) ? photo : "";

  /* A registration is matched to a player ONLY by its unique registration id. The name is
     never used to decide a duplicate: two different people can share a name, so name (or
     case-insensitive name) comparison must never make a registration look "already added". */
  const registrationIdOf = player => String(player && player.registrationId != null
    ? player.registrationId : "").trim();
  const playerNameKey = name => String(name == null ? "" : name).trim().toLowerCase();
  // Index of already-imported players for fast "is this registration imported?" checks.
  function buildImportIndex() {
    const byRegistrationId = new Set();
    const nameKeys = new Set();
    (db.players || []).forEach(player => {
      if (!player || typeof player !== "object") return;
      const nameKey = playerNameKey(player.name);
      if (nameKey) nameKeys.add(nameKey); // hint only; never used to skip an import
      const regId = registrationIdOf(player);
      if (regId) byRegistrationId.add(regId);
    });
    return { byRegistrationId, nameKeys };
  }
  // Imported ⟺ a player already carries this exact registration id. Nothing else counts.
  function isRegistrationImported(index, registration) {
    const regId = String(registration && registration.id != null ? registration.id : "").trim();
    return !!(regId && index.byRegistrationId.has(regId));
  }
  // Add a brand-new player for a registration, keyed by registrationId. Unlike
  // createPlayerRecord it allows a shared name (two different people, same name).
  function addRegistrationPlayer({ name, role, photo, registrationId }) {
    const player = {
      id: uniqueRecordId(db.players),
      registrationId: String(registrationId),
      name,
      role,
      photo,
      basePrice: 0,
      team: "",
      iconFor: "",
      captainFor: "",
    };
    db.players.push(player);
    assignPlayerToTeam(player.id, "— None —");
    return player;
  }
  // Upload a registration player's photo to Storage; drop the data URL only on success.
  async function uploadRegistrationPlayerPhoto(player, photo) {
    try {
      const { photoUrl, thumbUrl } = await uploadPlayerPhotoPair(player.id, photo);
      player.photoUrl = photoUrl;
      player.thumbUrl = thumbUrl || "";
      if (player.photo === photo) player.photo = "";
    } catch (error) {
      console.error("Could not upload the approved player's photo to storage.", error);
      player.photo = photo;
      showToast("The photo could not be uploaded. The original photo is still saved — retry with \"Move photos to storage\".");
    }
  }
  const setMessage = (text, kind = "") => {
    messageEl.textContent = text;
    messageEl.className = `registration-message${kind ? ` is-${kind}` : ""}`;
  };
  const updateControls = () => {
    refreshButton.disabled = reviewBusy;
    approveAllButton.disabled = reviewBusy || registrations.length === 0;
    if (recoverApprovedButton) recoverApprovedButton.disabled = reviewBusy;
    if (recoveryAddButton) recoveryAddButton.disabled = reviewBusy;
    if (recoveryCancelButton) recoveryCancelButton.disabled = reviewBusy;
    retryButton.disabled = reviewBusy;
    listEl.querySelectorAll("button").forEach(button => {
      const card = button.closest("[data-registration-id]");
      const id = card && card.dataset.registrationId;
      const action = button.dataset.registrationAction;
      button.disabled = reviewBusy ||
        (addedPlayers.has(id) && (action === "edit" || action === "reject"));
    });
  };
  const setLoadError = visible => {
    loadErrorEl.classList.toggle("hidden", !visible);
  };
  const setSkeleton = visible => {
    skeletonEl.classList.toggle("hidden", !visible);
  };
  const setToggleMessage = (text, kind = "") => {
    toggleMessageEl.textContent = text;
    toggleMessageEl.className = `registration-toggle-message${kind ? ` is-${kind}` : ""}`;
  };

  function renderRegistrationSettings() {
    const tournaments = Array.isArray(db.tournaments) ? db.tournaments : [];
    const selection = tournamentSelect.value || getLastOpenTournamentId();
    tournamentSelect.replaceChildren();
    tournaments.forEach(tournament => {
      const option = document.createElement("option");
      option.value = String(tournament.id);
      option.textContent = `${tournament.name || "Unnamed tournament"} (${tournament.slug || "no-link"})`;
      tournamentSelect.appendChild(option);
    });
    const selectedId = tournaments.some(tournament => String(tournament.id) === selection)
      ? selection : tournaments.some(tournament => tournament.active === true)
        ? String(tournaments.find(tournament => tournament.active === true).id)
        : tournaments[0] ? String(tournaments[0].id) : "";
    if (selectedId) tournamentSelect.value = selectedId;
    const selected = tournaments.find(tournament => String(tournament.id) === selectedId) || null;
    registrationToggle.checked = Boolean(selected && selected.active === true);
    registrationToggle.disabled = registrationToggleBusy || tournamentRegistrationStateLoading ||
      tournaments.length === 0;
    registrationBadge.textContent = selected && selected.active ? "Open" : "Closed";
    registrationBadge.className = `registration-state-badge ${selected && selected.active ? "is-open" : "is-closed"}`;
    openForEl.textContent = selected ? `Registration for: ${selected.name || "Unnamed tournament"}` : "";
    openForEl.classList.toggle("hidden", !selected);
    tournamentPicker.classList.toggle("hidden", tournaments.length === 0);
      noTournamentsEl.classList.toggle("hidden", tournaments.length > 0 || !remoteLoaded);
  }

  tournamentSelect.addEventListener("change", () => {
    rememberOpenTournament(tournamentSelect.value);
    setToggleMessage("");
    renderRegistrationSettings();
  });

  registrationToggle.addEventListener("change", async () => {
    if (registrationToggleBusy) return;
    const shouldOpen = registrationToggle.checked;
    const tournaments = Array.isArray(db.tournaments) ? db.tournaments : [];
    if (!tournaments.length) {
      registrationToggle.checked = false;
      setToggleMessage("Add a tournament before opening registration.", "error");
      renderRegistrationSettings();
      return;
    }

    const selected = tournaments.find(tournament => String(tournament.id) === tournamentSelect.value) || null;
    if (!selected) {
      renderRegistrationSettings();
      return;
    }
    if (selected.active === shouldOpen) {
      renderRegistrationSettings();
      return;
    }
    if (!shouldOpen && !window.confirm(`Close registration for "${selected.name || "this tournament"}"?`)) {
      registrationToggle.checked = true;
      return;
    }

    registrationToggleBusy = true;
    setToggleMessage("");
    renderRegistrationSettings();
    try {
      await setTournamentRegistration(selected.id, shouldOpen);
      const current = db.tournaments.find(tournament => String(tournament.id) === String(selected.id));
      setToggleMessage(current && current.active
        ? "Registration opened." : "Registration closed.", "success");
    } catch (error) {
      setToggleMessage(`Could not update registration: ${error.message || "Please retry."}`, "error");
    } finally {
      registrationToggleBusy = false;
      renderRegistrationSettings();
    }
  });

  window.__renderRegistrationSettings = renderRegistrationSettings;
  window.__renderRegistrationRows = renderRegistrations;
  window.__retryRegistrationRead = refreshRegistrations;

  function renderRegistrationCard(registration) {
    const id = String(registration.id ?? "");
    const role = canonicalRole(registration.role);
    const roleLabel = role === "Wicket-Keeper" ? "Wicket Keeper"
      : role === "All-Rounder" ? "All Rounder" : role || "Unknown role";
    const photo = safePhoto(registration.photo);
    const createdAt = registration.created_at ? new Date(registration.created_at) : null;
    const createdText = createdAt && Number.isFinite(createdAt.getTime())
      ? createdAt.toLocaleString()
      : "Time unavailable";
    const roleOptions = roles.map(value =>
      `<option value="${value}"${role === value ? " selected" : ""}>${value === "Wicket-Keeper" ? "Wicket Keeper" : value === "All-Rounder" ? "All Rounder" : value}</option>`
    ).join("");
    const card = document.createElement("article");
    card.className = "item player-registration-card";
    card.dataset.registrationId = id;
    card.innerHTML = `
      ${photo ? `<img class="player-registration-photo" src="${esc(photo)}" alt="${esc(registration.name || "Player")} photo">` : `<div class="player-registration-photo player-registration-photo-empty" aria-label="No photo">🏏</div>`}
      <div class="item-main">
        <div class="item-title">${esc(registration.name || "Unnamed player")}</div>
        <div class="item-sub">${esc(roleLabel)} · ${esc(createdText)}</div>
      </div>
      <div class="item-actions registration-card-actions">
        <button type="button" class="btn btn-primary" data-registration-action="approve">${addedPlayers.has(id) ? "Retry approval" : "Approve"}</button>
        <button type="button" class="btn btn-edit" data-registration-action="edit">Edit</button>
        <button type="button" class="btn btn-danger" data-registration-action="reject">Reject</button>
      </div>
      <form class="registration-edit-form hidden" data-registration-edit>
        <label>Player name<input name="name" type="text" maxlength="60" required value="${esc(registration.name || "")}"></label>
        <label>Specialization<select name="role" required><option value="" disabled${role ? "" : " selected"}>Choose a role</option>${roleOptions}</select></label>
        <label>Replace photo<input class="registration-edit-photo" name="photo" type="file" accept="image/*"></label>
        ${photo ? `<img class="registration-edit-preview" src="${esc(photo)}" alt="Photo preview">` : `<img class="registration-edit-preview hidden" alt="Photo preview">`}
        <p class="registration-edit-message" aria-live="polite"></p>
        <div class="registration-edit-actions">
          <button type="submit" class="btn btn-primary">Save changes</button>
          <button type="button" class="btn btn-cancel" data-registration-action="cancel-edit">Cancel</button>
        </div>
      </form>`;
    return card;
  }

  function renderRegistrations() {
    countEl.textContent = String(registrations.length);
    listEl.replaceChildren();
    if (!registrations.length) {
      listEl.innerHTML = `<div class="empty-state">No pending registrations.</div>`;
      updateControls();
      return;
    }
    registrations.forEach(registration => listEl.appendChild(renderRegistrationCard(registration)));
    updateControls();
  }

  function applyRegistrationRows(rows) {
    const nextRows = Array.isArray(rows) ? rows.filter(row => row && row.id != null) : [];
    const changed = JSON.stringify(registrations) !== JSON.stringify(nextRows);
    cacheRegistrations(nextRows);
    if (changed) {
      registrations = nextRows;
      const pendingIds = new Set(registrations.map(row => String(row.id)));
      for (const id of addedPlayers.keys()) {
        if (!pendingIds.has(id)) addedPlayers.delete(id);
      }
      renderRegistrations();
    }
    setSkeleton(false);
    setLoadError(false);
    setMessage("");
    updateControls();
  }

  async function refreshRegistrations() {
    const generation = ++requestGeneration;
    const hasCachedResult = Array.isArray(registrationRowsMemoryCache);
    if (!hasCachedResult) setSkeleton(true);
    setLoadError(false);

    const request = (async () => {
      const client = await getSupabaseClient();
      if (!client) throw new Error("Supabase is unavailable. Check the connection and retry.");
      const { data, error } = await client.from("player_registrations")
        .select("id,name,role,status,created_at,tournament_id,photo")
        .eq("status", "pending")
        .order("created_at", { ascending: true })
        .limit(20);
      if (error) throw error;
      return Array.isArray(data) ? data : [];
    })().then(rows => ({ rows }), error => ({ error }));

    let timeoutId;
    const timeout = new Promise(resolve => {
      timeoutId = window.setTimeout(() => resolve({ timedOut: true }), 3000);
    });
    const result = await Promise.race([request, timeout]);
    if (!result.timedOut) window.clearTimeout(timeoutId);
    if (generation !== requestGeneration) return false;
    if (result.timedOut) {
      setSkeleton(false);
      setLoadError(true);
      renderRegistrations();
      request.then(outcome => {
        if (generation !== requestGeneration) return;
        if (outcome.error) {
          setLoadError(true);
          updateControls();
          return;
        }
        applyRegistrationRows(outcome.rows);
      });
      return false;
    }
    if (result.error) {
      setSkeleton(false);
      setLoadError(true);
      renderRegistrations();
      return false;
    }
    applyRegistrationRows(result.rows);
    return true;
  }

  async function fetchApprovedRegistrations() {
    const client = sbClient || await getSupabaseClient();
    if (!client) throw new Error("Supabase is unavailable. Check the connection and retry.");

    const pageSize = 1000;
    const rows = [];
    let offset = 0;
    let totalCount = null;
    while (totalCount === null || offset < totalCount) {
      const { data, error, count } = await client.from("player_registrations")
        .select("id,name,role,photo", { count: "exact" })
        .eq("status", "approved")
        .order("id", { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      const page = Array.isArray(data) ? data : [];
      if (Number.isFinite(count)) totalCount = count;
      if (!page.length) break;
      rows.push(...page);
      offset += page.length;
    }
    return rows;
  }

  // Step 1 of recovery: list every approved registration that is not yet imported, so
  // the admin sees the whole list before anything is added. Nothing is skipped silently.
  async function buildRecoveryChecklist() {
    const rows = await fetchApprovedRegistrations();
    if (!Array.isArray(db.players)) db.players = [];
    const index = buildImportIndex();
    const items = [];
    let skippedInvalid = 0;
    for (const row of rows) {
      if (!row || typeof row !== "object") { skippedInvalid++; continue; }
      const name = String(row.name || "").trim();
      if (!name) { skippedInvalid++; continue; }
      const role = recoveryRole(row.role);
      if (!role) { skippedInvalid++; continue; }
      if (isRegistrationImported(index, row)) continue; // matched strictly by registration id
      items.push({
        registration: row,
        name,
        role,
        photo: safePhoto(row.photo),
        nameExists: index.nameKeys.has(playerNameKey(name)),
      });
    }
    return { items, skippedInvalid };
  }

  function renderRecoveryChecklist(items) {
    recoveryChecklist.replaceChildren();
    const fragment = document.createDocumentFragment();
    items.forEach((item, position) => {
      const inputId = `recovery-item-${position}`;
      const label = document.createElement("label");
      label.className = "item player-registration-card";
      label.setAttribute("for", inputId);
      label.innerHTML = `
        <input type="checkbox" id="${inputId}" class="recovery-item-check" data-recovery-index="${position}" checked>
        ${item.photo
          ? `<img class="player-registration-photo" src="${esc(item.photo)}" alt="${esc(item.name)} photo">`
          : `<div class="player-registration-photo player-registration-photo-empty" aria-label="No photo">🏏</div>`}
        <div class="item-main">
          <div class="item-title">${esc(item.name)}</div>
          <div class="item-sub">${esc(item.role)}</div>
          ${item.nameExists
            ? `<p class="recovery-name-note" style="margin:4px 0 0;color:#B45309;font-size:.8rem;font-weight:600">Same name as an existing player</p>`
            : ""}
        </div>`;
      fragment.appendChild(label);
    });
    recoveryChecklist.appendChild(fragment);
  }

  // Step 2: add the ticked registrations. Each registration becomes exactly one player.
  async function applyRecoverySelection(selectedItems) {
    if (!Array.isArray(db.teams)) db.teams = [];
    else db.teams = db.teams.filter(team => team && typeof team === "object");
    if (!db.auction || typeof db.auction !== "object") db.auction = {};
    if (!Array.isArray(db.auction.soldPlayers)) db.auction.soldPlayers = [];
    if (!Array.isArray(db.auction.unsoldPlayers)) db.auction.unsoldPlayers = [];

    const addedNames = [];
    for (const item of selectedItems) {
      const regId = String(item.registration && item.registration.id != null
        ? item.registration.id : "").trim();
      if (!regId) continue;
      // Never create the same registration twice.
      if ((db.players || []).some(player => registrationIdOf(player) === regId)) continue;
      const player = addRegistrationPlayer({
        name: item.name, role: item.role, photo: item.photo, registrationId: regId,
      });
      if (item.photo) await uploadRegistrationPlayerPhoto(player, item.photo);
      addedNames.push(item.name);
    }
    if (addedNames.length) {
      saveDB(db);
      renderList("players", playerItem);
    }
    return addedNames;
  }

  async function approveRegistration(registration) {
    const id = String(registration.id ?? "");
    const name = String(registration.name || "").trim();
    const role = canonicalRole(registration.role);
    const photo = safePhoto(registration.photo);
    if (!id) throw new Error("This registration has no valid ID.");
    if (!name || name.length > 60) throw new Error("Edit this registration to provide a valid player name (maximum 60 characters).");
    if (!role) throw new Error("Edit this registration and choose a supported role.");
    if (!photo) throw new Error("This registration has no usable photo. Edit it to add a photo before approving.");
    if (!sbClient) throw new Error("Supabase is unavailable. Check the connection and retry.");

    // A registration maps to exactly one player, matched strictly by registrationId.
    // Two different people can share a name, so the name is never used to merge or skip.
    const alreadyImported = (db.players || []).some(player => registrationIdOf(player) === id);
    if (!addedPlayers.has(id) && !alreadyImported) {
      const player = addRegistrationPlayer({ name, role, photo, registrationId: id });
      addedPlayers.set(id, player);
      await uploadRegistrationPlayerPhoto(player, photo);
    }
    saveDB(db);
    renderList("players", playerItem);
    const { error } = await sbClient.from("player_registrations")
      .update({ status: "approved" })
      .eq("id", registration.id)
      .eq("status", "pending");
    if (error) throw error;
  }

  async function rejectRegistration(registration) {
    if (!window.confirm(`Reject and delete the registration for "${registration.name || "this player"}"?`)) return false;
    if (!sbClient) throw new Error("Supabase is unavailable. Check the connection and retry.");
    const { error } = await sbClient.from("player_registrations")
      .delete()
      .eq("id", registration.id)
      .eq("status", "pending");
    if (error) throw error;
    return true;
  }

  async function saveRegistrationEdit(form, registration) {
    const editMessage = form.querySelector(".registration-edit-message");
    const name = String(new FormData(form).get("name") || "").trim();
    const role = canonicalRole(new FormData(form).get("role"));
    const photoInput = form.elements.photo;
    if (!name || name.length > 60) throw new Error("Player name is required and must be 60 characters or fewer.");
    if (!role) throw new Error("Choose a supported role.");
    if (!sbClient) throw new Error("Supabase is unavailable. Check the connection and retry.");

    const update = { name, role };
    const file = photoInput.files && photoInput.files[0];
    if (file) {
      const compressed = photoInput.dataset.compressedPhoto;
      update.photo = compressed || await fileToDataURL(file, 800, 0.8);
      if (!safePhoto(update.photo)) throw new Error("The selected photo could not be processed.");
    }
    const { error } = await sbClient.from("player_registrations").update(update)
      .eq("id", registration.id)
      .eq("status", "pending");
    if (error) throw error;
    if (editMessage) editMessage.textContent = "";
  }

  renderRegistrationSettings();
  if (cachedRegistrations) renderRegistrations();
  else setSkeleton(true);
  updateControls();

  listEl.addEventListener("click", async event => {
    const button = event.target.closest("[data-registration-action]");
    if (!button || reviewBusy) return;
    const card = button.closest("[data-registration-id]");
    const registration = registrations.find(row => String(row.id) === (card && card.dataset.registrationId));
    if (!registration) return;
    const action = button.dataset.registrationAction;
    if (action === "edit") {
      card.querySelector("[data-registration-edit]")?.classList.remove("hidden");
      card.querySelector("[data-registration-edit] input[name='name']")?.focus();
      return;
    }
    if (action === "cancel-edit") {
      card.querySelector("[data-registration-edit]")?.classList.add("hidden");
      return;
    }

    reviewBusy = true;
    updateControls();
    try {
      if (action === "approve") {
        await approveRegistration(registration);
        await refreshRegistrations();
        setMessage("Registration approved.", "success");
      } else if (action === "reject") {
        const rejected = await rejectRegistration(registration);
        if (rejected) {
          await refreshRegistrations();
          setMessage("Registration rejected.", "success");
        }
      }
    } catch (error) {
      await refreshRegistrations();
      setMessage(`Could not ${action} registration: ${error.message || "Please retry."}`, "error");
    } finally {
      reviewBusy = false;
      updateControls();
    }
  });

  listEl.addEventListener("change", async event => {
    const input = event.target.closest(".registration-edit-photo");
    if (!input) return;
    const form = input.closest("[data-registration-edit]");
    const preview = form && form.querySelector(".registration-edit-preview");
    const editMessage = form && form.querySelector(".registration-edit-message");
    input.dataset.compressedPhoto = "";
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      const photo = await fileToDataURL(file, 800, 0.8);
      if (!safePhoto(photo)) throw new Error("The selected photo could not be processed.");
      input.dataset.compressedPhoto = photo;
      preview.src = photo;
      preview.classList.remove("hidden");
      if (editMessage) editMessage.textContent = "";
    } catch (error) {
      input.value = "";
      if (editMessage) editMessage.textContent = error.message || "The selected photo could not be processed.";
    }
  });

  listEl.addEventListener("submit", async event => {
    const form = event.target.closest("[data-registration-edit]");
    if (!form) return;
    event.preventDefault();
    if (reviewBusy) return;
    const card = form.closest("[data-registration-id]");
    const registration = registrations.find(row => String(row.id) === (card && card.dataset.registrationId));
    if (!registration) return;
    reviewBusy = true;
    updateControls();
    try {
      await saveRegistrationEdit(form, registration);
      await refreshRegistrations();
      setMessage("Registration updated.", "success");
    } catch (error) {
      const editMessage = form.querySelector(".registration-edit-message");
      if (editMessage) editMessage.textContent = error.message || "Could not update registration.";
      setMessage("Could not update registration. Correct the details and retry.", "error");
    } finally {
      reviewBusy = false;
      updateControls();
    }
  });

  refreshButton.addEventListener("click", async () => {
    if (reviewBusy) return;
    reviewBusy = true;
    updateControls();
    await refreshRegistrations();
    reviewBusy = false;
    updateControls();
  });

  retryButton.addEventListener("click", async () => {
    if (reviewBusy) return;
    reviewBusy = true;
    updateControls();
    await refreshRegistrations();
    reviewBusy = false;
    updateControls();
  });

  approveAllButton.addEventListener("click", async () => {
    if (reviewBusy || !registrations.length) return;
    reviewBusy = true;
    updateControls();
    let approved = 0;
    try {
      for (const registration of [...registrations]) {
        await approveRegistration(registration);
        approved++;
      }
      await refreshRegistrations();
      setMessage(`${approved} registration${approved === 1 ? "" : "s"} approved.`, "success");
    } catch (error) {
      await refreshRegistrations();
      setMessage(`Approval stopped after ${approved}: ${error.message || "Please retry."}`, "error");
    } finally {
      reviewBusy = false;
      updateControls();
    }
  });

  const resetRecoveryPanel = () => {
    recoveryResults.classList.add("hidden");
    recoveryChecklist.replaceChildren();
    recoveryNamesList.replaceChildren();
    recoveryNamesList.classList.remove("hidden");
    recoveryAdded?.classList.add("hidden");
    recoveryWarning.classList.add("hidden");
    recoveryItems = [];
  };

  recoverApprovedButton?.addEventListener("click", async () => {
    if (reviewBusy) return;
    reviewBusy = true;
    updateControls();
    setMessage("");
    resetRecoveryPanel();
    try {
      // Step 1: show the checklist so nothing is added or skipped silently.
      const { items, skippedInvalid } = await buildRecoveryChecklist();
      recoveryItems = items;
      if (!items.length) {
        recoveryNamesList.appendChild(Object.assign(document.createElement("li"), { textContent: "None" }));
        recoveryResults.classList.remove("hidden");
      } else {
        renderRecoveryChecklist(items);
        recoveryResults.classList.remove("hidden");
      }
      if (skippedInvalid) {
        recoveryWarning.textContent =
          `Skipped ${skippedInvalid} approved record${skippedInvalid === 1 ? "" : "s"} with a missing name or unsupported role.`;
        recoveryWarning.classList.remove("hidden");
      }
      setMessage(items.length
        ? `${items.length} approved registration${items.length === 1 ? "" : "s"} ready to add.`
        : "No approved registrations to add.", items.length ? "success" : "");
    } catch (error) {
      setMessage(`Could not load approved registrations: ${error.message || "Please retry."}`, "error");
    } finally {
      reviewBusy = false;
      updateControls();
    }
  });

  recoveryCancelButton?.addEventListener("click", () => resetRecoveryPanel());

  recoveryAddButton?.addEventListener("click", async () => {
    if (reviewBusy) return;
    const selected = [...recoveryChecklist.querySelectorAll(".recovery-item-check")]
      .filter(cb => cb.checked)
      .map(cb => recoveryItems[Number(cb.dataset.recoveryIndex)])
      .filter(Boolean);
    if (!selected.length) { setMessage("Tick at least one registration to add.", "error"); return; }
    reviewBusy = true;
    updateControls();
    try {
      const addedNames = await applyRecoverySelection(selected);
      recoveryChecklist.replaceChildren();
      recoveryNamesList.replaceChildren();
      const nameItems = document.createDocumentFragment();
      (addedNames.length ? addedNames : ["None"]).forEach(name => {
        nameItems.appendChild(Object.assign(document.createElement("li"), { textContent: name }));
      });
      recoveryNamesList.appendChild(nameItems);
      recoveryAdded?.classList.remove("hidden");
      recoveryResults.classList.remove("hidden");
      setMessage(`Added ${addedNames.length} player${addedNames.length === 1 ? "" : "s"}.`, "success");
      recoveryItems = [];
    } catch (error) {
      setMessage(`Could not add approved players: ${error.message || "Please retry."}`, "error");
    } finally {
      reviewBusy = false;
      updateControls();
    }
  });

  copyButton.addEventListener("click", async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(linkInput.value);
      } else {
        linkInput.select();
        if (!document.execCommand("copy")) throw new Error("Copy is unavailable in this browser.");
      }
      setMessage("Registration link copied.", "success");
    } catch (error) {
      setMessage(`Could not copy the link: ${error.message || "Please copy it manually."}`, "error");
    }
  });

  return refreshRegistrations();
}

/* ---------- Init ---------- */
// Notes are private to each owner (keyed by login email)
const myNotes = n => n.owner === (session.email || session.name);

// Admin-only one-time migration: move legacy data-URL player photos into Supabase Storage.
function initializePlayerPhotoMigration() {
  const button = document.getElementById("move-player-photos");
  const statusEl = document.getElementById("move-player-photos-status");
  const retryButton = document.getElementById("retry-player-photos");
  if (!button || !statusEl) return;
  if (!session || session.role !== "admin") {
    button.classList.add("hidden");
    retryButton?.classList.add("hidden");
    statusEl.classList.add("hidden");
    return;
  }

  const BATCH_SIZE = 3;
  let busy = false;
  let failedIds = new Set();

  // Players that still keep a big data-URL photo and are not migrated yet.
  const needsMigration = player => player && typeof player === "object" &&
    !playerRemotePhotoUrl(player) &&
    typeof player.photo === "string" && /^data:image\//i.test(player.photo);

  const setStatus = (text, isError = false) => {
    statusEl.textContent = text || "";
    statusEl.classList.toggle("hidden", !text);
    statusEl.classList.toggle("is-error", !!isError);
  };

  const updateButtons = () => {
    button.disabled = busy;
    if (retryButton) {
      retryButton.disabled = busy;
      retryButton.classList.toggle("hidden", busy || failedIds.size === 0);
    }
  };

  const migrate = async candidates => {
    busy = true;
    failedIds = new Set();
    updateButtons();
    const total = candidates.length;
    let moved = 0;
    let failed = 0;

    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const batch = candidates.slice(i, i + BATCH_SIZE);
      for (const player of batch) {
        try {
          const { photoUrl, thumbUrl } = await uploadPlayerPhotoPair(player.id, player.photo);
          player.photoUrl = photoUrl;
          player.thumbUrl = thumbUrl || "";
          player.photo = ""; // only after the upload succeeded
          moved++;
        } catch (error) {
          console.error(`Could not move the photo for ${player.name || player.id} to storage.`, error);
          failed++;
          failedIds.add(String(player.id));
        }
      }
      saveDB(db);
      renderList("players", playerItem);
      setStatus(`Moving photos… ${Math.min(i + BATCH_SIZE, total)} / ${total} (${moved} moved, ${failed} failed)`, failed > 0);
    }

    busy = false;
    updateButtons();
    setStatus(`Done: ${moved} moved, ${failed} failed${failed ? ". Use Retry to try the failed photos again." : "."}`, failed > 0);
  };

  button.addEventListener("click", async () => {
    if (busy) return;
    const targets = (Array.isArray(db.players) ? db.players : []).filter(needsMigration);
    if (!targets.length) {
      setStatus("All player photos are already in storage. Nothing to move.");
      return;
    }
    if (!window.confirm(`Back up the app_state row first (Supabase → Table editor → app_state).\n\nMove ${targets.length} player photo(s) to Supabase Storage now?`)) return;
    if (!(sbClient || await getSupabaseClient())) {
      setStatus("Supabase is unavailable. Check the connection and retry.", true);
      return;
    }
    await migrate(targets);
  });

  retryButton?.addEventListener("click", async () => {
    if (busy) return;
    const targets = (Array.isArray(db.players) ? db.players : [])
      .filter(player => needsMigration(player) && failedIds.has(String(player.id)));
    if (!targets.length) {
      setStatus("No failed photos to retry.");
      return;
    }
    await migrate(targets);
  });

  updateButtons();
}

// One-time event wiring — runs exactly once per page load (re-binding would
// duplicate handlers and inject extra floating "+" buttons).
function bindStaticUI() {
  initializeCelebrationAudio();
  initializeRequiredRunsTracker();
  bindTeamSquadInteractions();
  // Hide owner-only nav links for non-owners
  document.querySelectorAll('a[href="my-tournament.html"], a[href="my-auction.html"], a[href="my-team.html"], a[href="notes.html"]')
    .forEach(a => { if (session.role !== "owner") a.style.display = "none"; });

  bindTournamentsPage();
  bindDetailSection("auction", "auction", ["name", "datetime", "tournament"]);
  bindDetailSection("my-tournament", "myTournament", ["team", "captain", "budget"]);
  bindDetailSection("my-auction", "myAuction", ["team", "purse", "status"]);
  bindListSection("teams", ["name", "slot", "email", "tournament", "auction", "budget", "purse", "status"], teamItem);
  bindListSection("players", ["name", "role", "basePrice", "team", "iconFor", "captainFor"], playerItem);
  bindListSection("links", ["title", "url"], linkItem);
  bindListSection("notes", ["text"], noteItem, myNotes);
  initializePlayerPhotoMigration();
}

function getOwnerTeam() {
  if (session.role !== "owner") return null;
  const email = (session.email || "").trim().toLowerCase();
  if (!email) return null;
  return (Array.isArray(db.teams) ? db.teams : []).find(t =>
    t && (t.email || "").trim().toLowerCase() === email) || null;
}

function myTeamPlayerElement(ownerTeam, row, index, isNew = false) {
  const dbPlayer = findPlayerById(row.id);
  const playerObj = dbPlayer || {
    id: row.id,
    name: row.name || "",
    role: row.role || "Player",
    basePrice: 0,
    soldTo: ownerTeam.name || "",
    soldPrice: row.price || 0,
    captainFor: row.isCaptain ? ownerTeam.name : "",
    captainTeamIds: row.isCaptain ? [String(ownerTeam.id)] : [],
    iconFor: row.isIcon ? ownerTeam.name : "",
    iconTeamId: row.isIcon ? String(ownerTeam.id) : "",
    photo: row.photo,
  };
  const el = playerItem(playerObj);
  el.setAttribute("data-player-id", String(row.id ?? ""));
  if (isNew) el.classList.add("row-new");
  el.querySelector(".item-actions")?.remove();
  el.insertAdjacentHTML("afterbegin", `<span class="player-num">${index + 1}</span>`);
  return el;
}

function renderMyTeamSection(ownerTeam, liveStatusOverride = null, prevRowIds = null) {
  const myTeamHeader = document.getElementById("my-team-header");
  const myTeamPlayersEl = document.getElementById("my-team-players");
  const myTeamCount = document.getElementById("my-team-count");
  if (!myTeamHeader) return;
  if (!ownerTeam) {
    myTeamHeader.innerHTML = `<p class="item-sub" style="padding:14px 4px">No team is linked to your login email yet. Ask the admin to set your Email Id on your team.</p>`;
    if (myTeamCount) myTeamCount.textContent = "";
    if (myTeamPlayersEl) myTeamPlayersEl.innerHTML = "";
    return;
  }

  const captain = teamCaptainPlayer(ownerTeam);
  const iconPlayer = teamIconPlayer(ownerTeam);
  const captainName = captain ? captain.name : "Not Assigned";
  const squadSource = getTeamSquadSource(ownerTeam, liveStatusOverride);
  const squad = squadSource.rows;
  const purseLeft = squadSource.remaining;
  const countVal = squadSource.count;

  const existingPurseEl = myTeamHeader.querySelector("[data-my-team-purse]");
  const existingSquadEl = myTeamHeader.querySelector("[data-my-team-squad]");
  if (myTeamHeader.dataset.teamId === String(ownerTeam.id ?? "") && existingPurseEl && existingSquadEl) {
    existingPurseEl.textContent = `Purse left: ${fmtPoints(purseLeft)}`;
    existingSquadEl.textContent = `Squad: ${countVal}`;
  } else {
    myTeamHeader.dataset.teamId = String(ownerTeam.id ?? "");
    const detailGroups = [[
      `Owner / Captain: ${esc(captainName)}`,
      `Icon: ${esc(iconPlayer ? iconPlayer.name : "Not Assigned")}`,
    ]];
    const tournamentDetails = [];
    if (ownerTeam.tournament) tournamentDetails.push(`🏆 ${esc(ownerTeam.tournament)}`);
    if (ownerTeam.auction) tournamentDetails.push(`🔨 ${esc(ownerTeam.auction)}`);
    if (tournamentDetails.length) detailGroups.push(tournamentDetails);
    detailGroups.push([`<span data-my-team-purse>Purse left: ${fmtPoints(purseLeft)}</span>`]);
    detailGroups.push([`<span data-my-team-squad>Squad: ${countVal}</span>`]);
    const logoSm = ownerTeam.logo
      ? `<img class="team-logo-sm team-logo-clickable" src="${esc(ownerTeam.logo)}" alt="${esc(ownerTeam.name)} logo" aria-label="Enlarge ${esc(ownerTeam.name)} logo" role="button" tabindex="0" data-logo-caption="${esc(ownerTeam.name)}" />`
      : "";
    myTeamHeader.innerHTML = `
      <div class="item">
        <div class="item-main">
          <div class="team-header-row">
            ${logoSm}
            <div class="team-header-content">
              <div class="item-title team-header-title">${esc(ownerTeam.name)}</div>
              <div class="team-details">${detailGroups.map(group => `<div class="team-details-group">${group.map(detail => `<span class="team-detail">${detail}</span>`).join("")}</div>`).join("")}</div>
            </div>
          </div>
        </div>
      </div>`;
  }

  if (myTeamCount) {
    myTeamCount.textContent = `${fmtPoints(purseLeft)} left · ${countVal} player${countVal === 1 ? "" : "s"}`;
  }
  if (!myTeamPlayersEl) return;
  if (!squad.length) {
    myTeamPlayersEl.innerHTML = `<p class="item-sub" style="padding:14px 4px">No players bought yet — they will appear here after the auction.</p>`;
    return;
  }

  const existingNodes = Array.from(myTeamPlayersEl.querySelectorAll(".item[data-player-id]"));
  const canAppend = existingNodes.length > 0 &&
    existingNodes.length <= squad.length &&
    existingNodes.every((el, idx) => el.getAttribute("data-player-id") === String(squad[idx].id ?? ""));
  if (canAppend && squad.length > existingNodes.length) {
    const frag = document.createDocumentFragment();
    for (let i = existingNodes.length; i < squad.length; i++) {
      frag.appendChild(myTeamPlayerElement(ownerTeam, squad[i], i, true));
    }
    myTeamPlayersEl.appendChild(frag);
    // Newly sold players show the initials tile from the live state first; load the real
    // photo afterwards as soon as the cached player data is available.
    refreshMountedThumbnailsFromDB();
    return;
  }
  if (canAppend && squad.length === existingNodes.length) {
    refreshMountedThumbnailsFromDB();
    return;
  }

  const frag = document.createDocumentFragment();
  squad.forEach((row, i) => {
    const isNew = !!(prevRowIds && row.id != null && !prevRowIds.has(String(row.id)));
    frag.appendChild(myTeamPlayerElement(ownerTeam, row, i, isNew));
  });
  myTeamPlayersEl.replaceChildren(frag);
}

// Paint every data-driven part of the page from the current in-memory db.
// Safe to call repeatedly: once instantly from localStorage, then again after
// the shared (remote) snapshot has been merged in.
function paintUI() {
  // Populate association dropdowns from existing data
  const teamTournamentOptions = (Array.isArray(db.tournaments) ? db.tournaments : [])
    .map(tournament => tournament.name).filter(Boolean);
  (Array.isArray(db.teams) ? db.teams : []).forEach(team => {
    if (team && team.tournament && !teamTournamentOptions.includes(team.tournament)) {
      teamTournamentOptions.push(team.tournament);
    }
  });
  if (db.tournament.name && !teamTournamentOptions.includes(db.tournament.name)) {
    teamTournamentOptions.push(db.tournament.name);
  }
  fillSelect(q('#teams-form select[name="tournament"]'), teamTournamentOptions);
  fillSelect(q('#teams-form select[name="auction"]'),    db.auction.name    ? [db.auction.name]    : []);
  fillSelect(q('#auction-form select[name="tournament"]'), db.tournament.name ? [db.tournament.name] : []);
  refreshPlayerTeamSelect();
  refreshPlayerRoleSelects(null);

  renderTournamentCards();
  window.__renderMatches?.();
  window.__renderMatch?.();
  window.__renderStandings?.();
  updateRequiredRunsTracker();

  renderOwnerDetails();
  renderList("teams", teamItem);
  renderList("players", playerItem);
  refreshMountedThumbnailsFromDB();
  renderList("links", linkItem);
  renderList("notes", noteItem, myNotes);
  applyPermissions();
  refreshAuctionLiveUI();
  document.getElementById("year")?.replaceChildren(new Date().getFullYear());
}

function renderOwnerDetails() {
  const ownerTeam = getOwnerTeam();
  const myTournView = ownerTeam
    ? { team: ownerTeam.name, captain: teamCaptainPlayer(ownerTeam)?.name || "Not Assigned", budget: ownerTeam.budget || 0,
        tournament: ownerTeam.tournament, auction: ownerTeam.auction }
    : db.myTournament;
  const myAuctView = ownerTeam
    ? { team: ownerTeam.name, purse: ownerTeam.purse || 0,
        status: ownerTeam.status || "Registered",
        tournament: ownerTeam.tournament, auction: ownerTeam.auction }
    : db.myAuction;

  renderMyTeamSection(ownerTeam);

  renderDetails("auction", "auction", db.auction);
  const liveNameEl = document.getElementById("live-auction-name");
  if (liveNameEl) liveNameEl.textContent = db.auction.name || "Live Auction";
  renderDetails("my-tournament", "myTournament", myTournView);
  renderDetails("my-auction", "myAuction", myAuctView);
  const myAuctRemaining = document.getElementById("my-auction-remaining");
  if (myAuctRemaining) {
    myAuctRemaining.textContent = ownerTeam
      ? fmtPoints(getTeamSquadSource(ownerTeam).remaining)
      : "—";
  }
}

function initTeamsLiveSquadSync() {
  const teamsListEl = document.getElementById("teams-list");
  const myTeamHeaderEl = document.getElementById("my-team-header");
  const isTeamsOrMyTeam = (teamsListEl && !document.getElementById("ao-exit")) || myTeamHeaderEl;
  if (!isTeamsOrMyTeam) return;
  const hostEl = teamsListEl || myTeamHeaderEl;
  if (hostEl.dataset.liveSquadSyncBound === "true") return;
  hostEl.dataset.liveSquadSyncBound = "true";

  const syncChip = document.getElementById("teams-live-sync-status");
  const toastEl = document.getElementById("teams-live-toast");
  // Keep the shared "Updated <time>" footer stamp in step with the live row so the page
  // visibly proves it is receiving live updates (app_state itself is not rewritten).
  const stampLiveFooterTime = ts => {
    if (!ts || readFailed || !remoteLoaded) return;
    const label = document.getElementById("shared-data-status")?.firstElementChild;
    if (label) label.textContent = `Updated ${new Date(ts).toLocaleString()} · `;
  };
  const openedAt = Date.now();
  let firstStatus = true;
  let wasLive = isAuctionLive();
  let lastAppliedLiveRev = -1;
  let lastAppliedLiveTs = 0;
  const shownSaleKeys = new Set();
  const prevCounts = new Map();
  const prevRowIdsByTeam = new Map();
  let prevMyRowIds = null;
  const toastQueue = [];
  let toastActive = false;

  const displayNextToast = () => {
    if (!toastEl || !toastQueue.length) {
      toastActive = false;
      return;
    }
    toastActive = true;
    const text = toastQueue.shift();
    toastEl.textContent = text;
    toastEl.className = "live-auction-toast sold";
    requestAnimationFrame(() => toastEl.classList.add("is-visible"));
    setTimeout(() => {
      toastEl.classList.remove("is-visible");
      setTimeout(() => {
        toastEl.classList.add("hidden");
        displayNextToast();
      }, 180);
    }, 3200);
  };

  const enqueueSaleToast = text => {
    if (!toastEl || !text) return;
    toastQueue.push(text);
    if (!toastActive) displayNextToast();
  };

  const seedBaselinesFromDB = () => {
    (Array.isArray(db.teams) ? db.teams : []).forEach(team => {
      if (!team || team.id == null) return;
      const tid = String(team.id);
      const src = getTeamSquadSource(team);
      if (!src.pending) {
        prevCounts.set(tid, src.count);
        prevRowIdsByTeam.set(tid, new Set(src.rows.map(r => String(r.id))));
      }
    });
    const ownerTeam = getOwnerTeam();
    if (ownerTeam) {
      const src = getTeamSquadSource(ownerTeam);
      if (!src.pending) prevMyRowIds = new Set(src.rows.map(r => String(r.id)));
    }
  };
  seedBaselinesFromDB();

  const processSaleToasts = status => {
    const rawEvents = Array.isArray(status?.events) && status.events.length
      ? status.events
      : [status?.lastEvent].filter(Boolean);
    const sorted = rawEvents.slice().sort((a, b) => (Number(a?.ts) || 0) - (Number(b?.ts) || 0));
    for (const evt of sorted) {
      if (!evt || typeof evt !== "object") continue;
      const key = String(evt.id || liveAuctionEventKey(evt));
      if (shownSaleKeys.has(key)) continue;
      shownSaleKeys.add(key);
      if (firstStatus && (Number(evt.ts) || 0) < openedAt - 5000) continue;
      if (String(evt.type) === "sold") {
        const priceVal = evt.price != null && evt.price !== "" && Number.isFinite(Number(evt.price))
          ? fmtPoints(Number(evt.price))
          : "0 pts";
        enqueueSaleToast(`${evt.player || "Player"} sold to ${evt.team || "team"} · ${priceVal}`);
      }
    }
  };

  liveAuctionStatusListeners.add((status, metadata) => {
    if (syncChip) {
      const showReconnect = !!(metadata?.initialReadComplete && !metadata?.connected);
      syncChip.classList.toggle("hidden", !showReconnect);
    }
    if (!status || typeof status !== "object") return;

    const rev = Number.isFinite(Number(status.rev)) ? Number(status.rev) : 0;
    const ts = Number(status.ts) || 0;
    const isEnded = status.ended === true || status.live === false;
    const isNewAuction = status.live === true && ts > lastAppliedLiveTs && status.lastEvent?.type === "reset";
    // Never drop an ended row on a rev tie — accept it whenever its ts is not older, so
    // the live squad UI is torn down as soon as the auction ends.
    const newer = rev > lastAppliedLiveRev || ts > lastAppliedLiveTs || (isEnded && ts >= lastAppliedLiveTs);
    if (lastAppliedLiveRev >= 0 && !newer && !isNewAuction) return;
    lastAppliedLiveRev = Math.max(lastAppliedLiveRev, rev);
    lastAppliedLiveTs = Math.max(lastAppliedLiveTs, ts);
    stampLiveFooterTime(ts);

    const liveNow = isAuctionLive();
    if (liveNow) processSaleToasts(status);
    firstStatus = false;

    const hasLiveSquads = status.squads && typeof status.squads === "object" && !Array.isArray(status.squads);
    // Repaint on the published squads OR on a sold event (whose broadcast merges the changed
    // team's squad), so a sale always refreshes the live figures in place.
    if (liveNow && (hasLiveSquads || status.lastEvent?.type === "sold")) {
      wasLive = true;
      if (teamsListEl) {
        const existingCards = teamsListEl.querySelectorAll(".item.has-squad[data-team-id]");
        if (!existingCards.length && Array.isArray(db.teams) && db.teams.length > 0) {
          renderList("teams", teamItem);
        } else {
          (Array.isArray(db.teams) ? db.teams : []).forEach(team => {
            if (!team || team.id == null) return;
            const tid = String(team.id);
            const card = Array.from(existingCards).find(el => el.dataset.teamId === tid);
            if (!card) return;
            const squadSource = getTeamSquadSource(team, status);
            updateTeamCardInPlace(card, team, squadSource, {
              prevRowIds: prevRowIdsByTeam.get(tid) || null,
              prevCount: prevCounts.get(tid),
            });
            prevCounts.set(tid, squadSource.count);
            prevRowIdsByTeam.set(tid, new Set(squadSource.rows.map(r => String(r.id))));
          });
        }
      }
      const ownerTeam = getOwnerTeam();
      if (ownerTeam) {
        renderMyTeamSection(ownerTeam, status, prevMyRowIds);
        const ownerSrc = getTeamSquadSource(ownerTeam, status);
        prevMyRowIds = new Set(ownerSrc.rows.map(r => String(r.id)));
      }
    } else if (wasLive && !liveNow) {
      wasLive = false;
      lastAppliedLiveRev = -1;
      renderList("teams", teamItem);
      const ownerTeam = getOwnerTeam();
      if (ownerTeam) renderMyTeamSection(ownerTeam, null, prevMyRowIds);
      initRemoteDB().then(() => {
        normalizePlayerTeams();
        paintUI();
        refreshMountedThumbnailsFromDB();
        seedBaselinesFromDB();
      }).catch(() => {});
    } else if (!liveNow) {
      seedBaselinesFromDB();
    }
  });
}

async function boot() {
  setDataControlsLocked(true);
  showDataStatus();
  appStateInitialSyncPromise = initRemoteDB();
  const localTournamentNormalization = normalizeTournaments();

  // 1) Paint instantly from localStorage for non-fixtures UI; matches.html waits for fresh app_state.
  bindStaticUI();
  paintUI();
  initTeamsLiveSquadSync();
  initViewerStage();
  startAuctionLiveStatusSync();

  // 2) Cap "Loading squad..." at 2 seconds even on slow networks.
  const snapshotLoadingTimer = setTimeout(() => {
    if (!appStateSnapshotLoading) return;
    appStateSnapshotLoading = false;
    if (document.getElementById("teams-list")) renderList("teams", teamItem);
    window.__renderLiveAuctionSquad?.();
  }, 2000);

  // 3) Load registrations alongside the shared snapshot using the shared client.
  Promise.resolve(initializePlayerRegistrationReview()).catch(error => console.warn("Registration list unavailable",error));
  const remoteOk = await appStateInitialSyncPromise;
  if (remoteOk && (document.getElementById("tournaments-list") || document.getElementById("registrations-section"))) {
    try { await reconcileTournamentRegistrationState(sbClient); } catch (error) { console.warn(error); }
  }
  clearTimeout(snapshotLoadingTimer);
  appStateSnapshotLoading = false;
  tournamentRegistrationStateLoading = !remoteOk;
  const remoteTournamentNormalization = normalizeTournaments();
  if (session?.role === "admin" && remoteTournamentNormalization.changed) saveDB(db);
  const shouldSyncPublicTournaments = remoteOk && session.role === "admin" &&
    (document.getElementById("tournaments-list") ||
      localTournamentNormalization.migrated || remoteTournamentNormalization.migrated);
  if (shouldSyncPublicTournaments) {
    try {
      await syncPublicTournaments(db.tournaments);
    } catch (error) {
      console.error("Could not sync tournaments for public registration.", error);
      const tournamentMessage = document.getElementById("tournament-message");
      if (tournamentMessage) {
        tournamentMessage.textContent = `Tournament data was saved locally, but public registration sync failed: ${error.message || "Please retry."}`;
        tournamentMessage.className = "tournament-message is-error";
      }
    }
  }
  normalizePlayerTeams();
  window.__renderRegistrationSettings?.();
  window.__renderTournamentCards?.();
  initializeCelebrationSync();
  startLiveSync();
  await window.__onMatchesAppStateLoaded?.(!!remoteOk);
  paintUI();
  refreshMountedThumbnailsFromDB();
  window.__renderLiveAuctionSquad?.();

  // Admin landing mid-auction → open the live stage once on page load
  if (remoteLoaded && db.auction.live && session.role === "admin" && aoSoldBtn) openAuctionStage();
}

boot();
