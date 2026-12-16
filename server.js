const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID, timingSafeEqual, createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, HeadObjectCommand, CopyObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const PORT = Number(process.env.PORT || 8080);
const STORAGE_BUCKET = process.env.STORAGE_BUCKET || '';
const STORAGE_ENDPOINT = process.env.STORAGE_ENDPOINT || '';
const STORAGE_REGION = process.env.STORAGE_REGION || '';
const STORAGE_ACCESS_KEY_ID = process.env.STORAGE_ACCESS_KEY_ID || '';
const STORAGE_SECRET_ACCESS_KEY = process.env.STORAGE_SECRET_ACCESS_KEY || '';
const STORAGE_ENABLED = Boolean(STORAGE_BUCKET || STORAGE_ENDPOINT || STORAGE_REGION || STORAGE_ACCESS_KEY_ID || STORAGE_SECRET_ACCESS_KEY);
if (STORAGE_ENABLED && !(STORAGE_BUCKET && STORAGE_ENDPOINT && STORAGE_REGION && STORAGE_ACCESS_KEY_ID && STORAGE_SECRET_ACCESS_KEY)) throw new Error('Object storage requires STORAGE_BUCKET, STORAGE_ENDPOINT, STORAGE_REGION, STORAGE_ACCESS_KEY_ID, and STORAGE_SECRET_ACCESS_KEY.');
const STORAGE_ENDPOINT_URL = STORAGE_ENDPOINT ? (STORAGE_ENDPOINT.startsWith('http') ? STORAGE_ENDPOINT : `https://${STORAGE_ENDPOINT}`) : '';
const STORAGE_ORIGIN = STORAGE_ENDPOINT_URL ? new URL(STORAGE_ENDPOINT_URL).origin : '';
const objectStore = STORAGE_ENABLED ? new S3Client({ region:STORAGE_REGION, endpoint:STORAGE_ENDPOINT_URL, forcePathStyle:true, credentials:{ accessKeyId:STORAGE_ACCESS_KEY_ID, secretAccessKey:STORAGE_SECRET_ACCESS_KEY } }) : null;
const DATA_DIR = process.env.DATA_DIR || (STORAGE_ENABLED ? path.join(require('node:os').tmpdir(), 'afterhours-radio') : path.join(__dirname, 'data'));
const MUSIC_DIR = path.join(DATA_DIR, 'music');
const PENDING_DIR = path.join(DATA_DIR, 'pending');
const CATALOG = path.join(DATA_DIR, 'catalog.json');
const PENDING_CATALOG = path.join(DATA_DIR, 'pending.json');
const AUTH_LOCKS = path.join(DATA_DIR, 'admin-locks.json');
const COMMUNITY_LIMITS = path.join(DATA_DIR, 'community-limits.json');
const MAX_REQUEST_UPLOAD = Number(process.env.MAX_REQUEST_UPLOAD_BYTES || 250 * 1024 * 1024);
const MAX_COMMUNITY_UPLOADS_PER_IP_PER_DAY = 5;
const MAX_COMMUNITY_NEXT_PER_IP_PER_DAY = 10;
const MAX_COMMUNITY_ACTIONS_PER_DAY = 140;
const MIN_COMMUNITY_LISTENERS = 1;
const COMMUNITY_VOTE_TTL_MS = 5 * 60 * 1000;
const ADMIN_PASSWORD = process.env.RADIO_ADMIN_PASSWORD || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const CLIENT_IP_HEADER = String(process.env.CLIENT_IP_HEADER || 'x-forwarded-for').toLowerCase();
const SYNC_LOCAL_FILES_TO_OBJECT_STORAGE = process.env.SYNC_LOCAL_FILES_TO_OBJECT_STORAGE === '1';
const OK_EXT = new Set(['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus', '.aiff', '.wma']);
fs.mkdirSync(MUSIC_DIR, { recursive: true });
fs.mkdirSync(PENDING_DIR, { recursive: true });

function loadCatalog() {
  try {
    const list = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
    if (!Array.isArray(list)) return [];
    const valid = list.filter(t => t && t.id && t.file && fs.existsSync(path.join(MUSIC_DIR, t.file)));
    let migrated = false;
    const normalized = valid.map(t => { if (t.uploaderName) return t; migrated = true; return { ...t, uploaderName:'ogyuvraj' }; });
    if (migrated) fs.writeFileSync(CATALOG, JSON.stringify(normalized, null, 2));
    return normalized;
  } catch { return []; }
}
function loadPending() {
  try { const list = JSON.parse(fs.readFileSync(PENDING_CATALOG, 'utf8')); return Array.isArray(list) ? list.filter(t => t && /^[\w-]+$/.test(t.id) && t.file && fs.existsSync(path.join(PENDING_DIR, t.file))) : []; }
  catch { return []; }
}
function loadAuthAttempts() {
  try { const saved = JSON.parse(fs.readFileSync(AUTH_LOCKS, 'utf8')); return new Map(Object.entries(saved).filter(([ip, v]) => ip && v && (Number(v.windowEnd) > Date.now() || Number(v.lockedUntil) > Date.now()))); }
  catch { return new Map(); }
}
let tracks = [];
let pending = [];
let queue = [];
let manualQueue = new Set();
let current = null;
let forcedNextId = null;
let child = null;
let listeners = new Set();
let idleTimer = null;
let idleResolve = null;
let lastPlayedId = null;
let skipRequested = false;
let stationStopped = false;
let stoppedResolve = null;
let pauseRequested = false;
let pausedSeconds = 0;
let childStartedAt = 0;
let pendingSaveChain = Promise.resolve();
let storageReady = false;
let storageError = '';
let playbackRetryDelay = 30_000;
const unplayableTracks = new Set();
const playedCycle = new Set();
const authAttempts = new Map();
const uploadSessions = new Map();
let approvalChain = Promise.resolve();
let communityLimits = { date:'', total:0, byIp:{} };
let communityLimitsChain = Promise.resolve();
const previewTokens = new Map();
const communityProposals = [];

async function readStoredJson(key, localPath, fallback) {
  if (objectStore) {
    try { const response = await objectStore.send(new GetObjectCommand({ Bucket:STORAGE_BUCKET, Key:key })); return JSON.parse(await response.Body.transformToString()); }
    catch (error) { if (error?.$metadata?.httpStatusCode !== 404 && error?.name !== 'NoSuchKey') throw error; }
  }
  try { return JSON.parse(fs.readFileSync(localPath, 'utf8')); } catch { return fallback; }
}
async function writeStoredJson(key, localPath, value) {
  const body = JSON.stringify(value, null, 2);
  fs.writeFileSync(localPath, body);
  if (objectStore) await objectStore.send(new PutObjectCommand({ Bucket:STORAGE_BUCKET, Key:key, Body:body, ContentType:'application/json; charset=utf-8' }));
}
async function saveCatalog() { await writeStoredJson('catalog.json', CATALOG, tracks); }
function savePending() {
  const snapshot = pending.slice();
  const save = pendingSaveChain.then(() => writeStoredJson('pending.json', PENDING_CATALOG, snapshot));
  pendingSaveChain = save.catch(() => {});
  return save;
}
async function saveAuthAttempts() { await writeStoredJson('admin-locks.json', AUTH_LOCKS, Object.fromEntries(authAttempts)); }
async function saveCommunityLimits(value) { await writeStoredJson('community-limits.json', COMMUNITY_LIMITS, value); }
async function storeAudio(key, filePath) {
  if (objectStore) await objectStore.send(new PutObjectCommand({ Bucket:STORAGE_BUCKET, Key:key, Body:fs.createReadStream(filePath), ContentLength:fs.statSync(filePath).size, ContentType:audioMimeType(filePath) }));
}
async function deleteAudio(key) { if (objectStore) await objectStore.send(new DeleteObjectCommand({ Bucket:STORAGE_BUCKET, Key:key })); }
async function audioObjectExists(key) {
  if (!objectStore) return false;
  try { await objectStore.send(new HeadObjectCommand({ Bucket:STORAGE_BUCKET, Key:key })); return true; }
  catch (error) { if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound' || error?.name === 'NoSuchKey') return false; throw error; }
}
async function ensureAudioFile(track, collection) {
  if (!track || path.basename(track.file || '') !== track.file) throw new Error('Invalid audio file name in catalog.');
  const directory = collection === 'pending' ? PENDING_DIR : MUSIC_DIR;
  const filePath = path.join(directory, track.file);
  if (fs.existsSync(filePath) || !objectStore) return filePath;
  const key = `${collection === 'pending' ? 'pending' : 'music'}/${track.file}`;
  const response = await objectStore.send(new GetObjectCommand({ Bucket:STORAGE_BUCKET, Key:key }));
  await pipeline(response.Body, fs.createWriteStream(filePath, { flags:'wx' }));
  return filePath;
}
async function initializePersistence() {
  if (objectStore) {
    const [savedTracks, savedPending, savedLocks, savedLimits] = await Promise.all([
      readStoredJson('catalog.json', CATALOG, []), readStoredJson('pending.json', PENDING_CATALOG, []), readStoredJson('admin-locks.json', AUTH_LOCKS, {}), readStoredJson('community-limits.json', COMMUNITY_LIMITS, { date:'', total:0, byIp:{} })
    ]);
    communityLimits = savedLimits && typeof savedLimits === 'object' && typeof savedLimits.date === 'string' && savedLimits.byIp && typeof savedLimits.byIp === 'object' ? savedLimits : { date:'', total:0, byIp:{} };
    tracks = Array.isArray(savedTracks) ? savedTracks.filter(t => t && /^[\w-]+$/.test(t.id) && t.file && path.basename(t.file) === t.file) : [];
    pending = Array.isArray(savedPending) ? savedPending.filter(t => t && /^[\w-]+$/.test(t.id) && t.file && path.basename(t.file) === t.file) : [];
    for (const [ip, value] of Object.entries(savedLocks || {})) if (ip && value && (Number(value.windowEnd) > Date.now() || Number(value.lockedUntil) > Date.now())) authAttempts.set(ip, value);
    let migrated = false;
    tracks = tracks.map(t => { if (t.uploaderName) return t; migrated = true; return { ...t, uploaderName:'ogyuvraj' }; });
    if (SYNC_LOCAL_FILES_TO_OBJECT_STORAGE) {
      for (const [collection, list, directory] of [['music', tracks, MUSIC_DIR], ['pending', pending, PENDING_DIR]]) {
        for (const track of list) {
          const localFile = path.join(directory, track.file);
          if (fs.existsSync(localFile) && !await audioObjectExists(`${collection}/${track.file}`)) await storeAudio(`${collection}/${track.file}`, localFile);
        }
      }
    }
    if (migrated) await saveCatalog();
  } else {
    tracks = loadCatalog(); pending = loadPending();
    for (const [ip, value] of loadAuthAttempts()) authAttempts.set(ip, value);
    try { const savedLimits = JSON.parse(fs.readFileSync(COMMUNITY_LIMITS, 'utf8')); communityLimits = savedLimits && typeof savedLimits === 'object' && typeof savedLimits.date === 'string' && savedLimits.byIp && typeof savedLimits.byIp === 'object' ? savedLimits : { date:'', total:0, byIp:{} }; } catch { communityLimits = { date:'', total:0, byIp:{} }; }
  }
}
function publicTrack(t) { return { id: t.id, title: t.title, addedAt: t.addedAt, ...(t.uploaderName ? { uploaderName: t.uploaderName } : {}) }; }
function state(req) { if (!queue.length && tracks.length > 1) refillQueue(); expireCommunityProposals(); activateWaitingProposals(); const key = req ? clientKey(req) : null; const activeIPs = activeListenerKeys(); return { current: current ? publicTrack(current) : null, queue: queue.map(id => tracks.find(t => t.id === id)).filter(Boolean).map(t => ({ ...publicTrack(t), manual: manualQueue.has(t.id) })), library: tracks.map(publicTrack), pending: pending.map(publicTrack).sort((a,b) => b.addedAt.localeCompare(a.addedAt)), communityVotes: communityProposals.slice(-20).reverse().map(p => ({ id:p.id, type:p.type, trackTitle:p.type === 'next' ? tracks.find(t => t.id === p.trackId)?.title || 'Song' : null, yes:Object.values(p.votes).filter(Boolean).length, no:Object.values(p.votes).filter(v => !v).length, electorate:p.electorate.length, needed:Math.floor(p.electorate.length / 2) + 1, myVote:key && Object.hasOwn(p.votes,key) ? p.votes[key] : null, canVote:p.status === 'open' && !!key && p.electorate.includes(key) && activeIPs.has(key) && !Object.hasOwn(p.votes,key), status:p.status, expiresAt:p.expiresAt })), listeners: activeIPs.size, minCommunityListeners:MIN_COMMUNITY_LISTENERS, stopped: stationStopped, directUpload:Boolean(objectStore), streamUrl: '/stream.mp3', storageReady, storageError }; }
function sendState(res, req) { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(state(req))); }
function mimeType(file) { return ({ '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.svg':'image/svg+xml' })[path.extname(file)] || 'application/octet-stream'; }
function audioMimeType(file) { return ({ '.mp3':'audio/mpeg', '.m4a':'audio/mp4', '.aac':'audio/aac', '.wav':'audio/wav', '.flac':'audio/flac', '.ogg':'audio/ogg', '.opus':'audio/ogg', '.aiff':'audio/aiff', '.wma':'audio/x-ms-wma' })[path.extname(file).toLowerCase()] || 'application/octet-stream'; }
function safeTitle(s) { return path.basename(s || 'Untitled').replace(/\.[^.]+$/, '').replace(/[<>"'&]/g, '').replace(/[\s_-]+/g, ' ').trim().slice(0, 120) || 'Untitled'; }

function enqueue(id, index = queue.length) {
  if (!tracks.some(t => t.id === id) || id === current?.id) return false;
  queue = queue.filter(existing => existing !== id);
  queue.splice(Math.max(0, Math.min(index, queue.length)), 0, id);
  manualQueue.add(id);
  return true;
}
function shuffleIds(ids) { for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; } return ids; }
function refillQueue() {
  if (queue.length) return;
  let ids = tracks.filter(t => t.id !== current?.id && !unplayableTracks.has(t.id) && !playedCycle.has(t.id)).map(t => t.id);
  if (!ids.length) {
    playedCycle.clear();
    ids = tracks.filter(t => t.id !== current?.id && !unplayableTracks.has(t.id)).map(t => t.id);
    if (ids.length > 1 && lastPlayedId) ids = ids.filter(id => id !== lastPlayedId);
  }
  queue = shuffleIds(ids);
}
function nextTrack() {
  if (forcedNextId) {
    const id = forcedNextId; forcedNextId = null;
    const index = queue.indexOf(id); if (index >= 0) queue.splice(index, 1);
    const forced = tracks.find(item => item.id === id);
    if (forced && forced.id !== current?.id && !unplayableTracks.has(forced.id)) { manualQueue.delete(forced.id); playedCycle.add(forced.id); return forced; }
  }
  refillQueue();
  while (queue.length) {
    const t = tracks.find(item => item.id === queue.shift());
    if (t && t.id !== current?.id && !unplayableTracks.has(t.id)) { manualQueue.delete(t.id); playedCycle.add(t.id); return t; }
  }
  const choices = tracks.filter(t => t.id !== lastPlayedId && !unplayableTracks.has(t.id));
  if (!choices.length) return tracks.find(t => !unplayableTracks.has(t.id)) || null;
  const chosen = choices[Math.floor(Math.random() * choices.length)]; playedCycle.add(chosen.id); return chosen;
}
function broadcast(chunk) {
  for (const res of listeners) {
    if (res.destroyed) { listeners.delete(res); continue; }
    if (res.writableLength > 1024 * 1024) { res.destroy(); listeners.delete(res); continue; }
    res.write(chunk);
  }
}
function wakeStation() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } if (idleResolve) { const resolve = idleResolve; idleResolve = null; resolve(); } }
function clientAddress(req) {
  if (TRUST_PROXY && typeof req.headers[CLIENT_IP_HEADER] === 'string') {
    const forwardedAddress = req.headers[CLIENT_IP_HEADER].split(',')[0].trim();
    if (forwardedAddress) return forwardedAddress;
  }
  return req.socket.remoteAddress || 'unknown';
}
function clientKey(req) { return createHash('sha256').update(clientAddress(req)).digest('hex'); }
function activeListenerKeys() { const keys = new Set(); for (const response of listeners) if (!response.destroyed && response.radioClientKey) keys.add(response.radioClientKey); return keys; }
function expireCommunityProposals() {
  const now = Date.now();
  for (const proposal of communityProposals) if (['open','waiting'].includes(proposal.status) && proposal.expiresAt <= now) proposal.status = 'expired';
  while (communityProposals.length > 20) communityProposals.shift();
  for (let i = communityProposals.length - 1; i >= 0; i--) if (communityProposals[i].status !== 'open' && now - communityProposals[i].expiresAt > 10 * 60 * 1000) communityProposals.splice(i, 1);
}
function activateWaitingProposals() {
  const active = [...activeListenerKeys()];
  if (active.length < MIN_COMMUNITY_LISTENERS) return;
  for (const proposal of communityProposals) if (proposal.status === 'waiting') {
    proposal.electorate = active;
    proposal.votes = active.includes(proposal.requester) ? { [proposal.requester]: true } : {};
    proposal.status = 'open';
    settleCommunityProposal(proposal);
  }
}
function settleCommunityProposal(proposal) {
  if (proposal.status !== 'open' || !proposal.electorate.length) return;
  const votes = Object.values(proposal.votes); const threshold = Math.floor(proposal.electorate.length / 2) + 1;
  if (votes.filter(Boolean).length >= threshold) {
    proposal.status = 'accepted';
    if (proposal.type === 'next') {
      if (proposal.trackId === current?.id) proposal.result = 'already-playing';
      else { enqueue(proposal.trackId, 0); forcedNextId = proposal.trackId; }
    } else reshuffleQueue();
  } else if (votes.filter(value => !value).length >= threshold) proposal.status = 'rejected';
}
function reshuffleQueue() { queue = []; forcedNextId = null; manualQueue.clear(); playedCycle.clear(); lastPlayedId = current?.id || lastPlayedId; refillQueue(); }
async function createCommunityProposal(type, trackId, req) {
  expireCommunityProposals(); activateWaitingProposals();
  const electorate = [...activeListenerKeys()];
  const caller = clientKey(req);
  if (type === 'next') {
    if (!tracks.some(t => t.id === trackId)) return { status:404, message:'Choose a song from the station library.' };
    if (trackId === current?.id) return { status:409, message:'That song is already playing.' };
  }
  const duplicate = communityProposals.find(p => ['open','waiting'].includes(p.status) && p.type === type && p.trackId === trackId);
  if (duplicate) return { status:409, message:'A community vote for this request is already open.' };
  if (communityProposals.filter(p => ['open','waiting'].includes(p.status)).length >= 20) return { status:429, message:'The community queue is full right now. Try again after a request closes.' };
  if (type === 'next') {
    const quota = await consumeCommunityQuota(req, 'next');
    if (!quota.allowed) return { status:quota.status, message:quota.message, retryAfter:quota.retryAfter };
  }
  const proposal = { id:randomUUID(), type, trackId:trackId || null, requester:caller, electorate:[], votes:{}, status:'waiting', createdAt:Date.now(), expiresAt:Date.now() + COMMUNITY_VOTE_TTL_MS };
  communityProposals.push(proposal); activateWaitingProposals(); expireCommunityProposals(); return { proposal };
}
function castCommunityVote(id, approve, req) {
  expireCommunityProposals(); activateWaitingProposals(); const proposal = communityProposals.find(p => p.id === id && ['open','waiting'].includes(p.status));
  if (!proposal) return { status:404, message:'This community vote is closed or expired.' };
  if (proposal.status === 'waiting') return { status:409, message:`Your request is waiting for ${MIN_COMMUNITY_LISTENERS} listeners from different IP addresses before voting opens.` };
  if (activeListenerKeys().size < MIN_COMMUNITY_LISTENERS) return { status:409, message:`At least ${MIN_COMMUNITY_LISTENERS} different listeners must be connected while voting.` };
  const voter = clientKey(req); if (!proposal.electorate.includes(voter) || !activeListenerKeys().has(voter)) return { status:403, message:'You must be one of the active listeners from a different IP to vote.' };
  if (Object.hasOwn(proposal.votes, voter)) return { status:409, message:'You have already voted on this request.' };
  proposal.votes[voter] = approve;
  settleCommunityProposal(proposal);
  return { proposal };
}
function rejectAdmin(res, status, message, retrySeconds = 0) {
  if (retrySeconds) res.setHeader('retry-after', String(retrySeconds));
  res.writeHead(status, { 'content-type':'text/plain; charset=utf-8', 'cache-control':'no-store' }); res.end(message);
}
function serializeCommunityLimit(task) {
  const result = communityLimitsChain.then(task, task);
  communityLimitsChain = result.catch(() => {});
  return result;
}
function secondsUntilUtcDayEnds(now = Date.now()) {
  const date = new Date(now);
  return Math.max(1, Math.ceil((Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) - now) / 1000));
}
function consumeCommunityQuota(req, action) {
  return serializeCommunityLimit(async () => {
    if (action === 'upload' && ADMIN_PASSWORD && req.headers.authorization) return { allowed:true };
    const now = Date.now(); const date = new Date(now).toISOString().slice(0, 10); const ipKey = clientKey(req);
    const current = communityLimits.date === date ? communityLimits : { date, total:0, byIp:{} };
    const usage = current.byIp[ipKey] || { uploads:0, nextRequests:0 };
    const retryAfter = secondsUntilUtcDayEnds(now);
    if (current.total >= MAX_COMMUNITY_ACTIONS_PER_DAY) return { allowed:false, status:429, retryAfter, message:`The community has reached today’s limit of ${MAX_COMMUNITY_ACTIONS_PER_DAY} song uploads and play-next requests. Try again after the UTC day resets.` };
    if (action === 'upload' && usage.uploads >= MAX_COMMUNITY_UPLOADS_PER_IP_PER_DAY) return { allowed:false, status:429, retryAfter, message:`Upload limit reached: each network can submit up to ${MAX_COMMUNITY_UPLOADS_PER_IP_PER_DAY} songs per day.` };
    if (action === 'next' && usage.nextRequests >= MAX_COMMUNITY_NEXT_PER_IP_PER_DAY) return { allowed:false, status:429, retryAfter, message:`Song request limit reached: each network can request play-next up to ${MAX_COMMUNITY_NEXT_PER_IP_PER_DAY} times per day.` };
    const updated = { ...current, byIp:{ ...current.byIp }, total:current.total + 1 };
    updated.byIp[ipKey] = { ...usage, [action === 'upload' ? 'uploads' : 'nextRequests']:usage[action === 'upload' ? 'uploads' : 'nextRequests'] + 1 };
    try { await saveCommunityLimits(updated); }
    catch (error) { console.warn(`Could not save community daily limits: ${error.message}`); return { allowed:false, status:503, retryAfter:60, message:'Could not verify the community daily limit right now. Please try again shortly.' }; }
    communityLimits = updated;
    return { allowed:true };
  });
}
function readJsonBody(req, limit = 12000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; if (body.length > limit) { reject(new Error('Request body too large.')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch { reject(new Error('Invalid request body.')); } });
    req.on('error', reject);
  });
}
function withApprovalLock(task) {
  const result = approvalChain.then(task, task);
  approvalChain = result.catch(() => {});
  return result;
}
function approvalFailureReason(error) {
  const status = error?.$metadata?.httpStatusCode;
  if (status === 403) return 'Backblaze denied access. Check that the app key has Read and Write access to this bucket.';
  if (status === 404) return 'The uploaded audio is missing from the bucket. Re-upload this song.';
  if (status >= 500) return 'Backblaze had a temporary error. Try again.';
  return `Storage error (${error?.name || 'unknown'}). Check the Render logs for details.`;
}
async function copyPendingAudioToLibrary(track) {
  if (objectStore) {
    const destination = `music/${track.file}`;
    if (await audioObjectExists(destination)) return false;
    const source = `${STORAGE_BUCKET}/pending/${track.file}`;
    await objectStore.send(new CopyObjectCommand({ Bucket:STORAGE_BUCKET, Key:destination, CopySource:source }));
    return true;
  }
  fs.renameSync(path.join(PENDING_DIR, track.file), path.join(MUSIC_DIR, track.file));
  return true;
}
async function approvePendingBatch(ids) {
  const chosen = pending.filter(track => ids.includes(track.id));
  const ready = []; const failed = [];
  for (const track of chosen) {
    try { ready.push({ track, copiedHere:await copyPendingAudioToLibrary(track) }); }
    catch (error) { console.error(`Could not copy pending audio ${track.id}:`, error?.name, error?.$metadata?.httpStatusCode); failed.push({ id:track.id, title:track.title, reason:approvalFailureReason(error) }); }
  }
  if (!ready.length) return { approved:0, failed };
  const previousTracks = tracks; const previousPending = pending;
  const approvedIds = new Set(ready.map(item => item.track.id));
  tracks = [...tracks, ...ready.map(item => item.track)];
  pending = pending.filter(item => !approvedIds.has(item.id));
  try { await saveCatalog(); await savePending(); }
  catch (error) {
    console.error('Could not save approved-song catalogs:', error?.name, error?.$metadata?.httpStatusCode);
    tracks = previousTracks; pending = previousPending;
    await saveCatalog().catch(rollbackError => console.error('Catalog rollback failed:', rollbackError?.name, rollbackError?.$metadata?.httpStatusCode));
    await savePending().catch(rollbackError => console.error('Pending-list rollback failed:', rollbackError?.name, rollbackError?.$metadata?.httpStatusCode));
    for (const item of ready) {
      if (!item.copiedHere) continue;
      if (objectStore) await deleteAudio(`music/${item.track.file}`).catch(() => {});
      else { try { fs.renameSync(path.join(MUSIC_DIR, item.track.file), path.join(PENDING_DIR, item.track.file)); } catch {} }
    }
    const reason = approvalFailureReason(error);
    return { approved:0, failed:[...failed, ...ready.map(item => ({ id:item.track.id, title:item.track.title, reason }))] };
  }
  for (const item of ready) {
    const track = item.track;
    if (objectStore) await deleteAudio(`pending/${track.file}`).catch(error => console.warn(`Could not remove pending copy ${track.id}:`, error?.name, error?.$metadata?.httpStatusCode));
    else { try { fs.unlinkSync(path.join(PENDING_DIR, track.file)); } catch {} }
    enqueue(track.id, queue.length);
  }
  wakeStation();
  return { approved:ready.length, failed };
}

async function radioLoop() {
  while (true) {
    if (stationStopped) {
      await new Promise(resolve => { stoppedResolve = resolve; });
      stoppedResolve = null;
      continue;
    }
    wakeStation();
    const chosen = current || nextTrack();
      if (!chosen) {
      current = null;
      await new Promise(resolve => { idleResolve = resolve; idleTimer = setTimeout(resolve, 2000); });
      idleTimer = null; idleResolve = null;
      continue;
    }
    current = chosen;
    lastPlayedId = chosen.id;
    playedCycle.add(chosen.id);
    let sourceFile;
    try { sourceFile = await ensureAudioFile(chosen, 'music'); }
    catch (error) {
      current = null;
      const status = error?.$metadata?.httpStatusCode;
      const missingObject = status === 404 || ['NotFound','NoSuchKey'].includes(error?.name);
      if (objectStore && !missingObject) {
        if (!queue.includes(chosen.id) && tracks.some(track => track.id === chosen.id)) queue.unshift(chosen.id);
        storageError = 'Audio storage is temporarily unavailable. The station will retry automatically.';
        const retryIn = playbackRetryDelay;
        console.warn(`Could not retrieve ${chosen.title}; retrying storage in ${Math.round(retryIn / 1000)}s: ${error.message}`);
        await new Promise(resolve => setTimeout(resolve, retryIn));
        playbackRetryDelay = Math.min(playbackRetryDelay * 2, 15 * 60_000);
        continue;
      }
      unplayableTracks.add(chosen.id);
      console.warn(`Could not retrieve ${chosen.title}: ${error.message}`);
      continue;
    }
    storageError = '';
    playbackRetryDelay = 30_000;
    skipRequested = false;
    pauseRequested = false;
    const seekSeconds = pausedSeconds; pausedSeconds = 0;
    await new Promise(resolve => {
      const seekArgs = seekSeconds > 0 ? ['-ss', seekSeconds.toFixed(3)] : [];
      const proc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', ...seekArgs, '-i', sourceFile, '-vn', '-map_metadata', '-1', '-codec:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-write_xing', '0', '-id3v2_version', '0', '-write_id3v1', '0', '-f', 'mp3', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
      child = proc;
      childStartedAt = Date.now();
      let settled = false;
      let producedAudio = false;
      const done = () => { if (settled) return; settled = true; if (child === proc) child = null; resolve(); };
      proc.stdout.on('data', chunk => { producedAudio = true; broadcast(chunk); });
      proc.on('error', err => { if (!skipRequested && !pauseRequested) { unplayableTracks.add(chosen.id); console.warn(`Cannot play ${chosen.title}: ${err.message}`); } done(); });
      proc.on('close', code => { if (!skipRequested && !pauseRequested && (code !== 0 || !producedAudio)) { unplayableTracks.add(chosen.id); console.warn(`Could not decode ${chosen.title}; skipping it.`); } done(); });
    });
    if (objectStore) { try { fs.unlinkSync(sourceFile); } catch {} }
    if (pauseRequested && stationStopped && tracks.some(t => t.id === chosen.id)) continue;
    current = null; pausedSeconds = 0; pauseRequested = false;
  }
}
async function superviseRadio() {
  while (true) {
    try { await radioLoop(); }
    catch (error) {
      console.error('Radio playback loop failed; restarting playback shortly:', error);
      if (child) { try { child.kill('SIGTERM'); } catch {} child = null; }
      current = null;
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('content-security-policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'${STORAGE_ORIGIN ? ` ${STORAGE_ORIGIN}` : ''}; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`);
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('strict-transport-security', 'max-age=63072000; includeSubDomains');
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS', 'access-control-allow-headers': 'content-type,x-filename' }); return res.end(); }
  if (req.method === 'GET' && url.pathname === '/api/state') return sendState(res, req);
  if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'content-type':'text/plain' }); return res.end('ok'); }
  if (!storageReady && url.pathname.startsWith('/api/')) { res.writeHead(503, { 'content-type':'text/plain; charset=utf-8', 'retry-after':'60' }); return res.end('Station storage is temporarily unavailable. The server is retrying automatically.'); }
  if (!storageReady && url.pathname === '/stream.mp3') { res.writeHead(503, { 'content-type':'text/plain; charset=utf-8', 'retry-after':'60' }); return res.end('Station storage is temporarily unavailable.'); }
  if (req.method === 'GET' && url.pathname === '/listen.m3u') {
    const scheme = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const streamUrl = `${scheme}://${req.headers.host || 'localhost'}/stream.mp3`;
    res.writeHead(200, { 'content-type':'audio/x-mpegurl; charset=utf-8', 'content-disposition':'inline; filename="afterhours.m3u"', 'access-control-allow-origin':'*' }); return res.end(`#EXTM3U\n#EXTINF:-1,Afterhours Personal Radio\n${streamUrl}\n`);
  }
  const publicCommunityPost = req.method === 'POST' && /^\/api\/community\/(?:next|reshuffle|votes\/[\w-]+)$/.test(url.pathname);
  const uploadPath = req.method === 'POST' && ['/api/upload','/api/upload/sign','/api/upload/complete'].includes(url.pathname);
  const anonymousUpload = uploadPath && !req.headers.authorization;
  if (ADMIN_PASSWORD && req.method !== 'GET' && req.method !== 'HEAD' && !anonymousUpload && !publicCommunityPost) {
    const address = clientAddress(req); const now = Date.now();
    if (authAttempts.size > 10000) { for (const [ip, record] of authAttempts) if (Math.max(record.windowEnd || 0, record.lockedUntil || 0) <= now) authAttempts.delete(ip); await saveAuthAttempts().catch(error => console.warn(`Could not persist admin lockouts: ${error.message}`)); }
    const bucket = authAttempts.get(address) || { count: 0, windowEnd: 0, lockedUntil: 0 };
    if (bucket.lockedUntil > now) return rejectAdmin(res, 423, 'Admin controls are locked for this network address for 365 days after three incorrect passwords.', Math.ceil((bucket.lockedUntil - now) / 1000));
    if (bucket.windowEnd <= now) { bucket.count = 0; bucket.windowEnd = now + 365 * 24 * 60 * 60 * 1000; }
    const given = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    const expected = Buffer.from(ADMIN_PASSWORD);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      bucket.count++; if (bucket.count >= 3) bucket.lockedUntil = now + 365 * 24 * 60 * 60 * 1000; authAttempts.set(address, bucket); await saveAuthAttempts().catch(error => console.warn(`Could not persist admin lockout: ${error.message}`));
      if (bucket.lockedUntil) return rejectAdmin(res, 423, 'Admin controls are locked for this network address for 365 days.', 365 * 24 * 60 * 60);
      return rejectAdmin(res, 401, 'Enter the station admin password to manage this radio.');
    }
    authAttempts.delete(address); await saveAuthAttempts().catch(error => console.warn(`Could not persist admin lockouts: ${error.message}`));
  }
  if (req.method === 'GET' && url.pathname === '/stream.mp3') {
    res.writeHead(200, { 'content-type':'audio/mpeg', 'cache-control':'no-store, no-cache, must-revalidate', 'icy-name':'Afterhours Personal Radio', 'icy-description':'A personal shuffled music station', 'icy-br': '192', 'access-control-allow-origin':'*', 'connection':'keep-alive' });
    res.radioClientKey = clientKey(req); res.flushHeaders(); listeners.add(res); wakeStation(); res.on('close', () => listeners.delete(res)); return;
  }
  if (req.method === 'POST' && url.pathname === '/api/upload') {
    let reservation = null;
    const reservationId = String(req.headers['x-direct-upload-id'] || '');
    if (objectStore && /^[0-9a-f-]{36}$/i.test(reservationId)) {
      reservation = uploadSessions.get(reservationId) || null;
      try { if (!reservation) { const candidate = await readStoredJson(`upload-sessions/${reservationId}.json`, '', null); if (candidate?.id === reservationId) reservation = candidate; } }
      catch (error) { console.warn(`Could not validate upload fallback: ${error.message}`); }
      if (!reservation || reservation.expiresAt <= Date.now()) { uploadSessions.delete(reservationId); res.writeHead(403); return res.end('Upload fallback expired. Please select the song again.'); }
    }
    const uploaderName = reservation?.uploaderName || String(req.headers['x-uploader-name'] || '').trim();
    if (!/^[A-Za-z0-9]{3,8}$/.test(uploaderName)) { req.resume(); res.writeHead(400, { 'content-type':'text/plain; charset=utf-8' }); return res.end('Uploader name must be 3 to 8 letters or numbers.'); }
    let supplied = 'track.mp3'; try { supplied = decodeURIComponent(req.headers['x-filename'] || supplied); } catch {}
    const ext = path.extname(supplied).toLowerCase();
    if (!OK_EXT.has(ext)) { res.writeHead(415); return res.end('Use an audio file such as MP3, M4A, WAV, FLAC, OGG or AAC.'); }
    if (!reservation) {
      const quota = await consumeCommunityQuota(req, 'upload');
      if (!quota.allowed) { req.resume(); if (quota.retryAfter) res.setHeader('retry-after', String(quota.retryAfter)); res.writeHead(quota.status, { 'content-type':'text/plain; charset=utf-8' }); return res.end(quota.message); }
    }
    const id = reservation?.id || randomUUID(); const file = reservation?.file || `${id}${ext}`; const target = path.join(PENDING_DIR, file); let size = 0; let failed = false; let finished = false;
    const out = fs.createWriteStream(target, { flags: 'wx' });
    const failUpload = (status, message) => { if (finished) return; finished = true; try { fs.unlinkSync(target); } catch {} if (!res.destroyed) { res.writeHead(status); res.end(message); } };
    req.on('data', chunk => { size += chunk.length; if (size > MAX_REQUEST_UPLOAD && !failed) { failed = true; out.destroy(); req.resume(); } });
    req.on('error', () => { failed = true; out.destroy(); });
    out.on('error', () => { failed = true; });
    out.on('close', () => { if (failed && !finished) failUpload(size > MAX_REQUEST_UPLOAD ? 413 : 500, size > MAX_REQUEST_UPLOAD ? 'Upload limit exceeded.' : 'Could not save the uploaded file.'); });
    out.on('finish', async () => {
      if (failed) return failUpload(size > MAX_REQUEST_UPLOAD ? 413 : 500, size > MAX_REQUEST_UPLOAD ? 'Upload limit exceeded.' : 'Could not save the uploaded file.');
      if (size === 0) return failUpload(400, 'The file was empty.');
      if (reservation && size !== reservation.size) return failUpload(400, 'The uploaded file size changed. Please select the song again.');
      const t = { id, file, title: reservation?.title || safeTitle(supplied), uploaderName, addedAt: new Date().toISOString() };
      try {
        await storeAudio(`pending/${file}`, target);
        pending.push(t); await savePending();
        if (reservation) { uploadSessions.delete(reservation.id); await deleteAudio(`upload-sessions/${reservation.id}.json`).catch(() => {}); }
        finished = true;
        if (objectStore) { try { fs.unlinkSync(target); } catch {} }
      } catch (error) { pending = pending.filter(item => item.id !== id); await deleteAudio(`pending/${file}`).catch(() => {}); return failUpload(500, 'Could not store the request. Please try again.'); }
      res.writeHead(201, { 'content-type':'application/json', 'cache-control':'no-store' }); res.end(JSON.stringify({ ...publicTrack(t), status:'pending' }));
    });
    req.pipe(out); return;
  }
  if (req.method === 'POST' && url.pathname === '/api/upload/sign') {
    if (!objectStore) { res.writeHead(501); return res.end('Direct cloud upload is not configured.'); }
    try {
      const body = await readJsonBody(req);
      const uploaderName = String(body.uploaderName || '').trim();
      const supplied = String(body.fileName || '');
      const ext = path.extname(supplied).toLowerCase();
      const size = Number(body.size);
      if (!/^[A-Za-z0-9]{3,8}$/.test(uploaderName)) { res.writeHead(400); return res.end('Uploader name must be 3 to 8 letters or numbers.'); }
      if (!OK_EXT.has(ext)) { res.writeHead(415); return res.end('Use an audio file such as MP3, M4A, WAV, FLAC, OGG or AAC.'); }
      if (!Number.isSafeInteger(size) || size < 1 || size > MAX_REQUEST_UPLOAD) { res.writeHead(413); return res.end(`Each song must be between 1 byte and ${Math.floor(MAX_REQUEST_UPLOAD / (1024 * 1024))} MB.`); }
      const quota = await consumeCommunityQuota(req, 'upload');
      if (!quota.allowed) { if (quota.retryAfter) res.setHeader('retry-after', String(quota.retryAfter)); res.writeHead(quota.status, { 'content-type':'text/plain; charset=utf-8' }); return res.end(quota.message); }
      const id = randomUUID(); const file = `${id}${ext}`; const contentType = audioMimeType(file);
      const session = { id, file, title:safeTitle(supplied), uploaderName, size, contentType, expiresAt:Date.now() + 60 * 60 * 1000 };
      const url = await getSignedUrl(objectStore, new PutObjectCommand({ Bucket:STORAGE_BUCKET, Key:`pending/${file}`, ContentType:contentType }), { expiresIn:3600 });
      await objectStore.send(new PutObjectCommand({ Bucket:STORAGE_BUCKET, Key:`upload-sessions/${id}.json`, Body:JSON.stringify(session), ContentType:'application/json; charset=utf-8' }));
      uploadSessions.set(id, session);
      res.writeHead(200, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store' });
      return res.end(JSON.stringify({ uploadId:id, url, headers:{ 'Content-Type':contentType } }));
    } catch (error) { console.warn(`Could not prepare direct upload: ${error.message}`); if (!res.headersSent) { res.writeHead(400); res.end('Could not prepare direct upload.'); } }
  }
  if (req.method === 'POST' && url.pathname === '/api/upload/complete') {
    if (!objectStore) { res.writeHead(501); return res.end('Direct cloud upload is not configured.'); }
    let uploadId;
    try { ({ uploadId } = await readJsonBody(req)); } catch (error) { res.writeHead(400); return res.end(error.message); }
    if (typeof uploadId !== 'string' || !/^[0-9a-f-]{36}$/i.test(uploadId)) { res.writeHead(400); return res.end('Invalid upload ID.'); }
    const existing = pending.find(item => item.id === uploadId);
    if (existing) { res.writeHead(200, { 'content-type':'application/json' }); return res.end(JSON.stringify({ ...publicTrack(existing), status:'pending' })); }
    const sessionKey = `upload-sessions/${uploadId}.json`;
    let session;
    session = uploadSessions.get(uploadId) || null;
    try { if (!session) session = await readStoredJson(sessionKey, '', null); } catch (error) { console.warn(`Could not read upload session: ${error.message}`); res.writeHead(503); return res.end('Could not verify the upload. Please retry.'); }
    if (!session || session.id !== uploadId || session.expiresAt <= Date.now()) { res.writeHead(410); return res.end('Upload expired. Please select the song again.'); }
    try {
      const head = await objectStore.send(new HeadObjectCommand({ Bucket:STORAGE_BUCKET, Key:`pending/${session.file}` }));
      if (head.ContentLength !== session.size || head.ContentLength > MAX_REQUEST_UPLOAD) { await deleteAudio(`pending/${session.file}`); res.writeHead(400); return res.end('Uploaded file size did not match. Please retry.'); }
      const track = { id:session.id, file:session.file, title:session.title, uploaderName:session.uploaderName, addedAt:new Date().toISOString() };
      pending.push(track);
      try { await savePending(); } catch (error) { pending = pending.filter(item => item.id !== track.id); throw error; }
      uploadSessions.delete(uploadId);
      await deleteAudio(sessionKey).catch(() => {});
      res.writeHead(201, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store' });
      return res.end(JSON.stringify({ ...publicTrack(track), status:'pending' }));
    } catch (error) { console.warn(`Could not finish direct upload: ${error.message}`); res.writeHead(500); return res.end('Could not finish storing the request. Please retry.'); }
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/session') return sendState(res, req);
  if (req.method === 'POST' && url.pathname === '/api/community/next') {
    let body = ''; req.setEncoding('utf8'); req.on('data', chunk => { body += chunk; if (body.length > 10000) req.destroy(); });
    req.on('end', async () => { try { const { id } = JSON.parse(body); const result = await createCommunityProposal('next', id, req); if (result.status) { if (result.retryAfter) res.setHeader('retry-after', String(result.retryAfter)); res.writeHead(result.status, { 'content-type':'text/plain; charset=utf-8' }); return res.end(result.message); } return sendState(res, req); } catch { res.writeHead(400); return res.end('Choose a song from the station library.'); } }); return;
  }
  if (req.method === 'POST' && url.pathname === '/api/community/reshuffle') {
    const result = await createCommunityProposal('reshuffle', null, req); if (result.status) { res.writeHead(result.status, { 'content-type':'text/plain; charset=utf-8' }); return res.end(result.message); } return sendState(res, req);
  }
  const communityVoteMatch = url.pathname.match(/^\/api\/community\/votes\/([\w-]+)$/);
  if (req.method === 'POST' && communityVoteMatch) {
    let body = ''; req.setEncoding('utf8'); req.on('data', chunk => { body += chunk; if (body.length > 10000) req.destroy(); });
    req.on('end', () => { try { const { approve } = JSON.parse(body); if (typeof approve !== 'boolean') throw new Error(); const result = castCommunityVote(communityVoteMatch[1], approve, req); if (result.status) { res.writeHead(result.status, { 'content-type':'text/plain; charset=utf-8' }); return res.end(result.message); } return sendState(res, req); } catch { res.writeHead(400); return res.end('Vote must be true or false.'); } }); return;
  }
  const previewIssueMatch = url.pathname.match(/^\/api\/(pending|tracks)\/([\w-]+)\/preview$/);
  if (req.method === 'POST' && previewIssueMatch) {
    const [, collection, id] = previewIssueMatch; const items = collection === 'pending' ? pending : tracks; const track = items.find(item => item.id === id); if (!track) { res.writeHead(404); return res.end(collection === 'pending' ? 'Pending request not found.' : 'Library track not found.'); }
    const now = Date.now(); for (const [token, record] of previewTokens) if (record.expiresAt <= now) previewTokens.delete(token);
    const token = randomUUID(); previewTokens.set(token, { id:track.id, collection, expiresAt:now + 10 * 60 * 1000 });
    res.writeHead(200, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store' }); return res.end(JSON.stringify({ url:`/api/${collection}/${track.id}/preview/${token}` }));
  }
  const previewPlayMatch = url.pathname.match(/^\/api\/(pending|tracks)\/([\w-]+)\/preview\/([\w-]+)$/);
  if (req.method === 'GET' && previewPlayMatch) {
    const [, collection, id, token] = previewPlayMatch; const grant = previewTokens.get(token);
    if (!grant || grant.id !== id || grant.collection !== collection || grant.expiresAt <= Date.now()) { previewTokens.delete(token); res.writeHead(403, { 'cache-control':'no-store' }); return res.end('Preview link expired. Sign in and request a new preview.'); }
    const items = collection === 'pending' ? pending : tracks; const track = items.find(item => item.id === id); if (!track) { res.writeHead(404); return res.end('Track not found.'); }
    let file; let size; try { file = await ensureAudioFile(track, collection); size = fs.statSync(file).size; } catch { res.writeHead(404); return res.end('Preview file not found.'); }
    const baseHeaders = { 'content-type':audioMimeType(track.file), 'cache-control':'private, no-store', 'accept-ranges':'bytes', 'x-content-type-options':'nosniff', 'content-disposition':'inline; filename="song-preview"' };
    if (objectStore) res.on('close', () => { try { fs.unlinkSync(file); } catch {} });
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2])) { res.writeHead(416, { ...baseHeaders, 'content-range':`bytes */${size}` }); return res.end(); }
      let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2])); let end = match[2] && match[1] ? Number(match[2]) : size - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) { res.writeHead(416, { ...baseHeaders, 'content-range':`bytes */${size}` }); return res.end(); }
      end = Math.min(end, size - 1); res.writeHead(206, { ...baseHeaders, 'content-length':end - start + 1, 'content-range':`bytes ${start}-${end}/${size}` }); return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...baseHeaders, 'content-length':size }); return fs.createReadStream(file).pipe(res);
  }
  if (req.method === 'POST' && url.pathname === '/api/pending/approve-all') {
    const ids = pending.map(track => track.id);
    const summary = await withApprovalLock(() => approvePendingBatch(ids));
    res.writeHead(200, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store' });
    return res.end(JSON.stringify({ ...state(req), approvalSummary:summary }));
  }
  const approveMatch = url.pathname.match(/^\/api\/pending\/([\w-]+)\/approve$/);
  if (req.method === 'POST' && approveMatch) {
    const track = pending.find(item => item.id === approveMatch[1]); if (!track) { res.writeHead(404); return res.end('Pending request not found.'); }
    const summary = await withApprovalLock(() => approvePendingBatch([track.id]));
    if (!summary.approved) { res.writeHead(500, { 'content-type':'text/plain; charset=utf-8' }); return res.end(summary.failed[0]?.reason || 'Could not approve the song.'); }
    return sendState(res, req);
  }
  const pendingDeleteMatch = url.pathname.match(/^\/api\/pending\/([\w-]+)$/);
  if (req.method === 'DELETE' && pendingDeleteMatch) {
    const t = pending.find(item => item.id === pendingDeleteMatch[1]); if (!t) { res.writeHead(404); return res.end('Pending request not found.'); }
    const previousPending = pending; pending = pending.filter(item => item.id !== t.id);
    try { await savePending(); } catch { pending = previousPending; res.writeHead(500); return res.end('Could not update the request list.'); }
    await deleteAudio(`pending/${t.file}`).catch(error => console.warn(`Could not remove the deleted request object: ${error.message}`));
    try { fs.unlinkSync(path.join(PENDING_DIR, t.file)); } catch {} return sendState(res, req);
  }
  if (req.method === 'POST' && url.pathname === '/api/skip') {
    if (!forcedNextId) { refillQueue(); forcedNextId = queue[0] || null; }
    if (stationStopped) { stationStopped = false; current = null; pausedSeconds = 0; if (stoppedResolve) { const resolve = stoppedResolve; stoppedResolve = null; resolve(); } }
    else if (child) { skipRequested = true; child.kill('SIGTERM'); }
    res.writeHead(202); return res.end();
  }
  if (req.method === 'POST' && url.pathname === '/api/station/stop') {
    stationStopped = true;
    if (child) { pauseRequested = true; pausedSeconds += Math.max(0, (Date.now() - childStartedAt) / 1000); child.kill('SIGTERM'); }
    wakeStation();
    res.writeHead(202); return res.end();
  }
  if (req.method === 'POST' && url.pathname === '/api/station/start') {
    stationStopped = false; if (stoppedResolve) { const resolve = stoppedResolve; stoppedResolve = null; resolve(); } wakeStation();
    res.writeHead(202); return res.end();
  }
  if (req.method === 'POST' && url.pathname === '/api/queue') {
    let body = ''; req.setEncoding('utf8'); req.on('data', c => { body += c; if (body.length > 2_000_000) req.destroy(); });
    req.on('end', () => { try { const ids = JSON.parse(body); if (!Array.isArray(ids)) throw new Error(); const prior = new Set(queue); const unique = [...new Set(ids)].filter(id => id !== current?.id && tracks.some(t => t.id === id)); for (const id of unique) if (!prior.has(id)) manualQueue.add(id); for (const id of prior) if (!unique.includes(id)) manualQueue.delete(id); queue = unique; refillQueue(); sendState(res, req); } catch { res.writeHead(400); res.end('Expected an array of track IDs.'); } }); return;
  }
  if (req.method === 'POST' && url.pathname === '/api/queue/reshuffle') { reshuffleQueue(); return sendState(res, req); }
  if (req.method === 'POST' && url.pathname === '/api/queue/next') {
    let body = ''; req.setEncoding('utf8'); req.on('data', c => body += c); req.on('end', () => { try { const { id } = JSON.parse(body); if (!enqueue(id, 0)) throw new Error(); sendState(res, req); } catch { res.writeHead(400); res.end('Choose a track from the library.'); } }); return;
  }
  const deleteMatch = url.pathname.match(/^\/api\/tracks\/([\w-]+)$/);
  if (req.method === 'DELETE' && deleteMatch) {
    const t = tracks.find(item => item.id === deleteMatch[1]); if (!t) { res.writeHead(404); return res.end(); }
    if (current?.id === t.id) { if (child) { skipRequested = true; child.kill('SIGTERM'); } current = null; pausedSeconds = 0; pauseRequested = false; }
    const previousTracks = tracks; tracks = tracks.filter(item => item.id !== t.id);
    try { await saveCatalog(); } catch { tracks = previousTracks; res.writeHead(500); return res.end('Could not update the station library.'); }
    await deleteAudio(`music/${t.file}`).catch(error => console.warn(`Could not remove the deleted song object: ${error.message}`));
    queue = queue.filter(id => id !== t.id); if (forcedNextId === t.id) forcedNextId = null; manualQueue.delete(t.id); playedCycle.delete(t.id); try { fs.unlinkSync(path.join(MUSIC_DIR, t.file)); } catch {} refillQueue(); return sendState(res, req);
  }
  if (req.method === 'GET') {
    let pathname; try { pathname = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end('Bad path'); }
    if (pathname.includes('\0')) { res.writeHead(400); return res.end('Bad path'); }
    const file = path.resolve(__dirname, 'public', `.${pathname}`);
    if (!file.startsWith(path.resolve(__dirname, 'public') + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => { if (err) { res.writeHead(404); return res.end('Not found'); } res.writeHead(200, { 'content-type':mimeType(file), 'cache-control':'no-cache' }); res.end(data); }); return;
  }
  res.writeHead(404); res.end('Not found');
});
async function initializeWithRetry() {
  let delay = 30_000;
  while (!storageReady) {
    try {
      await initializePersistence();
      // Render can stop a free instance while idle. Every fresh process starts a
      // new randomized cycle and resumes the station without requiring admin action.
      stationStopped = false;
      current = null;
      queue = [];
      forcedNextId = null;
      manualQueue.clear();
      playedCycle.clear();
      lastPlayedId = null;
      refillQueue();
      storageReady = true;
      storageError = '';
      superviseRadio();
      console.log('Station storage initialized; radio playback started.');
    } catch (error) {
      storageError = 'Backblaze storage is temporarily unavailable. The station is retrying automatically.';
      console.error(`Could not initialize station storage; retrying in ${Math.round(delay / 1000)}s: ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 15 * 60_000);
    }
  }
}
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Afterhours radio web server listening on ${PORT}; waiting for storage initialization.`);
  initializeWithRetry();
});
if (!ADMIN_PASSWORD) console.warn('RADIO_ADMIN_PASSWORD is unset: station controls are open to anyone who can reach this server.');
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (child) child.kill('SIGTERM'); server.close(() => process.exit(0)); });
