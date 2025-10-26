require('dotenv').config();
const express = require('express');
const axios = require('axios');
const https = require('https');
const fs = require('fs');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');

const app = express();
app.use(express.json({ limit: '1mb' }));

// ===== CONFIG =====
const WFO_BASE_URL = process.env.WFO_BASE_URL || 'https://192.168.226.60';
const WFO_USER = process.env.WFO_USER || 'wfoadmin';
const WFO_PASS = process.env.WFO_PASS || 'Avaya@123';
const ALLOW_INSECURE = (process.env.ALLOW_INSECURE || 'true').toLowerCase() === 'true';
const PORT = parseInt(process.env.PORT || '3000', 10);

// ===== AXIOS =====
const httpsAgent = new https.Agent({ rejectUnauthorized: !ALLOW_INSECURE });
const http = axios.create({ baseURL: WFO_BASE_URL, httpsAgent, timeout: 300000 }); // 5 min

// ===== INTERNAL TOKEN CACHE (not exposed) =====
const tokenCache = { value: null, expiresAt: 0 };
function extractToken(data) {
  if (!data) return null;
  if (typeof data === 'string') return data;
  const direct = data.token || data.Impact360AuthToken || data.authToken;
  if (typeof direct === 'string') return direct;
  if (data.result && typeof data.result.token === 'string') return data.result.token;
  if (data.AuthToken && typeof data.AuthToken.token === 'string') return data.AuthToken.token;
  if (data.authToken && typeof data.authToken.token === 'string') return data.authToken.token;
  return null;
}
async function fetchToken() {
  const { data } = await http.post(
    '/wfo/rest/core-api/auth/token',
    { user: WFO_USER, password: WFO_PASS },
    { headers: { 'Content-Type': 'application/json', Accept: 'application/json' } }
  );
  const token = extractToken(data);
  if (!token) throw new Error('Auth token not found in response: ' + JSON.stringify(data));
  tokenCache.value = token;
  tokenCache.expiresAt = Date.now() + 50 * 60 * 1000; // 50 min
  return tokenCache.value;
}
async function getToken() {
  if (tokenCache.value && Date.now() < tokenCache.expiresAt) return tokenCache.value;
  return await fetchToken();
}

// ===== HELPERS =====
function buildPeriod({ beginPeriod, endPeriod, timeOfDateBegin, timeOfDateEnd, type = 'Absolute', days = 0 }) {
  return { beginPeriod, endPeriod, timeOfDateBegin, timeOfDateEnd, type, days };
}
async function executeDynamicQuery({ conditionsString, requestedColumns, period }) {
  const token = await getToken();
  const body = { userID: 0, period: buildPeriod(period), conditionsString, requestedColumns };
  const { data } = await http.post('/DASWebAPI/Query/ExecuteDynamicQuery', body, {
    headers: { 'Content-Type': 'application/json', Impact360AuthToken: token },
  });
  return data;
}
async function requestExportStream(transactionId, useBearer = false) {
  const token = await getToken();
  const url = `/api/recording/locator/v1/export/interactions/${encodeURIComponent(transactionId)}`;
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'video/mp4, application/octet-stream, */*',
  };
  if (useBearer) headers.Authorization = `Bearer ${token}`;
  else headers.Impact360AuthToken = token;

  const body = {
    types: ['Audio'],
    encrypted: false,
    audio_format: 'as-recorded',
    screen_format: 'as-recorded',
    container_format: 'mp4',
  };
  return http.post(url, body, { headers, responseType: 'stream' });
}
function sendStream(transactionId, resp, res, inline) {
  const ct = resp.headers['content-type'] || 'application/octet-stream';
  const len = resp.headers['content-length'];

  if (ct.includes('application/json')) {
    let raw = '';
    resp.data.setEncoding('utf8');
    resp.data.on('data', ch => (raw += ch));
    resp.data.on('end', () => res.json(JSON.parse(raw)));
    return;
  }

  res.setHeader('Content-Type', ct);
  if (len) res.setHeader('Content-Length', len);
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${transactionId}.mp4"`);
  resp.data.pipe(res);
}

// ===== ROUTES (exactly two) =====

// 1) SEARCH — unchanged
app.post('/api/wfo/calls/search', async (req, res) => {
  try {
    const {
      beginPeriod, endPeriod,
      timeOfDateBegin = '00:00:00', timeOfDateEnd = '23:59:59',
      conditionsString,
      requestedColumns = ['ANI', 'DNIS', 'EXTENSION', 'PBX_LOGIN_ID'],
    } = req.body || {};

    if (!beginPeriod || !endPeriod || !conditionsString)
      return res.status(400).json({ error: 'beginPeriod, endPeriod, and conditionsString are required' });

    const data = await executeDynamicQuery({
      conditionsString, requestedColumns,
      period: { beginPeriod, endPeriod, timeOfDateBegin, timeOfDateEnd, type: 'Absolute', days: 0 },
    });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: 'ExecuteDynamicQuery failed', details: String(err?.message || err) });
  }
});

// 2) SINGLE EXPORT — play OR download via ?download=1
app.get('/api/wfo/recording/export/:transactionId', async (req, res) => {
  try {
    const { transactionId } = req.params;
    const download = String(req.query.download || '0') === '1'; // default inline play
    let resp;
    try {
      resp = await requestExportStream(transactionId, false);
    } catch (e1) {
      const st = e1?.response?.status;
      if (st === 401 || st === 403 || st === 406) resp = await requestExportStream(transactionId, true);
      else throw e1;
    }
    sendStream(transactionId, resp, res, /* inline */ !download);
  } catch (err) {
    const status = err?.response?.status;
    const body = err?.response?.data;
    res.status(502).json({
      error: 'Export failed',
      status,
      details: typeof body === 'string' ? body : (body ? JSON.stringify(body) : String(err.message || err)),
    });
  }
});

// ===== SWAGGER =====
const swaggerDoc = YAML.load(path.join(__dirname, 'swagger.yaml'));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerDoc, { explorer: true }));

app.listen(PORT, () => {
  console.log(`✅ Listening on http://localhost:${PORT}`);
  console.log(`📘 Swagger UI → http://localhost:${PORT}/docs`);
});
