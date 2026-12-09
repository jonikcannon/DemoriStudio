// The watermark's text and style, shared by the two places that draw it:
//
//   scripts/watermark-media.js  stamps the R2 gallery with sharp, on a workstation
//   the admin "Manage products" upload, which stamps in the browser
//
// The browser path exists because sharp cannot load on the production CPU (no
// SSE4.2: it SIGILLs the whole API), so the server never draws the mark itself.
// It only hands these settings to the admin page. Keeping them in one module
// keeps a product upload looking the same as the gallery.
//
// This file must stay free of native modules: server.js requires it.

const WATERMARK_TEXT = String(process.env.WATERMARK_TEXT || 'DEMORI STUDIO').trim();

// stretch  one large mark centred and sized to span the full image width (default)
// tiled    repeats the mark diagonally across the frame -- busier, hardest to crop
// corner   discreet bottom-right mark
const STYLES = ['stretch', 'tiled', 'corner'];
const configuredStyle = String(process.env.WATERMARK_STYLE || 'stretch').trim().toLowerCase();
const WATERMARK_STYLE = STYLES.includes(configuredStyle) ? configuredStyle : 'stretch';

module.exports = { WATERMARK_TEXT, WATERMARK_STYLE, STYLES };
