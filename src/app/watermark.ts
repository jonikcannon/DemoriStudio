// Stamps the studio watermark onto an image in the browser, for product
// uploads from the admin "Manage products" form.
//
// This is a canvas port of scripts/watermark-media.js, which stamps the R2
// gallery with sharp. The server cannot do it: sharp SIGILLs on the production
// CPU. Sizes, opacities and placement match that script, so an uploaded product
// looks like a gallery photo. Change one, change the other.
//
// The server keeps the untouched file as the private master and publishes only
// what this returns.

export type WatermarkStyle = 'stretch' | 'tiled' | 'corner';
export interface WatermarkSettings { text: string; style: WatermarkStyle; }

const FONT_FAMILY = `Georgia, 'Times New Roman', serif`;
const STRETCH_WIDTH_RATIO = 0.92;
const JPEG_QUALITY = 0.92;

function setFont(ctx: CanvasRenderingContext2D, size: number) {
  ctx.font = `${size}px ${FONT_FAMILY}`;
  // Same 0.12em tracking as the SVG mark. Browsers without letterSpacing just
  // draw it untracked; the stretch sizing below measures what is actually drawn.
  (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = `${(size * 0.12).toFixed(2)}px`;
}

function drawStretch(ctx: CanvasRenderingContext2D, w: number, h: number, text: string) {
  const refSize = 200;
  setFont(ctx, refSize);
  const natural = ctx.measureText(text).width || 1;
  const fontSize = Math.max(14, Math.floor(refSize * (w * STRETCH_WIDTH_RATIO) / natural));
  setFont(ctx, fontSize);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.4)';
  ctx.shadowOffsetY = Math.max(1, Math.round(fontSize * 0.03));
  // Canvas blur is roughly twice an SVG feDropShadow's stdDeviation.
  ctx.shadowBlur = 2 * Math.max(1, Math.round(fontSize * 0.04));
  ctx.fillStyle = 'rgba(255, 255, 255, 0.34)';
  ctx.fillText(text, w / 2, h / 2 + fontSize * 0.34);
}

function drawTiled(ctx: CanvasRenderingContext2D, w: number, h: number, text: string) {
  const fontSize = Math.max(12, Math.round(w * 0.022));
  const stepX = Math.round(fontSize * 13);
  const stepY = Math.round(fontSize * 7);
  setFont(ctx, fontSize);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
  for (let y = Math.round(stepY / 2); y < h + stepY; y += stepY) {
    // Offset every other row so the marks do not line up into obvious columns.
    const offset = ((y / stepY) | 0) % 2 ? Math.round(stepX / 2) : 0;
    for (let x = -stepX + offset; x < w + stepX; x += stepX) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(-30 * Math.PI / 180);
      ctx.fillText(text, 0, 0);
      ctx.restore();
    }
  }
}

function drawCorner(ctx: CanvasRenderingContext2D, w: number, h: number, text: string) {
  const fontSize = Math.max(14, Math.round(w * 0.028));
  const pad = Math.round(fontSize * 0.9);
  setFont(ctx, fontSize);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowOffsetY = Math.max(1, Math.round(fontSize * 0.05));
  ctx.shadowBlur = 2 * Math.max(1, Math.round(fontSize * 0.06));
  ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
  ctx.fillText(text, w - pad, h - pad);
}

// Returns a full-resolution JPEG with the mark applied. Throws rather than
// returning the input: a photo the browser cannot decode must not be
// published unmarked.
export async function watermarkImage(file: Blob, settings: WatermarkSettings): Promise<Blob> {
  const text = settings.text.trim();
  if (!text) throw new Error('No watermark text is configured.');

  let bitmap: ImageBitmap;
  try {
    // from-image applies EXIF orientation, so the mark lands upright on the
    // photo as it is displayed, as sharp's rotate() does on the gallery.
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('This browser could not read that image, so it could not be watermarked. Try a JPEG or PNG.');
  }

  const w = bitmap.width;
  const h = bitmap.height;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) { bitmap.close(); throw new Error('Could not prepare the image for watermarking.'); }

  // JPEG has no alpha: give transparent PNGs a white ground instead of black.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  if (settings.style === 'tiled') drawTiled(ctx, w, h, text);
  else if (settings.style === 'corner') drawCorner(ctx, w, h, text);
  else drawStretch(ctx, w, h, text);

  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  // A canvas over the browser's size limit yields null instead of throwing.
  if (!blob) throw new Error('That image is too large for this browser to watermark. Try a smaller export.');
  return blob;
}
