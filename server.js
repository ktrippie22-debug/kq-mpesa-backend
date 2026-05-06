/**
 * Kenya Airways — M-Pesa Daraja Backend
 * =======================================
 * Deploy on Render (free tier) or any Node host.
 *
 * ENDPOINTS
 *  POST /api/mpesa/stkpush        → Initiate STK push
 *  POST /api/mpesa/callback       → Safaricom result webhook
 *  GET  /api/mpesa/status/:id     → Poll payment status
 *  GET  /health                   → Uptime check
 *
 * ENV VARS  (set in Render → Environment)
 *  MPESA_CONSUMER_KEY        — From developer.safaricom.co.ke
 *  MPESA_CONSUMER_SECRET     — From developer.safaricom.co.ke
 *  MPESA_PASSKEY             — Lipa Na M-Pesa Online Passkey
 *  MPESA_SHORTCODE           — Your Business Shortcode (Paybill or Till)
 *  MPESA_ENVIRONMENT         — "sandbox" | "production"
 *  MPESA_CALLBACK_URL        — Public URL Safaricom POSTs to (this server /api/mpesa/callback)
 *  ALLOWED_ORIGINS           — Comma-separated CORS origins e.g. https://your-frontend.com
 *  PORT                      — (optional, defaults 3000)
 */

require('dotenv').config();
const express  = require('express');
const cors     = require('cors');
const axios    = require('axios');

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── CORS ────────────────────────────────────────────────────────────────────
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '*')
  .split(',').map(o => o.trim()).filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
      cb(null, true);
    } else {
      cb(new Error('Not allowed by CORS: ' + origin));
    }
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

app.use(express.json());

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const MPESA_ENV       = process.env.MPESA_ENVIRONMENT || 'sandbox';
const BASE_URL        = MPESA_ENV === 'production'
  ? 'https://api.safaricom.co.ke'
  : 'https://sandbox.safaricom.co.ke';

const CONSUMER_KEY    = process.env.MPESA_CONSUMER_KEY    || '';
const CONSUMER_SECRET = process.env.MPESA_CONSUMER_SECRET || '';
const PASSKEY         = process.env.MPESA_PASSKEY         ||
  'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919'; // sandbox default
const SHORTCODE       = process.env.MPESA_SHORTCODE       || '174379';    // sandbox default
const CALLBACK_URL    = process.env.MPESA_CALLBACK_URL    || 'https://kq-mpesa-backend.onrender.com/api/mpesa/callback';

// ─── IN-MEMORY PAYMENT STATE STORE ───────────────────────────────────────────
// In production you'd persist this to Redis or a DB.
// Render free tier resets on spin-down; for real money use a DB.
const paymentStore = new Map(); // checkoutRequestId → { status, data, createdAt }

function storePayment(checkoutRequestId, initialData) {
  paymentStore.set(checkoutRequestId, {
    status: 'PENDING',
    data:   initialData,
    createdAt: Date.now(),
  });
  // Auto-expire after 10 minutes to prevent memory leak
  setTimeout(() => paymentStore.delete(checkoutRequestId), 10 * 60 * 1000);
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

/** Get OAuth token from Safaricom */
async function getDarajaToken() {
  if (!CONSUMER_KEY || !CONSUMER_SECRET) {
    throw new Error('MPESA_CONSUMER_KEY and MPESA_CONSUMER_SECRET must be set in environment.');
  }
  const credentials = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString('base64');
  const res = await axios.get(`${BASE_URL}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${credentials}` },
    timeout: 10000,
  });
  if (!res.data?.access_token) throw new Error('Daraja returned no access_token');
  return res.data.access_token;
}

/** Build timestamp + password for STK push */
function buildStkPassword() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const timestamp =
    now.getFullYear() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds());
  const password = Buffer.from(SHORTCODE + PASSKEY + timestamp).toString('base64');
  return { timestamp, password };
}

/** Normalise any Kenyan phone number to 2547XXXXXXXX */
function normalisePhone(raw) {
  let v = String(raw).replace(/\D/g, '');
  if (v.startsWith('0'))                      v = '254' + v.slice(1);
  if (v.startsWith('7') || v.startsWith('1')) v = '254' + v;
  return v;
}

// ─── HEALTH CHECK ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status:      'ok',
    environment: MPESA_ENV,
    shortcode:   SHORTCODE,
    credentialsSet: !!(CONSUMER_KEY && CONSUMER_SECRET),
    timestamp:   new Date().toISOString(),
  });
});

// ─── POST /api/mpesa/stkpush ──────────────────────────────────────────────────
/**
 * Body: { phone, amount, accountRef, description }
 * Returns: { CheckoutRequestID, MerchantRequestID, ResponseCode, ResponseDescription, CustomerMessage }
 */
app.post('/api/mpesa/stkpush', async (req, res) => {
  try {
    const { phone, amount, accountRef = 'KQBooking', description = 'Kenya Airways ticket' } = req.body;

    if (!phone || !amount) {
      return res.status(400).json({ error: 'phone and amount are required' });
    }

    const phoneFormatted = normalisePhone(phone);
    if (!/^2547\d{8}$|^2541\d{8}$/.test(phoneFormatted)) {
      return res.status(400).json({ error: 'Invalid Safaricom phone number: ' + phoneFormatted });
    }

    const amountInt = Math.ceil(Number(amount));
    if (!amountInt || amountInt < 1) {
      return res.status(400).json({ error: 'Invalid amount: ' + amount });
    }

    const token               = await getDarajaToken();
    const { timestamp, password } = buildStkPassword();

    const stkPayload = {
      BusinessShortCode: SHORTCODE,
      Password:          password,
      Timestamp:         timestamp,
      TransactionType:   'CustomerPayBillOnline',
      Amount:            amountInt,
      PartyA:            phoneFormatted,
      PartyB:            SHORTCODE,
      PhoneNumber:       phoneFormatted,
      CallBackURL:       CALLBACK_URL,
      AccountReference:  String(accountRef).substring(0, 12),
      TransactionDesc:   String(description).substring(0, 13),
    };

    const stkRes = await axios.post(
      `${BASE_URL}/mpesa/stkpush/v1/processrequest`,
      stkPayload,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    );

    const stkData = stkRes.data;

    if (stkData.ResponseCode !== '0') {
      return res.status(502).json({
        error: stkData.ResponseDescription || 'STK push rejected by Safaricom',
        raw:   stkData,
      });
    }

    // Store pending status
    storePayment(stkData.CheckoutRequestID, {
      phone:       phoneFormatted,
      amount:      amountInt,
      accountRef,
      description,
      merchantReqId: stkData.MerchantRequestID,
    });

    console.log(`[STK] Initiated | CheckoutRequestID=${stkData.CheckoutRequestID} | Phone=${phoneFormatted} | Amount=${amountInt}`);

    return res.json(stkData);

  } catch (err) {
    console.error('[STK push error]', err?.response?.data || err.message);
    return res.status(500).json({
      error:   err?.response?.data?.errorMessage || err.message,
      details: err?.response?.data || null,
    });
  }
});

// ─── POST /api/mpesa/callback ─────────────────────────────────────────────────
/**
 * Safaricom POSTs the STK result here.
 * Always respond 200 immediately — Safaricom retries if it doesn't get 200.
 */
app.post('/api/mpesa/callback', (req, res) => {
  // Acknowledge immediately
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  try {
    const body    = req.body;
    const stk     = body?.Body?.stkCallback;
    if (!stk) {
      console.warn('[Callback] Unexpected payload shape:', JSON.stringify(body));
      return;
    }

    const checkoutRequestId = stk.CheckoutRequestID;
    const resultCode        = String(stk.ResultCode);
    const resultDesc        = stk.ResultDesc;

    const entry = paymentStore.get(checkoutRequestId);
    if (!entry) {
      console.warn('[Callback] Unknown CheckoutRequestID:', checkoutRequestId);
      // Still store it in case poll comes later
      paymentStore.set(checkoutRequestId, { status: resultCode === '0' ? 'SUCCESS' : 'FAILED', data: stk });
      return;
    }

    if (resultCode === '0') {
      // Payment succeeded — extract metadata items
      const items    = stk.CallbackMetadata?.Item || [];
      const getItem  = name => items.find(i => i.Name === name)?.Value ?? null;

      entry.status             = 'SUCCESS';
      entry.ResultCode         = resultCode;
      entry.ResultDesc         = resultDesc;
      entry.MpesaReceiptNumber = getItem('MpesaReceiptNumber');
      entry.TransactionDate    = String(getItem('TransactionDate') || '');
      entry.PhoneNumber        = String(getItem('PhoneNumber') || entry.data?.phone || '');
      entry.Amount             = getItem('Amount');

      console.log(`[Callback] SUCCESS | CheckoutRequestID=${checkoutRequestId} | Receipt=${entry.MpesaReceiptNumber}`);
    } else {
      entry.status     = 'FAILED';
      entry.ResultCode = resultCode;
      entry.ResultDesc = resultDesc;
      console.log(`[Callback] FAILED | CheckoutRequestID=${checkoutRequestId} | Code=${resultCode} | Desc=${resultDesc}`);
    }

    paymentStore.set(checkoutRequestId, entry);
  } catch (err) {
    console.error('[Callback processing error]', err.message);
  }
});

// ─── GET /api/mpesa/status/:checkoutRequestId ─────────────────────────────────
/**
 * Frontend polls this every POLL_INTERVAL_MS.
 * Returns: { status: 'PENDING' | 'SUCCESS' | 'FAILED', ...fields }
 */
app.get('/api/mpesa/status/:id', (req, res) => {
  const id    = req.params.id;
  const entry = paymentStore.get(id);

  if (!entry) {
    // Not found — could be the callback arrived before we stored it (rare race)
    // Return PENDING so the frontend keeps polling for a bit
    return res.json({ status: 'PENDING', note: 'Awaiting Safaricom callback' });
  }

  if (entry.status === 'SUCCESS') {
    return res.json({
      status:             'SUCCESS',
      ResultCode:         '0',
      ResultDesc:         entry.ResultDesc,
      MpesaReceiptNumber: entry.MpesaReceiptNumber,
      TransactionDate:    entry.TransactionDate,
      PhoneNumber:        entry.PhoneNumber,
      Amount:             entry.Amount,
    });
  }

  if (entry.status === 'FAILED') {
    return res.json({
      status:     'FAILED',
      ResultCode: entry.ResultCode,
      ResultDesc: entry.ResultDesc,
    });
  }

  return res.json({ status: 'PENDING' });
});

// ─── 404 CATCH-ALL ────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
});

// ─── ERROR HANDLER ───────────────────────────────────────────────────────────
app.use((err, req, res, _next) => {
  console.error('[Unhandled error]', err.message);
  res.status(500).json({ error: err.message });
});

// ─── START ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════════╗
║      Kenya Airways — M-Pesa Daraja Backend       ║
╠══════════════════════════════════════════════════╣
║  Port        : ${String(PORT).padEnd(33)}║
║  Environment : ${MPESA_ENV.padEnd(33)}║
║  Shortcode   : ${SHORTCODE.padEnd(33)}║
║  Credentials : ${(CONSUMER_KEY ? '✅ SET' : '❌ NOT SET').padEnd(33)}║
║  Callback URL: ${CALLBACK_URL.substring(0,33).padEnd(33)}║
╚══════════════════════════════════════════════════╝
  `);
});

module.exports = app;
