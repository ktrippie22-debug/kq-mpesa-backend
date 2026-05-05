/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  KENYA AIRWAYS — M-PESA DARAJA BACKEND
 *  Merchant Till / Paybill : 0118823903
 *  Node.js · Express · Safaricom Daraja API v2
 * ═══════════════════════════════════════════════════════════════════════════
 */

require('dotenv').config();
const express = require('express');
const axios   = require('axios');
const cors    = require('cors');

const app = express();
app.use(express.json());
app.use(cors({ origin: '*' }));

// ── Environment ──────────────────────────────────────────────────────────────
const IS_LIVE      = process.env.MPESA_ENV === 'live';
const DARAJA_BASE  = IS_LIVE
  ? 'https://api.safaricom.co.ke'
  : 'https://sandbox.safaricom.co.ke';

const CONSUMER_KEY    = process.env.CONSUMER_KEY    || '';
const CONSUMER_SECRET = process.env.CONSUMER_SECRET || '';
const SHORTCODE       = process.env.BUSINESS_SHORTCODE || '0118823903';
const PASSKEY         = process.env.PASSKEY          || '';
const CALLBACK_URL    = process.env.CALLBACK_URL     || '';
const PORT            = process.env.PORT             || 3000;

// In-memory payment store  (use Redis/DB in production)
const payments = {};

// ── Helper: get OAuth token ───────────────────────────────────────────────────
async function getToken() {
  const creds = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString('base64');
  const { data } = await axios.get(
    `${DARAJA_BASE}/oauth/v1/generate?grant_type=client_credentials`,
    { headers: { Authorization: `Basic ${creds}` } }
  );
  return data.access_token;
}

// ── Helper: Daraja timestamp + password ──────────────────────────────────────
function buildTimestampAndPassword() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const ts  =
    now.getFullYear() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds());
  const pwd = Buffer.from(`${SHORTCODE}${PASSKEY}${ts}`).toString('base64');
  return { ts, pwd };
}

// ════════════════════════════════════════════════════════════════════════════
//  POST /api/mpesa/stkpush
// ════════════════════════════════════════════════════════════════════════════
app.post('/api/mpesa/stkpush', async (req, res) => {
  let { phone, amount, accountRef = 'KQAirways', description = 'Flight Booking' } = req.body;

  if (!phone || !amount) {
    return res.status(400).json({ error: 'phone and amount are required' });
  }

  // Normalise phone to 2547XXXXXXXX
  phone = String(phone).replace(/\D/g, '');
  if (phone.startsWith('0'))                          phone = '254' + phone.slice(1);
  if (phone.startsWith('7') || phone.startsWith('1')) phone = '254' + phone;

  try {
    const token       = await getToken();
    const { ts, pwd } = buildTimestampAndPassword();

    const payload = {
      BusinessShortCode: SHORTCODE,
      Password:          pwd,
      Timestamp:         ts,
      TransactionType:   'CustomerPayBillOnline',
      Amount:            Math.ceil(Number(amount)),
      PartyA:            phone,
      PartyB:            SHORTCODE,
      PhoneNumber:       phone,
      CallBackURL:       CALLBACK_URL,
      AccountReference:  accountRef.substring(0, 12),
      TransactionDesc:   description.substring(0, 13),
    };

    const { data } = await axios.post(
      `${DARAJA_BASE}/mpesa/stkpush/v1/processrequest`,
      payload,
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    );

    if (data.ResponseCode !== '0') {
      return res.status(400).json({ error: data.ResponseDescription || 'Rejected by Safaricom', raw: data });
    }

    payments[data.CheckoutRequestID] = { status: 'PENDING' };
    console.log(`✅ STK sent → ${phone} | KES ${amount} | ID: ${data.CheckoutRequestID}`);

    return res.json({
      success:           true,
      CheckoutRequestID: data.CheckoutRequestID,
      CustomerMessage:   data.CustomerMessage,
    });

  } catch (err) {
    const msg = err.response?.data?.errorMessage || err.message || 'Server error';
    console.error('❌ STK push error:', msg);
    return res.status(500).json({ error: msg });
  }
});

// ════════════════════════════════════════════════════════════════════════════
//  POST /api/mpesa/callback
//  Safaricom calls this automatically after customer enters PIN on their phone
// ════════════════════════════════════════════════════════════════════════════
app.post('/api/mpesa/callback', (req, res) => {
  try {
    const cb  = req.body?.Body?.stkCallback || {};
    const id  = cb.CheckoutRequestID;
    const rc  = String(cb.ResultCode);

    console.log(`📲 Callback | ID: ${id} | Code: ${rc}`);

    if (!id) return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

    if (rc === '0') {
      const meta = cb.CallbackMetadata?.Item || [];
      const get  = name => meta.find(i => i.Name === name)?.Value;
      payments[id] = {
        status:  'SUCCESS',
        receipt: get('MpesaReceiptNumber'),
        amount:  get('Amount'),
        phone:   get('PhoneNumber'),
        date:    String(get('TransactionDate') || ''),
      };
      console.log(`✅ SUCCESS | Receipt: ${get('MpesaReceiptNumber')} | KES ${get('Amount')}`);
    } else {
      payments[id] = { status: 'FAILED', reason: cb.ResultDesc || 'Cancelled' };
      console.log(`❌ FAILED | ${cb.ResultDesc}`);
    }

    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    console.error('Callback error:', err.message);
    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  }
});

// ════════════════════════════════════════════════════════════════════════════
//  GET /api/mpesa/status/:id
//  Frontend polls every 3 seconds until status is SUCCESS or FAILED
// ════════════════════════════════════════════════════════════════════════════
app.get('/api/mpesa/status/:id', (req, res) => {
  const result = payments[req.params.id] || { status: 'PENDING' };
  if (result.status !== 'PENDING') {
    setTimeout(() => delete payments[req.params.id], 10 * 60 * 1000);
  }
  return res.json(result);
});

// ── Health checks ─────────────────────────────────────────────────────────────
app.get('/health', (_, res) => res.json({ status: 'ok', merchant: '0118823903', env: IS_LIVE ? 'LIVE' : 'SANDBOX', time: new Date().toISOString() }));
app.get('/',       (_, res) => res.send('Kenya Airways M-Pesa Backend · Running ✅'));

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => console.log(`\n  Kenya Airways M-Pesa Backend running on port ${PORT}\n  Merchant : 0118823903\n  Mode     : ${IS_LIVE ? 'LIVE 🟢' : 'SANDBOX 🟡'}\n`));
