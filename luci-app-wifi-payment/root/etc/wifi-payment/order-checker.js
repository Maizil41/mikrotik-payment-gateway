const axios = require('axios');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const customParseFormat = require('dayjs/plugin/customParseFormat');
const { execSync } = require('child_process');
const { RouterOSAPI } = require('node-routeros');
const { db, saveLog, getUciValue, tambahUserMikrotik, unisolirPPPoE, runService } = require('./function');

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(customParseFormat);

const systemTz = getUciValue('system.@system[0].zonename');

if (systemTz && systemTz.trim() !== '') {
    process.env.TZ = systemTz.trim();
}

const currentTz = process.env.TZ;

async function prosesTransaksi() {
  try {
    const apiProvider = getUciValue('wifi-payment.@wifi_payment[0].api_provider');
    
    const payments = await new Promise((resolve) => {
      db.all(`SELECT * FROM orders WHERE status = 'pending'`, [], (err, rows) => resolve(rows || []));
    });
    
    const hasPending = payments.length > 0;

    const runGobiz = (apiProvider === 'gopay') && hasPending;
    const runShopee = (apiProvider === 'shopee') && hasPending;

    runService('gobiz-api', runGobiz);
    runService('shopeepay-api', runShopee);

    if (payments.length === 0) return;

    const now = dayjs().tz(currentTz);
    const validPayments = [];

    for (const payment of payments) {
      const orderTime = dayjs.tz(payment.created_at, "YYYY-MM-DD HH:mm:ss", currentTz);
      
      if (now.diff(orderTime, 'minute') >= 5) {
        await new Promise((resolve) => {
          db.run(`DELETE FROM orders WHERE order_id = ?`, [payment.order_id], (err) => {
            if (err) saveLog(`❌ Gagal menghapus order kadaluarsa ${payment.order_id}: ${err.message}`);
            resolve();
          });
        });

        saveLog(`🗑️ Order ${payment.order_id} kadaluarsa.`);
      } else {
        validPayments.push(payment);
      }
    }

    if (validPayments.length === 0) return;

    if (apiProvider === 'shopee' || apiProvider === 'gopay') {
      return;
    }

    saveLog(`⚠️ Provider pembayaran "${apiProvider}" tidak dikenali.`);

  } catch (err) {
    saveLog(`❌ Error prosesTransaksi: ${err.message}`);
  }
}

function startPayment(intervalMs = 5000) {
  setInterval(prosesTransaksi, intervalMs);
}

module.exports = { prosesTransaksi, startPayment };