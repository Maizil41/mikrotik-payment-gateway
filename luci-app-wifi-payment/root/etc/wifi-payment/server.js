const axios = require('axios');
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const sharp = require('sharp');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { execSync } = require('child_process');
const { RouterOSAPI } = require('node-routeros');
const { prosesTransaksi, startPayment } = require('./order-checker');
const { db, getUciValue, ConvertCRC16, convertQris, generateQRWithLogoBuffer, saveLog, tambahUserMikrotik, unisolirPPPoE } = require('./function');

const systemTz = getUciValue('system.@system[0].zonename');

if (systemTz && systemTz.trim() !== '') {
    process.env.TZ = systemTz.trim();
}

const getWIBString = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
};

const app = express();
const PORT = getUciValue('wifi-payment.@wifi_payment[0].app_port');
const API = getUciValue('wifi-payment.@wifi_payment[0].api_provider');

process.on('uncaughtException', (err) => {
    if (err.message && (err.message.includes('!empty') || err.message.includes('UNREGISTEREDTAG'))) {
    } else {
        console.error('Terjadi Error Kritis:', err);
    }
});

app.use(cors({ origin: '*', methods: ['GET', 'POST'] }));
app.use(express.json());

app.post('/api/order', (req, res) => {
    const { paket, harga, mac, durasi, username } = req.body;
    
    const targetMac = mac; 
    const isPPPoE = !!username;
    const tanggal = getWIBString();

    if (!targetMac) {
        return res.status(400).json({ error: 'Identifikasi target (mac/ip) tidak valid.' });
    }

    const cekQuery = `
        SELECT order_id FROM orders
        WHERE mac_addr = ?
        AND status = 'pending'
        AND datetime(created_at) > datetime('now', '-5 minutes')
        LIMIT 1`;

    db.get(cekQuery, [targetMac], async (err, row) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        
        if (row) {
            return res.status(409).json({ error: 'Order aktif ditemukan', id: row.order_id });
        }

        const order_id = (isPPPoE ? 'PPP' : 'VCR') + Date.now() + crypto.randomBytes(2).toString('hex').toUpperCase();
        let result = {};
        let qrBase64;

        try {
            const apiProvider = getUciValue('wifi-payment.@wifi_payment[0].api_provider');
            const randomFee = Math.floor(Math.random() * (100 - 50 + 1)) + 50;
            const baseHarga = parseInt(harga, 10);
            const totalPaymentAmount = baseHarga + randomFee;
            const logoPath = path.join(__dirname, 'qris', 'logo.png');

            if (apiProvider === 'gopay') {
                let qrisStatis = getUciValue('wifi-payment.@wifi_payment[0].gopay_qris');
                if (!qrisStatis) {
                    throw new Error("QRIS statis / ID kosong");
                }

                const sessionPath = '/etc/wifi-payment/.gobiz_session.json';

                if (!fs.existsSync(sessionPath)) {
                    saveLog(`[Gobiz] Sesi GoBiz tidak ditemukan, Silahkan login dulu!.`);
                    throw new Error("API Provider GoBiz Belum di setting.");
                }

                const dynamicQrisString = convertQris(qrisStatis, totalPaymentAmount.toString());
                const qrBuffer = await generateQRWithLogoBuffer(dynamicQrisString, logoPath);
                qrBase64 = `data:image/png;base64,${qrBuffer.toString('base64')}`;

                result = {
                    order_id: order_id,
                    amount: baseHarga,
                    fee: randomFee,
                    total_payment: totalPaymentAmount,
                    status: 'pending',
                    payment_number: dynamicQrisString,
                    txn_id: null
                };

            } else if (apiProvider === 'shopee') {
                let qrisStatis = getUciValue('wifi-payment.@wifi_payment[0].shopee_qris');
                if (!qrisStatis) {
                    throw new Error("QRIS statis / ID kosong");
                }

                const dynamicQrisString = convertQris(qrisStatis, totalPaymentAmount.toString());
                const qrBuffer = await generateQRWithLogoBuffer(dynamicQrisString, logoPath);
                qrBase64 = `data:image/png;base64,${qrBuffer.toString('base64')}`;

                result = {
                    order_id: order_id,
                    amount: baseHarga,
                    fee: randomFee,
                    total_payment: totalPaymentAmount,
                    status: 'pending',
                    payment_number: dynamicQrisString
                };
            } else {
                throw new Error(`Provider pembayaran "${apiProvider}" tidak dikenal.`);
            }

        } catch (err) {
            saveLog(`❌ Error buat order: ${err.message}`);
            return res.status(500).json({ error: 'Gagal membuat QRIS: ' + err.message });
        }

        const durasiVal = isPPPoE ? '30d' : durasi;
        const voucherVal = isPPPoE ? username : null;

        db.run(
            `INSERT INTO orders (
                order_id, mac_addr, amount, fee, total_payment, status, payment_number, created_at, paket, durasi, voucher_code
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                result.order_id, targetMac, result.amount, result.fee, result.total_payment, result.status, result.payment_number, tanggal, paket, durasiVal, voucherVal
            ],
            function (err) {
                if (err) {
                    saveLog(err);
                    return res.status(500).json({ error: 'Gagal menyimpan order ke database' });
                }

                res.json({
                    id: result.order_id,
                    target: targetMac,
                    paket,
                    harga: result.amount,
                    fee: result.fee,
                    total_payment: result.total_payment,
                    status: result.status,
                    payment_number: result.payment_number,
                    qr: `/api/qr/${result.order_id}`
                });
            }
        );
    });
});

app.get('/api/getip', (req, res) => {
    let clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip;
    if (clientIp.includes('::ffff:')) {
        clientIp = clientIp.split('::ffff:')[1];
    }
    if (clientIp.includes(',')) {
        clientIp = clientIp.split(',')[0].trim();
    }
    res.json({ ip: clientIp });
});

app.get('/api/order/:id', (req, res) => {
  db.get(`SELECT * FROM orders WHERE order_id = ?`, [req.params.id], (err, row) => {
    if (!row) return res.status(404).json({ error: 'Tidak ditemukan' });
    
    const currentTz = process.env.TZ || 'Asia/Jakarta';
    const orderTime = dayjs.tz(row.created_at, "YYYY-MM-DD HH:mm:ss", currentTz);
    const now = dayjs().tz(currentTz);
    const expireDate = orderTime.add(5, 'minute');
    
    row.sisa_waktu_detik = expireDate.diff(now, 'second'); 

    res.json(row); 
  });
});

app.get('/api/get/:id', (req, res) => {
    db.get(
        `SELECT order_id FROM orders WHERE mac_addr = ? AND status = 'complete' AND used = '0'`,
        [req.params.id],
        (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!row) return res.status(404).json({ error: 'Tidak ditemukan' });
            res.json(row);
        }
    );
});

app.post('/api/set/:id', (req, res) => {
    db.run(
        `UPDATE orders SET used = 1 WHERE order_id = ? AND used = 0`,
        [req.params.id],
        function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true, updated: this.changes > 0 });
        }
    );
});

app.get('/api/qr/:order_id', async (req, res) => {
    db.get(
        `SELECT payment_number FROM orders WHERE order_id = ?`,
        [req.params.order_id],
        async (err, row) => {
            if (err) return res.status(500).json({ error: 'Database error' });
            if (!row) return res.status(404).json({ error: 'Order tidak ditemukan' });

            try {
                const logoPath = path.join(__dirname, 'qris', 'logo.png');
                const qrBuffer = await generateQRWithLogoBuffer(row.payment_number, logoPath);
                res.setHeader('Content-Type', 'image/png');
                res.send(qrBuffer);
            } catch (err) {
                saveLog(err);
                res.status(500).json({ error: 'Gagal membuat QR' });
            }
        }
    );
});

app.get("/api/profile", async (req, res) => {
  try {
    const host = getUciValue('wifi-payment.@wifi_payment[0].mt_host');
    const user = getUciValue('wifi-payment.@wifi_payment[0].mt_user');
    const pass = getUciValue('wifi-payment.@wifi_payment[0].mt_pass');

    const api = new RouterOSAPI({ host, user, password: pass, timeout: 5000 });
    await api.connect();
    const profiles = await api.write('/ip/hotspot/user/profile/print');
    await api.close();
    
    const formatUptime = (raw) => {
      if (!raw) return "00:00:00";
      const d = (raw.match(/(\d+)d/) || [0, 0])[1];
      const h = (raw.match(/(\d+)h/) || [0, 0])[1];
      const m = (raw.match(/(\d+)m/) || [0, 0])[1];
      const s = (raw.match(/(\d+)s/) || [0, 0])[1];
      const pad = (n) => n.toString().padStart(2, '0');
      const timePart = `${pad(h)}:${pad(m)}:${pad(s)}`;
      return d > 0 ? `${d}d ${timePart}` : timePart;
    };

    const formatDuration = (raw) => {
      const units = { 'w': 'minggu', 'd': 'hari', 'h': 'jam', 'm': 'menit', 's': 'detik' };
      return raw.replace(/(\d+)([wdhms])/g, (match, p1, p2) => `${p1} ${units[p2]} `).trim();
    };

    const data = profiles.map(p => {
      const onLogin = p['on-login'] || "";
      const parts = onLogin.split(',');
      const durasiRaw = parts[3] || "0h";
      return {
        name: p.name,
        harga: parts[4] || "0",
        durasi: formatDuration(durasiRaw),
        durasiUptime: formatUptime(durasiRaw)
      };
    });

    res.json(data);
  } catch (err) {
    saveLog("Gagal mengambil profile:", err.message);
    res.status(500).json({ error: "Gagal memuat daftar paket" });
  }
});

app.post('/api/callback/payment/:provider', async (req, res) => {
    const { provider } = req.params;
    const activeApi = getUciValue('wifi-payment.@wifi_payment[0].api_provider');

    if (provider.toLowerCase() !== activeApi.toLowerCase()) {
        saveLog(`[Callback] Menerima pembayaran dari '${provider}', Tapi sistem sedang menggunakan '${activeApi}'.`);
        return res.status(400).json({ 
            error: `Callback ignored. Active provider is ${activeApi}` 
        });
    }

    let amount, reff_id, payment_method, isSuccess;

    if (provider === 'gopay') {
        const { status, amount: amt, tx_id, payment_type } = req.body;
        
        amount = amt;
        reff_id = tx_id;
        payment_method = payment_type;
        isSuccess = (status === 'success');
        
        saveLog(`[Callback] Menerima Pembayaran dari GoPay, Nominal: ${amount} | RefID: ${reff_id}`);
        
    } else if (provider === 'shopee') {
        const { status: shopeeStatus, data } = req.body;
        if (!data) return res.status(400).json({ error: "Invalid payload structure" });
    
        amount = Number(data.amount);
        reff_id = data.transaction_id;
        payment_method = data.issuer;
        isSuccess = (shopeeStatus === 'success');
    
        saveLog(`[Callback] Menerima Pembayaran dari Shopee, Nominal: ${amount} | RefID: ${reff_id}`);

    } else {
        return res.status(400).json({ error: "Provider tidak dikenal" });
    }

    res.status(200).json({ message: "Callback received" });

    if (isSuccess) {
        const query = `SELECT * FROM orders WHERE total_payment = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`;
        const queryParam = [amount];

        db.get(query, queryParam, (err, payment) => {
            if (err) {
                return saveLog(`🚫 Error saat mencari order dengan nominal ${amount}: ${err.message}`);
            }
            if (!payment) {
                return saveLog(`⚠️ Callback diterima tapi transaksi tidak ditemukan.`);
            }

            db.run(
                `UPDATE orders SET status = ?, paid_at = ?, reff_id = ? WHERE order_id = ?`,
                ['complete', dayjs().format('YYYY-MM-DD HH:mm:ss'), reff_id, payment.order_id], 
                async (updateErr) => {
                    if (updateErr) return saveLog(`🚫 Gagal update transaksi ${payment.order_id}`);
                    
                    saveLog(`✅ Order ${payment.order_id} Sukses via Callback ${provider}! ${reff_id ? '(RefID: ' + reff_id + ')' : ''}`);

                    try {
                        if (payment.order_id.startsWith('PPP')) {
                            await unisolirPPPoE(payment.voucher_code, payment.paket);
                        } else {
                            const username = await tambahUserMikrotik(payment.mac_addr, payment.paket, payment.order_id, payment.durasi);
                            
                            if (username) {
                                db.run(`UPDATE orders SET voucher_code = ? WHERE order_id = ?`, [username, payment.order_id], (err) => {
                                    if(err) saveLog(`🚫 Gagal update voucher_code untuk ${payment.order_id}`);
                                });
                            }
                        }
                    } catch (processErr) {
                        saveLog(`🚫 Error saat memproses Mikrotik untuk order ${payment.order_id}: ${processErr.message}`);
                    }
                }
            );
        });
    }
});

app.get('/api/isolir-list', async (req, res) => {
    try {
        const targetIp = req.query.ip;

        if (!targetIp) {
            return res.status(400).json({
                success: false
            });
        }

        const host = getUciValue('wifi-payment.@wifi_payment[0].mt_host');
        const user = getUciValue('wifi-payment.@wifi_payment[0].mt_user');
        const pass = getUciValue('wifi-payment.@wifi_payment[0].mt_pass');

        const api = new RouterOSAPI({ host, user, password: pass, timeout: 5000 });
        await api.connect();
        
        let allActive = [];
        try {
            allActive = await api.write('/ppp/active/print');
        } catch (e) {
        }

        if (!allActive || allActive.length === 0) {
            await api.close();
            return res.status(404).json({ 
                success: false, 
                ip: targetIp
            });
        }

        const pppActive = allActive.find(p => p.address === targetIp);

        if (!pppActive) {
            await api.close();
            return res.status(404).json({ 
                success: false, 
                ip: targetIp, 
                error: 'IP Anda tidak terdaftar di sistem PPPoE kami!.' 
            });
        }

        const username = pppActive.name;

        let allSecrets = [];
        try {
            allSecrets = await api.write('/ppp/secret/print');
        } catch (e) {
        }
        
        await api.close();

        const secret = allSecrets.find(s => s.name === username);

        if (!secret) {
            return res.status(404).json({ 
                success: false, 
                ip: targetIp, 
                username: username
            });
        }

        const comment = secret.comment || '';
        const parts = comment.split('|');
        
        if (parts.length < 6) {
            return res.status(400).json({ 
                success: false, 
                ip: targetIp, 
                username: username,
                commentRaw: comment
            });
        }

        const hargaBersih = parts[3].replace(/\./g, '');

        return res.json({ 
            success: true, 
            ip: targetIp, 
            username: username,
            data: {
                status: parts[0],
                nomorhp: parts[1],
                paket: parts[2],
                harga: parseInt(hargaBersih, 10),
                exp: parts[4],
                nunggak: parts[5]
            }
        });

    } catch (err) {
        saveLog("Gagal mengecek isolir list: " + err.message);
        res.status(500).json({ error: "Gagal terhubung ke RouterOS." });
    }
});

app.get('/api/cek-order-ppp/:ip', (req, res) => {
    const ipAddress = req.params.ip;

    const query = `
        SELECT * FROM orders 
        WHERE mac_addr = ? 
        AND order_id LIKE 'PPP%' 
        AND status = 'pending' 
        AND datetime(created_at) > datetime('now', '-5 minutes') 
        ORDER BY created_at DESC 
        LIMIT 1
    `;

    db.get(query, [ipAddress], (err, row) => {
        if (err) {
            return res.status(500).json({ success: false, error: 'Database error' });
        }
        
        if (!row) {
            return res.status(404).json({ success: false, message: 'Tidak ada order pending untuk IP ini' });
        }

        const createdAtDate = dayjs(row.created_at);
        const expireDate = createdAtDate.add(5, 'minute');
        const sisaMilidetik = expireDate.diff(dayjs());
        const sisaDetik = Math.floor(sisaMilidetik / 1000);

        if (sisaDetik > 0) {
            res.json({
                success: true,
                data: {
                    id: row.order_id,
                    harga: row.amount,
                    fee: row.fee,
                    total_payment: row.total_payment,
                    payment_number: row.payment_number,
                    qr: `/api/qr/${row.order_id}`,
                    sisa_waktu_detik: sisaDetik,
                    username: row.voucher_code
                }
            });
        } else {
            res.status(404).json({ success: false, message: 'Order sudah expired' });
        }
    });
});

app.listen(PORT, '0.0.0.0', () => {
    saveLog(`Server API & QRIS aktif di port ${PORT}`);
    saveLog(`Api Provider: ${API}`);
    startPayment();
});