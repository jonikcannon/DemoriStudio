require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const Stripe = require('stripe');
const { google } = require('googleapis');
const nodemailer = require('nodemailer');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const app = express();
const port = process.env.PORT || 3000;
const origin = process.env.CLIENT_ORIGIN || 'http://localhost:6200';
const stripe = process.env.STRIPE_SECRET_KEY ? Stripe(process.env.STRIPE_SECRET_KEY) : null;

const uploadsDir = path.join(__dirname, '../storage/uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
// Clean masters of watermarked product uploads. Deliberately a sibling of
// uploads/, never inside it: /uploads is served publicly as static files, both
// here and straight from nginx, so anything under it is downloadable.
const uploadOriginalsDir = path.join(__dirname, '../storage/upload-originals');
if (!fs.existsSync(uploadOriginalsDir)) fs.mkdirSync(uploadOriginalsDir, { recursive: true });
const { WATERMARK_TEXT, WATERMARK_STYLE } = require('../scripts/watermark-settings');

const inquiriesDir = path.join(__dirname, '../storage/inquiries');
if (!fs.existsSync(inquiriesDir)) fs.mkdirSync(inquiriesDir, { recursive: true });
const productsDir = path.join(__dirname, '../storage/products');
if (!fs.existsSync(productsDir)) fs.mkdirSync(productsDir, { recursive: true });
const { resolveMediaDir, CATEGORIES } = require('../scripts/media-dir');
const {
  config: r2Config, isR2Configured, isCdnEnabled, createR2Client,
  toObjectKey: toR2Key, toPublicUrl: toR2Url,
  DESCRIPTIONS_KEY, DESCRIPTIONS_FILE, getObjectText: getR2ObjectText
} = require('../scripts/r2');
const galleryDir = resolveMediaDir();
if (!fs.existsSync(galleryDir)) fs.mkdirSync(galleryDir, { recursive: true });
const galleryManifestPath = path.join(galleryDir, 'gallery-manifest.json');

const inquiriesLogFile = path.join(inquiriesDir, 'contact-inquiries.jsonl');

const orderStore = require('./orders');
const fulfilment = require('./fulfilment');
const bookingStore = require('./booking');
const ics = require('./ics');
const siteContent = require('./content');
const etsy = require('./etsy');
const etsySeller = require('./etsy-seller');
const makerworld = require('./makerworld');
const printRequests = require('./print-requests');
orderStore.ensureStore();
bookingStore.ensureStore();

// Clean, unwatermarked masters live under `originals/`; the public gallery keeps
// serving `assets/gallery/`. Until the watermarking pass has run there is no
// `originals/` copy yet, so delivery falls back to the gallery key -- that keeps
// purchases working during the migration instead of 404ing.
const ORIGINALS_PREFIX = 'originals/';

function toOriginalKey(galleryKey) {
  return String(galleryKey || '').replace(/^assets\/gallery\//, ORIGINALS_PREFIX);
}

// Download links are signed rather than guessable: the token names the order and
// the line item, so a link cannot be edited to reach a file that was not bought.
function buildDownloadToken(orderId, itemIndex) {
  return jwt.sign({ orderId, itemIndex }, process.env.JWT_SECRET, {
    expiresIn: String(process.env.DOWNLOAD_TOKEN_TTL || '30d').trim() || '30d',
    issuer: 'demori-api',
    audience: 'demori-download'
  });
}

function buildDownloadUrl(orderId, itemIndex) {
  return `${origin.replace(/\/$/, '')}/api/download/${encodeURIComponent(buildDownloadToken(orderId, itemIndex))}`;
}

// Resolve the object the buyer is owed: the master if it exists, else the
// gallery copy. Returns null when neither is present.
async function fetchOriginalObject(galleryKey) {
  if (!r2Client) return null;
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  for (const key of [toOriginalKey(galleryKey), galleryKey]) {
    if (!key) continue;
    try {
      const object = await r2Client.send(new GetObjectCommand({ Bucket: r2Config.bucket, Key: key }));
      return { key, body: object.Body, contentType: object.ContentType, contentLength: object.ContentLength };
    } catch (error) {
      if (error?.name !== 'NoSuchKey' && error?.$metadata?.httpStatusCode !== 404) {
        console.error(`R2 read failed for ${key}:`, error?.message || error);
      }
    }
  }
  return null;
}

// Everything fulfilment needs, captured while the product is still in hand.
function buildOrderItem(product, quantity, entry = {}) {
  const galleryKey = toGalleryRelativeImage(product.image);
  const printSize = String(entry.printSize || '').trim();
  const orderType = String(entry.orderType || '').trim();
  // Either signal marks the line as physical. Relying on printSize alone would
  // misfile a print sale as digital if the size ever failed to reach us.
  const isPrint = Boolean(printSize) || orderType === 'print';
  // A print always ships; a digital file is delivered when it was bought on its
  // own or explicitly bundled with the print.
  const deliverDigital = !isPrint || entry.includeDigitalCopy === true || orderType === 'digital';
  return {
    productId: String(product.id || ''),
    sku: String(product.sku || ''),
    title: String(product.title || ''),
    mediaType: product.mediaType === 'video' ? 'video' : 'image',
    imageKey: galleryKey,
    // Uploaded (non-gallery) products have no R2 key; their clean master is a
    // file on the server, and the public /uploads copy is watermarked.
    masterFile: !galleryKey && product.originalFileName ? `storage/upload-originals/${product.originalFileName}` : '',
    quantity,
    unitAmount: Number(product.price) || 0,
    orderType,
    isPrint,
    printSize: printSize || '',
    printUnitPrice: Number(entry.printUnitPrice) || 0,
    deliverDigital,
    downloads: 0
  };
}

async function sendOrderEmails(order) {
  const transporter = getMailer();
  const from = String(process.env.CONTACT_FROM_EMAIL || process.env.SMTP_USER || '').trim();
  const studio = String(process.env.CONTACT_TO_EMAIL || process.env.ADMIN_EMAIL || '').trim();
  if (!transporter || !from) return { customer: false, studio: false };

  const digitalItems = order.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.deliverDigital && item.imageKey);

  let customerSent = false;
  if (order.email && digitalItems.length) {
    const links = digitalItems.map(({ item, index }) => `${item.title}\n${buildDownloadUrl(order.id, index)}`);
    await transporter.sendMail({
      from,
      to: order.email,
      subject: 'Your Demori Studio download',
      text: [
        'Thank you for your purchase.',
        '',
        `Order: ${order.id}`,
        '',
        'Your files are ready. These links are personal to this order:',
        '',
        ...links,
        '',
        `Links stay valid for ${String(process.env.DOWNLOAD_TOKEN_TTL || '30d')}. Reply to this email if you need them reissued.`
      ].join('\n')
    });
    customerSent = true;
  }

  let studioSent = false;
  if (studio) {
    const printItems = fulfilment.selectPrintItems(order);
    await transporter.sendMail({
      from,
      to: studio,
      replyTo: order.email || undefined,
      subject: `[Demori Studio] Paid order ${order.id.slice(0, 8)}${printItems.length ? ' (print)' : ''}`,
      text: [
        `Order: ${order.id}`,
        `Customer: ${order.email || 'not supplied'}`,
        `Total: $${(order.amountTotal / 100).toFixed(2)} ${String(order.currency || 'usd').toUpperCase()}`,
        `Paid: ${order.paidAt}`,
        '',
        'Items:',
        ...order.items.map(item => `  - ${item.quantity} x ${item.title}${item.printSize ? ` (print ${item.printSize})` : ' (digital)'}`),
        ...(printItems.length ? ['', 'PRINT JOB', fulfilment.buildJobSummary(order, printItems)] : [])
      ].join('\n')
    });
    studioSent = true;
  }

  return { customer: customerSent, studio: studioSent };
}

function formatMoney(cents, currency = 'usd') {
  return `$${((Number(cents) || 0) / 100).toFixed(2)} ${String(currency).toUpperCase()}`;
}

async function sendBookingEmails(booking) {
  const transporter = getMailer();
  const from = String(process.env.CONTACT_FROM_EMAIL || process.env.SMTP_USER || '').trim();
  const studio = String(process.env.CONTACT_TO_EMAIL || process.env.ADMIN_EMAIL || '').trim();
  if (!transporter || !from) return false;

  const lines = [
    `Service: ${booking.service}`,
    `Date: ${booking.date}`,
    // agreedTime wins: if the studio has already moved the shoot by hand, that
    // is the time the client needs to see, not the one they picked at checkout.
    `Start time: ${booking.agreedTime || booking.startTime || 'to be agreed'}`,
    booking.location ? `Location: ${booking.location}` : '',
    `Session fee: ${formatMoney(booking.sessionFee)}`,
    `Deposit paid: ${formatMoney(booking.deposit)}`,
    `Balance due on the day: ${formatMoney(booking.balanceDue)}`
  ].filter(Boolean);

  if (booking.email) {
    await transporter.sendMail({
      from,
      to: booking.email,
      replyTo: studio || undefined,
      subject: `Your Demori Studio booking on ${booking.date}`,
      text: [
        `Thank you ${booking.name || ''}`.trim() + ',',
        '',
        'Your session is reserved. We will be in touch if anything needs to move.',
        '',
        ...lines,
        '',
        `Confirmation code: ${booking.confirmationCode}`,
        `Look up your booking any time on the Booking page (${origin.replace(/\/$/, '')}) to pay the remaining balance or add it to your calendar.`,
        '',
        `Reference: ${booking.id}`,
        '',
        booking.refundPolicy
      ].join('\n')
    });
  }

  if (studio) {
    await transporter.sendMail({
      from,
      to: studio,
      replyTo: booking.email || undefined,
      subject: `[Demori Studio] Booking confirmed - ${booking.service} on ${booking.date}`,
      text: [
        `Booking: ${booking.id}`,
        `Client: ${booking.name || 'not supplied'} <${booking.email || 'no email'}>`,
        booking.phone ? `Phone: ${booking.phone}` : '',
        '',
        ...lines,
        '',
        booking.notes ? `Notes:\n${booking.notes}` : 'No notes supplied.',
        '',
        'The client booked this start time. Use the admin panel to move it if needed.'
      ].filter(Boolean).join('\n')
    });
  }

  return Boolean(booking.email);
}

async function sendBalancePaidEmail(booking) {
  const transporter = getMailer();
  const from = String(process.env.CONTACT_FROM_EMAIL || process.env.SMTP_USER || '').trim();
  const studio = String(process.env.CONTACT_TO_EMAIL || process.env.ADMIN_EMAIL || '').trim();
  if (!transporter || !from || !booking.email) return false;

  await transporter.sendMail({
    from,
    to: booking.email,
    replyTo: studio || undefined,
    subject: `Payment received -- your Demori Studio session (${booking.date})`,
    text: [
      `Thank you ${booking.name || ''}`.trim() + ',',
      '',
      `We've received your balance payment of ${formatMoney(booking.balanceDue)} for ${booking.date}.`,
      'Your session is now paid in full. See you then!',
      '',
      `Reference: ${booking.id}`
    ].join('\n')
  });
  return true;
}

// Sent once, a configurable number of days before the session, as a heads-up
// -- NOT a payment deadline. The balance is normally due on the day (see
// sendBookingEmails), so this only exists to remind a client the session is
// coming up and that paying online in advance is an option if they'd rather
// not handle it on the day. See runScheduledBookingTasks and
// bookingStore.listBookingsNeedingBalanceReminder.
async function sendBalanceReminderEmail(booking) {
  const transporter = getMailer();
  const from = String(process.env.CONTACT_FROM_EMAIL || process.env.SMTP_USER || '').trim();
  const studio = String(process.env.CONTACT_TO_EMAIL || process.env.ADMIN_EMAIL || '').trim();
  if (!transporter || !from || !booking.email) return false;

  await transporter.sendMail({
    from,
    to: booking.email,
    replyTo: studio || undefined,
    subject: `Your session is coming up -- Demori Studio (${booking.date})`,
    text: [
      `Hi ${booking.name || ''}`.trim() + ',',
      '',
      `Your ${booking.service} session is coming up on ${booking.date}. The remaining balance of ${formatMoney(booking.balanceDue)} is due on the day -- card, cash, or you're welcome to pay it online any time before then.`,
      '',
      `Look up your booking to pay online or add it to your calendar: ${origin.replace(/\/$/, '')}`,
      `Confirmation code: ${booking.confirmationCode || ''}`
    ].join('\n')
  });
  return true;
}

// Sent once, a configurable number of days after the session, asking for a
// review/testimonial. Best-effort only -- there is no unsubscribe mechanism
// beyond the mailer's own list-unsubscribe handling, so keep this to a single
// send per booking (see reviewRequestSentAt).
async function sendReviewRequestEmail(booking) {
  const transporter = getMailer();
  const from = String(process.env.CONTACT_FROM_EMAIL || process.env.SMTP_USER || '').trim();
  const studio = String(process.env.CONTACT_TO_EMAIL || process.env.ADMIN_EMAIL || '').trim();
  if (!transporter || !from || !booking.email) return false;

  await transporter.sendMail({
    from,
    to: booking.email,
    replyTo: studio || undefined,
    subject: 'How was your session with Demori Studio?',
    text: [
      `Hi ${booking.name || ''}`.trim() + ',',
      '',
      'Thank you again for booking a session with us. We would love to hear how it went --',
      'reply to this email with a few words, and let us know if we can help with anything next time.',
      '',
      `Reference: ${booking.id}`
    ].join('\n')
  });
  return true;
}

async function sendWaitlistNotifyEmail(entry) {
  const transporter = getMailer();
  const from = String(process.env.CONTACT_FROM_EMAIL || process.env.SMTP_USER || '').trim();
  const studio = String(process.env.CONTACT_TO_EMAIL || process.env.ADMIN_EMAIL || '').trim();
  if (!transporter || !from || !entry.email) return false;

  await transporter.sendMail({
    from,
    to: entry.email,
    replyTo: studio || undefined,
    subject: `${entry.date} is open at Demori Studio`,
    text: [
      `Hi ${entry.name || ''}`.trim() + ',',
      '',
      `You asked to be notified if ${entry.date} opened up -- it's bookable again.`,
      'Dates are first-come, first-served, so head to the Booking page to reserve a time if you would still like it.',
      '',
      origin.replace(/\/$/, '')
    ].join('\n')
  });
  return true;
}

// Runs the balance-reminder and post-session review-request sweeps. Called
// once at startup and then on an hourly timer (see the bottom of this file)
// rather than a real cron dependency -- the process is already long-running
// under PM2, so a periodic in-process check is enough and needs nothing
// extra provisioned.
async function runScheduledBookingTasks() {
  const reminderDays = Number(process.env.BOOKING_BALANCE_REMINDER_DAYS);
  const daysBefore = Number.isFinite(reminderDays) && reminderDays > 0 ? reminderDays : 3;
  for (const booking of bookingStore.listBookingsNeedingBalanceReminder(daysBefore)) {
    try {
      const sent = await sendBalanceReminderEmail(booking);
      if (sent) bookingStore.markReminderSent(booking.id);
    } catch (error) {
      console.error(`Balance reminder email failed for booking ${booking.id}:`, error?.message || error);
    }
  }

  const reviewDays = Number(process.env.BOOKING_REVIEW_REQUEST_DAYS);
  const daysAfter = Number.isFinite(reviewDays) && reviewDays >= 0 ? reviewDays : 2;
  for (const booking of bookingStore.listBookingsNeedingReviewRequest(daysAfter)) {
    try {
      const sent = await sendReviewRequestEmail(booking);
      if (sent) bookingStore.markReviewRequestSent(booking.id);
    } catch (error) {
      console.error(`Review request email failed for booking ${booking.id}:`, error?.message || error);
    }
  }
}

// Runs after payment. Split so a webhook retry can re-run only the part that
// has not succeeded yet.
async function fulfilOrder(order) {
  let current = order;

  if (current.kind === 'booking') {
    const bookingId = String(current.metadata?.bookingId || '');
    // confirmBooking is idempotent, so a webhook retry cannot double-book.
    const confirmed = bookingStore.confirmBooking(bookingId);
    if (confirmed) {
      try {
        const sent = await sendBookingEmails(confirmed);
        orderStore.setDelivery(current.id, {
          status: sent ? orderStore.FULFILMENT.FULFILLED : orderStore.FULFILMENT.FAILED,
          sentAt: sent ? new Date().toISOString() : '',
          error: sent ? '' : 'No mailer configured or no client email on the booking.'
        });
      } catch (error) {
        console.error('Booking confirmation email failed:', error?.message || error);
        orderStore.setDelivery(current.id, { status: orderStore.FULFILMENT.FAILED, error: String(error?.message || error) });
      }
    }
    return orderStore.findOrderById(current.id) || current;
  }

  if (current.kind === 'booking-balance') {
    const bookingId = String(current.metadata?.bookingId || '');
    // markBalancePaid is idempotent, so a webhook retry cannot double-mark it.
    const paid = bookingStore.markBalancePaid(bookingId, { orderId: current.id });
    if (paid && paid.balanceOrderId === current.id) {
      try {
        const sent = await sendBalancePaidEmail(paid);
        orderStore.setDelivery(current.id, {
          status: sent ? orderStore.FULFILMENT.FULFILLED : orderStore.FULFILMENT.FAILED,
          sentAt: sent ? new Date().toISOString() : '',
          error: sent ? '' : 'No mailer configured or no client email on the booking.'
        });
      } catch (error) {
        console.error('Balance payment confirmation email failed:', error?.message || error);
        orderStore.setDelivery(current.id, { status: orderStore.FULFILMENT.FAILED, error: String(error?.message || error) });
      }
    }
    return orderStore.findOrderById(current.id) || current;
  }

  if (current.fulfilment.status === orderStore.FULFILMENT.PENDING) {
    const result = await fulfilment.submitPrintJob(current);
    if (result) {
      current = orderStore.setFulfilment(current.id, {
        status: result.status === 'failed' ? orderStore.FULFILMENT.FAILED : orderStore.FULFILMENT.FULFILLED,
        provider: result.provider,
        reference: result.reference,
        error: result.error
      }) || current;
    }
  }

  if (current.delivery.status === orderStore.FULFILMENT.PENDING) {
    try {
      const sent = await sendOrderEmails(current);
      current = orderStore.setDelivery(current.id, {
        status: sent.customer ? orderStore.FULFILMENT.FULFILLED : orderStore.FULFILMENT.FAILED,
        sentAt: sent.customer ? new Date().toISOString() : '',
        error: sent.customer ? '' : 'No mailer configured or no customer email on the order.'
      }) || current;
    } catch (error) {
      console.error('Order delivery email failed:', error?.message || error);
      orderStore.setDelivery(current.id, { status: orderStore.FULFILMENT.FAILED, error: String(error?.message || error) });
    }
  } else if (current.delivery.status === orderStore.FULFILMENT.NONE) {
    // Physical-only order: still tell the studio it sold.
    try { await sendOrderEmails(current); } catch (error) { console.error('Studio notification failed:', error?.message || error); }
  }

  return current;
}
const productsFile = path.join(productsDir, 'products.json');
let products = [];
let mailTransporter;
let mediaStorageReady = false;

const googleMediaConfig = {
  folderId: String(process.env.GOOGLE_MEDIA_FOLDER_ID || process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim(),
  serviceAccountJson: String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim(),
  tokenTtl: String(process.env.GOOGLE_MEDIA_TOKEN_TTL || '12h').trim() || '12h'
};

function getGoogleServiceAccountCredentials() {
  if (!googleMediaConfig.serviceAccountJson) return null;
  try {
    return JSON.parse(googleMediaConfig.serviceAccountJson);
  } catch (error) {
    console.error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.', error.message || error);
    return null;
  }
}

function createGoogleDriveClient() {
  if (!googleMediaConfig.folderId) return null;
  const credentials = getGoogleServiceAccountCredentials();
  if (!credentials?.client_email || !credentials?.private_key) return null;

  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/drive']
  });

  return google.drive({ version: 'v3', auth });
}

const driveClient = createGoogleDriveClient();

function canUseGoogleDriveMedia() {
  return Boolean(driveClient && googleMediaConfig.folderId);
}

function buildMediaProxyPath(fileId, mimeType) {
  const token = jwt.sign({
    provider: 'gdrive',
    fileId,
    mimeType: String(mimeType || '').trim()
  }, process.env.JWT_SECRET, {
    expiresIn: googleMediaConfig.tokenTtl,
    issuer: 'demori-api',
    audience: 'demori-media'
  });
  return `/api/media/${encodeURIComponent(token)}`;
}

function resolveProductImageForResponse(product) {
  const normalized = ensureSku(product);
  if (normalized?.storageProvider === 'gdrive' && normalized?.driveFileId) {
    return {
      ...normalized,
      image: buildMediaProxyPath(normalized.driveFileId, normalized.driveMimeType || normalized.mediaMimeType || '')
    };
  }
  return normalized;
}

function readProductsFromDisk() {
  if (!fs.existsSync(productsFile)) return [];
  try {
    const raw = fs.readFileSync(productsFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.error('Failed to read persisted products file:', error.message || error);
    return [];
  }
}

function writeProductsToDisk() {
  try {
    fs.writeFileSync(productsFile, `${JSON.stringify(products, null, 2)}\n`, 'utf8');
    return true;
  } catch (error) {
    console.error('Failed to persist products file:', error.message || error);
    return false;
  }
}

function loadProductsFromDisk() {
  const loaded = readProductsFromDisk();
  products = loaded.map(ensureSku);
  if (!fs.existsSync(productsFile)) {
    writeProductsToDisk();
  }
}

async function initializeMediaStorage() {
  if (canUseGoogleDriveMedia()) {
    try {
      await driveClient.files.get({
        fileId: googleMediaConfig.folderId,
        fields: 'id',
        supportsAllDrives: true
      });
      mediaStorageReady = true;
      console.log(`Media storage: Google Drive mode (${googleMediaConfig.folderId})`);
      return;
    } catch (error) {
      console.error('Google Drive media folder check failed. Falling back to local filesystem mode.', error.message || error);
    }
  }

  mediaStorageReady = true;
  console.log('Media storage: local filesystem mode');
}

async function saveProductMedia({ fileName, mimeType, buffer }) {
  if (canUseGoogleDriveMedia()) {
    try {
      const uploaded = await driveClient.files.create({
        requestBody: {
          name: fileName,
          parents: [googleMediaConfig.folderId]
        },
        media: {
          mimeType: mimeType || 'application/octet-stream',
          body: Readable.from(buffer)
        },
        fields: 'id, name',
        supportsAllDrives: true
      });

      return {
        image: buildMediaProxyPath(uploaded.data.id, mimeType),
        fileName,
        driveFileId: uploaded.data.id,
        driveMimeType: mimeType || 'application/octet-stream',
        storageProvider: 'gdrive'
      };
    } catch (error) {
      console.error('Google Drive media upload failed. Falling back to local upload path.', error.message || error);
    }
  }

  const filePath = path.join(uploadsDir, fileName);
  fs.writeFileSync(filePath, buffer);
  return {
    image: `/uploads/${fileName}`,
    fileName,
    storageProvider: 'local'
  };
}

async function removeProductMedia(product) {
  // First, because the Drive branch below returns early: the master is always
  // on local disk, whichever store holds the public copy.
  removeProductOriginal(product);
  if (product?.storageProvider === 'gdrive' && product?.driveFileId && driveClient) {
    try {
      await driveClient.files.delete({
        fileId: String(product.driveFileId),
        supportsAllDrives: true
      });
      return;
    } catch (error) {
      console.error('Failed to remove Google Drive media object:', error.message || error);
      return;
    }
  }

  if (product?.fileName) {
    const filePath = path.join(uploadsDir, product.fileName);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        console.error('Failed to remove uploaded product media:', error);
      }
    }
  }
}

function removeProductOriginal(product) {
  const name = path.basename(String(product?.originalFileName || ''));
  if (!name) return;
  const filePath = path.join(uploadOriginalsDir, name);
  if (!fs.existsSync(filePath)) return;
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    console.error('Failed to remove product master:', error);
  }
}

// JPEG files open with FF D8 FF. The watermarked copy comes from the admin's
// browser, so check it really is the JPEG the canvas produces before it is
// published under a .jpg name.
function isJpegBuffer(buffer) {
  return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32) || 'item';
}

function makeSku(title, category, seed) {
  const categoryPart = slugify(category).slice(0, 8).toUpperCase();
  const titlePart = slugify(title).slice(0, 12).toUpperCase();
  const seedPart = slugify(seed).replace(/-/g, '').slice(-6).toUpperCase() || '000000';
  let sku = `DMR-${categoryPart}-${titlePart}-${seedPart}`;
  let counter = 2;
  while (products.some(product => product.sku === sku)) {
    sku = `DMR-${categoryPart}-${titlePart}-${String(counter).padStart(2, '0')}`;
    counter += 1;
  }
  return sku;
}

function ensureSku(product) {
  if (!product.sku) {
    product.sku = makeSku(product.title, product.category, product.id || product.image || randomUUID());
  }
  return product;
}

function toAbsoluteImage(image) {
  const trimmed = String(image || '').trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
  if (trimmed.startsWith('/')) return `${origin.replace(/\/$/, '')}${trimmed}`;
  return `${origin.replace(/\/$/, '')}/${trimmed.replace(/^\/+/, '')}`;
}

function toGalleryRelativeImage(image) {
  const trimmed = String(image || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('assets/gallery/')) return trimmed;

  const normalizedOrigin = origin.replace(/\/$/, '');
  if (trimmed.startsWith(`${normalizedOrigin}/`)) {
    return trimmed.slice(normalizedOrigin.length + 1);
  }

  const withoutHost = trimmed.replace(/^https?:\/\/[^/]+\/?/i, '');
  if (withoutHost.startsWith('assets/gallery/')) return withoutHost;
  return '';
}

const r2Client = createR2Client();

// Public URL for a gallery path like `assets/gallery/beach/foo.jpg`. Points at
// the CDN when MEDIA_CDN_URL is set, otherwise stays relative and is served
// off local disk.
function toGalleryPublicImage(relativeImage) {
  if (!isCdnEnabled()) return relativeImage;
  return toR2Url(relativeImage);
}

// Mirror a category change into R2. Objects are keyed by category, so a move
// on disk has to be a copy+delete in the bucket or the CDN URL 404s.
async function moveGalleryObjectInR2(fromRelative, toRelative) {
  if (!r2Client || !isR2Configured()) return;
  const { CopyObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
  const fromKey = decodeURIComponent(fromRelative);
  const toKey = decodeURIComponent(toRelative);
  await r2Client.send(new CopyObjectCommand({
    Bucket: r2Config.bucket,
    Key: toKey,
    CopySource: `${r2Config.bucket}/${fromKey}`.split('/').map(encodeURIComponent).join('/')
  }));
  await r2Client.send(new DeleteObjectCommand({ Bucket: r2Config.bucket, Key: fromKey }));
}

// Human-written titles, keyed by `<category>/<file>` (see DESCRIPTIONS_KEY's
// doc comment in scripts/r2.js). The bucket is the source of truth once
// CDN-served: a restart or the next `npm run manifest` reads this file from
// there, not local disk, so a title edit has to land there too or the next
// deploy would silently revert it. Local disk is written as well so the
// no-R2 fallback picks it up, and a read-after-write within this process
// agrees either way.
async function readGalleryDescriptions() {
  if (r2Client && isR2Configured()) {
    const body = await getR2ObjectText(r2Client, DESCRIPTIONS_KEY);
    return body ? JSON.parse(body) : {};
  }
  const file = path.join(galleryDir, DESCRIPTIONS_FILE);
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function writeGalleryDescriptions(descriptions) {
  const sorted = Object.fromEntries(Object.keys(descriptions).sort().map(key => [key, descriptions[key]]));
  const body = `${JSON.stringify(sorted, null, 2)}\n`;
  if (r2Client && isR2Configured()) {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    await r2Client.send(new PutObjectCommand({
      Bucket: r2Config.bucket,
      Key: DESCRIPTIONS_KEY,
      Body: Buffer.from(body, 'utf8'),
      ContentType: 'application/json'
    }));
  }
  fs.mkdirSync(galleryDir, { recursive: true });
  fs.writeFileSync(path.join(galleryDir, DESCRIPTIONS_FILE), body, 'utf8');
}

// Category folders on disk are the authoring view, but a host that serves
// media straight from the bucket may have none of them. Fall back to the
// canonical list so category moves stay possible there.
function listGalleryCategories() {
  const known = new Set(CATEGORIES);
  if (fs.existsSync(galleryDir)) {
    for (const entry of fs.readdirSync(galleryDir, { withFileTypes: true })) {
      if (entry.isDirectory()) known.add(entry.name.toLowerCase());
    }
  }
  return [...known];
}

function toCategoryFolder(value) {
  return slugify(value || '').replace(/-/g, '');
}

function isPrintOrder(product) {
  const sku = String(product?.sku || '').toUpperCase();
  const title = String(product?.title || '').toLowerCase();
  return /-(4X6|5X7|6X8|8X10|8X11)$/.test(sku) || title.includes(' print)');
}

function buildCheckoutDescription(product) {
  const base = String(product?.description || '').trim();
  const disclaimer = 'Printing is an add-on service. Digital file purchase is separate.';
  if (!isPrintOrder(product)) return base;
  if (!base) return disclaimer;
  if (base.toLowerCase().includes('digital file purchase is separate')) return base;
  return `${base} ${disclaimer}`;
}

function buildCheckoutLineItem(product, quantity) {
  const normalizedImage = String(product?.image || '').trim();
  const canUseStripeImage = normalizedImage && !normalizedImage.startsWith('/api/media/') && !normalizedImage.startsWith('api/media/');
  const description = buildCheckoutDescription(product);
  const productData = {
    name: product.title,
    images: product.mediaType === 'image' && canUseStripeImage ? [toAbsoluteImage(product.image)] : []
  };
  // Stripe treats an empty string as "unset this field" and rejects the whole
  // request. Gallery-derived products carry no description, so the key has to be
  // omitted entirely rather than sent blank.
  if (description) productData.description = description;
  return {
    quantity,
    price_data: {
      currency: 'usd',
      unit_amount: product.price,
      product_data: productData
    }
  };
}

// Checkout prices are decided here, never by the browser: a cart line names
// the media and what to make of it (digital file or a print size), and the
// amount comes from the product list, the gallery manifest, or the print price
// list below. Mirrors PRINT_SIZE_OPTIONS in src/app/products/products.component.ts
// (in cents, highest break first); keep the two in sync by hand.
const PRINT_PRICE_BREAKS = {
  '4x6': [[50, 500], [25, 550], [10, 600], [1, 700]],
  '5x7': [[50, 800], [25, 850], [10, 950], [1, 1100]],
  '6x8': [[50, 1100], [25, 1200], [10, 1300], [1, 1450]],
  '8x10': [[50, 1450], [25, 1600], [10, 1800], [1, 1900]],
  '8x11': [[50, 1600], [25, 1800], [10, 2000], [1, 2150]]
};
// What the catalog charges for a gallery item with no price of its own.
const DEFAULT_GALLERY_PRICE = { image: 2000, video: 10000 };
const MAX_DIGITAL_QUANTITY = 10;
const MAX_PRINT_QUANTITY = 100;

function printUnitAmount(size, quantity) {
  const breaks = PRINT_PRICE_BREAKS[size];
  if (!breaks) return 0;
  return breaks.find(([minQty]) => quantity >= minQty)[1];
}

// One spelling for every way a media URL reaches us: absolute on the CDN or
// this origin, root-relative, or bare, with or without percent-encoding.
function toMediaKey(image) {
  let key = String(image || '').trim().replace(/[?#].*$/, '').replace(/^https?:\/\/[^/]+/i, '').replace(/^\/+/, '');
  try {
    key = decodeURIComponent(key);
  } catch {
    // Keep the raw spelling; it simply will not match anything.
  }
  return key.toLowerCase();
}

let galleryManifestCache = { mtimeMs: -1, byKey: new Map() };
function galleryItemsByKey() {
  let stat;
  try {
    stat = fs.statSync(galleryManifestPath);
  } catch {
    return new Map();
  }
  if (stat.mtimeMs !== galleryManifestCache.mtimeMs) {
    const byKey = new Map();
    try {
      const manifest = JSON.parse(fs.readFileSync(galleryManifestPath, 'utf8'));
      for (const item of Array.isArray(manifest) ? manifest : []) {
        if (item?.image) byKey.set(toMediaKey(item.image), item);
      }
    } catch (error) {
      console.error('Gallery manifest could not be read for checkout:', error?.message || error);
      return galleryManifestCache.byKey;
    }
    galleryManifestCache = { mtimeMs: stat.mtimeMs, byKey };
  }
  return galleryManifestCache.byKey;
}

// A published product wins over the gallery item behind it, since publishing
// is how a gallery photo gets a shop price of its own.
function findCatalogMedia(image) {
  const key = toMediaKey(image);
  if (!key) return null;
  const product = products.find(item => item.published && (
    toMediaKey(item.image) === key || toMediaKey(resolveProductImageForResponse(item).image) === key
  ));
  if (product) return { product: resolveProductImageForResponse(product), item: null };
  const item = galleryItemsByKey().get(key);
  return item ? { product: null, item } : null;
}

function cleanSku(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').replace(/-(4X6|5X7|6X8|8X10|8X11)$/, '').slice(0, 80);
}

// Turns a cart line the browser sent into what Stripe will charge. Returns
// { error } when the line names something we do not sell.
function resolveCheckoutLine(entry) {
  const orderType = String(entry?.orderType || '').trim() === 'print' ? 'print' : 'digital';
  const quantity = parseInt(entry?.quantity, 10) || 1;
  const maxQuantity = orderType === 'print' ? MAX_PRINT_QUANTITY : MAX_DIGITAL_QUANTITY;
  if (quantity < 1 || quantity > maxQuantity) {
    return { error: orderType === 'print'
      ? `Prints are limited to ${MAX_PRINT_QUANTITY} of one size per order.`
      : `Digital items are limited to ${MAX_DIGITAL_QUANTITY} per order.` };
  }

  const found = findCatalogMedia(entry?.preview?.image);
  if (!found) return { error: 'One or more cart items are unavailable.' };
  const { product, item } = found;
  const source = product || item;
  const image = String(source.image || '');
  const mediaType = source.mediaType === 'video' || /\.mp4(\?|$)/i.test(image) ? 'video' : 'image';
  const baseTitle = String(source.title || 'Untitled').trim() || 'Untitled';
  const sku = product?.sku || cleanSku(entry?.preview?.sku);
  const description = product
    ? String(product.description || '')
    : String(item.productDescription ?? (mediaType === 'video' ? 'Video lease license.' : ''));
  const base = {
    id: product?.id || '',
    image,
    mediaType,
    description,
    originalFileName: product?.originalFileName
  };

  if (orderType === 'print') {
    const printSize = String(entry?.printSize || '').trim().toLowerCase();
    if (mediaType !== 'image') return { error: 'Videos cannot be printed.' };
    const unitAmount = printUnitAmount(printSize, quantity);
    if (!unitAmount) return { error: 'Print size is not available.' };
    return {
      quantity,
      product: { ...base, sku: sku ? `${sku}-${printSize.toUpperCase()}` : '', title: `${baseTitle} (${printSize} print)`, price: unitAmount },
      entry: { orderType, printSize, includeDigitalCopy: false, printUnitPrice: unitAmount }
    };
  }

  const price = product
    ? Number(product.price)
    : (Number.isInteger(item.price) && item.price >= 100 ? item.price : DEFAULT_GALLERY_PRICE[mediaType]);
  if (!Number.isInteger(price) || price < 100) return { error: 'One or more cart items are unavailable.' };
  return {
    quantity,
    product: { ...base, sku, title: `${baseTitle} (${mediaType === 'video' ? 'video lease' : 'digital file'})`, price },
    entry: { orderType, includeDigitalCopy: false }
  };
}

function parseInquiryLines(content) {
  return content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function readInquiries() {
  if (!fs.existsSync(inquiriesLogFile)) return [];
  const raw = fs.readFileSync(inquiriesLogFile, 'utf8');
  return parseInquiryLines(raw);
}

function writeInquiries(inquiries) {
  const next = inquiries.map(inquiry => JSON.stringify(inquiry)).join('\n');
  fs.writeFileSync(inquiriesLogFile, next ? `${next}\n` : '', 'utf8');
}

function appendInquiry(inquiry) {
  fs.appendFileSync(inquiriesLogFile, `${JSON.stringify(inquiry)}\n`, 'utf8');
}

function updateInquiryById(id, updater) {
  const inquiries = readInquiries();
  const index = inquiries.findIndex(inquiry => inquiry.id === id);
  if (index < 0) return null;
  const updated = updater({ ...inquiries[index] });
  inquiries[index] = updated;
  writeInquiries(inquiries);
  return updated;
}

function deleteInquiryById(id) {
  const inquiries = readInquiries();
  const remaining = inquiries.filter(inquiry => inquiry.id !== id);
  if (remaining.length === inquiries.length) return false;
  writeInquiries(remaining);
  return true;
}

function getMailerConfig() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '').trim();
  if (!host || !user || !pass) return null;

  const parsedPort = Number(process.env.SMTP_PORT || 587);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 587;
  const secure = String(process.env.SMTP_SECURE || '').trim() === 'true' || port === 465;

  return { host, port, secure, user, pass };
}

function getMailer() {
  if (mailTransporter) return mailTransporter;
  const config = getMailerConfig();
  if (!config) return null;

  mailTransporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: {
      user: config.user,
      pass: config.pass
    }
  });

  return mailTransporter;
}

function printRequestEmailLines(request) {
  if (!request) return [];
  const saved = request.folder
    ? `Saved to: ${request.folder}`
    : request.files.length ? 'Attachments could not be saved to the print share.' : '';
  return [
    '',
    '3D print request:',
    `Model link: ${request.modelLink || '-'}`,
    `Quantity: ${request.quantity}`,
    `Approximate size: ${request.size || '-'}`,
    `Colors / material: ${request.colors || '-'}`,
    `Needed by: ${request.neededBy || '-'}`,
    `Attachments: ${request.files.map(file => file.name).join(', ') || 'none'}`,
    saved
  ].filter(Boolean);
}

async function sendInquiryEmail(inquiry) {
  const transporter = getMailer();
  const to = String(process.env.CONTACT_TO_EMAIL || process.env.ADMIN_EMAIL || '').trim();
  if (!transporter || !to) return false;

  const from = String(process.env.CONTACT_FROM_EMAIL || process.env.SMTP_USER || '').trim();
  if (!from) return false;

  const subject = `[Demori Studio] ${inquiry.service} inquiry from ${inquiry.name}`;
  const text = [
    'A new contact inquiry was submitted.',
    '',
    `Inquiry ID: ${inquiry.id}`,
    `Name: ${inquiry.name}`,
    `Email: ${inquiry.email}`,
    `Service: ${inquiry.service}`,
    `Submitted: ${inquiry.createdAt}`,
    '',
    'Message:',
    inquiry.message,
    ...printRequestEmailLines(inquiry.printRequest)
  ].join('\n');

  await transporter.sendMail({
    from,
    to,
    replyTo: inquiry.email,
    subject,
    text
  });

  return true;
}

// nginx is the only hop in front of this process, and it sets X-Forwarded-For
// to the visitor's real address (see scripts/deploy/nginx-realip.conf). Without
// this, req.ip is nginx's own loopback address and every express-rate-limit
// bucket below is shared by the entire internet rather than being per-client.
// Safe only because the listener below is bound to loopback: nothing can reach
// this process directly to forge the header.
app.set('trust proxy', 1);

app.use(helmet());
app.use(cors({ origin, methods: ['GET', 'POST', 'PATCH', 'DELETE'], allowedHeaders: ['Content-Type', 'Authorization'] }));
// Only these two subtrees of storage/ are public. Mount them explicitly rather
// than serving all of storage/, which would also expose inquiries (PII),
// products.json, and sale-photos originals.
// In production nginx serves both paths directly; these mounts are the dev-mode
// and direct-hit equivalent.
app.use('/uploads', express.static(uploadsDir, { maxAge: '7d' }));

// The manifest is regenerated on every build and rewritten by category moves,
// so it is never pushed to the bucket -- always serve it from disk.
app.get('/assets/gallery/gallery-manifest.json', (req, res) => {
  if (!fs.existsSync(galleryManifestPath)) return res.status(404).json({ error: 'Manifest not found.' });
  return res.sendFile(galleryManifestPath);
});

// In CDN mode, send media requests to the bucket instead of serving bytes.
// The manifest already carries absolute CDN URLs, but templates also hard-code
// a few gallery paths (the hero video among them, at 206 MB). Redirecting here
// means those go to R2 too, and any path added later is covered by default
// rather than quietly billing the origin.
if (isCdnEnabled()) {
  app.get(/^\/assets\/gallery\/.+/, (req, res) => {
    const key = req.path.replace(/^\/+/, '');
    return res.redirect(302, toR2Url(key));
  });
} else {
  app.use('/assets/gallery', express.static(galleryDir, { maxAge: '7d' }));
}

app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), stripeWebhook);
app.use(express.json({ limit: '65mb' }));
app.use(rateLimit({ windowMs: 900000, max: 150, standardHeaders: true, legacyHeaders: false }));

function auth(req, res, next) {
  try {
    req.admin = jwt.verify(req.headers.authorization?.replace('Bearer ', ''), process.env.JWT_SECRET, {
      issuer: 'demori-api',
      audience: 'demori-admin'
    });
    next();
  } catch {
    res.status(401).json({ error: 'Sign in required.' });
  }
}

app.get('/api/products', (req, res) => {
  res.json(products.filter(product => product.published).map(resolveProductImageForResponse));
});

app.get('/api/content', (req, res) => {
  const content = siteContent.readContent();
  const { revision, updatedAt, ...publicContent } = content;
  res.json(publicContent);
});

// Live 3D printing listings for the Services page. Served from etsy.js's
// cache, so visitors never hit Etsy's rate limit. An unconfigured or failing
// Etsy just yields an empty list, and the page falls back to a plain shop link.
app.get('/api/etsy/listings', async (req, res) => {
  if (!etsy.isConfigured()) return res.json({ listings: [] });
  try {
    const listings = await etsy.getListings();
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ listings, fetchedAt: etsy.lastFetchedAt() });
  } catch (error) {
    console.error('Etsy listings unavailable.', error.message || error);
    res.status(502).json({ error: 'Etsy listings are unavailable right now.', listings: [] });
  }
});

// --- Etsy listing creation (admin). See etsy-seller.js for the OAuth flow. ---
function sendEtsyError(res, error) {
  if (error instanceof etsySeller.EtsyNotConnectedError) {
    return res.status(409).json({ error: error.message, notConnected: true });
  }
  console.error('Etsy admin request failed.', error.message || error);
  // Etsy rejecting the listing's data is a 422, not a 502: Cloudflare swaps a
  // 502 for its own error page, which hid Etsy's message from the admin.
  const rejected = error instanceof etsySeller.EtsyApiError && error.status >= 400 && error.status < 500;
  return res.status(rejected ? 422 : 502).json({ error: error.message || 'Etsy request failed.' });
}

// Re-pulls the shop's listings from Etsy now instead of waiting out the
// 30-minute cache. Admin-only so visitors can't spend the Etsy rate limit.
app.post('/api/admin/etsy/refresh', auth, async (req, res) => {
  if (!etsy.isConfigured()) return res.status(400).json({ error: 'Etsy is not configured on the server.' });
  try {
    const { listings, fetchedAt } = await etsy.refreshListings();
    res.json({ count: listings.length, fetchedAt });
  } catch (error) {
    console.error('Etsy refresh failed.', error.message || error);
    // 503, not 502: Cloudflare replaces a 502 with its own error page.
    res.status(503).json({ error: 'Etsy did not answer. The current listings are still showing; try again in a minute.' });
  }
});

app.get('/api/admin/etsy/status', auth, (req, res) => {
  res.json(etsySeller.status());
});

app.post('/api/admin/etsy/connect', auth, (req, res) => {
  try {
    res.json({ url: etsySeller.startConnect() });
  } catch (error) {
    sendEtsyError(res, error);
  }
});

app.post('/api/admin/etsy/disconnect', auth, (req, res) => {
  etsySeller.disconnect();
  res.json(etsySeller.status());
});

// Etsy sends the shop owner's browser here after the consent screen. There is
// no admin JWT on this request; the one-time `state` from /connect is what
// ties it to an admin-initiated connection.
app.get('/api/etsy/oauth/callback', async (req, res) => {
  const back = new URL(origin);
  try {
    if (req.query.error) throw new Error(String(req.query.error_description || req.query.error));
    await etsySeller.finishConnect({ code: req.query.code, state: req.query.state });
    back.searchParams.set('etsy', 'connected');
  } catch (error) {
    console.error('Etsy connection failed.', error.message || error);
    back.searchParams.set('etsy', 'error');
    back.searchParams.set('etsy_reason', String(error.message || 'Connection failed.').slice(0, 200));
  }
  res.redirect(302, back.toString());
});

app.get('/api/admin/etsy/options', auth, async (req, res) => {
  try {
    res.json(await etsySeller.options());
  } catch (error) {
    sendEtsyError(res, error);
  }
});

app.get('/api/admin/etsy/categories', auth, async (req, res) => {
  try {
    res.json({ categories: await etsySeller.searchCategories(req.query.q) });
  } catch (error) {
    sendEtsyError(res, error);
  }
});

// Best-guess categories for an imported item; the first is preselected.
app.post('/api/admin/etsy/categories/guess', auth, async (req, res) => {
  try {
    const { title, categories, tags } = req.body || {};
    res.json({ categories: await etsySeller.guessCategories({ title, categories, tags }) });
  } catch (error) {
    sendEtsyError(res, error);
  }
});

// Reads a MakerWorld model page to prefill the Etsy listing form.
app.get('/api/admin/makerworld/import', auth, async (req, res) => {
  try {
    res.json(await makerworld.importModel(req.query.url));
  } catch (error) {
    if (error instanceof makerworld.MakerWorldError) return res.status(422).json({ error: error.message });
    console.error('MakerWorld import failed.', error.message || error);
    res.status(502).json({ error: 'Could not reach MakerWorld. Try again in a minute.' });
  }
});

// The same, from the design JSON the "Send to Demori" bookmark read on a
// MakerWorld page in the admin's own browser (MakerWorld often blocks this
// server's own requests).
app.post('/api/admin/makerworld/import-design', auth, async (req, res) => {
  try {
    res.json(await makerworld.importDesign(req.body?.design));
  } catch (error) {
    if (error instanceof makerworld.MakerWorldError) return res.status(422).json({ error: error.message });
    console.error('MakerWorld bookmark import failed.', error.message || error);
    res.status(500).json({ error: 'Could not import that model.' });
  }
});

app.post('/api/admin/etsy/listings', auth, async (req, res) => {
  try {
    res.status(201).json(await etsySeller.createListing(req.body));
  } catch (error) {
    if (error instanceof etsySeller.ListingInputError) return res.status(400).json({ error: error.message });
    sendEtsyError(res, error);
  }
});

app.post('/api/admin/login', rateLimit({ windowMs: 900000, max: 8, message: { error: 'Too many attempts. Try again later.' } }), async (req, res) => {
  const { email, password } = req.body || {};
  if (
    !email ||
    !password ||
    email !== process.env.ADMIN_EMAIL ||
    !(await bcrypt.compare(password, process.env.ADMIN_PASSWORD_HASH || ''))
  ) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }

  return res.json({
    token: jwt.sign({ role: 'admin', email }, process.env.JWT_SECRET, {
      expiresIn: '2h',
      issuer: 'demori-api',
      audience: 'demori-admin'
    }),
    provider: 'password'
  });
});

app.post('/api/admin/google-login', rateLimit({ windowMs: 900000, max: 15, message: { error: 'Too many attempts. Try again later.' } }), async (req, res) => {
  const { token } = req.body || {};
  if (!token) return res.status(400).json({ error: 'Google token required.' });

  try {
    const ticket = await new google.auth.OAuth2({
      clientId: '352038115250-io37tumi7dseohtgklrlg435vpj2qddb.apps.googleusercontent.com'
    }).verifyIdToken({
      idToken: token,
      audience: '352038115250-io37tumi7dseohtgklrlg435vpj2qddb.apps.googleusercontent.com'
    });

    const payload = ticket.getPayload();
    if (!payload || payload.email !== process.env.ADMIN_EMAIL) {
      return res.status(403).json({ error: 'Access denied. Not authorized.' });
    }

    return res.json({
      token: jwt.sign({ role: 'admin', email: payload.email }, process.env.JWT_SECRET, {
        expiresIn: '2h',
        issuer: 'demori-api',
        audience: 'demori-admin'
      }),
      provider: 'google',
      email: payload.email
    });
  } catch (error) {
    console.error('Google auth error:', error);
    return res.status(401).json({ error: 'Invalid Google token.' });
  }
});

app.get('/api/admin/content', auth, (req, res) => {
  res.json(siteContent.readContent());
});

app.patch('/api/admin/content', auth, (req, res) => {
  try {
    const current = siteContent.readContent();
    const next = siteContent.mergeContent(current, req.body || {});
    const saved = siteContent.writeContent(next);
    return res.json({ content: saved });
  } catch (error) {
    return res.status(400).json({ error: error.message || 'Content is invalid.' });
  }
});

// Site-branding media uploaded from the admin Site content form: the logo, hero
// background video and poster, About portrait, and About feature images.
//
// Files go through saveProductMedia, so they land in the same storage (Google
// Drive when configured, else local /uploads/) as product images. What gets
// stored in the content, though, must not expire. saveProductMedia's Drive
// result is a signed /api/media/<token> link that stops working after
// GOOGLE_MEDIA_TOKEN_TTL (12h by default) -- fine for product responses, which
// are re-signed on every request, but fatal for a value saved into content. So
// Drive uploads are registered under an opaque id and stored as
// /api/site-media/<id>, which the route below serves for as long as the
// registry entry exists.
const SITE_MEDIA_SLOTS = {
  siteLogo: { kind: 'image', maxBytes: 5 * 1024 * 1024 },
  heroPoster: { kind: 'image', maxBytes: 15 * 1024 * 1024 },
  aboutPortrait: { kind: 'image', maxBytes: 15 * 1024 * 1024 },
  aboutFeature: { kind: 'image', maxBytes: 15 * 1024 * 1024 },
  websiteImage: { kind: 'image', maxBytes: 15 * 1024 * 1024 },
  heroVideo: { kind: 'video', maxBytes: 45 * 1024 * 1024 }
};

// The stored extension comes from the validated type, never from the uploaded
// filename: /uploads is served as static files, so a name like "x.html" on an
// "image/png" upload would otherwise be served back as a page on our origin.
const SITE_MEDIA_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov'
};

const siteMediaRegistryFile = path.join(__dirname, '../storage/content/site-media.json');

function readSiteMediaRegistry() {
  try {
    return JSON.parse(fs.readFileSync(siteMediaRegistryFile, 'utf8')) || {};
  } catch {
    return {};
  }
}

function registerSiteMedia(id, entry) {
  const registry = readSiteMediaRegistry();
  registry[id] = entry;
  fs.mkdirSync(path.dirname(siteMediaRegistryFile), { recursive: true });
  fs.writeFileSync(siteMediaRegistryFile, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
}

async function saveSiteMedia({ fileName, mimeType, buffer }) {
  const upload = await saveProductMedia({ fileName, mimeType, buffer });
  if (upload.storageProvider !== 'gdrive') return upload.image;
  const id = randomUUID();
  registerSiteMedia(id, { driveFileId: upload.driveFileId, mimeType: upload.driveMimeType || mimeType });
  return `/api/site-media/${id}`;
}

app.post('/api/admin/content-media', auth, async (req, res) => {
  const slot = String(req.body?.slot || '').trim();
  const media = req.body?.media;
  const rules = Object.prototype.hasOwnProperty.call(SITE_MEDIA_SLOTS, slot) ? SITE_MEDIA_SLOTS[slot] : null;
  if (!rules) return res.status(400).json({ error: 'Unknown media slot.' });
  if (!media?.data || !media?.mimeType) return res.status(400).json({ error: 'Media is required.' });

  const mimeType = String(media.mimeType).toLowerCase();
  const ext = SITE_MEDIA_TYPES[mimeType];
  if (!ext || !mimeType.startsWith(`${rules.kind}/`)) {
    return res.status(400).json({
      error: rules.kind === 'video'
        ? 'The hero background must be an MP4, WebM, or MOV video.'
        : 'Please choose a JPG, PNG, WebP, GIF, or AVIF image.'
    });
  }

  try {
    const buffer = Buffer.from(String(media.data), 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'Media is required.' });
    if (buffer.length > rules.maxBytes) {
      return res.status(400).json({ error: `Please choose a file smaller than ${Math.round(rules.maxBytes / (1024 * 1024))} MB.` });
    }
    const image = await saveSiteMedia({ fileName: `${slot}-${randomUUID()}${ext}`, mimeType, buffer });
    return res.status(201).json({ image });
  } catch (error) {
    console.error('Site media upload failed:', error);
    return res.status(500).json({ error: 'Upload failed.' });
  }
});

// Public: this media is shown on the public site. Only ids registered by an
// admin upload above resolve, so this can't be used to read arbitrary Drive files.
app.get('/api/site-media/:id', async (req, res) => {
  const entry = readSiteMediaRegistry()[String(req.params.id || '')];
  if (!entry?.driveFileId || !driveClient) return res.status(404).json({ error: 'Media unavailable.' });

  try {
    // Forward Range so an autoplaying hero video can seek and loop instead of
    // re-downloading from the start.
    const range = req.headers.range;
    const response = await driveClient.files.get({
      fileId: String(entry.driveFileId),
      alt: 'media',
      supportsAllDrives: true
    }, {
      responseType: 'stream',
      headers: range ? { Range: range } : {}
    });

    res.status(response.status === 206 ? 206 : 200);
    res.setHeader('Content-Type', entry.mimeType || response.headers['content-type'] || 'application/octet-stream');
    for (const header of ['content-length', 'content-range', 'accept-ranges']) {
      if (response.headers[header]) res.setHeader(header, response.headers[header]);
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    response.data.on('error', (error) => {
      console.error('Site media stream failed:', error.message || error);
      if (!res.headersSent) res.status(502).end(); else res.destroy();
    });
    response.data.pipe(res);
  } catch (error) {
    console.error('Site media proxy error:', error.message || error);
    return res.status(404).json({ error: 'Media unavailable.' });
  }
});

app.get('/api/admin/inquiries', auth, (req, res) => {
  const query = String(req.query.q || '').trim().toLowerCase();
  const serviceFilter = String(req.query.service || '').trim();
  const statusFilter = String(req.query.status || '').trim();
  const allowedStatus = new Set(['new', 'in-progress', 'closed']);

  const inquiries = readInquiries()
    .map(inquiry => ({ ...inquiry, status: allowedStatus.has(inquiry.status) ? inquiry.status : 'new' }))
    .filter(inquiry => {
      if (serviceFilter && serviceFilter !== 'all' && inquiry.service !== serviceFilter) return false;
      if (statusFilter && statusFilter !== 'all' && inquiry.status !== statusFilter) return false;
      if (!query) return true;
      return [inquiry.name, inquiry.email, inquiry.message, inquiry.service]
        .map(value => String(value || '').toLowerCase())
        .some(value => value.includes(query));
    })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  res.json({ inquiries });
});

app.patch('/api/admin/inquiries/:id', auth, (req, res) => {
  const id = String(req.params.id || '').trim();
  const status = String(req.body?.status || '').trim();
  if (!id) return res.status(400).json({ error: 'Inquiry id is required.' });
  if (!['new', 'in-progress', 'closed'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status value.' });
  }

  const updated = updateInquiryById(id, current => ({
    ...current,
    status,
    updatedAt: new Date().toISOString()
  }));

  if (!updated) return res.status(404).json({ error: 'Inquiry not found.' });
  return res.json({ inquiry: updated });
});

app.delete('/api/admin/inquiries/:id', auth, (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Inquiry id is required.' });
  try {
    if (!deleteInquiryById(id)) return res.status(404).json({ error: 'Inquiry not found.' });
    return res.json({ ok: true });
  } catch (error) {
    console.error('Inquiry delete failed:', error);
    return res.status(500).json({ error: 'Could not delete this inquiry.' });
  }
});

// A catalog tab label (Beach, Nature, ...) as stored on an uploaded product.
const CATALOG_CATEGORY_PATTERN = /^[\p{L}\p{N} &'-]{1,40}$/u;

// What the admin page stamps product uploads with. The browser draws the mark
// (see src/app/watermark.ts) because sharp cannot run on the production CPU.
app.get('/api/admin/watermark', auth, (req, res) => {
  res.json({ text: WATERMARK_TEXT, style: WATERMARK_STYLE });
});

app.post('/api/admin/products', auth, async (req, res) => {
  const { title, category, price, description, media, watermarked } = req.body || {};
  if (!title || !category || !Number.isInteger(price) || price < 100 || !media?.data || !media?.name || !media?.mimeType) {
    return res.status(400).json({ error: 'Product details or media are invalid.' });
  }
  // The catalog tab the upload is filed under (Beach, Nature, ...). Gallery
  // photos get theirs from the gallery; an upload is not in the gallery, so
  // without this it would only ever show under "All". The admin picks from the
  // gallery's own category labels, so only its shape is checked here.
  const galleryCategory = String(req.body?.galleryCategory || '').trim();
  if (!CATALOG_CATEGORY_PATTERN.test(galleryCategory)) {
    return res.status(400).json({ error: 'Choose the catalog category this goes into.' });
  }

  // Images are published only as the watermarked copy; the upload as sent is
  // kept as the private master. Refusing an unmarked image, rather than
  // publishing it, also stops an admin tab still running an older build from
  // putting a clean photo in the shop.
  const isImage = String(media.mimeType).startsWith('image/');
  const markedBuffer = isImage && watermarked?.data ? Buffer.from(watermarked.data, 'base64') : null;
  if (isImage && (!markedBuffer || !isJpegBuffer(markedBuffer))) {
    return res.status(400).json({ error: 'The image was not watermarked. Reload the page and try again.' });
  }

  let originalFileName;
  try {
    const id = randomUUID();
    const fileExt = path.extname(media.name);
    if (isImage) {
      // Master first, as watermark-media.js does for the gallery, so a
      // watermarked copy is never published without its clean file behind it.
      // The folder is not served, so the extension is kept only as a label.
      originalFileName = `${id}${/^\.[a-z0-9]{1,8}$/i.test(fileExt) ? fileExt.toLowerCase() : ''}`;
      fs.writeFileSync(path.join(uploadOriginalsDir, originalFileName), Buffer.from(media.data, 'base64'));
    }
    const upload = await saveProductMedia(isImage
      ? { fileName: `${id}.jpg`, mimeType: 'image/jpeg', buffer: markedBuffer }
      : { fileName: `${id}${fileExt}`, mimeType: media.mimeType, buffer: Buffer.from(media.data, 'base64') });

    const product = ensureSku({
      id: randomUUID(),
      title,
      category,
      galleryCategory,
      price,
      description: description || '',
      mediaType: media.mimeType.startsWith('video/') ? 'video' : 'image',
      // What is published, which for an image is the watermarked JPEG.
      mediaMimeType: isImage ? 'image/jpeg' : media.mimeType,
      fileName: upload.fileName,
      ...(isImage ? { originalFileName, originalMimeType: media.mimeType, watermarked: true, watermarkStyle: WATERMARK_STYLE } : {}),
      driveFileId: upload.driveFileId,
      driveMimeType: upload.driveMimeType,
      storageProvider: upload.storageProvider,
      image: upload.image,
      published: true,
      createdAt: new Date().toISOString()
    });

    products.unshift(product);
    if (!writeProductsToDisk()) {
      return res.status(500).json({ error: 'Media uploaded but product could not be saved.' });
    }
    return res.status(201).json(resolveProductImageForResponse(product));
  } catch (error) {
    console.error(error);
    // Nothing was published, so the master would be an orphan.
    removeProductOriginal({ originalFileName });
    return res.status(500).json({ error: 'Media upload failed.' });
  }
});

app.post('/api/admin/products/from-gallery', auth, (req, res) => {
  const { title, category, price, description, details, image, mediaType } = req.body || {};
  if (!title || !category || !Number.isInteger(price) || price < 100 || typeof image !== 'string' || !image.trim()) {
    return res.status(400).json({ error: 'Product details are invalid.' });
  }

  const trimmedImage = image.trim();
  if (!trimmedImage.startsWith('assets/gallery/')) {
    return res.status(400).json({ error: 'Only gallery images can be published from this endpoint.' });
  }

  const resolvedMediaType = mediaType === 'video' || /\.mp4(\?|$)/i.test(trimmedImage) ? 'video' : 'image';

  const absoluteImageUrl = `${origin.replace(/\/$/, '')}/${trimmedImage.replace(/^\/+/, '')}`;
  const product = ensureSku({
    id: randomUUID(),
    title,
    category,
    price,
    description: description || '',
    details: details || '',
    mediaType: resolvedMediaType,
    image: absoluteImageUrl,
    published: true,
    createdAt: new Date().toISOString()
  });

  products.unshift(product);
  if (!writeProductsToDisk()) {
    return res.status(500).json({ error: 'Product was created but could not be saved.' });
  }
  return res.status(201).json(resolveProductImageForResponse(product));
});

// Edits a published product's details. Only the fields sent are changed, so the
// catalog's edit form and the Manage products list can each send what they
// show. The media itself is not editable here: replace it by deleting and
// re-uploading, which keeps the watermark and master handling in one place.
app.patch('/api/admin/products/:id', auth, (req, res) => {
  const id = String(req.params.id || '').trim();
  const product = products.find(item => item.id === id);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  const body = req.body || {};
  const changes = {};
  if (body.title !== undefined) {
    const title = String(body.title).trim();
    if (!title || title.length > 120) return res.status(400).json({ error: 'Title must be 1 to 120 characters.' });
    changes.title = title;
  }
  if (body.category !== undefined) {
    const category = String(body.category).trim();
    if (!category || category.length > 60) return res.status(400).json({ error: 'Product type is invalid.' });
    changes.category = category;
  }
  if (body.galleryCategory !== undefined) {
    const galleryCategory = String(body.galleryCategory).trim();
    if (!CATALOG_CATEGORY_PATTERN.test(galleryCategory)) return res.status(400).json({ error: 'Choose the catalog category this goes into.' });
    changes.galleryCategory = galleryCategory;
  }
  if (body.price !== undefined) {
    // Cents, as on create. Checkout charges this value, so it has to be sane.
    if (!Number.isInteger(body.price) || body.price < 100 || body.price > 10000000) {
      return res.status(400).json({ error: 'Price must be at least $1.' });
    }
    changes.price = body.price;
  }
  for (const field of ['description', 'details']) {
    if (body[field] === undefined) continue;
    const value = String(body[field]).trim();
    if (value.length > 5000) return res.status(400).json({ error: `The ${field} is too long.` });
    changes[field] = value;
  }
  if (!Object.keys(changes).length) return res.status(400).json({ error: 'Nothing to change.' });

  const previous = { ...product };
  Object.assign(product, changes, { updatedAt: new Date().toISOString() });
  if (!writeProductsToDisk()) {
    // Keep memory and disk in step: a change that was not saved would vanish
    // on the next restart while the shop kept showing it until then.
    Object.keys(product).forEach(key => { if (!(key in previous)) delete product[key]; });
    Object.assign(product, previous);
    return res.status(500).json({ error: 'The change could not be saved.' });
  }
  return res.json(resolveProductImageForResponse(product));
});

app.delete('/api/admin/products/:id', auth, async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Product id is required.' });

  const product = products.find(item => item.id === id);
  if (!product) return res.status(404).json({ error: 'Product not found.' });

  products = products.filter(item => item.id !== id);

  await removeProductMedia(product);
  if (!writeProductsToDisk()) {
    return res.status(500).json({ error: 'Product removed from memory but could not be saved.' });
  }

  return res.json({ ok: true, id });
});

app.patch('/api/admin/gallery/category', auth, async (req, res) => {
  const image = toGalleryRelativeImage(req.body?.image);
  const requestedCategory = String(req.body?.category || '').trim();
  if (!image || !requestedCategory) {
    return res.status(400).json({ error: 'Image and category are required.' });
  }

  if (!image.startsWith('assets/gallery/')) {
    return res.status(400).json({ error: 'Only gallery images can be moved.' });
  }

  const parts = image.split('/');
  if (parts.length < 4) {
    return res.status(400).json({ error: 'Image path is invalid.' });
  }

  const currentFolder = String(parts[2] || '').toLowerCase();
  const fileName = decodeURIComponent(parts.slice(3).join('/'));
  const targetFolder = toCategoryFolder(requestedCategory);
  const availableFolders = new Set(listGalleryCategories());
  if (!availableFolders.has(targetFolder)) {
    return res.status(400).json({ error: 'Target category is invalid.' });
  }

  const sourcePath = path.join(galleryDir, currentFolder, fileName);
  const destinationPath = path.join(galleryDir, targetFolder, fileName);
  // fileName/currentFolder come from the client; without this, a "../.."
  // segment in the image path would let path.join resolve outside galleryDir
  // entirely, turning this into an arbitrary file move on disk.
  const galleryRoot = path.resolve(galleryDir) + path.sep;
  if (!path.resolve(sourcePath).startsWith(galleryRoot) || !path.resolve(destinationPath).startsWith(galleryRoot)) {
    return res.status(400).json({ error: 'Image path is invalid.' });
  }
  const nextImage = `assets/gallery/${targetFolder}/${encodeURIComponent(fileName)}`;

  // The bucket is what serves the gallery, so a host without the photos on
  // disk can still recategorise them -- the move just happens only in R2.
  const hasLocalCopy = fs.existsSync(sourcePath);
  if (!hasLocalCopy && !isR2Configured()) {
    return res.status(404).json({ error: 'Source media file was not found.' });
  }

  if (currentFolder !== targetFolder) {
    if (hasLocalCopy) {
      if (fs.existsSync(destinationPath)) {
        return res.status(409).json({ error: 'A file with the same name already exists in that category.' });
      }
      fs.renameSync(sourcePath, destinationPath);
    }

    // Keep the bucket in step. If this fails the local move has already
    // happened, so roll it back rather than leave disk and CDN disagreeing.
    if (isR2Configured()) {
      try {
        await moveGalleryObjectInR2(image, nextImage);
      } catch (error) {
        console.error('R2 category move failed; rolling back local move.', error.message || error);
        if (hasLocalCopy) {
          try {
            fs.renameSync(destinationPath, sourcePath);
          } catch (rollbackError) {
            console.error('Rollback of local move also failed.', rollbackError.message || rollbackError);
          }
        }
        return res.status(502).json({ error: 'Could not move the media in remote storage. Nothing was changed.' });
      }
    }
  }

  const nextPublicImage = toGalleryPublicImage(nextImage);

  products = products.map(product => {
    const relative = toGalleryRelativeImage(product.image);
    if (relative !== image) return product;
    return {
      ...product,
      image: isCdnEnabled() ? nextPublicImage : toAbsoluteImage(nextImage)
    };
  });
  if (!writeProductsToDisk()) {
    return res.status(500).json({ error: 'Gallery update saved in memory but failed to persist.' });
  }

  if (fs.existsSync(galleryManifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(galleryManifestPath, 'utf8'));
      if (Array.isArray(manifest)) {
        const categoryLabel = targetFolder.charAt(0).toUpperCase() + targetFolder.slice(1);
        const updated = manifest.map(item => {
          // Manifest entries are absolute CDN URLs in R2 mode and relative
          // paths otherwise; normalise both sides before comparing.
          if (toGalleryRelativeImage(item?.image) !== image) return item;
          return {
            ...item,
            category: categoryLabel,
            image: nextPublicImage
          };
        });
        fs.writeFileSync(galleryManifestPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      }
    } catch (error) {
      console.error('Failed to update gallery manifest after category move:', error);
    }
  }

  return res.json({
    ok: true,
    image: nextPublicImage,
    absoluteImage: isCdnEnabled() ? nextPublicImage : toAbsoluteImage(nextImage),
    category: targetFolder.charAt(0).toUpperCase() + targetFolder.slice(1)
  });
});

// Renames a gallery-derived product's display title from the admin "Published
// products" grid. Scoped to assets/gallery/ images only -- a product with a
// real backing record (checkoutEnabled) is edited through the catalog page's
// full edit form instead, which does not call this route.
// Writes fields onto a gallery photo's entry in descriptions.json and mirrors
// them into the served manifest, so the change shows without a redeploy. The
// bucket's descriptions.json is the source of truth: the manifest is rebuilt
// from it on every deploy (scripts/generate-gallery-manifest.js), which is
// what keeps these edits across restarts.
async function updateGalleryEntry(image, fields) {
  const parts = image.split('/');
  const category = String(parts[2] || '').toLowerCase();
  const fileName = decodeURIComponent(parts.slice(3).join('/'));
  const descriptions = await readGalleryDescriptions();
  const key = `${category}/${fileName}`;
  // A photo moved to another category still has its entry under the old
  // folder (the move does not re-key descriptions.json). The manifest reads the
  // new key first, so starting that key empty would drop the photo's caption,
  // its alt text, at the next deploy. Carry the old entry over: the bare
  // filename key, else the one other folder's entry for this exact file.
  const others = Object.keys(descriptions).filter(other => other !== key && other.endsWith(`/${fileName}`));
  const inherited = descriptions[key] || descriptions[fileName] || (others.length === 1 ? descriptions[others[0]] : undefined);
  const entry = { ...inherited };
  for (const [field, value] of Object.entries(fields)) {
    // An emptied optional field is removed rather than stored blank, so the
    // app falls back to its default (no description, the standard price).
    if (value === '' || value === null) delete entry[field];
    else entry[field] = value;
  }
  descriptions[key] = entry;
  await writeGalleryDescriptions(descriptions);

  if (fs.existsSync(galleryManifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(galleryManifestPath, 'utf8'));
      if (Array.isArray(manifest)) {
        const updated = manifest.map(item => {
          if (toGalleryRelativeImage(item?.image) !== image) return item;
          const next = { ...item };
          for (const [field, value] of Object.entries(fields)) {
            if (value === '' || value === null) delete next[field];
            else next[field] = value;
          }
          return next;
        });
        fs.writeFileSync(galleryManifestPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      }
    } catch (error) {
      console.error('Failed to update gallery manifest after an edit:', error);
    }
  }
}

function parseGalleryImage(raw) {
  const image = toGalleryRelativeImage(raw);
  if (!image || !image.startsWith('assets/gallery/')) return '';
  const parts = image.split('/');
  if (parts.length < 4 || !decodeURIComponent(parts.slice(3).join('/'))) return '';
  return image;
}

app.patch('/api/admin/gallery/title', auth, async (req, res) => {
  const image = parseGalleryImage(req.body?.image);
  const title = String(req.body?.title || '').trim();
  if (!image || !title) return res.status(400).json({ error: 'Image and title are required.' });
  if (title.length > 120) return res.status(400).json({ error: 'Title must be 120 characters or fewer.' });
  try {
    await updateGalleryEntry(image, { title });
    return res.json({ ok: true, title });
  } catch (error) {
    console.error('Gallery rename failed:', error);
    return res.status(500).json({ error: 'Could not rename this item.' });
  }
});

// Shop details for a gallery photo that has no product record: its title, the
// description and details shown on its catalog card, and its price. Only the
// fields sent are changed. productDescription is kept apart from the photo's
// caption (`description`), which is its alt text and viewer caption.
app.patch('/api/admin/gallery/details', auth, async (req, res) => {
  const image = parseGalleryImage(req.body?.image);
  if (!image) return res.status(400).json({ error: 'Only gallery items can be edited here.' });
  const body = req.body || {};
  const fields = {};
  if (body.title !== undefined) {
    const title = String(body.title).trim();
    if (!title || title.length > 120) return res.status(400).json({ error: 'Title must be 1 to 120 characters.' });
    fields.title = title;
  }
  if (body.price !== undefined) {
    if (body.price !== null && (!Number.isInteger(body.price) || body.price < 100 || body.price > 10000000)) {
      return res.status(400).json({ error: 'Price must be at least $1.' });
    }
    fields.price = body.price;
  }
  for (const field of ['productDescription', 'details']) {
    if (body[field] === undefined) continue;
    const value = String(body[field] ?? '').trim();
    if (value.length > 5000) return res.status(400).json({ error: 'That text is too long.' });
    fields[field] = value;
  }
  if (!Object.keys(fields).length) return res.status(400).json({ error: 'Nothing to change.' });
  try {
    await updateGalleryEntry(image, fields);
    return res.json({ ok: true, image, ...fields });
  } catch (error) {
    console.error('Gallery details edit failed:', error);
    return res.status(500).json({ error: 'Could not save this item.' });
  }
});

app.post('/api/contact', rateLimit({ windowMs: 900000, max: 30, message: { error: 'Too many inquiries. Please try again shortly.' } }), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim();
  const service = String(req.body?.service || '').trim();
  const message = String(req.body?.message || '').trim();

  if (name.length < 2 || name.length > 120) return res.status(400).json({ error: 'Please enter your name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (service.length < 2 || service.length > 80) return res.status(400).json({ error: 'Please choose a service.' });
  if (message.length < 8 || message.length > 4000) return res.status(400).json({ error: 'Please include project details.' });

  // 3D printing inquiries can carry print details and model files/photos.
  let printRequest = null;
  if (printRequests.isPrintService(service)) {
    try {
      printRequest = printRequests.parsePrintRequest(req.body?.printRequest);
    } catch (error) {
      if (error instanceof printRequests.PrintRequestError) return res.status(400).json({ error: error.message });
      throw error;
    }
  }

  const inquiry = {
    id: randomUUID(),
    name,
    email,
    service,
    message,
    status: 'new',
    emailDelivered: false,
    createdAt: new Date().toISOString()
  };
  if (printRequest) {
    // Stored as the Windows path the admin opens: \\<server>\prints\_requests\...
    const folder = printRequests.saveToShare(inquiry, printRequest);
    const share = String(process.env.PRINT_INBOX_PATH || '').trim().replace(/[\\/]_inbox[\\/]?$/i, '');
    inquiry.printRequest = printRequests.describe(printRequest, folder && share ? `${share}\\${folder}` : folder);
  }

  try {
    appendInquiry(inquiry);

    let emailDelivered = false;
    try {
      emailDelivered = await sendInquiryEmail(inquiry);
    } catch (error) {
      console.error('Contact inquiry email failed:', error);
    }

    if (emailDelivered) {
      const emailedAt = new Date().toISOString();
      updateInquiryById(inquiry.id, current => ({
        ...current,
        emailDelivered: true,
        emailedAt
      }));
      inquiry.emailDelivered = true;
      inquiry.emailedAt = emailedAt;
    }

    console.log('Contact inquiry received:', inquiry.id, inquiry.service, inquiry.email);
    return res.status(201).json({ ok: true, id: inquiry.id, emailDelivered });
  } catch (error) {
    console.error('Contact inquiry save failed:', error);
    return res.status(500).json({ error: 'Could not submit your inquiry right now.' });
  }
});

app.post('/api/checkout', async (req, res) => {
  const product = products.find(item => item.id === req.body?.productId && item.published);
  if (!product) return res.status(404).json({ error: 'Product unavailable.' });
  if (!stripe) return res.status(503).json({ error: 'Stripe is not configured yet.' });

  const order = orderStore.createPendingOrder({
    kind: 'shop',
    items: [buildOrderItem(product, 1, req.body || {})]
  });

  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [buildCheckoutLineItem(product, 1)],
      metadata: { orderId: order.id, productId: product.id },
      client_reference_id: order.id,
      success_url: `${origin}/?checkout=success`,
      cancel_url: `${origin}/?checkout=cancel`
    });
  } catch (error) {
    console.error('Stripe session failed:', error?.message || error);
    return res.status(502).json({ error: 'Could not start checkout. Please try again.' });
  }

  orderStore.attachSession(order.id, session.id);
  res.json({ url: session.url });
});

app.post('/api/checkout/preview', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe is not configured yet.' });
  const line = resolveCheckoutLine({ ...req.body, quantity: 1 });
  if (line.error) return res.status(400).json({ error: line.error });

  const order = orderStore.createPendingOrder({
    kind: 'shop',
    items: [buildOrderItem(line.product, 1, line.entry)],
    metadata: { preview: 'true' }
  });

  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [buildCheckoutLineItem(line.product, 1)],
      metadata: { orderId: order.id, previewSku: line.product.sku || '', preview: 'true' },
      client_reference_id: order.id,
      success_url: `${origin}/?checkout=success`,
      cancel_url: `${origin}/?checkout=cancel`
    });
  } catch (error) {
    console.error('Stripe session failed:', error?.message || error);
    return res.status(502).json({ error: 'Could not start checkout. Please try again.' });
  }

  orderStore.attachSession(order.id, session.id);
  res.json({ url: session.url });
});

app.post('/api/checkout/cart', async (req, res) => {
  const incomingItems = Array.isArray(req.body?.items) ? req.body.items : [];
  const digitalDeliveryEmail = String(req.body?.digitalDeliveryEmail || '').trim();
  const digitalEmailOptIn = req.body?.digitalEmailOptIn === true;
  if (!incomingItems.length) return res.status(400).json({ error: 'Cart is empty.' });
  if (!stripe) return res.status(503).json({ error: 'Stripe is not configured yet.' });
  const requiresDigitalDelivery = incomingItems.some(entry => String(entry?.orderType || '').trim() === 'digital');
  if (requiresDigitalDelivery && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(digitalDeliveryEmail)) {
    return res.status(400).json({ error: 'A valid digital delivery email is required for digital items.' });
  }

  const lineItems = [];
  const orderItems = [];
  for (const entry of incomingItems) {
    if (entry?.productId) {
      const quantity = Math.max(1, Math.min(MAX_DIGITAL_QUANTITY, parseInt(entry?.quantity, 10) || 1));
      const product = products.find(item => item.id === entry.productId && item.published);
      if (!product) return res.status(404).json({ error: 'One or more cart items are unavailable.' });
      lineItems.push(buildCheckoutLineItem(product, quantity));
      orderItems.push(buildOrderItem(product, quantity, entry));
      continue;
    }

    if (entry?.preview) {
      const line = resolveCheckoutLine(entry);
      if (line.error) return res.status(400).json({ error: line.error });
      lineItems.push(buildCheckoutLineItem(line.product, line.quantity));
      orderItems.push(buildOrderItem(line.product, line.quantity, line.entry));
      continue;
    }

    return res.status(400).json({ error: 'Cart item format is invalid.' });
  }

  const order = orderStore.createPendingOrder({
    kind: 'shop',
    email: requiresDigitalDelivery ? digitalDeliveryEmail : '',
    items: orderItems,
    metadata: { digitalEmailOptIn: String(digitalEmailOptIn) }
  });

  let session;
  try {
    session = await stripe.checkout.sessions.create({
    mode: 'payment',
    payment_method_types: ['card'],
    line_items: lineItems,
    metadata: {
      orderId: order.id,
      cartSize: String(lineItems.length),
      hasDigitalItems: requiresDigitalDelivery ? 'true' : 'false',
      digitalDeliveryEmail: requiresDigitalDelivery ? digitalDeliveryEmail.slice(0, 200) : '',
      digitalEmailOptIn: requiresDigitalDelivery ? String(digitalEmailOptIn) : 'false'
    },
    client_reference_id: order.id,
    customer_email: requiresDigitalDelivery ? digitalDeliveryEmail : undefined,
    success_url: `${origin}/?checkout=success`,
    cancel_url: `${origin}/?checkout=cancel`
    });
  } catch (error) {
    console.error('Stripe session failed:', error?.message || error);
    return res.status(502).json({ error: 'Could not start checkout. Please try again.' });
  }

  orderStore.attachSession(order.id, session.id);
  res.json({ url: session.url });
});

// ---------------------------------------------------------------- booking
app.get('/api/booking/slots', (req, res) => {
  res.json({
    slots: bookingStore.listOpenSlots({
      from: String(req.query.from || '').trim(),
      to: String(req.query.to || '').trim(),
      service: String(req.query.service || '').trim()
    }),
    depositRate: bookingStore.DEPOSIT_RATE,
    refundPolicy: bookingStore.refundPolicyText(),
    holdMinutes: bookingStore.holdMinutes()
  });
});

// Shared by /api/booking/hold and /api/booking/request-hold: holds an already
// -identified slot, opens a Stripe session for the deposit, and returns either
// an { error, status } to relay as-is or the response body to send. The hold
// expires on its own if the client never pays, so an abandoned checkout cannot
// park a date indefinitely.
async function holdSlotAndCheckout(slotId, { name, email, phone, notes }) {
  const held = bookingStore.holdSlot(slotId, { name, email, phone, notes });
  if (held.error) return { error: held.error, status: held.status || 400 };

  const booking = held.booking;
  const order = orderStore.createPendingOrder({
    kind: 'booking',
    email: booking.email,
    items: [{
      productId: '',
      sku: `BOOKING-${booking.date}${booking.startTime ? `-${booking.startTime}` : ''}`,
      title: `${booking.service} session deposit (${booking.date}${booking.startTime ? ` at ${booking.startTime}` : ''})`,
      mediaType: 'image',
      imageKey: '',
      quantity: 1,
      unitAmount: booking.deposit,
      orderType: 'booking',
      isPrint: false,
      printSize: '',
      printUnitPrice: 0,
      deliverDigital: false,
      downloads: 0
    }],
    metadata: { bookingId: booking.id, slotId: booking.slotId }
  });
  bookingStore.attachOrder(booking.id, order.id);

  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: booking.deposit,
          product_data: {
            name: `${booking.service} session deposit`,
            description: `Reserves ${booking.date}. Balance of $${(booking.balanceDue / 100).toFixed(2)} due on the day. ${booking.refundPolicy}`
          }
        }
      }],
      metadata: { orderId: order.id, bookingId: booking.id },
      client_reference_id: order.id,
      customer_email: booking.email,
      success_url: `${origin}/?booking=success`,
      cancel_url: `${origin}/?booking=cancel`
    });
  } catch (error) {
    console.error('Stripe booking session failed:', error?.message || error);
    // Give the day straight back rather than leaving it held for the full window.
    bookingStore.cancelBooking(booking.id);
    return { error: 'Could not start checkout. Please try again.', status: 502 };
  }

  orderStore.attachSession(order.id, session.id);
  return { body: { url: session.url, bookingId: booking.id, deposit: booking.deposit, balanceDue: booking.balanceDue } };
}

// Holds the day, then opens a Stripe session for the deposit.
app.post('/api/booking/hold', rateLimit({ windowMs: 900000, max: 20, message: { error: 'Too many booking attempts. Please try again shortly.' } }), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim();
  if (name.length < 2 || name.length > 120) return res.status(400).json({ error: 'Please enter your name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (!stripe) return res.status(503).json({ error: 'Stripe is not configured yet.' });

  const result = await holdSlotAndCheckout(String(req.body?.slotId || ''), {
    name,
    email,
    phone: String(req.body?.phone || '').trim(),
    notes: String(req.body?.notes || '').trim()
  });
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json(result.body);
});

// A visitor requesting a date with nothing published: creates the slot on
// demand (priced from the service's listed starting price, since there is no
// studio-set fee to read yet) and then reuses the exact same hold + Stripe
// pipeline as booking an already-published time.
app.post('/api/booking/request-hold', rateLimit({ windowMs: 900000, max: 20, message: { error: 'Too many booking attempts. Please try again shortly.' } }), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim();
  if (name.length < 2 || name.length > 120) return res.status(400).json({ error: 'Please enter your name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (!stripe) return res.status(503).json({ error: 'Stripe is not configured yet.' });

  const created = bookingStore.createRequestedSlot({
    service: req.body?.service,
    date: req.body?.date,
    startTime: req.body?.startTime
  });
  if (created.error) return res.status(created.status || 400).json({ error: created.error });

  const result = await holdSlotAndCheckout(created.slotId, {
    name,
    email,
    phone: String(req.body?.phone || '').trim(),
    notes: String(req.body?.notes || '').trim()
  });
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json(result.body);
});

// The shape a customer's own lookup is allowed to see: no internal fields
// (slotId, orderId, refundCutoffHours, notes) beyond what they need to check
// status, pay the balance, or add the session to their calendar.
function publicBookingView(booking) {
  return {
    id: booking.id,
    confirmationCode: booking.confirmationCode,
    service: booking.service,
    date: booking.date,
    startTime: booking.startTime || '',
    endTime: booking.endTime || '',
    agreedTime: booking.agreedTime || '',
    status: booking.status,
    name: booking.name,
    email: booking.email,
    location: booking.location || '',
    sessionFee: booking.sessionFee,
    deposit: booking.deposit,
    balanceDue: booking.balanceDue,
    balancePaid: Boolean(booking.balancePaidAt),
    refundPolicy: booking.refundPolicy,
    refundable: bookingStore.isRefundable(booking)
  };
}

app.post('/api/bookings/lookup', rateLimit({ windowMs: 900000, max: 20, message: { error: 'Too many lookup attempts. Please try again shortly.' } }), (req, res) => {
  const booking = bookingStore.findBookingByConfirmation(req.body?.confirmationCode, req.body?.email);
  if (!booking) return res.status(404).json({ error: 'No booking found for that email and confirmation code.' });
  res.json({ booking: publicBookingView(booking) });
});

// Re-verifies the code+email pair rather than trusting the booking id alone
// (an unguessable UUID, but this keeps every public booking action gated the
// same way instead of some routes trusting the id by itself). Reads from
// either the body (POST) or the query string (GET, e.g. the .ics download).
function requireBookingMatch(req, res) {
  const booking = bookingStore.findBookingByConfirmation(
    req.body?.confirmationCode || req.query?.confirmationCode,
    req.body?.email || req.query?.email
  );
  if (!booking || booking.id !== String(req.params.id || '')) {
    res.status(404).json({ error: 'No booking found for that email and confirmation code.' });
    return null;
  }
  return booking;
}

app.get('/api/bookings/:id/calendar.ics', (req, res) => {
  const booking = requireBookingMatch(req, res);
  if (!booking) return;
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="demori-studio-${booking.date}.ics"`);
  res.send(ics.buildCalendar([booking], { calendarName: `Demori Studio -- ${booking.date}` }));
});

// Pays the remaining balance online by card. Only available once the deposit
// is confirmed and the balance is not already paid (online, or by the admin
// marking an off-site payment).
app.post('/api/bookings/:id/balance-checkout', rateLimit({ windowMs: 900000, max: 20, message: { error: 'Too many attempts. Please try again shortly.' } }), async (req, res) => {
  const booking = requireBookingMatch(req, res);
  if (!booking) return;
  if (booking.status !== bookingStore.BOOKING.CONFIRMED) return res.status(409).json({ error: 'This booking has no confirmed deposit yet.' });
  if (booking.balancePaidAt) return res.status(409).json({ error: 'The balance has already been paid.' });
  if (!stripe) return res.status(503).json({ error: 'Stripe is not configured yet.' });

  const order = orderStore.createPendingOrder({
    kind: 'booking-balance',
    email: booking.email,
    items: [{
      productId: '',
      sku: `BOOKING-BALANCE-${booking.date}`,
      title: `${booking.service} session balance (${booking.date})`,
      mediaType: 'image',
      imageKey: '',
      quantity: 1,
      unitAmount: booking.balanceDue,
      orderType: 'booking-balance',
      isPrint: false,
      printSize: '',
      printUnitPrice: 0,
      deliverDigital: false,
      downloads: 0
    }],
    metadata: { bookingId: booking.id }
  });

  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: booking.balanceDue,
          product_data: {
            name: `${booking.service} session balance`,
            description: `Remaining session fee balance for ${booking.date}.`
          }
        }
      }],
      metadata: { orderId: order.id, bookingId: booking.id },
      client_reference_id: order.id,
      customer_email: booking.email,
      success_url: `${origin}/?booking=balance-paid`,
      cancel_url: `${origin}/?booking=balance-cancel`
    });
  } catch (error) {
    console.error('Stripe balance checkout failed:', error?.message || error);
    return res.status(502).json({ error: 'Could not start checkout. Please try again.' });
  }

  orderStore.attachSession(order.id, session.id);
  res.json({ url: session.url });
});

app.post('/api/admin/bookings/:id/balance/mark-paid', auth, (req, res) => {
  const result = bookingStore.markBalancePaidManually(String(req.params.id || ''));
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.json({ booking: result.booking });
});

// Interest in a date with no open time -- see bookingStore.joinWaitlist.
// Public and unauthenticated, rate-limited like the other booking-form
// endpoints.
app.post('/api/booking/waitlist', rateLimit({ windowMs: 900000, max: 20, message: { error: 'Too many attempts. Please try again shortly.' } }), (req, res) => {
  const result = bookingStore.joinWaitlist({
    date: req.body?.date,
    name: req.body?.name,
    email: req.body?.email,
    phone: req.body?.phone,
    notes: req.body?.notes
  });
  if (result.error) return res.status(400).json({ error: result.error });
  res.status(201).json({ ok: true });
});

app.get('/api/admin/bookings', auth, (req, res) => {
  bookingStore.releaseExpiredHolds();
  const status = String(req.query.status || '').trim();
  const all = bookingStore.readBookings()
    .map(booking => ({ ...booking, refundable: bookingStore.isRefundable(booking) }))
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  res.json({ bookings: !status || status === 'all' ? all : all.filter(booking => booking.status === status) });
});

app.get('/api/admin/booking/slots', auth, (req, res) => {
  bookingStore.releaseExpiredHolds();
  const blocks = bookingStore.readBlocks();
  const unblocks = bookingStore.readUnblocks();
  res.json({
    slots: bookingStore.readSlots()
      .map(slot => ({
        ...slot,
        // Surface whether a block rule currently hides this session, so the
        // admin can unblock it directly. booked/held slots are never 'blocked'
        // in the booking sense -- that flag is only meaningful for open ones.
        blocked: slot.status === bookingStore.SLOT.OPEN
          ? bookingStore.slotIsBlocked(slot, blocks, unblocks)
          : false
      }))
      .sort((left, right) => (
        String(left.date).localeCompare(String(right.date))
        || String(left.startTime || '').localeCompare(String(right.startTime || ''))
      ))
  });
});

// Publishes open hours for one day, or -- when endDate is present -- for
// every calendar day from date to endDate inclusive (the admin panel's
// week/month range options).
app.post('/api/admin/booking/slots', auth, (req, res) => {
  const endDate = String(req.body?.endDate || '').trim();
  const created = endDate
    ? bookingStore.publishRange({
      service: req.body?.service,
      startDate: req.body?.date,
      endDate,
      openTime: req.body?.openTime,
      closeTime: req.body?.closeTime,
      sessionFee: req.body?.sessionFee,
      sessionMinutes: req.body?.sessionMinutes,
      gapMinutes: req.body?.gapMinutes,
      location: req.body?.location,
      unblockDays: Boolean(req.body?.unblockDay)
    })
    : bookingStore.publishDay({
      service: req.body?.service,
      date: req.body?.date,
      openTime: req.body?.openTime,
      closeTime: req.body?.closeTime,
      sessionFee: req.body?.sessionFee,
      sessionMinutes: req.body?.sessionMinutes,
      gapMinutes: req.body?.gapMinutes,
      location: req.body?.location,
      unblockDay: Boolean(req.body?.unblockDay)
    });
  if (created.error) return res.status(400).json({ error: created.error });
  res.status(201).json({
    slots: created.slots,
    created: created.created,
    skipped: created.skipped,
    unblockedDay: Boolean(created.unblockedDay),
    daysPublished: created.daysPublished,
    daysAttempted: created.daysAttempted,
    daysSkippedPast: created.daysSkippedPast
  });
});

app.delete('/api/admin/booking/slots/:id', auth, (req, res) => {
  const removed = bookingStore.deleteSlot(String(req.params.id || ''));
  if (removed.error) return res.status(removed.status || 400).json({ error: removed.error });
  res.json({ ok: true });
});

// Recurring unavailability, e.g. Mon-Fri 09:00-17:00 for a day job. Reports how
// many already-published sessions each block hides, so the effect of adding one
// is visible without hunting through the calendar.
app.get('/api/admin/booking/blocks', auth, (req, res) => {
  const blocks = bookingStore.readBlocks();
  const slots = bookingStore.readSlots().filter(slot => slot.status === bookingStore.SLOT.OPEN);
  res.json({
    blocks: blocks.map(block => ({
      ...block,
      label: bookingStore.blockLabel(block),
      hiddenSessions: slots.filter(slot => bookingStore.slotIsBlocked(slot, [block])).length
    }))
  });
});

app.post('/api/admin/booking/blocks', auth, (req, res) => {
  const created = bookingStore.createBlock({
    weekdays: req.body?.weekdays,
    startTime: req.body?.startTime,
    endTime: req.body?.endTime,
    reason: req.body?.reason
  });
  if (created.error) return res.status(400).json({ error: created.error });
  const hidden = bookingStore.readSlots()
    .filter(slot => slot.status === bookingStore.SLOT.OPEN)
    .filter(slot => bookingStore.slotIsBlocked(slot, [created.block])).length;
  res.status(201).json({ block: created.block, hiddenSessions: hidden });
});

// One-off exceptions to the recurring blocks above: free a whole day or a
// single session so it can be published and booked. The unblock list is served
// with a count of sessions each rule currently frees, mirroring the block list.
app.get('/api/admin/booking/unblocks', auth, (req, res) => {
  const unblocks = bookingStore.readUnblocks();
  const blocks = bookingStore.readBlocks();
  res.json({
    unblocks: unblocks.map(rule => ({
      ...rule,
      label: bookingStore.unblockLabel(rule)
    }))
  });
});

// A single date/session, or -- when endDate is present -- every day from
// date to endDate inclusive that a block actually covers (the admin panel's
// bulk unblock).
app.post('/api/admin/booking/unblocks', auth, (req, res) => {
  const endDate = String(req.body?.endDate || '').trim();
  if (endDate) {
    const created = bookingStore.unblockRange({
      startDate: req.body?.date,
      endDate,
      reason: req.body?.reason
    });
    if (created.error) return res.status(400).json({ error: created.error });
    return res.status(201).json(created);
  }

  const created = bookingStore.createUnblock({
    date: req.body?.date,
    startTime: req.body?.startTime,
    reason: req.body?.reason
  });
  if (created.error) return res.status(created.status || 400).json({ error: created.error });
  res.status(201).json({ unblock: created.unblock });
});

app.delete('/api/admin/booking/unblocks/:id', auth, (req, res) => {
  const removed = bookingStore.deleteUnblock(String(req.params.id || ''));
  if (removed.error) return res.status(removed.status || 400).json({ error: removed.error });
  res.json({ ok: true });
});

app.delete('/api/admin/booking/blocks/:id', auth, (req, res) => {
  const removed = bookingStore.deleteBlock(String(req.params.id || ''));
  if (removed.error) return res.status(removed.status || 400).json({ error: removed.error });
  res.json({ ok: true });
});

app.get('/api/admin/booking/waitlist', auth, (req, res) => {
  res.json({ entries: bookingStore.listWaitlist({ date: String(req.query.date || '').trim() }) });
});

app.delete('/api/admin/booking/waitlist/:id', auth, (req, res) => {
  const removed = bookingStore.removeWaitlistEntry(String(req.params.id || ''));
  if (removed.error) return res.status(removed.status || 400).json({ error: removed.error });
  res.json({ ok: true });
});

// Emails everyone currently waiting on a date, then marks them notified --
// meant for after the admin frees the day up (removes a block, adds an
// unblock exception, or cancels the booking that was sitting on it).
app.post('/api/admin/booking/waitlist/:date/notify', auth, async (req, res) => {
  const date = String(req.params.date || '').trim();
  const entries = bookingStore.listWaitlist({ date }).filter(entry => !entry.notifiedAt);
  if (!entries.length) return res.json({ notified: 0, attempted: 0 });

  // Only entries actually emailed successfully are marked notified -- a
  // mailer outage must leave the rest retriable by clicking Notify again,
  // not silently mark them handled with no way to send it a second time.
  const succeededIds = [];
  for (const entry of entries) {
    try {
      if (await sendWaitlistNotifyEmail(entry)) succeededIds.push(entry.id);
    } catch (error) {
      console.error('Waitlist notify email failed:', error?.message || error);
    }
  }
  bookingStore.markWaitlistNotified(succeededIds);
  res.json({ notified: succeededIds.length, attempted: entries.length });
});

// Records the start time once studio and client have agreed it.
app.patch('/api/admin/bookings/:id/time', auth, (req, res) => {
  const updated = bookingStore.setAgreedTime(String(req.params.id || ''), req.body?.agreedTime);
  if (!updated) return res.status(404).json({ error: 'Booking not found.' });
  res.json({ booking: updated });
});

// Releases the day. Any deposit refund is issued by hand in Stripe -- `refundable`
// reports whether the client is still inside the window they agreed to.
app.post('/api/admin/bookings/:id/cancel', auth, (req, res) => {
  const booking = bookingStore.findBooking(String(req.params.id || ''));
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });
  const cancelled = bookingStore.cancelBooking(booking.id);
  res.json({ booking: { ...cancelled, refundable: bookingStore.isRefundable(booking) } });
});

// Signed download of a purchased master. The token names the order and line
// item, so it grants exactly one file and nothing else.
app.get('/api/download/:token', async (req, res) => {
  let decoded;
  try {
    decoded = jwt.verify(String(req.params.token || ''), process.env.JWT_SECRET, {
      issuer: 'demori-api',
      audience: 'demori-download'
    });
  } catch (error) {
    const expired = error?.name === 'TokenExpiredError';
    return res.status(expired ? 410 : 401).json({
      error: expired ? 'This download link has expired. Contact us and we will reissue it.' : 'Invalid download link.'
    });
  }

  // Everything past this point touched a real paid order and a real R2 read,
  // so it must never fail silently: with no catch here, a thrown error inside
  // an async handler becomes an unhandled rejection that Express never sees,
  // and the request just hangs (open connection, zero bytes) until the
  // buyer's browser gives up -- worse than a clean error for someone who paid.
  try {
    const order = orderStore.findOrderById(String(decoded?.orderId || ''));
    if (!order || order.status !== orderStore.STATUS.PAID) {
      return res.status(404).json({ error: 'Order not found.' });
    }

    const itemIndex = Number(decoded?.itemIndex);
    const item = Number.isInteger(itemIndex) ? order.items[itemIndex] : null;
    if (!item || !item.deliverDigital || !item.imageKey) {
      return res.status(404).json({ error: 'That item has no downloadable file.' });
    }

    const object = await fetchOriginalObject(item.imageKey);
    if (!object) return res.status(404).json({ error: 'File unavailable. Please contact us.' });

    const fileName = item.imageKey.split('/').pop() || 'demori-studio-download';
    res.setHeader('Content-Type', object.contentType || 'application/octet-stream');
    if (object.contentLength) res.setHeader('Content-Length', String(object.contentLength));
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    // Best-effort: a bad download count must not cost the buyer their file.
    try {
      orderStore.countDownload(order.id, itemIndex);
    } catch (error) {
      console.error('countDownload failed (continuing to serve the file):', error?.message || error);
    }

    object.body.on('error', (error) => {
      console.error('Download stream failed:', error?.message || error);
      if (!res.headersSent) res.status(502).end();
    });
    object.body.pipe(res);
  } catch (error) {
    console.error('Download route failed:', error?.message || error);
    if (!res.headersSent) res.status(500).json({ error: 'Could not process this download. Please contact us.' });
  }
});

app.get('/api/admin/orders', auth, (req, res) => {
  const status = String(req.query.status || '').trim();
  const all = orderStore.readOrders().sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  const filtered = !status || status === 'all' ? all : all.filter(order => order.status === status);
  res.json({ orders: filtered });
});

// Reissue delivery for an order the studio has checked -- covers a bounced
// email, an expired link, or a delivery that failed while the mailer was down.
app.post('/api/admin/orders/:id/resend', auth, async (req, res) => {
  const order = orderStore.findOrderById(String(req.params.id || ''));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status !== orderStore.STATUS.PAID) return res.status(400).json({ error: 'Order is not paid.' });

  orderStore.setDelivery(order.id, { status: orderStore.FULFILMENT.PENDING, error: '' });
  const updated = await fulfilOrder(orderStore.findOrderById(order.id));
  res.json({ order: updated });
});

app.get('/api/media/:token', async (req, res) => {
  if (!driveClient) return res.status(404).json({ error: 'Media proxy unavailable.' });

  try {
    const decoded = jwt.verify(String(req.params.token || ''), process.env.JWT_SECRET, {
      issuer: 'demori-api',
      audience: 'demori-media'
    });

    if (decoded?.provider !== 'gdrive' || !decoded?.fileId) {
      return res.status(400).json({ error: 'Invalid media token.' });
    }

    const mimeType = String(decoded?.mimeType || '').trim();
    if (mimeType) {
      res.setHeader('Content-Type', mimeType);
    }
    res.setHeader('Cache-Control', 'private, max-age=300');

    const response = await driveClient.files.get({
      fileId: String(decoded.fileId),
      alt: 'media',
      supportsAllDrives: true
    }, {
      responseType: 'stream'
    });

    response.data.on('error', (error) => {
      console.error('Drive media stream failed:', error.message || error);
      if (!res.headersSent) res.status(502).end();
    });

    response.data.pipe(res);
  } catch (error) {
    if (error?.name === 'TokenExpiredError' || error?.name === 'JsonWebTokenError') {
      return res.status(401).json({ error: 'Media token expired or invalid.' });
    }
    console.error('Media proxy error:', error.message || error);
    return res.status(404).json({ error: 'Media unavailable.' });
  }
});

async function stripeWebhook(req, res) {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.sendStatus(400);

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const orderId = String(session.metadata?.orderId || session.client_reference_id || '').trim();

    if (!orderId) {
      // Predates order records, or a session created outside this API. Nothing
      // to deliver, but do not fail the webhook -- Stripe would retry forever.
      console.warn('Paid session carried no order id:', session.id);
      return res.json({ received: true });
    }

    // markPaid is idempotent; a retry returns null and we fall through to the
    // stored order, so only the steps that have not succeeded are re-run.
    let order = orderStore.markPaid(orderId, {
      sessionId: session.id,
      paymentIntentId: String(session.payment_intent || ''),
      email: String(session.customer_details?.email || session.customer_email || ''),
      amountTotal: Number(session.amount_total) || 0,
      currency: String(session.currency || 'usd')
    }) || orderStore.findOrderById(orderId);

    if (!order) {
      console.warn('Paid session referenced an unknown order:', orderId);
      return res.json({ received: true });
    }

    try {
      await fulfilOrder(order);
    } catch (error) {
      // Never 500 here: Stripe retries on non-2xx, and the order is already
      // recorded as paid. The admin view shows what still needs attention.
      console.error('Order fulfilment failed:', error?.message || error);
    }
  }

  return res.json({ received: true });
}

loadProductsFromDisk();
console.log(`Products loaded: ${products.length}`);

// Bind the port before probing Google Drive, not after. The probe is a network
// round-trip with no timeout, and nothing served here needs it to have finished:
// gallery media is read straight off disk, and uploads re-check
// canUseGoogleDriveMedia() at call time. Blocking listen on it meant the dev
// server proxied gallery requests to a socket that was not open yet and logged
// ECONNREFUSED for the first seconds of every boot -- or forever, if Drive was
// unreachable.
// Async handlers that reject would otherwise crash the process under Express 4.
app.use((error, req, res, next) => {
  console.error('Unhandled route error:', error?.message || error);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: 'Unexpected server error.' });
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason?.message || reason);
});

// Bind to loopback: nginx proxies from 127.0.0.1, so nothing else needs to
// reach this port. Binding *:3000 would let any host on the LAN hit the API
// directly and forge X-Forwarded-For past the rate limiters above.
const bindHost = process.env.BIND_HOST || '127.0.0.1';
app.listen(port, bindHost, () => console.log(`Demori API running on http://${bindHost}:${port}`));
console.log(isCdnEnabled()
  ? `Gallery media: CDN (${r2Config.cdnUrl})`
  : 'Gallery media: local disk');

initializeMediaStorage().catch((error) => {
  console.error('Media storage init failed; continuing in local filesystem mode.', error.message || error);
});

// Delayed so it runs after startup settles (mailer init, etc.), then hourly.
setTimeout(() => { runScheduledBookingTasks().catch(error => console.error('Scheduled booking tasks failed:', error?.message || error)); }, 15000);
setInterval(() => { runScheduledBookingTasks().catch(error => console.error('Scheduled booking tasks failed:', error?.message || error)); }, 3600000);
