// Short "commercial" videos for the Etsy 3D-print listings.
//
// For each listing, the main product photo plus a product-commercial prompt
// go to Google's Gemini Omni video model, which animates it into a short clip.
// ffmpeg then turns that clip into the finished pieces:
//
//   <format>.mp4       the clip with a title lower-third and a Demori Studios
//                      end card (price, colors, "Find it on Etsy"): what goes
//                      on the Etsy listing (sound stripped, as Etsy does
//                      anyway) and, as the vertical cut, on social media.
//   <format>-clip.mp4  the bare clip, muted: what plays on this site's listing
//                      cards, which already show the title and price.
//
// Formats are landscape (16:9) and vertical (9:16, for Reels/TikTok/Shorts).
// Each is a separate, paid generation, so jobs only ever start from an admin's
// explicit request, run one at a time (ffmpeg on this server's old CPU is
// slow), are capped per day, and are never retried automatically.
//
// State lives in storage/commercials/index.json; the videos sit beside it and,
// when R2 is configured, are also uploaded to the bucket so the site streams
// them from the CDN rather than from this server.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const etsy = require('./etsy');
const etsySeller = require('./etsy-seller');
const r2 = require('../scripts/r2');

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const storageDir = path.join(__dirname, '../storage/commercials');
const indexFile = path.join(storageDir, 'index.json');

const FORMATS = {
  landscape: { label: 'Landscape 16:9', aspectRatio: '16:9', width: 1280, height: 720 },
  vertical: { label: 'Vertical 9:16', aspectRatio: '9:16', width: 720, height: 1280 }
};
// Google's published estimates for gemini-omni-1.2-flash, per second of video.
const PRICE_PER_SECOND = { '360p': 0.023, '720p': 0.07, '1080p': 0.104 };
const END_CARD_SECONDS = 3;
const FADE_SECONDS = 0.5;
const GENERATION_TIMEOUT_MS = 15 * 60 * 1000;
const POLL_INTERVAL_MS = 10 * 1000;
const ACTIVE_STATES = ['queued', 'generating', 'finishing'];

// Brand colours from the site: the dark footer green and its cream text.
const CARD_BACKGROUND = '0x232f2a';
const CARD_TEXT = '0xf1ede3';
const CARD_MUTED = '0xb9c0b4';

const FONT_CANDIDATES = {
  serif: ['/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf', 'C:/Windows/Fonts/georgia.ttf'],
  bold: ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 'C:/Windows/Fonts/arialbd.ttf'],
  sans: ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'C:/Windows/Fonts/arial.ttf']
};

class CommercialInputError extends Error {}

function config() {
  const resolution = PRICE_PER_SECOND[process.env.COMMERCIAL_RESOLUTION] ? process.env.COMMERCIAL_RESOLUTION : '720p';
  // The AI clip plus the end card must fit Etsy's 15-second listing-video limit.
  const clipSeconds = Math.min(12, Math.max(3, Math.round(Number(process.env.COMMERCIAL_CLIP_SECONDS) || 8)));
  return {
    apiKey: String(process.env.GEMINI_API_KEY || '').trim(),
    model: String(process.env.COMMERCIAL_MODEL || 'gemini-omni-1.2-flash').trim(),
    resolution,
    clipSeconds,
    dailyLimit: Math.max(0, Math.round(Number(process.env.COMMERCIAL_DAILY_LIMIT ?? 10))),
    costPerVideo: Math.round(clipSeconds * PRICE_PER_SECOND[resolution] * 100) / 100,
    ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
    ffprobe: process.env.FFPROBE_PATH || 'ffprobe'
  };
}

// --- state ----------------------------------------------------------------

function readIndex() {
  try {
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    return { listings: index.listings || {}, usage: index.usage || {} };
  } catch {
    return { listings: {}, usage: {} };
  }
}

function writeIndex(index) {
  fs.mkdirSync(storageDir, { recursive: true });
  const tempFile = `${indexFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  fs.renameSync(tempFile, indexFile);
}

function updateEntry(listingId, change) {
  const index = readIndex();
  const entry = index.listings[listingId] || { listingId, formats: {}, showOnSite: false };
  index.listings[listingId] = { ...entry, ...change(entry), updatedAt: new Date().toISOString() };
  writeIndex(index);
  return index.listings[listingId];
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

// A restart mid-job loses the in-memory queue. Those jobs are marked failed
// rather than resumed: resuming would spend money nobody just asked to spend.
(function recoverInterruptedJobs() {
  const index = readIndex();
  let changed = false;
  for (const entry of Object.values(index.listings)) {
    if (ACTIVE_STATES.includes(entry.status)) {
      entry.status = 'failed';
      entry.error = 'Interrupted by a server restart. Generate it again.';
      changed = true;
    }
  }
  if (changed) writeIndex(index);
})();

// --- helpers --------------------------------------------------------------

function fontFile(kind) {
  const found = FONT_CANDIDATES[kind].find(file => fs.existsSync(file));
  if (!found) throw new Error(`No ${kind} font found for the end card (looked for ${FONT_CANDIDATES[kind].join(', ')}).`);
  return found;
}

// A path as an ffmpeg filter option value: forward slashes, colons escaped,
// quoted (Windows drive letters otherwise read as option separators).
function filterPath(file) {
  return `'${file.replace(/\\/g, '/').replace(/:/g, '\\:')}'`;
}

function run(command, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    const out = [];
    let err = '';
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-4000); });
    child.on('error', error => reject(new Error(`${path.basename(command)} could not start: ${error.message}`)));
    child.on('close', code => {
      if (code === 0) return resolve(Buffer.concat(out));
      reject(new Error(`${path.basename(command)} failed (exit ${code}): ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
    if (input) child.stdin.end(input); else child.stdin.end();
  });
}

async function probe(file) {
  const { ffprobe } = config();
  const json = JSON.parse((await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file])).toString());
  return {
    duration: Number(json.format?.duration) || 0,
    hasAudio: (json.streams || []).some(stream => stream.codec_type === 'audio')
  };
}

// Greedy word wrap for the end card; drawtext has no wrapping of its own.
function wrap(text, width, maxLines) {
  const lines = [];
  let line = '';
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (line && `${line} ${word}`.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = `${lines[maxLines - 1].replace(/[\s,.;:-]+\S*$/, '')}…`;
  }
  return lines.join('\n');
}

function formatPrice(listing) {
  if (listing.price === null) return '';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: listing.currency || 'USD' }).format(listing.price);
}

// --- Etsy listing data ----------------------------------------------------

async function fetchListing(listingId) {
  const settings = etsy.config();
  if (!settings) throw new Error('Etsy is not configured.');
  const response = await fetch(`${etsy.API_BASE}/listings/${listingId}?includes=Images`, {
    headers: { 'x-api-key': settings.apiKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000)
  });
  if (response.status === 404) throw new CommercialInputError('That Etsy listing no longer exists.');
  if (!response.ok) throw new Error(`Etsy returned ${response.status} for the listing.`);
  const listing = await response.json();
  const image = [...(listing.images || [])].sort((a, b) => (a.rank || 0) - (b.rank || 0))[0];
  if (!image) throw new CommercialInputError('This listing has no photo to animate.');
  return {
    id: String(listing.listing_id),
    title: etsy.decodeEntities(listing.title),
    description: etsy.decodeEntities(listing.description || ''),
    price: listing.price ? listing.price.amount / listing.price.divisor : null,
    currency: listing.price?.currency_code || 'USD',
    url: listing.url,
    imageUrl: image.url_fullxfull || image.url_570xN
  };
}

// The photo, as a JPEG no larger than the video, which is all the model needs.
// ffmpeg rather than sharp: sharp's prebuilt binary crashes on this server's CPU.
async function preparePhoto(imageUrl, workDir) {
  const response = await fetch(imageUrl, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Could not download the listing photo (${response.status}).`);
  const original = path.join(workDir, 'photo-original');
  fs.writeFileSync(original, Buffer.from(await response.arrayBuffer()));
  const photo = path.join(workDir, 'photo.jpg');
  await run(config().ffmpeg, ['-y', '-v', 'error', '-i', original, '-vf', "scale='min(1280,iw)':-2", '-q:v', '3', '-frames:v', '1', photo]);
  return photo;
}

// --- generation -----------------------------------------------------------

function buildPrompt(listing, format, direction) {
  const summary = listing.description.replace(/\s+/g, ' ').slice(0, 300);
  return [
    `A short, polished product commercial for the item in this photo: "${listing.title}".`,
    summary && `About the product: ${summary}`,
    'It is a 3D-printed item made to order. Keep the product exactly as it appears in the photo: the same shape, colour, proportions and details.',
    'Do not add, remove or change any part of the product.',
    'Show it in a clean, bright, realistic setting where it would actually be used, in soft natural light.',
    'Smooth, cinematic camera movement: a slow push-in and a gentle orbit that shows off its shape.',
    'Upbeat modern instrumental music. No voiceover, no dialogue, no people speaking.',
    'Do not show any text, captions, logos, labels, prices or watermarks.',
    format === 'vertical' ? 'Frame it for a vertical phone screen, with the product centred.' : 'Frame it for a widescreen video, with the product centred.',
    direction && `Creative direction: ${direction}`
  ].filter(Boolean).join(' ');
}

// The model's video, wherever this response shape keeps it: inline base64 or
// a file URI, under an output/steps/content structure. Searched for rather
// than read from one fixed path so a reshuffled response still works.
function findVideo(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  const mime = node.mime_type || node.mimeType || '';
  if (String(mime).startsWith('video/') || node.type === 'video') {
    if (typeof node.data === 'string' && node.data.length > 1000) return { data: node.data };
    if (typeof node.uri === 'string') return { uri: node.uri };
  }
  for (const value of Array.isArray(node) ? node : Object.values(node)) {
    const found = findVideo(value, depth + 1);
    if (found) return found;
  }
  return null;
}

async function omniRequest(method, url, body) {
  const { apiKey } = config();
  const response = await fetch(url, {
    method,
    headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(GENERATION_TIMEOUT_MS)
  });
  const text = await response.text();
  let payload = {};
  try { payload = JSON.parse(text); } catch {}
  if (!response.ok) {
    const reason = payload.error?.message || text.trim().slice(0, 300) || `HTTP ${response.status}`;
    throw new Error(`Gemini rejected the request (${response.status}): ${reason}`);
  }
  return payload;
}

async function downloadVideo(uri) {
  const { apiKey } = config();
  // A Files API resource ("files/abc" or its full URL) is fetched with :download.
  const fileName = uri.match(/(files\/[^/?:]+)/)?.[1];
  const url = /^https?:/.test(uri) && !fileName ? uri : `${API_BASE}/${fileName}:download?alt=media`;
  const deadline = Date.now() + GENERATION_TIMEOUT_MS;
  for (;;) {
    const response = await fetch(url, { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(120000) });
    if (response.ok) return Buffer.from(await response.arrayBuffer());
    // A file that is still processing answers 4xx until it becomes ACTIVE.
    if (!fileName || Date.now() > deadline || response.status >= 500) {
      throw new Error(`Could not download the generated video (${response.status}).`);
    }
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

async function generateClip(photoFile, prompt, format) {
  const { model, resolution, clipSeconds } = config();
  let interaction = await omniRequest('POST', `${API_BASE}/interactions`, {
    model,
    input: [
      { type: 'image', data: fs.readFileSync(photoFile).toString('base64'), mime_type: 'image/jpeg' },
      { type: 'text', text: prompt }
    ],
    response_format: { type: 'video', aspect_ratio: FORMATS[format].aspectRatio, resolution, duration: `${clipSeconds}s` }
  });

  // Usually the video comes back on the request itself; if the interaction is
  // still running, poll it until the video appears.
  const deadline = Date.now() + GENERATION_TIMEOUT_MS;
  let video = findVideo(interaction);
  while (!video) {
    const status = String(interaction.status || interaction.state || '').toLowerCase();
    if (/fail|cancel|error/.test(status)) throw new Error(`Video generation ${status}: ${interaction.error?.message || 'no reason given'}`);
    if (!interaction.id && !interaction.name) throw new Error('Gemini returned no video and no job to wait for.');
    if (Date.now() > deadline) throw new Error('Video generation timed out after 15 minutes.');
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    const id = String(interaction.id || interaction.name).replace(/^interactions\//, '');
    interaction = await omniRequest('GET', `${API_BASE}/interactions/${id}`);
    video = findVideo(interaction);
  }
  return video.data ? Buffer.from(video.data, 'base64') : downloadVideo(video.uri);
}

// --- editing --------------------------------------------------------------

// Writes the finished commercial and the bare site clip for one format.
async function edit({ clipFile, photoFile, listing, colorCount, format, workDir }) {
  const { ffmpeg } = config();
  const { width: W, height: H } = FORMATS[format];
  const vertical = format === 'vertical';
  const { duration: clipDuration, hasAudio } = await probe(clipFile);
  if (!clipDuration) throw new Error('The generated video is empty.');
  const total = clipDuration + END_CARD_SECONDS - FADE_SECONDS;

  const textFile = (name, text) => {
    const file = path.join(workDir, `${name}.txt`);
    fs.writeFileSync(file, text, 'utf8');
    return filterPath(file);
  };
  const serif = filterPath(fontFile('serif'));
  const bold = filterPath(fontFile('bold'));
  const sans = filterPath(fontFile('sans'));
  const price = formatPrice(listing);
  const details = [price, colorCount > 1 ? `${colorCount} colors` : '', 'Made to order'].filter(Boolean).join('  ·  ');

  // Bottom-left lower third on the clip, fading in after a beat.
  const lower = textFile('lower', wrap(listing.title, vertical ? 24 : 40, 2));
  const fadeIn = "'if(lt(t,1),0,min(1,(t-1)/0.6))'";
  const mainFilters = [
    `scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`, 'setsar=1', 'fps=30', 'format=yuv420p',
    `drawtext=fontfile=${serif}:textfile=${lower}:fontsize=${vertical ? 40 : 36}:fontcolor=white:line_spacing=8` +
      `:box=1:boxcolor=0x000000@0.45:boxborderw=18:x=${vertical ? 48 : 56}:y=h-text_h-${vertical ? 200 : 64}:alpha=${fadeIn}`
  ].join(',');

  // End card: the product photo beside (landscape) or above (vertical) the
  // title, details, and a call to action, on the site's dark green.
  const photoBox = vertical ? 560 : 520;
  const textX = vertical ? 64 : 640;
  let y = vertical ? 640 : 150;
  const cardText = [];
  const line = (file, font, size, color, gap) => {
    cardText.push(`drawtext=fontfile=${font}:textfile=${file}:fontsize=${size}:fontcolor=${color}:line_spacing=10:x=${textX}:y=${y}`);
    y += gap;
  };
  line(textFile('brand', 'DEMORI STUDIOS'), bold, 22, CARD_MUTED, 50);
  const titleText = wrap(listing.title, vertical ? 26 : 24, 3);
  line(textFile('title', titleText), serif, vertical ? 48 : 44, CARD_TEXT, (titleText.split('\n').length * (vertical ? 58 : 54)) + 24);
  line(textFile('details', details), sans, vertical ? 30 : 28, CARD_MUTED, vertical ? 90 : 80);
  cardText.push(`drawtext=fontfile=${bold}:textfile=${textFile('cta', 'Find it on Etsy')}:fontsize=${vertical ? 34 : 30}:fontcolor=${CARD_BACKGROUND}` +
    `:box=1:boxcolor=${CARD_TEXT}:boxborderw=20:x=${textX + 20}:y=${y + 20}`);

  const cardFilters = [
    `[2:v]scale=${photoBox}:${photoBox}:force_original_aspect_ratio=decrease,setsar=1[photo]`,
    `[1:v][photo]overlay=x=${vertical ? '(W-w)/2' : 72}:y=${vertical ? 'max(60\\,560-h)' : '(H-h)/2'},${cardText.join(',')},fps=30,format=yuv420p[card]`
  ];
  const audio = hasAudio
    ? `[0:a]aformat=sample_rates=48000:channel_layouts=stereo,afade=t=out:st=${Math.max(0, clipDuration - 1)}:d=1,apad=whole_dur=${total}[a]`
    : `[3:a]atrim=0:${total}[a]`;

  const finished = path.join(workDir, `${format}.mp4`);
  await run(ffmpeg, [
    '-y', '-v', 'error',
    '-i', clipFile,
    '-f', 'lavfi', '-t', String(END_CARD_SECONDS), '-i', `color=c=${CARD_BACKGROUND}:s=${W}x${H}:r=30`,
    '-loop', '1', '-t', String(END_CARD_SECONDS), '-i', photoFile,
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-filter_complex', [
      `[0:v]${mainFilters}[main]`,
      ...cardFilters,
      `[main][card]xfade=transition=fade:duration=${FADE_SECONDS}:offset=${clipDuration - FADE_SECONDS}[v]`,
      audio
    ].join(';'),
    '-map', '[v]', '-map', '[a]', '-t', String(total),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
    finished
  ]);

  // The site's cards loop the clip silently, so it carries no audio track.
  const siteClip = path.join(workDir, `${format}-clip.mp4`);
  await run(ffmpeg, [
    '-y', '-v', 'error', '-i', clipFile,
    '-vf', `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=30,format=yuv420p`,
    '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-movflags', '+faststart', siteClip
  ]);
  return { finished, siteClip, duration: Math.round(total * 10) / 10 };
}

// Keeps a file beside the index and, when the bucket is set up, publishes it
// there too; returns the URL the browser should use for it.
async function publish(listingId, file, stamp) {
  const name = `${path.basename(file, '.mp4')}-${stamp}.mp4`;
  const dir = path.join(storageDir, listingId);
  fs.mkdirSync(dir, { recursive: true });
  const kept = path.join(dir, name);
  fs.copyFileSync(file, kept);
  if (r2.isR2Configured() && r2.isCdnEnabled()) {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const key = `commercials/${listingId}/${name}`;
    await r2.createR2Client().send(new PutObjectCommand({
      Bucket: r2.config.bucket, Key: key, Body: fs.readFileSync(kept), ContentType: 'video/mp4', CacheControl: 'public, max-age=31536000, immutable'
    }));
    return { file: name, url: r2.toPublicUrl(key) };
  }
  return { file: name, url: `/api/commercial-videos/${listingId}/${name}` };
}

// --- queue ----------------------------------------------------------------

const queue = [];
let running = false;

async function runJob({ listingId, formats, direction }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'demori-commercial-'));
  try {
    const listing = await fetchListing(listingId);
    const colorCount = await etsySeller.listingColorCount(listingId).catch(() => 0);
    const photoFile = await preparePhoto(listing.imageUrl, workDir);
    for (const format of formats) {
      updateEntry(listingId, () => ({ status: 'generating', stage: `Generating the ${FORMATS[format].label.toLowerCase()} video` }));
      const clipFile = path.join(workDir, `${format}-raw.mp4`);
      fs.writeFileSync(clipFile, await generateClip(photoFile, buildPrompt(listing, format, direction), format));

      updateEntry(listingId, () => ({ status: 'finishing', stage: `Adding the end card to the ${FORMATS[format].label.toLowerCase()} video` }));
      const { finished, siteClip, duration } = await edit({ clipFile, photoFile, listing, colorCount, format, workDir });
      const stamp = Date.now().toString(36);
      const video = await publish(listingId, finished, stamp);
      const clip = await publish(listingId, siteClip, stamp);
      updateEntry(listingId, entry => ({
        formats: { ...entry.formats, [format]: { ...video, clipUrl: clip.url, clipFile: clip.file, duration, createdAt: new Date().toISOString() } }
      }));
    }
    updateEntry(listingId, () => ({ status: 'ready', stage: '', error: '' }));
  } catch (error) {
    console.error(`Commercial for listing ${listingId} failed.`, error.message || error);
    updateEntry(listingId, () => ({ status: 'failed', stage: '', error: error.message || 'Video generation failed.' }));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (queue.length) await runJob(queue.shift());
  } finally {
    running = false;
  }
}

function start(listingId, input = {}) {
  const settings = config();
  if (!settings.apiKey) throw new CommercialInputError('Add GEMINI_API_KEY to the server .env to generate commercials.');
  const id = String(listingId || '');
  if (!/^\d+$/.test(id)) throw new CommercialInputError('Listing ID is invalid.');
  const formats = [...new Set(Array.isArray(input.formats) ? input.formats : [])].filter(format => FORMATS[format]);
  if (!formats.length) throw new CommercialInputError('Choose at least one format.');
  const direction = String(input.direction || '').trim().slice(0, 300);

  const index = readIndex();
  if (ACTIVE_STATES.includes(index.listings[id]?.status)) throw new CommercialInputError('A commercial for this listing is already being made.');
  const used = index.usage[today()] || 0;
  if (used + formats.length > settings.dailyLimit) {
    throw new CommercialInputError(`That would pass today's limit of ${settings.dailyLimit} videos (${used} made so far). Raise COMMERCIAL_DAILY_LIMIT to allow more.`);
  }
  // Counted when queued, not when finished: a failed generation is still billed.
  index.usage = { [today()]: used + formats.length };
  writeIndex(index);

  const entry = updateEntry(id, () => ({ status: 'queued', stage: 'Waiting for the previous video to finish', error: '', direction, requestedFormats: formats }));
  queue.push({ listingId: id, formats, direction });
  void drain();
  return entry;
}

// --- admin view & actions ---------------------------------------------------

async function overview() {
  const settings = config();
  const index = readIndex();
  let listings = [];
  let listingsError = '';
  try {
    listings = await etsy.getListings();
  } catch (error) {
    listingsError = error.message || 'Etsy listings are unavailable.';
  }
  return {
    configured: Boolean(settings.apiKey),
    model: settings.model,
    resolution: settings.resolution,
    clipSeconds: settings.clipSeconds,
    costPerVideo: settings.costPerVideo,
    dailyLimit: settings.dailyLimit,
    usedToday: index.usage[today()] || 0,
    formats: Object.entries(FORMATS).map(([id, format]) => ({ id, label: format.label })),
    listingsError,
    listings: listings.map(listing => ({ ...listing, commercial: index.listings[listing.id] || null }))
  };
}

// Uploads the finished landscape commercial (or the vertical one, if that's
// all there is) to the Etsy listing, replacing the video this tool put there
// before. Videos the shop added itself are left alone.
async function attachToEtsy(listingId) {
  const entry = readIndex().listings[String(listingId)];
  const format = entry?.formats?.landscape ? 'landscape' : entry?.formats?.vertical ? 'vertical' : null;
  if (!format) throw new CommercialInputError('Generate a commercial for this listing first.');
  const source = path.join(storageDir, String(listingId), entry.formats[format].file);
  if (!fs.existsSync(source)) throw new CommercialInputError('The video file is missing on the server. Generate it again.');

  // Etsy plays listing videos silently and removes the sound itself; stripping
  // it here keeps the upload small and the result predictable.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'demori-etsy-video-'));
  try {
    const silent = path.join(workDir, 'etsy.mp4');
    await run(config().ffmpeg, ['-y', '-v', 'error', '-i', source, '-c:v', 'copy', '-an', '-movflags', '+faststart', silent]);
    const video = await etsySeller.uploadListingVideo(String(listingId), fs.readFileSync(silent), `demori-commercial-${listingId}.mp4`, entry.etsyVideoId);
    return updateEntry(String(listingId), () => ({ etsyVideoId: video.videoId, etsyVideoState: video.state, attachedAt: new Date().toISOString(), attachedFormat: format }));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function setShowOnSite(listingId, show) {
  const entry = readIndex().listings[String(listingId)];
  if (show && !entry?.formats?.landscape && !entry?.formats?.vertical) throw new CommercialInputError('Generate a commercial for this listing first.');
  const updated = updateEntry(String(listingId), () => ({ showOnSite: Boolean(show) }));
  return updated;
}

// The muted clip each listing card on the site should play, by listing ID.
function siteVideos() {
  const videos = {};
  for (const [id, entry] of Object.entries(readIndex().listings)) {
    const format = entry.formats?.landscape || entry.formats?.vertical;
    if (entry.showOnSite && format?.clipUrl) videos[id] = format.clipUrl;
  }
  return videos;
}

// Where /api/commercial-videos/<listing>/<file> is served from when R2 isn't in use.
function videoFile(listingId, name) {
  if (!/^\d+$/.test(String(listingId)) || !/^[\w-]+\.mp4$/.test(String(name))) return null;
  const file = path.join(storageDir, String(listingId), String(name));
  return fs.existsSync(file) ? file : null;
}

module.exports = {
  CommercialInputError, FORMATS, config, overview, start, attachToEtsy, setShowOnSite, siteVideos, videoFile,
  // Exposed for the offline pipeline test.
  _internal: { buildPrompt, edit, findVideo, wrap }
};
