const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const QRCode = require('qrcode');
const sharp = require('sharp');
const dayjs = require('dayjs');
const { execSync } = require('child_process');
const { RouterOSAPI } = require('node-routeros');

const dbPath = path.join(__dirname, 'database.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT NOT NULL,
      mac_addr TEXT NOT NULL,
      amount INTEGER NOT NULL,
      fee INTEGER NOT NULL,
      total_payment INTEGER NOT NULL,
      payment_number TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reff_id TEXT,
      created_at DATETIME,
      paid_at DATETIME,
      paket TEXT,
      voucher_code TEXT,
      durasi TEXT,
      used INTEGER NOT NULL DEFAULT '0'
    )
  `);
});

function getUciValue(path) {
  try { return execSync(`uci get '${path}' | xargs`).toString().trim(); }
  catch (e) { return null; }
}

function ConvertCRC16(str) {
    let crc = 0xFFFF;
    for (let c = 0; c < str.length; c++) {
        crc ^= str.charCodeAt(c) << 8;
        for (let i = 0; i < 8; i++) {
            if ((crc & 0x8000) !== 0) {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    let hex = (crc & 0xFFFF).toString(16).toUpperCase();
    return hex.padStart(4, '0');
}

function convertQris(qris, nominal) {
    qris = qris.slice(0, -4);
    let step1 = qris.replace("010211", "010212");
    let step2 = step1.split("5802ID");

    let uang = "54" + nominal.length.toString().padStart(2, '0') + nominal;
    uang += "5802ID";

    let hasil = step2[0] + uang + step2[1];
    hasil += ConvertCRC16(hasil);

    return hasil;
}

function runService(serviceName, shouldRun) {
  try {
    const servicePath = `/etc/wifi-payment/api/${serviceName}`;
    const statusOutput = execSync(`${servicePath} status`, { encoding: 'utf-8' }).trim();
    const isRunning = statusOutput.toLowerCase().includes('sedang berjalan');

    if (shouldRun && !isRunning) {
      execSync(`${servicePath} start`);
    } else if (!shouldRun && isRunning) {
      execSync(`${servicePath} stop`);
    }
  } catch (err) {
    saveLog(`⚠️ Gagal Menjalankan ${serviceName}: ${err.message}`);
  }
}

function saveLog(msg) { 
  console.log(`[${dayjs().format('DD-MM-YYYY HH:mm:ss')}] ${msg}`); 
}

async function generateQRWithLogoBuffer(data, logoPath) {
  const qrBuffer = await QRCode.toBuffer(data, { width: 512, margin: 4, errorCorrectionLevel: 'H' });
  const logoBuffer = await sharp(logoPath).resize(100, 100).toBuffer();
  return await sharp(qrBuffer).composite([{ input: logoBuffer, gravity: 'center' }]).png().toBuffer();
}

async function kirimNotifikasiWA(phone, username, paketBaru) {
  if (!phone) return;

  const message = 
    `Yth. Bapak/Ibu Pelanggan MUTIARA-NET,\n\n` +
    `Pembayaran tagihan internet Anda telah *BERHASIL* dikonfirmasi oleh sistem.\n\n` +
    `*Detail Layanan:*\n` +
    `- Username: *${username}*\n` +
    `- Paket: *${paketBaru}*\n` +
    `- Status: *AKTIF / NORMAL*\n\n` +
    `Layanan internet Anda sudah dapat digunakan kembali. Terima kasih telah melakukan pembayaran tepat waktu.\n\n`;

  try {
    const response = await fetch('http://localhost:3000/send-message', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ phone, message })
    });
    
    const result = await response.json();
    
    if (result.status) {
      saveLog(`📲 Notifikasi WA sukses terkirim ke ${phone}`);
    } else {
      saveLog(`❌ Gagal kirim WA ke ${phone}: ${result.error}`);
    }
  } catch (err) {
    saveLog(`❌ Error koneksi ke WA Gateway: ${err.message}`);
  }
}

async function tambahUserMikrotik(mac, namaPaket, order_id, durasiUptime) {
  try {
    const host = getUciValue('wifi-payment.@wifi_payment[0].mt_host');
    const user = getUciValue('wifi-payment.@wifi_payment[0].mt_user');
    const pass = getUciValue('wifi-payment.@wifi_payment[0].mt_pass');

    const api = new RouterOSAPI({ host, user, password: pass, timeout: 5000 });
    await api.connect();

    const username = Math.random().toString(36).substring(2, 8).toUpperCase();
    
    await api.write('/ip/hotspot/user/add', [
      `=name=${username}`,
      `=password=${username}`,
      `=profile=${namaPaket}`,
      `=limit-uptime=${durasiUptime}`,
      `=comment=${order_id}`
    ]);

    await api.close();
    saveLog(`🚀 Akun Hotspot dibuat: ${username}`);
    return username;
  } catch (err) {
    saveLog(`❌ Error Mikrotik: ${err.message}`);
    return null;
  }
}

async function unisolirPPPoE(username, paketBaru) {
  try {
    const host = getUciValue('wifi-payment.@wifi_payment[0].mt_host');
    const user = getUciValue('wifi-payment.@wifi_payment[0].mt_user');
    const pass = getUciValue('wifi-payment.@wifi_payment[0].mt_pass');

    const api = new RouterOSAPI({ host, user, password: pass, timeout: 5000 });
    await api.connect();

    const secrets = await api.write('/ppp/secret/print', ['?name=' + username]);
    
    if (secrets && secrets.length > 0) {
      const secretId = secrets[0]['.id'];
      const oldComment = secrets[0].comment || '';
      const parts = oldComment.split('|');

      let phoneCustomer = '';
      if (parts.length >= 6) {
        phoneCustomer = parts[1];
        parts[0] = 'lunas';
        parts[2] = paketBaru;
        parts[4] = '0';
        parts[5] = '0';
      }
      
      const newComment = parts.join('|');

      await api.write('/ppp/secret/set', [
        '=.id=' + secretId,
        '=profile=' + paketBaru,
        '=comment=' + newComment
      ]);

      const actives = await api.write('/ppp/active/print', ['?name=' + username]);
      if (actives && actives.length > 0) {
        await api.write('/ppp/active/remove', ['=.id=' + actives[0]['.id']]);
      }

      saveLog(`[PPPOE] Sukses unisolir & update profile '${username}' ke '${paketBaru}'`);

      if (phoneCustomer) {
        await kirimNotifikasiWA(phoneCustomer, username, paketBaru);
      }
    }
    await api.close();
  } catch (mikrotikErr) {
    saveLog(`❌ Gagal update MikroTik untuk PPPoE ${username}: ${mikrotikErr.message}`);
  }
}

module.exports = {
  db,
  getUciValue,
  ConvertCRC16,
  convertQris,
  generateQRWithLogoBuffer,
  saveLog,
  tambahUserMikrotik,
  unisolirPPPoE,
  runService
};