require('dotenv').config();
const express = require('express');
const compression = require('compression');
const path = require('path');
const fs = require('fs');
const cron = require('node-cron');
const app = express();

const PORT = process.env.PORT || 3000;

const OLD_HOST = 'shopeelivecreatormatch.up.railway.app';
const NEW_HOST = 'creatormatch.shopeelivesg.com';
app.use((req, res, next) => {
  if (req.hostname === OLD_HOST) {
    return res.redirect(301, `https://${NEW_HOST}${req.originalUrl}`);
  }
  next();
});

app.use(compression());
app.use(express.json({ limit: '50mb' }));
app.use(express.text({ limit: '50mb' }));

// API routes (new Supabase-backed backend)
const apiRouter = require('./api');
app.use('/api', apiRouter);

// Serve only the files the browser actually needs.
// Do NOT use express.static(__dirname): it publishes the whole project folder
// (api.js, server.js, schema.sql, migration scripts, ...) to anyone who asks.
app.get('/bulk_brand_application_upload_template.xlsx', (req, res) => {
  res.sendFile(path.join(__dirname, 'bulk_brand_application_upload_template.xlsx'));
});

// Serve main app for root — inject the shared API key from env at request time, so the real
// value is never committed to the (public-history) git repo, only a placeholder is.
const INDEX_HTML_PATH = path.join(__dirname, 'shopee-live-creator-match-supabase.html');
app.get('/', (req, res) => {
  fs.readFile(INDEX_HTML_PATH, 'utf8', (err, html) => {
    if (err) return res.status(500).send('Failed to load page');
    res.set('Content-Type', 'text/html');
    res.send(html.replace('__APP_SHARED_KEY__', process.env.APP_SHARED_KEY));
  });
});

// Schedule hourly sync of managed sellers/affiliates (every hour at :05 past)
cron.schedule('5 * * * *', async () => {
  console.log('[CRON] Starting hourly sync of managed data...');
  try {
    const result = await fetch(`http://localhost:${PORT}/api/syncManagedData`, {
      method: 'POST',
      headers: { 'X-App-Key': process.env.APP_SHARED_KEY }
    }).then(r => r.json());
    console.log('[CRON] Sync complete:', result);
  } catch (err) {
    console.error('[CRON] Sync failed:', err.message);
  }
});

// Schedule daily sync to Google Sheets (every day at 2:00 AM)
cron.schedule('0 2 * * *', async () => {
  console.log('[CRON] Starting daily Google Sheets sync...');
  try {
    const result = await fetch(`http://localhost:${PORT}/api/sync-google-sheets`, {
      method: 'POST',
      headers: { 'X-App-Key': process.env.APP_SHARED_KEY }
    }).then(r => r.json());
    console.log('[CRON] Google Sheets sync complete:', result);
  } catch (err) {
    console.error('[CRON] Google Sheets sync failed:', err.message);
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
