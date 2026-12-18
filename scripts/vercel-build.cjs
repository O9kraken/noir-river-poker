'use strict';
const { cpSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const host = 'https://noir-river-poker.onrender.com';
const origin = 'https://' + (process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || 'localhost');
cpSync('public', 'dist', { recursive: true });
function edit(file, pattern, value) {
  const path = 'dist/' + file;
  const src = readFileSync(path, 'utf8');
  const next = src.replace(pattern, value);
  if (src === next) throw Error('Expected template missing in ' + file);
  writeFileSync(path, next);
}
for (const name of ['index.html', 'play.html']) edit(name, /%ORIGIN%/g, origin);
// Render fills in site owner, contact and the current consent version.
for (const name of ['privacy.html', 'terms.html']) rmSync('dist/' + name);
for (const name of ['play.js', 'admin.js']) {
  // Browser connects directly to the one server that owns the tables.
  edit(name, /const socket = io\(\{ auth:/, "const socket = io('" + host + "', { auth:");
  if (name === 'play.js') {
    edit(name, "['websocket', 'polling']", "['websocket']");
  } else {
    edit(name, "{ auth: { token } });", "{ auth: { token }, transports: ['websocket'] });");
  }
}
writeFileSync('dist/robots.txt', 'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /avatar/\nSitemap: ' + origin + '/sitemap.xml\n');
writeFileSync('dist/sitemap.xml', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
  ['/', '/play', '/terms', '/privacy'].map(p => '<url><loc>' + origin + p + '</loc></url>').join('') + '</urlset>');
// Serve the pinned client even while the game server is starting up.
cpSync('node_modules/socket.io-client/dist/socket.io.min.js', 'dist/socket.io/socket.io.js');
