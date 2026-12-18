'use strict';
const { cpSync, readFileSync, writeFileSync } = require('node:fs');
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
const { LEGAL_VERSION } = require('../server/store');
for (const name of ['privacy.html','terms.html']) {
  const file = 'dist/' + name;
  const html = readFileSync(file, 'utf8').replaceAll('%ORIGIN%', origin)
    .replaceAll('%OWNER%', 'Администрация клуба NOIR RIVER')
    .replaceAll('%CONTACT%', 'личным сообщением администратору клуба в игре или кнопкой «Пожаловаться»')
    .replaceAll('%LEGAL_VERSION%', LEGAL_VERSION);
  writeFileSync(file, html);
}
for (const name of ['play.js', 'admin.js']) {
  edit(name, /const socket = io\(\{ auth:/, "const socket = io({ path: '/api/club', addTrailingSlash: false, auth:");
  if (name === 'play.js') {
    edit(name, "['websocket', 'polling']", "['websocket']");
    edit(name, 'timeout: 8000 });', 'timeout: 20000 });');
  } else {
    edit(name, "auth: { token } });", "auth: { token }, transports: ['websocket'], timeout: 20000 });");
  }
}
writeFileSync('dist/robots.txt', 'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /avatar/\nSitemap: ' + origin + '/sitemap.xml\n');
writeFileSync('dist/sitemap.xml', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
  ['/', '/play', '/terms', '/privacy'].map(p => '<url><loc>' + origin + p + '</loc></url>').join('') + '</urlset>');
// Serve the pinned client even while the game server is starting up.
cpSync('node_modules/socket.io-client/dist/socket.io.min.js', 'dist/socket.io/socket.io.js');
