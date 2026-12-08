// Bouwt PDFedit.html: één zelfstandig bestand met alle bibliotheken erin, werkt volledig offline.
// Gebruik: node build.js
const fs = require('fs');
const path = require('path');
const r = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const safe = (js) => js.replace(/<\/script/gi, '<\\/script');

new Function(r('src/app.js')); // stopt de build bij een syntaxfout in app.js

let html = r('src/index.html');
const parts = {
  '/*CSS*/': r('src/app.css'),
  '<!--PDFJS-->': `<script>${safe(r('vendor/pdf.min.js'))}</script>`,
  '<!--WORKER-->': `<script id="pdfjs-worker-src" type="text/x-worker">${safe(r('vendor/pdf.worker.min.js'))}</script>`,
  '<!--PDFLIB-->': `<script>${safe(r('vendor/pdf-lib.min.js'))}</script>`,
  '<!--APP-->': `<script>${safe(r('src/app.js'))}</script>`,
};
for (const [k, v] of Object.entries(parts)) {
  if (!html.includes(k)) throw new Error('Placeholder ontbreekt: ' + k);
  html = html.split(k).join(v);
}
fs.writeFileSync(path.join(__dirname, 'PDFedit.html'), html);
console.log('PDFedit.html gebouwd (' + (html.length / 1048576).toFixed(1) + ' MB)');
