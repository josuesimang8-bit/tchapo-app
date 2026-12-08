import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import PDFDocument from 'pdfkit';
import path from 'path';
import { fileURLToPath } from 'url';
import multer from 'multer';
import fs from 'fs';
import webpush from 'web-push';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

const app = express();

// ─── PROCESS ERROR SAFEGUARDS (Prevents unhandled crashes) ─────────────────
process.on('uncaughtException', (err) => {
    console.error('[CRITICAL] Uncaught exception:', err);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('[CRITICAL] Unhandled rejection at:', promise, 'reason:', reason);
});

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Both .com and .store are fully supported simultaneously
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BAxlp2zq_g-ExdDWsJUsC6z1FWpSg6L-ysw64w_ouuJtselkPdEvPbo3yH9BBddaRzPbvTQGqyE7MS36Ns1ygvM';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || 'CbknALrndzXKpMaXfYOeO32QAyh9CG-I6F53pjX9Pmw';

webpush.setVapidDetails(
    'mailto:admin@tchapotchapo.com',
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
);

// ─── ADMIN NOTIFICATION SYSTEM (TELEGRAM + PERSISTENT WEB PUSH) ─────────
const PUSH_SUBS_FILE = path.join(__dirname, 'data', 'push_subscriptions.json');
const ADMIN_SETTINGS_FILE = path.join(__dirname, 'data', 'admin_settings.json');

function loadAllPushSubscriptions() {
    try {
        if (fs.existsSync(PUSH_SUBS_FILE)) {
            const raw = fs.readFileSync(PUSH_SUBS_FILE, 'utf8');
            const data = JSON.parse(raw);
            if (Array.isArray(data)) {
                return { admin: data, customers: [], drivers: [] };
            }
            return {
                admin: Array.isArray(data.admin) ? data.admin : [],
                customers: Array.isArray(data.customers) ? data.customers : [],
                drivers: Array.isArray(data.drivers) ? data.drivers : []
            };
        }
    } catch (_) {}
    return { admin: [], customers: [], drivers: [] };
}

function saveAllPushSubscriptions(subs) {
    try {
        const dir = path.dirname(PUSH_SUBS_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(subs, null, 2), 'utf8');
    } catch (_) {}
}

let allPushSubscriptions = loadAllPushSubscriptions();
let pushSubscriptions = allPushSubscriptions.admin;

function loadPushSubscriptions() {
    allPushSubscriptions = loadAllPushSubscriptions();
    pushSubscriptions = allPushSubscriptions.admin;
    return pushSubscriptions;
}

function savePushSubscriptions(subs) {
    allPushSubscriptions = loadAllPushSubscriptions();
    allPushSubscriptions.admin = subs;
    pushSubscriptions = subs;
    saveAllPushSubscriptions(allPushSubscriptions);
}

function loadAdminSettings() {
    try {
        if (fs.existsSync(ADMIN_SETTINGS_FILE)) {
            const raw = fs.readFileSync(ADMIN_SETTINGS_FILE, 'utf8');
            return JSON.parse(raw) || {};
        }
    } catch (_) {}
    return {};
}

function saveAdminSettings(settings) {
    try {
        const dir = path.dirname(ADMIN_SETTINGS_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(ADMIN_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
    } catch (_) {}
}

// Universal Public VAPID Key endpoints (accessible by Store, Drivers, and Admin)
app.get('/api/vapid-public-key', (req, res) => {
    res.json({ publicKey: VAPID_PUBLIC_KEY });
});

app.get('/api/admin/vapid-public-key', (req, res) => {
    res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// Admin push subscription (backward compatible)
app.post('/api/admin/subscribe-push', (req, res) => {
    const subscription = req.body;
    if (subscription && subscription.endpoint) {
        allPushSubscriptions = loadAllPushSubscriptions();
        if (!allPushSubscriptions.admin.find(s => s.endpoint === subscription.endpoint)) {
            allPushSubscriptions.admin.push(subscription);
            pushSubscriptions = allPushSubscriptions.admin;
            saveAllPushSubscriptions(allPushSubscriptions);
            console.log('[WebPush] New admin subscription persisted. Total subscribers:', allPushSubscriptions.admin.length);
        }
    }
    res.status(201).json({ status: 'subscribed', total: allPushSubscriptions.admin.length });
});

// Universal Push Subscription Endpoint (Customers, Drivers, Admin)
app.post('/api/notifications/subscribe', (req, res) => {
    try {
        const { subscription, role, phone, user_id, order_id, driver_id, province, bairro } = req.body;
        if (!subscription || !subscription.endpoint) {
            return res.status(400).json({ error: 'Subscription endpoint is required' });
        }

        allPushSubscriptions = loadAllPushSubscriptions();
        const roleKey = role === 'driver' ? 'drivers' : (role === 'admin' ? 'admin' : 'customers');
        const cleanPhone = phone ? String(phone).replace(/\D/g, '') : '';
        const list = allPushSubscriptions[roleKey] || [];
        const existingIdx = list.findIndex(s => s.endpoint === subscription.endpoint);

        const subEntry = {
            ...subscription,
            role: roleKey,
            phone: cleanPhone || (existingIdx >= 0 ? list[existingIdx].phone : ''),
            user_id: user_id || (existingIdx >= 0 ? list[existingIdx].user_id : null),
            driver_id: driver_id || (existingIdx >= 0 ? list[existingIdx].driver_id : null),
            province: province || (existingIdx >= 0 ? list[existingIdx].province : ''),
            bairro: bairro || (existingIdx >= 0 ? list[existingIdx].bairro : ''),
            orders: existingIdx >= 0 ? (list[existingIdx].orders || []) : [],
            updated_at: new Date().toISOString()
        };

        if (order_id) {
            const strOrderId = String(order_id);
            if (!subEntry.orders.includes(strOrderId)) {
                subEntry.orders.push(strOrderId);
            }
        }

        if (existingIdx >= 0) {
            list[existingIdx] = subEntry;
        } else {
            list.push(subEntry);
        }

        allPushSubscriptions[roleKey] = list;
        if (roleKey === 'admin') pushSubscriptions = list;
        saveAllPushSubscriptions(allPushSubscriptions);

        console.log(`[WebPush] Subscription saved for role [${roleKey}]. Total in role: ${list.length}`);
        res.status(201).json({ success: true, role: roleKey, total: list.length });
    } catch (e) {
        console.error('[WebPush] Error saving subscription:', e);
        res.status(500).json({ error: e.message });
    }
});

// Admin Notification Settings endpoints
app.get('/api/admin/settings', (req, res) => {
    const settings = loadAdminSettings();
    res.json({
        ntfy_topic: settings.ntfy_topic || 'tchapo_pedidos_beira',
        whatsapp_configured: Boolean(settings.whatsapp_phone && settings.whatsapp_apikey),
        whatsapp_phone: settings.whatsapp_phone || '',
        whatsapp_apikey_set: Boolean(settings.whatsapp_apikey),
        telegram_configured: Boolean(process.env.TELEGRAM_BOT_TOKEN || settings.telegram_bot_token),
        telegram_chat_id: process.env.TELEGRAM_CHAT_ID || settings.telegram_chat_id || '',
        push_subscribers_count: pushSubscriptions.length
    });
});

app.post('/api/admin/settings', (req, res) => {
    try {
        const { ntfy_topic, whatsapp_phone, whatsapp_apikey, telegram_bot_token, telegram_chat_id } = req.body;
        const current = loadAdminSettings();
        if (ntfy_topic !== undefined) current.ntfy_topic = ntfy_topic.trim();
        if (whatsapp_phone !== undefined) current.whatsapp_phone = whatsapp_phone.trim();
        if (whatsapp_apikey !== undefined) current.whatsapp_apikey = whatsapp_apikey.trim();
        if (telegram_bot_token !== undefined) current.telegram_bot_token = telegram_bot_token.trim();
        if (telegram_chat_id !== undefined) current.telegram_chat_id = telegram_chat_id.trim();
        saveAdminSettings(current);
        res.json({ success: true, settings: current });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// NTFY Instant Mobile Notification (100% Free, Open-Source, Zero-Account, Rings Phone Loudly)
async function sendNtfyAlert(order) {
    const settings = loadAdminSettings();
    const topic = (settings.ntfy_topic || process.env.NTFY_TOPIC || 'tchapo_pedidos_beira').trim();

    if (!topic) return false;

    try {
        const itemsList = Array.isArray(order.items) && order.items.length > 0
            ? order.items.map(i => `• ${i.quantity || 1}x ${i.product_name || i.name} (${Number(i.price || 0).toLocaleString('pt-MZ')} MT)`).join('\n')
            : '• 1x Produto';

        const bodyText = 
`👤 Cliente: ${order.customer_name || 'Cliente'} (${order.customer_phone || 'Sem telefone'})
📍 Bairro: ${order.bairro || 'Beira'} | ${order.address || '—'}
💳 Pagamento: ${order.payment_method || 'Dinheiro na Entrega'}

📦 PRODUTOS:
${itemsList}

💰 TOTAL: ${Number(order.total || 0).toLocaleString('pt-MZ')} MT`;

        const res = await fetch('https://ntfy.sh', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                topic: topic,
                title: `🚨 NOVO PEDIDO #${order.id} — ${Number(order.total || 0).toLocaleString('pt-MZ')} MT`,
                message: bodyText,
                priority: 5, // Maximum urgent priority: vibrates & plays loud notification
                tags: ['shopping_cart', 'rotating_light', 'loudspeaker'],
                click: 'https://tchapotchapo.com/admin'
            })
        });

        if (res.ok) {
            console.log('[NtfyAlert] ✅ Alert delivered via Ntfy to topic:', topic);
            return true;
        } else {
            console.error('[NtfyAlert] ❌ Failed to send Ntfy notification. Status:', res.status);
            return false;
        }
    } catch (err) {
        console.error('[NtfyAlert] ❌ Network error sending Ntfy alert:', err.message);
        return false;
    }
}

// System-wide Ntfy alert helper for admin / driver events
async function sendSystemNtfyAlert(title, message, tags = ['bell']) {
    try {
        const settings = loadAdminSettings();
        const topic = (settings.ntfy_topic || process.env.NTFY_TOPIC || 'tchapo_pedidos_beira').trim();
        if (!topic) return false;
        await fetch('https://ntfy.sh', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                topic,
                title,
                message,
                priority: 4,
                tags,
                click: 'https://tchapotchapo.com/admin'
            })
        });
        return true;
    } catch (err) {
        console.error('[sendSystemNtfyAlert] Error:', err.message);
        return false;
    }
}

// WhatsApp Notification Sender (via CallMeBot API - 100% Free & Direct to Phone)
async function sendWhatsAppAlert(order) {
    const settings = loadAdminSettings();
    let phone = (settings.whatsapp_phone || process.env.WHATSAPP_PHONE || '').replace(/[^0-9+]/g, '');
    const apiKey = settings.whatsapp_apikey || process.env.WHATSAPP_APIKEY;

    if (!phone || !apiKey) {
        console.log('[WhatsAppAlert] ℹ️ WhatsApp phone or API key not configured. (Configure in Admin Panel for WhatsApp alerts)');
        return false;
    }

    if (!phone.startsWith('+')) phone = '+' + phone;

    try {
        const itemsList = Array.isArray(order.items) && order.items.length > 0
            ? order.items.map(i => `* ${i.quantity || 1}x ${i.product_name || i.name} (${Number(i.price || 0).toLocaleString('pt-MZ')} MT)`).join('\n')
            : '* 1x Produto';

        const message = 
`🚨 *NOVO PEDIDO RECEBIDO! #${order.id}* 🛍️

👤 *Cliente:* ${order.customer_name || 'Cliente'}
📞 *Telefone:* ${order.customer_phone || 'Sem telefone'}
📍 *Bairro:* ${order.bairro || 'Beira'}
🏠 *Endereço:* ${order.address || '—'}
💳 *Pagamento:* ${order.payment_method || 'Dinheiro na Entrega'}

📦 *PRODUTOS:*
${itemsList}

💰 *TOTAL:* *${Number(order.total || 0).toLocaleString('pt-MZ')} MT*
⏱️ *Hora:* ${new Date().toLocaleTimeString('pt-MZ', { hour: '2-digit', minute: '2-digit' })}

👉 *Painel Admin:* https://tchapotchapo.com/admin`;

        const waUrl = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(message)}&apikey=${encodeURIComponent(apiKey)}`;
        const res = await fetch(waUrl, { signal: AbortSignal.timeout(10000) });
        if (res.ok) {
            console.log('[WhatsAppAlert] ✅ Alert delivered to WhatsApp phone:', phone);
            return true;
        } else {
            console.error('[WhatsAppAlert] ❌ Failed to send WhatsApp message. HTTP status:', res.status);
            return false;
        }
    } catch (err) {
        console.error('[WhatsAppAlert] ❌ Network error sending WhatsApp alert:', err.message);
        return false;
    }
}

// Telegram Notification Sender
async function sendTelegramAlert(order) {
    const settings = loadAdminSettings();
    const botToken = process.env.TELEGRAM_BOT_TOKEN || settings.telegram_bot_token;
    const chatId = process.env.TELEGRAM_CHAT_ID || settings.telegram_chat_id;

    if (!botToken || !chatId) {
        return false;
    }

    try {
        const itemsList = Array.isArray(order.items) && order.items.length > 0
            ? order.items.map(i => `▫️ <b>${i.quantity || 1}x</b> ${i.product_name || i.name} (${Number(i.price || 0).toLocaleString('pt-MZ')} MT)`).join('\n')
            : '▫️ 1x Produto';

        const message = 
`🚨 <b>NOVO PEDIDO RECEBIDO! #${order.id}</b> 🛍️

👤 <b>Cliente:</b> ${order.customer_name || 'Cliente'}
📞 <b>Telefone:</b> <code>${order.customer_phone || 'Sem telefone'}</code>
📍 <b>Bairro:</b> ${order.bairro || 'Beira'}
🏠 <b>Endereço:</b> ${order.address || '—'}
💳 <b>Pagamento:</b> ${order.payment_method || 'Dinheiro na Entrega'}

📦 <b>PRODUTOS:</b>
${itemsList}

💰 <b>TOTAL:</b> <b>${Number(order.total || 0).toLocaleString('pt-MZ')} MT</b>
⏱️ <b>Hora:</b> ${new Date().toLocaleTimeString('pt-MZ', { hour: '2-digit', minute: '2-digit' })}

👉 <a href="https://tchapotchapo.com/admin">Abrir Painel Admin</a>`;

        const tgUrl = `https://api.telegram.org/bot${botToken}/sendMessage`;
        const res = await fetch(tgUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: message,
                parse_mode: 'HTML',
                disable_web_page_preview: true
            })
        });

        const respData = await res.json();
        if (respData.ok) {
            console.log('[TelegramAlert] ✅ Alert delivered to Telegram chat:', chatId);
            return true;
        } else {
            console.error('[TelegramAlert] ❌ Telegram API error:', respData.description);
            return false;
        }
    } catch (err) {
        console.error('[TelegramAlert] ❌ Failed to send Telegram alert:', err.message);
        return false;
    }
}

// Web Push Notification Sender (Deduplicated)
async function sendWebPushNotification(order) {
    if (pushSubscriptions.length === 0) return;
    
    // Deduplicate subscribers by endpoint
    const uniqueSubs = [];
    const seenEndpoints = new Set();
    for (const sub of pushSubscriptions) {
        if (sub && sub.endpoint && !seenEndpoints.has(sub.endpoint)) {
            seenEndpoints.add(sub.endpoint);
            uniqueSubs.push(sub);
        }
    }

    if (uniqueSubs.length !== pushSubscriptions.length) {
        pushSubscriptions = uniqueSubs;
        savePushSubscriptions(pushSubscriptions);
    }
    
    const itemsSummary = Array.isArray(order.items) && order.items.length > 0
        ? order.items.map(i => `${i.quantity || 1}x ${i.product_name || i.name}`).join(', ')
        : 'Produtos no pedido';

    const payload = JSON.stringify({
        title: '🚨 NOVO PEDIDO — Tchapo Tchapo!',
        body: `👤 ${order.customer_name || 'Cliente'} (${order.bairro || 'Beira'})\n📦 ${itemsSummary}\n💰 Total: ${Number(order.total || 0).toLocaleString('pt-MZ')} MT`,
        icon: '/favicon.ico',
        badge: '/favicon.ico',
        tag: `order-${order.id || 'general'}`,
        requireInteraction: true,
        vibrate: [300, 100, 300, 100, 300],
        url: '/admin.html'
    });

    for (let i = pushSubscriptions.length - 1; i >= 0; i--) {
        const sub = pushSubscriptions[i];
        try {
            await webpush.sendNotification(sub, payload, { urgency: 'high' });
            console.log('[WebPush] Push delivered to device:', sub.endpoint.slice(0, 35));
        } catch (err) {
            console.error('[WebPush] Failed to send push:', err.statusCode || err.message);
            if (err.statusCode === 410 || err.statusCode === 404) {
                pushSubscriptions.splice(i, 1);
                savePushSubscriptions(pushSubscriptions);
            }
        }
    }
}

// Master Dispatcher (Never fails - Multi-channel fallback: Ntfy + WhatsApp + Web Push + Telegram)
async function notifyAdminNewOrder(order) {
    console.log(`[NotificationEngine] 🔔 Dispatching notification for Order #${order.id}...`);
    // 1. Instant Mobile Siren Push via Ntfy (100% Free, Guaranteed Sound & Vibration, Zero-Setup)
    sendNtfyAlert(order).catch(e => console.error('[NotificationEngine] Ntfy dispatch err:', e));
    // 2. Direct WhatsApp Message (if configured)
    sendWhatsAppAlert(order).catch(e => console.error('[NotificationEngine] WhatsApp dispatch err:', e));
    // 3. Web Push Notification to all subscribed devices
    sendWebPushNotification(order).catch(e => console.error('[NotificationEngine] WebPush dispatch err:', e));
    // 4. Telegram push (optional fallback if configured)
    sendTelegramAlert(order).catch(e => console.error('[NotificationEngine] Telegram dispatch err:', e));
}

// Generic Web Push Sender Helper
async function sendPushToSub(sub, payload) {
    if (!sub || !sub.endpoint) return false;
    try {
        const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
        await webpush.sendNotification(sub, payloadStr, { urgency: 'high' });
        console.log('[WebPush] Delivered to', sub.role || 'sub', (sub.endpoint || '').slice(0, 30));
        return true;
    } catch (err) {
        console.warn('[WebPush] Push delivery warning:', err.statusCode || err.message);
        return false;
    }
}

// Customer Push Dispatcher (Real-time updates to customer phone for order events)
async function notifyCustomerOrderEvent({ phone, user_id, order_id, event, order, driver }) {
    try {
        allPushSubscriptions = loadAllPushSubscriptions();
        const customers = allPushSubscriptions.customers || [];
        if (customers.length === 0) return;

        const cleanPhone = phone ? String(phone).replace(/\D/g, '') : '';
        const strOrderId = String(order_id || '');

        const matchedSubs = customers.filter(sub => {
            if (strOrderId && Array.isArray(sub.orders) && sub.orders.includes(strOrderId)) return true;
            if (cleanPhone && sub.phone && (sub.phone.endsWith(cleanPhone) || cleanPhone.endsWith(sub.phone))) return true;
            if (user_id && sub.user_id && String(sub.user_id) === String(user_id)) return true;
            return false;
        });

        if (matchedSubs.length === 0) {
            console.log(`[CustomerPush] No customer device registered yet for order #${order_id}`);
            return;
        }

        let title = 'Tchapo Tchapo';
        let body = `Atualização do seu pedido #${order_id}`;
        let tag = `customer-order-${order_id}`;

        if (event === 'order_created') {
            title = `🎉 Pedido #${order_id} Confirmado!`;
            body = `Olá ${order?.customer_name || 'Cliente'}! A sua encomenda foi recebida e está a ser preparada. Entrega em até 24h em todo o país!`;
            tag = `order-${order_id}-created`;
        } else if (event === 'order_accepted') {
            const driverName = driver?.name || 'O seu estafeta';
            title = `🛵 Motorista a Caminho! (#${order_id})`;
            body = `${driverName} aceitou o seu pedido e está em rota para efetuar a sua entrega! Total: ${Number(order?.total || 0).toLocaleString('pt-MZ')} MT.`;
            tag = `order-${order_id}-accepted`;
        } else if (event === 'order_delivered') {
            title = `✅ Pedido #${order_id} Entregue com Sucesso!`;
            body = `A sua encomenda foi entregue. Muito obrigado por comprar na Tchapo Tchapo! Volte sempre.`;
            tag = `order-${order_id}-delivered`;
        }

        const payload = {
            title,
            body,
            icon: '/assets/logo_box.png',
            badge: '/assets/logo_box.png',
            tag,
            vibrate: [200, 100, 200, 100, 200],
            requireInteraction: true,
            url: `/?track=${order_id}`
        };

        for (const sub of matchedSubs) {
            await sendPushToSub(sub, payload);
        }
    } catch (err) {
        console.error('[CustomerPush] Dispatch error:', err);
    }
}

// Driver Pool Push Dispatcher (Alerts drivers of available orders in their region)
async function notifyDriversNewOrder(order) {
    try {
        allPushSubscriptions = loadAllPushSubscriptions();
        const drivers = allPushSubscriptions.drivers || [];
        if (drivers.length === 0) return;

        const payload = {
            title: `🚨 Novo Pedido Disponível! (#${order.id})`,
            body: `📍 Destino: ${order.bairro || 'Sua Província'} • Valor: ${Number(order.total || 0).toLocaleString('pt-MZ')} MT\nToque para aceitar e garantir seu lucro!`,
            icon: '/assets/logo_box.png',
            badge: '/assets/logo_box.png',
            tag: `order-pool-${order.id}`,
            vibrate: [300, 100, 300, 100, 300],
            requireInteraction: true,
            url: '/drivers'
        };

        for (const sub of drivers) {
            await sendPushToSub(sub, payload);
        }
    } catch (err) {
        console.error('[DriverPush] Dispatch error:', err);
    }
}

// Driver Offline Reminder
async function notifyDriverOfflineReminder(driverId) {
    try {
        allPushSubscriptions = loadAllPushSubscriptions();
        const drivers = (allPushSubscriptions.drivers || []).filter(s => !driverId || String(s.driver_id) === String(driverId));
        if (drivers.length === 0) return;

        const payload = {
            title: '⚠️ Você está offline no Portal Tchapo!',
            body: 'Fique online no Portal do Entregador para receber novos pedidos e faturar lucros na sua província hoje!',
            icon: '/assets/logo_box.png',
            badge: '/assets/logo_box.png',
            tag: `driver-offline-${Date.now()}`,
            vibrate: [200, 100, 200],
            requireInteraction: true,
            url: '/drivers'
        };

        for (const sub of drivers) {
            await sendPushToSub(sub, payload);
        }
    } catch (err) {
        console.error('[DriverPush] Offline reminder err:', err);
    }
}

// Driver Platform Fee (15%) Alert
async function notifyDriverFeeAlert(driverId, debt) {
    try {
        allPushSubscriptions = loadAllPushSubscriptions();
        const drivers = (allPushSubscriptions.drivers || []).filter(s => String(s.driver_id) === String(driverId));
        if (drivers.length === 0) return;

        const feeAmount = debt?.amount || 0;
        const payload = {
            title: '💳 Regularização de Taxa da Plataforma (15%)',
            body: `Você tem uma taxa pendente de ${feeAmount} MT referente ao pedido #${debt?.order_id || ''}. Efetue o repasse via M-Pesa ou E-Mola para manter a sua conta desbloqueada!`,
            icon: '/assets/logo_box.png',
            badge: '/assets/logo_box.png',
            tag: `driver-fee-${debt?.id || Date.now()}`,
            vibrate: [300, 100, 300],
            requireInteraction: true,
            url: '/drivers'
        };

        for (const sub of drivers) {
            await sendPushToSub(sub, payload);
        }
    } catch (err) {
        console.error('[DriverPush] Fee alert err:', err);
    }
}

// Endpoints for manual or automated driver reminders
app.post('/api/drivers/:id/offline-reminder', async (req, res) => {
    const { id } = req.params;
    await notifyDriverOfflineReminder(id);
    res.json({ success: true, message: 'Offline reminder dispatched.' });
});

app.post('/api/drivers/:id/fee-reminder', async (req, res) => {
    const { id } = req.params;
    const numId = Number(id);
    const meta = getDriverMeta(numId);
    if (meta?.pending_debt) {
        await notifyDriverFeeAlert(id, meta.pending_debt);
        return res.json({ success: true, message: 'Fee reminder dispatched.' });
    }
    res.status(404).json({ error: 'No pending debt found for driver.' });
});

// Test Notification Endpoint
app.post('/api/admin/test-notification', async (req, res) => {
    try {
        const testOrder = {
            id: 'TESTE-999',
            customer_name: 'Teste Admin Tchapo',
            customer_phone: '859272314',
            bairro: 'Ponta Gêa, Beira',
            address: 'Rua de Teste, Casa 12',
            payment_method: 'M-Pesa',
            total: 1500,
            items: [
                { product_name: 'Produto Exemplo de Teste', quantity: 2, price: 750 }
            ]
        };

        const ntfyResult = await sendNtfyAlert(testOrder);
        const waResult = await sendWhatsAppAlert(testOrder);
        const tgResult = await sendTelegramAlert(testOrder);
        await sendWebPushNotification(testOrder);

        res.json({
            success: true,
            ntfy_sent: ntfyResult,
            whatsapp_sent: waResult,
            telegram_sent: tgResult,
            push_subscribers: pushSubscriptions.length
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Servir assets estáticos da loja com cache longo (Cloudflare + browser)
app.use('/assets', express.static(path.join(__dirname, 'tchapo-tchapo', 'assets'), {
    maxAge: '7d',
    setHeaders: (res) => {
        res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    }
}));

// Servir o frontend estático original do Tchapo Tchapo com política de cache por tipo
app.use(express.static(path.join(__dirname, 'tchapo-tchapo'), {
    setHeaders: (res, filePath) => {
        const lower = filePath.toLowerCase();
        if (lower.endsWith('.html') || lower.endsWith('sw.js')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        } else if (/\.(css|js)$/i.test(lower)) {
            res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=86400');
        } else if (/\.(png|jpe?g|webp|gif|svg|ico|woff2?|mp4)$/i.test(lower)) {
            res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
        }
    }
}));

// Rota para o painel admin original
app.get('/admin', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(__dirname, 'tchapo-tchapo', 'admin.html'));
});

// Rota para o Portal de Entregadores (React build se existir)
const getDriverIndex = () => {
    const localDistIndex = path.join(__dirname, 'frontend_dist', 'index.html');
    if (fs.existsSync(localDistIndex)) return localDistIndex;
    const parentDistIndex = path.join(__dirname, '../frontend/dist/index.html');
    if (fs.existsSync(parentDistIndex)) return parentDistIndex;
    return null;
};

app.get([
    '/drivers', '/drivers/*',
    '/driver', '/driver/*',
    '/entregador', '/entregador/*',
    '/entregadores', '/entregadores/*',
    '/motorista', '/motorista/*',
    '/motoristas', '/motoristas/*'
], (req, res) => {
    const driverIndex = getDriverIndex();
    if (driverIndex) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(driverIndex);
    } else {
        res.redirect('/');
    }
});
const assetCacheOpts = {
    maxAge: '7d',
    setHeaders: (res) => {
        res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    }
};
if (fs.existsSync(path.join(__dirname, 'frontend_dist', 'assets'))) {
    app.use('/assets', express.static(path.join(__dirname, 'frontend_dist', 'assets'), assetCacheOpts));
} else {
    app.use('/assets', express.static(path.join(__dirname, '../frontend/dist/assets'), assetCacheOpts));
}

// Ping / Health check endpoint for Keep-Alive & Uptime monitoring
app.get('/api/ping', (req, res) => {
    res.status(200).send('pong');
});

app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
});

// Configurar multer para upload das fotos dos motoristas
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadDir = path.join(__dirname, 'uploads/drivers');
        if (!fs.existsSync(path.join(__dirname, 'uploads'))) {
            fs.mkdirSync(path.join(__dirname, 'uploads'));
        }
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir);
        }
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        cb(null, Date.now() + path.extname(file.originalname));
    }
});
const upload = multer({ storage: storage });

// Configurar multer para upload das fotos dos produtos
const productStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadDir = path.join(__dirname, 'uploads/products');
        if (!fs.existsSync(path.join(__dirname, 'uploads'))) {
            fs.mkdirSync(path.join(__dirname, 'uploads'));
        }
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir);
        }
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        cb(null, Date.now() + path.extname(file.originalname));
    }
});
const uploadProduct = multer({ storage: productStorage });

// Servir ficheiros carregados de forma estática com cache longo
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
    maxAge: '7d',
    setHeaders: (res) => {
        res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    }
}));

// ─── IMAGE PROXY ──────────────────────────────────────────────────────────────
// Serve external product images (Catbox etc.) through our server so they
// load reliably on any network/region. Cache in memory for 24h.
const _imgCache = new Map();

app.get('/api/img', async (req, res) => {
    const url = req.query.u;
    if (!url) return res.status(400).send('Missing url');

    // Only proxy known image hosts
    const ALLOWED_HOSTS = ['files.catbox.moe', 'catbox.moe', 'i.imgur.com', 'imgur.com'];
    let isAllowed = false;
    try {
        const parsed = new URL(url);
        isAllowed = ALLOWED_HOSTS.some(h => parsed.hostname === h || parsed.hostname.endsWith('.' + h));
    } catch (_) {}
    if (!isAllowed) return res.status(403).send('Forbidden');

    // Serve from cache if fresh (24h)
    const cached = _imgCache.get(url);
    if (cached && (Date.now() - cached.t) < 86400000) {
        res.set('Content-Type', cached.ct);
        res.set('Cache-Control', 'public, max-age=86400');
        return res.end(cached.d);
    }

    try {
        const upstream = await fetch(url, {
            signal: AbortSignal.timeout(12000),
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
            }
        });
        if (!upstream.ok) return res.status(upstream.status).send('Upstream error');

        const buf = Buffer.from(await upstream.arrayBuffer());
        const ct = upstream.headers.get('content-type') || 'image/jpeg';

        // Only cache if < 3MB to avoid OOM on free tier
        if (buf.byteLength < 3145728) {
            _imgCache.set(url, { d: buf, ct, t: Date.now() });
        }

        res.set('Content-Type', ct);
        res.set('Cache-Control', 'public, max-age=86400');
        res.end(buf);
    } catch (err) {
        console.error('[ImageProxy] Failed:', url.slice(0, 60), err.message);
        res.status(502).send('Failed to fetch image');
    }
});
// ─────────────────────────────────────────────────────────────────────────────

const supabaseUrl = process.env.SUPABASE_URL || 'https://rkempjcqoefhdthvwewm.supabase.co';
const supabaseKey = process.env.SUPABASE_ANON_KEY || 'YOUR_SUPABASE_ANON_KEY';
const supabase = createClient(supabaseUrl, supabaseKey);

async function uploadToSupabaseStorage(bucketName, file) {
    try {
        if (!file || !file.path) return null;
        const fileExt = path.extname(file.originalname);
        const fileName = `${Date.now()}_${Math.random().toString(36).substring(7)}${fileExt}`;
        const fileBuffer = fs.readFileSync(file.path);

        const { data, error } = await supabase.storage
            .from(bucketName)
            .upload(fileName, fileBuffer, {
                contentType: file.mimetype
            });

        if (error) {
            console.error(`Supabase storage upload error for bucket ${bucketName}:`, error.message);
            return null;
        }

        const { data: publicUrlData } = supabase.storage
            .from(bucketName)
            .getPublicUrl(fileName);

        return publicUrlData?.publicUrl || null;
    } catch (err) {
        console.error(`Error uploading to Supabase storage (${bucketName}):`, err.message);
        return null;
    }
}

async function uploadToCatbox(file) {
    try {
        if (!file || !file.path || !fs.existsSync(file.path)) return null;
        const formData = new FormData();
        formData.append('reqtype', 'fileupload');
        
        const fileBuffer = fs.readFileSync(file.path);
        const blob = new Blob([fileBuffer], { type: file.mimetype });
        formData.append('fileToUpload', blob, file.filename || file.originalname || 'upload.jpg');

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);

        const response = await fetch('https://catbox.moe/user/api.php', {
            method: 'POST',
            body: formData,
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (!response.ok) {
            console.error(`Catbox upload HTTP error for ${file.filename}:`, response.statusText);
            return null;
        }

        const text = await response.text();
        const url = text.trim();
        
        if (url && url.startsWith('http')) {
            return url;
        }
        return null;
    } catch (err) {
        console.error(`Failed to upload to Catbox ${file?.filename}:`, err.message);
        return null;
    }
}

// Resilient helper for file upload: tries Supabase Storage first (fast & permanent), then Catbox, then local static
async function uploadOrBase64(file, bucket = 'drivers') {
    if (!file || !file.path || !fs.existsSync(file.path)) return null;

    // 1. Try Supabase Storage FIRST (fastest, permanent, native)
    try {
        const supabaseUrl = await uploadToSupabaseStorage(bucket, file);
        if (supabaseUrl) return supabaseUrl;
    } catch (_) {}

    // 2. Try Catbox (fallback with 6s timeout)
    try {
        const catboxUrl = await uploadToCatbox(file);
        if (catboxUrl) return catboxUrl;
    } catch (_) {}

    // 3. Fallback to local uploaded file path (served by Express static /uploads)
    return `/uploads/${bucket}/${file.filename}`;
}

// Pickup prices allowed by the store (Geral + Kratos Empire)
const STORE_PICKUP_PRICES = [
    // === Produtos Gerais & Acessórios ===
    { name: "Fita Led RGB 5 metros", price: 250 },
    { name: "Protetor de Vidro", price: 50 },
    { name: "Capas de Silicone", price: 100 },
    { name: "Bluetooth Speaker", price: 250 },
    { name: "Mouse com Fio", price: 250 },
    { name: "Carregador para Carro", price: 200 },
    { name: "Pro 2", price: 250 },
    { name: "AirPods Pro", price: 500 },
    { name: "JBL Bluetooth Speaker", price: 8000 },
    { name: "JBL Headphone", price: 700 },
    { name: "Mouse Gamer Com Fio", price: 400 },
    { name: "Cabo Carregador 4 em 1", price: 100 },
    { name: "Carregador Magsafe Para iPhone", price: 800 },
    { name: "Ventoinha Portátil", price: 200 },
    { name: "Router Wifi", price: 1800 },
    { name: "Auriculares com Fio", price: 80 },
    { name: "Combo: Mouse Teclado", price: 900 },
    { name: "Power Bank 10000 Volts", price: 800 },
    { name: "Chaleira Elétrica", price: 300 },
    { name: "Video Maker", price: 1000 },
    { name: "Capas Transparentes Magnéticas", price: 200 },
    { name: "LCD para Celulares Androides", price: 1100 },
    { name: "Game Stick", price: 1200 },
    { name: "Câmera de Vigilância", price: 1100 },
    { name: "Gamepad V8", price: 1100 },
    { name: "Auriculares com Fio para Pescoço", price: 180 },
    { name: "Remote Universal", price: 150 },
    { name: "Pilhas Duracell", price: 50 },
    { name: "Colunas Bluetooth (Home Theater)", price: 2500 },
    { name: "Microfone (Lapela)", price: 500 },
    { name: "Nokia Mini BM10", price: 1000 },
    { name: "Bateria Nokia", price: 50 },
    { name: "Extensor 4 ports", price: 150 },
    { name: "Ventosas", price: 250 },
    { name: "Protetor de SmartWatch", price: 350 },
    { name: "Ventoinha", price: 900 },
    { name: "JBL Live Flex", price: 350 },
    { name: "Carregador Magsafe Para iPhone (Cabo)", price: 500 },
    { name: "P47 Headphone", price: 200 },
    { name: "Earbuds M10 NEWEST", price: 300 },
    { name: "Tsunami", price: 20 },
    { name: "Balsám", price: 30 },
    { name: "Pasta Removedora de mancha de fumaça", price: 95 },
    { name: "Sprey Bucal Oral", price: 150 },
    { name: "Pasta de Dentes Clareadora de Carvão", price: 100 },
    { name: "Aquecedor de Cera Roll On Depilador", price: 350 },
    { name: "Chá de Emagrecimento", price: 200 },
    { name: "Cantil Cold Keeping Cup", price: 580 },
    { name: "Perfume para Carro", price: 85 },
    { name: "Vaselina para Lábios", price: 20 },
    { name: "Secador de Unhas", price: 950 },
    { name: "Gillette Fusion 5", price: 500 },
    { name: "Creme de Pé", price: 75 },
    { name: "Creme de Pé (Extrato de Banana)", price: 100 },
    { name: "Creme de Pé (Anti-Rachaduras)", price: 155 },
    { name: "Creme de Estrias", price: 200 },
    { name: "Creme de Estrias (Stretch Mark)", price: 120 },
    { name: "Creme de Peitos", price: 150 },
    { name: "Oléo para Alargamento de Ancas", price: 250 },
    { name: "Creme Elevador de Quadril", price: 200 },
    { name: "Firmante de Quadril", price: 180 },
    { name: "Gel antibacteriano intimo", price: 100 },
    { name: "Creme Corporal de Emagrecimento", price: 250 },
    { name: "Creme para Abdómen (Six Pack)", price: 200 },
    { name: "Creme Corporal de Emagrecimento (Red)", price: 180 },
    { name: "Protetor Solar", price: 130 },
    { name: "Joystick de PS4", price: 900 },
    { name: "Adesivo de Espinha", price: 100 },
    { name: "Baterias para Android", price: 500 },
    { name: "Cabo Micro USB", price: 100 },
    { name: "Cabo Type-C para Type-C", price: 100 },
    { name: "Cabo USB para Type-C", price: 100 },
    { name: "Carregador Completo iPhone", price: 200 },
    { name: "Dispensador de Água Automático", price: 100 },
    { name: "Pau de Selfie", price: 150 },
    { name: "Ring Light 10\" com Tripé", price: 800 },
    { name: "Creme para Corrimento", price: 150 },
    { name: "Creme para Partes íntimas", price: 140 },
    { name: "Gel de Branqueamento de Pele", price: 200 },
    { name: "Suporte para Carro", price: 180 },
    { name: "Liquidificador Multifunções", price: 1100 },
    { name: "Joystick de PS5", price: 4000 },
    { name: "Protetor de Camera", price: 200 },
    { name: "Tampas para iPhone", price: 800 },
    { name: "Smartwatch T900 Ultra", price: 900 },

    // === Suplementos & Artigos Kratos Empire (Site Oficial kratosempire.co.mz) ===
    { name: "Animal Creatine Monohydrate", price: 2800 },
    { name: "Animal Cuts", price: 7500 },
    { name: "Animal M-Stak", price: 6800 },
    { name: "Animal Pak", price: 5300 },
    { name: "Animal Stak", price: 6800 },
    { name: "Barebells Protein Bar", price: 250 },
    { name: "Biogen 100% Iso Whey Premium", price: 3100 },
    { name: "Biogen Ashwagandha Root", price: 900 },
    { name: "Biogen Bulk 45/150 Mass Gainer", price: 1100 },
    { name: "Biogen Collagen 60+30 cápsulas", price: 1100 },
    { name: "Biogen Collagen RTD", price: 160 },
    { name: "Biogen Complete Amino", price: 1500 },
    { name: "Biogen Complete Whey", price: 2200 },
    { name: "Biogen Creatine All-In-1", price: 1200 },
    { name: "Biogen Creatine Monohydrate", price: 2100 },
    { name: "Biogen Creatine Ultra HCL", price: 1400 },
    { name: "Biogen Creatine Ultra Load", price: 1200 },
    { name: "Biogen Diet Protein", price: 1900 },
    { name: "Biogen Digestive Enzymes", price: 800 },
    { name: "Biogen Energy Drink G-Force", price: 70 },
    { name: "Biogen Energy Oats Bar", price: 70 },
    { name: "Biogen Gloves", price: 1600 },
    { name: "Biogen Glucosamine Chondroitin", price: 900 },
    { name: "Biogen L-Arginine", price: 1100 },
    { name: "Biogen L-Glutamine Powder", price: 600 },
    { name: "Biogen L-Glutamine Powder 200G", price: 950 },
    { name: "Biogen Lean Whey with Collagen", price: 3200 },
    { name: "Biogen Magnesium Chelate", price: 1200 },
    { name: "Biogen Marine Collagen", price: 2100 },
    { name: "Biogen Multivitamin Plus", price: 1150 },
    { name: "Biogen Omega 3 1000mg", price: 1500 },
    { name: "Biogen Peptan Collagen", price: 1900 },
    { name: "Biogen Plant Protein", price: 1900 },
    { name: "Biogen Pre-Blast Pre-Workout", price: 800 },
    { name: "Biogen Premium Pre-Workout", price: 130 },
    { name: "Biogen Probiotic Supreme", price: 1200 },
    { name: "Biogen Pure Beta Alanine", price: 700 },
    { name: "Biogen Pure Caffeine Plus", price: 700 },
    { name: "Biogen Rage Impact Whey", price: 3500 },
    { name: "Biogen Rage Testo Armour", price: 1500 },
    { name: "Biogen Rage Thermo", price: 1650 },
    { name: "Biogen Rage Ultra Mass", price: 1200 },
    { name: "Biogen Vitamin K2", price: 1000 },
    { name: "Biogen Whey Isolate", price: 3950 },
    { name: "Biogen ZMA", price: 800 },
    { name: "BioTechUSA 100% L-Glutamina", price: 950 },
    { name: "BioTechUSA Beta Alanina", price: 700 },
    { name: "BioTechUSA H20 Q10", price: 1300 },
    { name: "BioTechUSA L-Arginina", price: 1100 },
    { name: "BioTechUSA Mega Amino", price: 1000 },
    { name: "BIOTECHUSA MSM Condroitina Glucosamina", price: 900 },
    { name: "BIOTECHUSA Multimineral", price: 1150 },
    { name: "BioTechUSA Multivitamin For Women", price: 1300 },
    { name: "Cellucor C4 Original Pre-Workout Powder", price: 3400 },
    { name: "Cellucor C4 Ripped Pre-Workout Powder", price: 3600 },
    { name: "Cellucor Creatine Micronized Cor-Performance", price: 3000 },
    { name: "Cellucor Creatine Monohydrate Cor-Performance", price: 3200 },
    { name: "Colágeno BioTechUSA", price: 1900 },
    { name: "EVOX Shaker", price: 500 },
    { name: "Fitas Elásticas De Resistência KE 51", price: 1000 },
    { name: "Insane Labz Psychotic", price: 3500 },
    { name: "Insane Labz Psychotic Gold", price: 3600 },
    { name: "Joelheira Vermelha", price: 2000 },
    { name: "KE Straps 2213", price: 800 },
    { name: "Kratos Shaker 700ML", price: 500 },
    { name: "Kratos Water Bottle", price: 900 },
    { name: "Luvas Branco & Preto KE 01", price: 1000 },
    { name: "Luvas Cinzento & Preto KE 05", price: 800 },
    { name: "Luvas Cinzento & Preto KE 2017", price: 1200 },
    { name: "Luvas Cinzento & Preto KE 2019", price: 1100 },
    { name: "Luvas Pretas KE 09", price: 1100 },
    { name: "Luvas Pretas KE 14", price: 800 },
    { name: "Luvas Pretas KE 18", price: 800 },
    { name: "Luvas Pretas KE 2", price: 1000 },
    { name: "Luvas Pretas KE 2002", price: 1100 },
    { name: "Luvas Pretas KE 2003", price: 900 },
    { name: "Luvas Pretas KE 2005", price: 800 },
    { name: "Luvas Pretas Net KE 2", price: 1000 },
    { name: "Luvas Pretas Net KE 2001", price: 800 },
    { name: "Luvas Preto & Verde KE 07", price: 800 },
    { name: "Luvas Rosa & Preto KE 11", price: 800 },
    { name: "Luvas Rosa & Preto KE 15", price: 800 },
    { name: "Luvas Rosa & Preto KE 2014", price: 800 },
    { name: "Luvas Rosa KE 2106", price: 800 },
    { name: "Luvas Vermelho & Preto KE 13", price: 800 },
    { name: "Luvas Vermelho & Preto KE 2010", price: 800 },
    { name: "Muscletech Black Shaker", price: 550 },
    { name: "Muscletech Cell-Tech", price: 3900 },
    { name: "Muscletech EuphoriQ V2", price: 5500 },
    { name: "Muscletech Iso Whey", price: 5500 },
    { name: "Muscletech Nitro-Tech Ripped", price: 4950 },
    { name: "Muscletech Nitro-Tech Whey Gold", price: 4950 },
    { name: "Muscletech Nitro-Tech Whey Protein", price: 8900 },
    { name: "Muscletech Platinum Creatine Monohydrate", price: 3600 },
    { name: "Muscletech Platinum Glutamine", price: 2400 },
    { name: "MuscleTech Platinum Multi Vitamin", price: 2300 },
    { name: "Muscletech Vapor X5 Next Gen", price: 2950 },
    { name: "NOW Foods 5-HTP 50MG", price: 1250 },
    { name: "NOW Foods Adam Mens Multivitamin", price: 3200 },
    { name: "NOW Foods Amino Complete", price: 1950 },
    { name: "NOW Foods Ashwaganha 450mg", price: 1900 },
    { name: "NOW Foods B-12 2000MCG", price: 1700 },
    { name: "NOW Foods Berberine", price: 3900 },
    { name: "NOW Foods Biotin", price: 1050 },
    { name: "Now Foods C-1000 Complex Buffered", price: 2000 },
    { name: "NOW Foods Chromium Picolinate", price: 1000 },
    { name: "NOW Foods CurcuFRESH Curcumin", price: 2500 },
    { name: "NOW Foods Daily Vits", price: 900 },
    { name: "NOW Foods Energy", price: 2300 },
    { name: "NOW Foods Ginkgo Biloba 120MG", price: 1450 },
    { name: "NOW Foods Glucosamine & Chondroitin", price: 2400 },
    { name: "NOW Foods Glutathione 250MG", price: 2300 },
    { name: "NOW Foods Iron 18mg", price: 1100 },
    { name: "NOW Foods L-Arginine", price: 1500 },
    { name: "NOW Foods L-Carnosine 500MG", price: 2750 },
    { name: "NOW Foods Maca 500mg", price: 1650 },
    { name: "NOW Foods Magnesium Citrate 200mg", price: 2150 },
    { name: "NOW Foods Magnesium Citrate 400mg", price: 2150 },
    { name: "NOW Foods Magnesium Glycinate with Bioperine", price: 1700 },
    { name: "NOW Foods Magnesium Malate", price: 3100 },
    { name: "NOW Foods Magtein", price: 4700 },
    { name: "NOW Foods Melatonin 3mg", price: 1200 },
    { name: "NOW Foods Melatonin 5mg", price: 1600 },
    { name: "NOW Foods Mood Support", price: 2100 },
    { name: "NOW Foods NAC 600 mg", price: 1950 },
    { name: "NOW Foods Omega 3-6-9 1000mg", price: 2100 },
    { name: "NOW Foods Panax Ginseng Extract", price: 2250 },
    { name: "NOW Foods Potassium Citrate", price: 1500 },
    { name: "NOW Foods Probiotic-10 25 Billion", price: 1950 },
    { name: "NOW Foods Psyllium Husk 500mg", price: 1850 },
    { name: "NOW Foods Raw Maca 750mg", price: 2750 },
    { name: "NOW Foods Sleep", price: 2700 },
    { name: "NOW Foods Sports Creatine Monohydrate", price: 2300 },
    { name: "NOW FOODS Super Enzymes", price: 2750 },
    { name: "NOW Foods Super Omega 3-6-9 1200mg", price: 1950 },
    { name: "NOW Foods Tri-Chromium", price: 1950 },
    { name: "NOW Foods Tribulus 500mg Mens Health", price: 1600 },
    { name: "NOW Foods True Focus", price: 2100 },
    { name: "NOW Foods UC-II® Type II Collagen", price: 3200 },
    { name: "NOW Foods Ultra Omega 3", price: 2900 },
    { name: "NOW Foods Vitamin A 10.000", price: 900 },
    { name: "NOW Foods Vitamin D-3 & K-2 1000IU", price: 1850 },
    { name: "NOW Foods Vitamin D-3 2000IU", price: 1050 },
    { name: "NOW Foods Vitamin D-3 5000", price: 1850 },
    { name: "NOW Foods Vitamin E-1000 Mixed Tocopherols", price: 2400 },
    { name: "NOW Foods Vitamin Mega D-3 & MK-7", price: 2800 },
    { name: "NOW Foods Zinc Picolinate 50 mg", price: 1100 },
    { name: "NOW Foods ZMA 800MG", price: 2800 },
    { name: "NPL #21 Protein Bar", price: 200 },
    { name: "NPL 100% Whey Isolate", price: 3900 },
    { name: "NPL Amino Burn", price: 1600 },
    { name: "NPL Anabolic Creatine", price: 900 },
    { name: "NPL Anabolic Whey", price: 2100 },
    { name: "NPL Anarchy Pre-workout", price: 1100 },
    { name: "NPL Appetite Control", price: 1200 },
    { name: "NPL Beta Alanine", price: 1200 },
    { name: "NPL Carni Lean 5000", price: 1700 },
    { name: "NPL Cream of Rice", price: 500 },
    { name: "Npl Creatine HCL", price: 1200 },
    { name: "NPL Creatine Hydra", price: 1450 },
    { name: "NPL Creatine Monohydrate", price: 1100 },
    { name: "NPL Dextrose", price: 1050 },
    { name: "NPL Diet Pro", price: 1800 },
    { name: "NPL Digestive Enzyme", price: 1000 },
    { name: "NPL Hustle BCAA Bebida Energética", price: 120 },
    { name: "NPL Hustle Bebida Energética", price: 100 },
    { name: "NPL Hydrate Bebida Isotônica", price: 85 },
    { name: "NPL Hydro Swirl Shaker", price: 550 },
    { name: "Npl Hyper Gain Mass", price: 2400 },
    { name: "NPL Hyper Mass XTRM", price: 750 },
    { name: "NPL Joint Support", price: 1400 },
    { name: "NPL L-Carnitine Liquid 2500", price: 1600 },
    { name: "NPL L-Glutamine", price: 750 },
    { name: "NPL Maltodextrin", price: 1050 },
    { name: "NPL Micellar Casein", price: 3000 },
    { name: "NPL Night Time Burn", price: 1500 },
    { name: "NPL Organ Support", price: 1500 },
    { name: "NPL Plant Protein", price: 1950 },
    { name: "NPL Platinum Whey +", price: 2100 },
    { name: "NPL Pre-XTRM", price: 850 },
    { name: "NPL Pro Gains", price: 3250 },
    { name: "NPL Pro Mass", price: 1300 },
    { name: "NPL Pro Test", price: 3200 },
    { name: "NPL Shaker", price: 500 },
    { name: "NPL Test Charge", price: 2100 },
    { name: "NPL Test Surge", price: 1300 },
    { name: "NPL Test X", price: 850 },
    { name: "NPL Thermo Cuts", price: 650 },
    { name: "NPL Water Cuts", price: 1100 },
    { name: "NPL Whey Slim", price: 2500 },
    { name: "NPL Whey XTRM", price: 1850 },
    { name: "NPL ZMA", price: 1400 },
    { name: "Optimum Nutrition Amino Energy", price: 3100 },
    { name: "Optimum Nutrition Creatine Micronised Powder", price: 3200 },
    { name: "Optimum Nutrition Gold Standard 100% Isolate", price: 6400 },
    { name: "Optimum Nutrition Gold Standard 100% Whey", price: 9500 },
    { name: "Optimum Nutrition Gold Standard 100% Whey 2,27KG", price: 9500 },
    { name: "Optimum Nutrition Gold Standard BCAA Train + Sustain", price: 3600 },
    { name: "Optimum Nutrition Gold Standard Pre-Workout", price: 3900 },
    { name: "Optimum Nutrition Opti-Men", price: 3400 },
    { name: "Optimum Nutrition Opti-Woman", price: 1950 },
    { name: "Optimum Nutrition Platinum HydroWhey", price: 13000 },
    { name: "Optimum Nutrition Serious Mass", price: 4950 },
    { name: "Peak Creatine Salts - Monohydrate", price: 1500 },
    { name: "Peak Hydrate Electrolytes", price: 1500 },
    { name: "Peak Protein - Plant Based", price: 2500 },
    { name: "Pharmafreak Ripped Freak", price: 3000 },
    { name: "Pharmafreak Ripped Freak 2.0", price: 3000 },
    { name: "SSA 100% Pure Glutamine", price: 1300 },
    { name: "SSA Amino X9", price: 1200 },
    { name: "SSA Anabolic Muscle", price: 2400 },
    { name: "SSA Clear Whey Isolate", price: 3700 },
    { name: "SSA Creatine Supreme", price: 1000 },
    { name: "SSA Creatine Transport", price: 1050 },
    { name: "SSA Hardcore Rhino", price: 1700 },
    { name: "SSA Hellfire Black", price: 1900 },
    { name: "SSA Hellfire Pump", price: 1000 },
    { name: "SSA Joint Support", price: 1100 },
    { name: "SSA Lava Shot", price: 130 },
    { name: "SSA Pre-Workout", price: 1600 },
    { name: "SSA Premium Whey", price: 2950 },
    { name: "SSA Shaker", price: 600 },
    { name: "SSA Sport Bottle", price: 450 },
    { name: "SSA Superior Collagen", price: 2300 },
    { name: "SSA Testoblast", price: 850 },
    { name: "SSA Vegan Protein", price: 2400 },
    { name: "SSA Water Jugs", price: 900 },
    { name: "SSA Whey Extreme", price: 1900 },
    { name: "Universal Shaker", price: 750 },
    { name: "USN 100% Pure Collagen", price: 1500 },
    { name: "USN 3-in-1 Creatine Monohydrate & Aminos", price: 950 },
    { name: "USN ALL9™ Amino", price: 1700 },
    { name: "USN Amino Energy", price: 1500 },
    { name: "USN BCAA 12:1:1", price: 1500 },
    { name: "USN BCAA Amino Gro", price: 1800 },
    { name: "USN BCAA Power Punch", price: 150 },
    { name: "USN Beast Creatine", price: 1050 },
    { name: "USN Beast Super Pump", price: 1200 },
    { name: "USN Beast Testo", price: 750 },
    { name: "USN Beta Alanine", price: 900 },
    { name: "USN Bluelab 100% Plant Protein", price: 2600 },
    { name: "USN Bluelab 100% Whey", price: 3500 },
    { name: "USN BlueLab 100% Whey Plato", price: 3500 },
    { name: "USN Bluelab Whey 1 Serving", price: 220 },
    { name: "USN Casein Night Protein", price: 2600 },
    { name: "USN Cla Pure 1000", price: 750 },
    { name: "USN Creatine HCL", price: 1500 },
    { name: "USN Creatine Transport", price: 1100 },
    { name: "USN Cyto Power", price: 1400 },
    { name: "USN Diet Protein", price: 2200 },
    { name: "USN Diet Whey 99kcal Collagen", price: 2400 },
    { name: "USN Energy Oats Multi-Grains Bars", price: 100 },
    { name: "USN Fast Grow Aminos", price: 1700 },
    { name: "USN Fast Grow Anabol gH", price: 1400 },
    { name: "USN Hardcore All9 Amino", price: 1700 },
    { name: "USN Hardcore Whey gH", price: 2900 },
    { name: "USN Hardcore Whey gH Ripped", price: 2850 },
    { name: "USN Hydrotech Whey", price: 4700 },
    { name: "USN Hyperbolic Mass gH", price: 1000 },
    { name: "USN Hyperdrive Qhush", price: 1300 },
    { name: "USN Isozero Whey", price: 5300 },
    { name: "USN Liquid L-Carnicut 4000", price: 1800 },
    { name: "USN Phedracut Lipo X Gold", price: 1800 },
    { name: "USN Phedracut Lipo X Night", price: 1500 },
    { name: "USN Phedracut Liquid XT", price: 1200 },
    { name: "USN Phedracut Slim Packs", price: 1000 },
    { name: "USN Protein Bar", price: 150 },
    { name: "USN Protein Beast", price: 1700 },
    { name: "USN Pure Creatine Monohydrate", price: 900 },
    { name: "USN Pure Fit Water Bottle", price: 400 },
    { name: "USN Pure Glutamine", price: 800 },
    { name: "USN Qhush Platinum Black", price: 1900 },
    { name: "USN Rice Crème", price: 1000 },
    { name: "USN Shaker Compacto", price: 350 },
    { name: "USN Spike Qhush", price: 100 },
    { name: "USN Super Grow Beast Mass Gainer", price: 800 },
    { name: "USN Super Immune Hydrator", price: 700 },
    { name: "USN Testo 17 Methox Gold", price: 3800 },
    { name: "USN Testo gH", price: 2300 },
    { name: "USN Testo gH Ultra", price: 2300 },
    { name: "USN Testo Tribulus", price: 1300 },
    { name: "USN Tornado Shaker", price: 600 },
    { name: "USN Transparent", price: 500 },
    { name: "USN Trust Crunch Bar", price: 300 },
    { name: "USN Vita C 1000", price: 100 },
    { name: "USN Water Bottle The Hydrator", price: 550 },
    { name: "USN Weight Loss Collagen Powder", price: 1850 },
    { name: "USN Wholefood Gainer", price: 2800 },
    { name: "USN Winner's Energy Hydration Drink", price: 600 },
    { name: "USN Zero Sugar Creatine Hydrator", price: 1250 },
    { name: "VITAL Calcium Complex", price: 550 },
    { name: "VITAL Co-Enzyme Q10", price: 1200 },
    { name: "VITAL Cod Liver Oil", price: 600 },
    { name: "VITAL Enduramax", price: 1100 },
    { name: "VITAL Gold Active", price: 1000 },
    { name: "VITAL Iron Complex", price: 800 },
    { name: "VITAL Magnesium Complex", price: 950 },
    { name: "VITAL Maxi C 1000MG", price: 800 },
    { name: "VITAL Multivitamin 100% NRV", price: 600 },
    { name: "VITAL Omega 3", price: 750 },
    { name: "VITAL Omega 3 6 & 9", price: 650 },
    { name: "VITAL Woman Multivitamin", price: 800 },
    { name: "VITAL Zinc Complex", price: 700 },
];

function normalizeForPickup(str) {
    if (!str) return '';
    return str.toString()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function findPickupPrice(name) {
    if (!name) return null;
    const clean = normalizeForPickup(name);

    // Explicit priority rule for Pro 2 vs AirPods Pro
    if (clean.includes('pro 2') || clean.includes('2a geracao') || clean.includes('2 geracao') || clean.includes('u40')) {
        const pro2 = STORE_PICKUP_PRICES.find(p => p.name === 'Pro 2');
        if (pro2) return pro2.price; // 250 MT
    }
    if (clean.includes('airpods pro') || clean === 'airpod pro') {
        const airpodsPro = STORE_PICKUP_PRICES.find(p => p.name === 'AirPods Pro');
        if (airpodsPro) return airpodsPro.price; // 500 MT
    }

    // Explicit priority rule for Joystick de PS5 vs PS4
    if (clean.includes('ps5') || clean.includes('joystick de ps5')) {
        const ps5 = STORE_PICKUP_PRICES.find(p => p.name === 'Joystick de PS5');
        if (ps5) return ps5.price; // 4000 MT
    }
    if (clean.includes('ps4') || clean.includes('joystick de ps4') || (clean.includes('joystick') && clean.includes('ps4')) || clean.includes('comando ps4') || clean.includes('manete ps4')) {
        const ps4 = STORE_PICKUP_PRICES.find(p => p.name === 'Joystick de PS4');
        if (ps4) return ps4.price; // 900 MT
    }

    const exact = STORE_PICKUP_PRICES.find(p => normalizeForPickup(p.name) === clean);
    if (exact) return exact.price;
    const sub = STORE_PICKUP_PRICES.find(p => {
        const cp = normalizeForPickup(p.name);
        return clean.includes(cp) || cp.includes(clean);
    });
    if (sub) return sub.price;
    const stopWords = new Set(['para', 'com', 'sem', 'por', 'dos', 'das', '100']);
    const words = clean.split(' ').filter(w => w.length > 2 && !stopWords.has(w));
    let best = null, maxW = 0;
    for (const p of STORE_PICKUP_PRICES) {
        const pw = normalizeForPickup(p.name).split(' ').filter(w => w.length > 2 && !stopWords.has(w));
        const common = words.filter(w => pw.includes(w));
        if (common.length > maxW) {
            maxW = common.length;
            best = p;
        }
    }
    return (best && maxW >= 1) ? best.price : null;
}

function calculateOrderProfitAndFee(order) {
    let items = [];
    if (order.items) {
        try {
            items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        } catch (_) {
            items = [];
        }
    }
    let totalPickup = 0;
    let hasMatched = false;
    for (const it of items) {
        const pPrice = findPickupPrice(it.product_name || it.name);
        const qty = it.quantity || 1;
        if (pPrice !== null) {
            totalPickup += pPrice * qty;
            hasMatched = true;
        }
    }
    const orderTotal = Number(order.total) || 0;
    let estimatedProfit = 0;
    if (hasMatched && totalPickup > 0) {
        estimatedProfit = Math.max(0, orderTotal - totalPickup);
    } else {
        estimatedProfit = 150;
    }
    // Taxa da plataforma: exatamente 15% do lucro estimado (mínimo 20 MT)
    const platformFee = Math.max(20, Math.round(estimatedProfit * 0.15));
    const driverNetProfit = Math.max(0, estimatedProfit - platformFee);
    return {
        pickupTotal: totalPickup,
        orderTotal,
        estimatedProfit,
        platformFee,
        driverNetProfit
    };
}

// ─── DRIVER ID 4-DIGIT FORMATTER ──────────────────────────────────────────
function formatDriverId(id) {
    if (id == null || id === '') return '';
    const num = Number(id);
    return !isNaN(num) ? String(num).padStart(4, '0') : String(id).padStart(4, '0');
}

// ─── ORDERS METADATA ENGINE (DELIVERY TIMESTAMPS & PERSISTENCE) ───────────
const ORDERS_META_FILE = path.join(__dirname, 'data', 'orders_meta.json');

function ensureOrdersMetaDir() {
    const dir = path.dirname(ORDERS_META_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(ORDERS_META_FILE)) fs.writeFileSync(ORDERS_META_FILE, '{}', 'utf8');
}

function loadOrdersMeta() {
    ensureOrdersMetaDir();
    try {
        const raw = fs.readFileSync(ORDERS_META_FILE, 'utf8');
        return JSON.parse(raw) || {};
    } catch (_) {
        return {};
    }
}

function saveOrdersMeta(data) {
    ensureOrdersMetaDir();
    try {
        fs.writeFileSync(ORDERS_META_FILE, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {
        console.error('Failed to save orders meta:', e);
    }
}

function getOrderMeta(orderId) {
    const meta = loadOrdersMeta();
    return meta[String(orderId)] || null;
}

function updateOrderMeta(orderId, patch) {
    const meta = loadOrdersMeta();
    const idKey = String(orderId);
    meta[idKey] = { ...(meta[idKey] || {}), ...patch };
    saveOrdersMeta(meta);
    return meta[idKey];
}

function getDriverPendingExpirationRequest(driverId) {
    if (!driverId) return null;
    const numId = Number(driverId);
    const allMeta = loadOrdersMeta();
    for (const [orderId, meta] of Object.entries(allMeta)) {
        if (meta && meta.expiration_request) {
            const req = meta.expiration_request;
            if (Number(req.driver_id) === numId && req.status === 'Pendente') {
                return { order_id: Number(orderId), ...req };
            }
        }
    }
    return null;
}

function formatOrderResponse(order) {
    if (!order) return order;
    let itemsArray = [];
    if (order.items) {
        try {
            itemsArray = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        } catch (e) {
            itemsArray = [];
        }
    }
    const normalizedItems = Array.isArray(itemsArray) ? itemsArray.map(item => ({
        product_name: item.product_name || item.name || 'Produto',
        quantity: item.quantity || 1,
        price: item.price || 0,
        image: item.image || item.image_url || item.photo_url || null
    })) : [];

    // Timer computation from created_at
    const createdDate = new Date(order.created_at);
    const createdMs = createdDate.getTime();
    const nowMs = Date.now();
    let timer_end_at = null;
    let timer_remaining_secs = 14400;

    const orderMeta = getOrderMeta(order.id);
    const delivered_at = orderMeta?.delivered_at || null;
    const delivered_by = orderMeta?.delivered_by || null;
    const sent_to_driver_pool = Boolean(orderMeta?.sent_to_driver_pool) || (order.status === 'Aprovado' && !order.driver_id);
    // Pedido aprovado para ir à central de entregadores continua pendente até que um entregador aceite
    const finalStatus = (order.status === 'Aprovado' && !order.driver_id) ? 'Pendente' : (order.status || 'Pendente');

    // 24-Hour Expiration calculation
    const pool_approved_at = orderMeta?.pool_approved_at || (sent_to_driver_pool ? order.created_at : null);
    const pool_expires_at = orderMeta?.pool_expires_at || (pool_approved_at ? new Date(new Date(pool_approved_at).getTime() + 24 * 60 * 60 * 1000).toISOString() : null);
    const is_pool_expired = Boolean(sent_to_driver_pool && !order.driver_id && pool_expires_at && (nowMs >= new Date(pool_expires_at).getTime()));
    const pool_remaining_secs = (sent_to_driver_pool && !order.driver_id && pool_expires_at)
        ? Math.max(0, Math.floor((new Date(pool_expires_at).getTime() - nowMs) / 1000))
        : null;
    const expiration_request = orderMeta?.expiration_request || null;

    // Pedido aprovado pelo admin sem motorista atribuído continua pendente (timer pausado)
    const isPaused = !finalStatus || finalStatus === 'Pendente';

    if (isPaused) {
        // Paused state
        if (createdDate.getFullYear() === 1970) {
            // Epoch marker: remaining seconds frozen at pause time
            timer_remaining_secs = Math.floor(createdMs / 1000);
        } else {
            // Brand new order, full 4h
            timer_remaining_secs = 14400;
        }
        timer_end_at = null; // null means paused
    } else if (['Entregue', 'Cancelado', 'Perdido'].includes(finalStatus)) {
        timer_remaining_secs = 0;
        timer_end_at = null;
    } else {
        // Active: Processando, Preparando, Com Motorista, Com Entregador
        timer_remaining_secs = Math.max(0, 14400 - Math.floor((nowMs - createdMs) / 1000));
        timer_end_at = new Date(createdMs + 14400 * 1000).toISOString();
    }

    const clientPhone = order.phone || order.customer_phone || order.contact || order.telefone || order.cellphone || order.whatsapp || order.customer_contact || null;
    const clientName = order.customer_name || order.client_name || order.customer || 'Cliente';
    const profitInfo = calculateOrderProfitAndFee(order);

    return {
        ...order,
        status: finalStatus,
        customer_name: clientName,
        customer_phone: clientPhone,
        phone: clientPhone,
        items: normalizedItems,
        order_items: normalizedItems,
        pickup_total: profitInfo.pickupTotal,
        estimated_profit: profitInfo.estimatedProfit,
        platform_fee: profitInfo.platformFee,
        driver_net_profit: profitInfo.driverNetProfit,
        timer_end_at,
        timer_remaining_secs,
        delivered_at,
        delivered_by,
        sent_to_driver_pool,
        pool_approved_at,
        pool_expires_at,
        is_pool_expired,
        pool_remaining_secs,
        expiration_request
    };
}

// GET orders
app.get('/api/orders', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('orders')
            .select('*, drivers(*)')
            .order('created_at', { ascending: false });
        
        if (error) {
            if (error.message.includes('drivers') || error.message.includes('relationship')) {
                const { data: fallbackData, error: fallbackError } = await supabase
                    .from('orders')
                    .select('*')
                    .order('created_at', { ascending: false });
                if (fallbackError) throw fallbackError;
                return res.json(fallbackData.map(formatOrderResponse));
            }
            throw error;
        }
        res.json(data.map(formatOrderResponse));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET user orders
app.get('/api/orders/user/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        const { data, error } = await supabase
            .from('orders')
            .select('*, drivers(*)')
            .eq('user_id', userId)
            .order('created_at', { ascending: false });
            
        if (error) {
            if (error.message.includes('drivers') || error.message.includes('relationship')) {
                const { data: fallbackData, error: fallbackError } = await supabase
                    .from('orders')
                    .select('*')
                    .eq('user_id', userId)
                    .order('created_at', { ascending: false });
                if (fallbackError) throw fallbackError;
                return res.json(fallbackData.map(formatOrderResponse));
            }
            throw error;
        }
        res.json(data.map(formatOrderResponse));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST new order
app.post('/api/orders', async (req, res) => {
    try {
        const { customer_name, phone, bairro, address, time, payment, total, items, user_id, referral_code, referral_discount } = req.body;
        
        let finalReferralCode = referral_code || null;
        let finalReferralDiscount = referral_discount ? Number(referral_discount) : 0.00;
        let finalTotal = total;

        if (user_id && finalReferralCode) {
            // Verify if user already has non-cancelled orders
            const { data: userOrders, error: ordersError } = await supabase
                .from('orders')
                .select('id')
                .eq('user_id', user_id)
                .neq('status', 'Cancelado')
                .limit(1);
                
            if (ordersError) throw ordersError;
            
            if (userOrders && userOrders.length > 0) {
                // Not eligible for referral discount on subsequent orders
                // Clear the discount and restore the original total
                finalReferralCode = null;
                if (finalReferralDiscount > 0) {
                    finalTotal += finalReferralDiscount;
                    finalReferralDiscount = 0.00;
                }
            }
        }

        let order;
        // Try inserting with items column (directly saving products array)
        const { data: dataWithItems, error: errorWithItems } = await supabase
            .from('orders')
            .insert([{ 
                customer_name, phone, bairro, address, time, payment, total: finalTotal, status: 'Pendente', user_id: user_id || null,
                items: items || [],
                referral_code: finalReferralCode,
                referral_discount: finalReferralDiscount
            }])
            .select()
            .single();

        if (errorWithItems) {
            // Fallback: If "items" column doesn't exist yet, insert without it
            if (errorWithItems.message.includes('column') || errorWithItems.message.includes('items')) {
                const { data: fallbackData, error: fallbackError } = await supabase
                    .from('orders')
                    .insert([{ 
                        customer_name, phone, bairro, address, time, payment, total: finalTotal, status: 'Pendente', user_id: user_id || null,
                        referral_code: finalReferralCode,
                        referral_discount: finalReferralDiscount
                    }])
                    .select()
                    .single();
                if (fallbackError) throw fallbackError;
                order = fallbackData;
            } else {
                throw errorWithItems;
            }
        } else {
            order = dataWithItems;
        }

        const formattedOrder = formatOrderResponse(order);
        notifyAdminNewOrder(formattedOrder).catch(err => console.error('[NotificationEngine] Dispatch error:', err));
        notifyCustomerOrderEvent({
            phone: formattedOrder.phone,
            user_id: formattedOrder.user_id,
            order_id: formattedOrder.id,
            event: 'order_created',
            order: formattedOrder
        }).catch(err => console.error('[NotificationEngine] Customer push error:', err));
        notifyDriversNewOrder(formattedOrder).catch(err => console.error('[NotificationEngine] Driver push error:', err));
        res.status(201).json(formattedOrder);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET single order by ID (for real-time tracking polling)
app.get('/api/orders/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase
            .from('orders')
            .select('*, drivers(*)')
            .eq('id', id)
            .single();
            
        if (error) {
            if (error.message.includes('drivers') || error.message.includes('relationship')) {
                const { data: fallbackData, error: fallbackError } = await supabase
                    .from('orders')
                    .select('*')
                    .eq('id', id)
                    .single();
                if (fallbackError) throw fallbackError;
                return res.json(formatOrderResponse(fallbackData));
            }
            throw error;
        }
        res.json(formatOrderResponse(data));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

async function processReferralCommission(order) {
    try {
        const orderId = order.id;
        const code = order.referral_code;
        if (!code) return;
        
        // 1. Check if this order has already been credited in referral_transactions
        const { data: existingTx, error: txError } = await supabase
            .from('referral_transactions')
            .select('id')
            .eq('order_id', orderId)
            .limit(1);
            
        if (txError) {
            console.error('Error checking existing referral transaction:', txError);
            return;
        }
        
        if (existingTx && existingTx.length > 0) {
            console.log(`Referral commission for order #${orderId} already processed.`);
            return;
        }
        
        // 2. Find the referrer by referral code
        const { data: referrer, error: refError } = await supabase
            .from('referrals')
            .select('*')
            .eq('code', code.trim().toUpperCase())
            .maybeSingle();
            
        if (refError || !referrer) {
            console.error(`Referrer not found for code "${code}":`, refError);
            return;
        }
        
        // Prevent self-referral
        if (referrer.user_id === order.user_id) {
            console.log('Self-referral detected. Skipping commission.');
            return;
        }
        
        // 3. Count how many previous transactions this referrer has completed
        const { data: prevTxs, count, error: countError } = await supabase
            .from('referral_transactions')
            .select('id', { count: 'exact', head: true })
            .eq('referrer_id', referrer.user_id);
            
        if (countError) {
            console.error('Error counting previous transactions:', countError);
            return;
        }
        
        // 4. Calculate commission amount: 50 MT if first, 20 MT if subsequent
        const commissionAmount = (count === 0) ? 50.00 : 20.00;
        
        // 5. Insert transaction
        const { error: insertTxError } = await supabase
            .from('referral_transactions')
            .insert([{
                referrer_id: referrer.user_id,
                order_id: orderId,
                amount: commissionAmount,
                buyer_name: order.customer_name,
                order_total: order.total
            }]);
            
        if (insertTxError) {
            console.error('Error inserting referral transaction:', insertTxError);
            return;
        }
        
        // 6. Update referrer's balance, total_earned
        const newBalance = Number(referrer.balance) + commissionAmount;
        const newTotalEarned = Number(referrer.total_earned) + commissionAmount;
        
        const { error: updateRefError } = await supabase
            .from('referrals')
            .update({
                balance: newBalance,
                total_earned: newTotalEarned
            })
            .eq('id', referrer.id);
            
        if (updateRefError) {
            console.error('Error updating referrer balance:', updateRefError);
        } else {
            console.log(`Successfully credited ${commissionAmount} MT to user ${referrer.user_name} (${referrer.user_email}) for order #${orderId}`);
        }
    } catch (err) {
        console.error('Failed to process referral commission:', err);
    }
}

// PUT update status and/or driver
app.put('/api/orders/:id/status', async (req, res) => {
    try {
        const { id } = req.params;
        const { status, driver_id } = req.body;
        
        // Fetch current order state first
        const { data: currentOrder } = await supabase
            .from('orders')
            .select('status, created_at, driver_id')
            .eq('id', id)
            .single();

        const updates = {};
        if (driver_id !== undefined) {
            if (driver_id) {
                const numDId = Number(driver_id);
                const isAlreadyAssigned = currentOrder && Number(currentOrder.driver_id) === numDId;
                if (!isAlreadyAssigned && status !== 'Entregue') {
                    const dMeta = getDriverMeta(numDId);
                    if (!dMeta.is_online) {
                        return res.status(400).json({
                            error: 'Este entregador está offline no momento e não pode receber pedidos. Aguarde até que fique online.'
                        });
                    }
                }
            }
            updates.driver_id = driver_id;
        }

        if (status !== undefined) {
            if (status === 'Aprovado') {
                // Ao aprovar pedido para ir à Central de Entregadores, o pedido DEVE CONTINUAR PENDENTE até que um entregador aceite (janela de 24h)
                updates.status = 'Pendente';
                const nowIso = new Date().toISOString();
                updateOrderMeta(id, { 
                    sent_to_driver_pool: true,
                    pool_approved_at: nowIso,
                    pool_expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                    expiration_request: null
                });
            } else if (status === 'Pendente') {
                updates.status = 'Pendente';
                updateOrderMeta(id, { sent_to_driver_pool: false });
            } else {
                updates.status = status;
                if (['Cancelado', 'Entregue', 'Perdido'].includes(status)) {
                    updateOrderMeta(id, { sent_to_driver_pool: false });
                }
            }
        }
        
        // Timer management on status change
        if (status !== undefined && currentOrder) {
            const wasPendente = !currentOrder.status || currentOrder.status === 'Pendente' || (currentOrder.status === 'Aprovado' && !currentOrder.driver_id);
            const wasActive = ['Processando', 'Preparando', 'Com Motorista', 'Com Entregador'].includes(currentOrder.status) || (currentOrder.status === 'Aprovado' && Boolean(currentOrder.driver_id));
            const targetStatus = updates.status !== undefined ? updates.status : status;
            const willHaveDriver = driver_id !== undefined ? Boolean(driver_id) : Boolean(currentOrder.driver_id);
            const isNowActive = ['Processando', 'Preparando', 'Com Motorista', 'Com Entregador'].includes(targetStatus) || (targetStatus === 'Aprovado' && willHaveDriver);
            const isNowPendente = targetStatus === 'Pendente' || (targetStatus === 'Aprovado' && !willHaveDriver);
            const createdDate = new Date(currentOrder.created_at);
            const createdMs = createdDate.getTime();
            const nowMs = Date.now();
            
            if (wasPendente && isNowActive) {
                // Resume or start the timer
                if (createdDate.getFullYear() === 1970) {
                    // Was paused with frozen remaining seconds encoded in epoch marker
                    const remainingSecs = Math.floor(createdMs / 1000);
                    updates.created_at = new Date(nowMs - (14400 - remainingSecs) * 1000).toISOString();
                } else {
                    // First activation: start fresh 4h timer
                    updates.created_at = new Date().toISOString();
                }
            } else if (wasActive && isNowPendente) {
                // Pause timer: calculate remaining time and store as frozen epoch marker (1970-01-01 + remainingSecs)
                const remainingSecs = Math.max(0, 14400 - Math.floor((nowMs - createdMs) / 1000));
                updates.created_at = new Date(remainingSecs * 1000).toISOString();
            }
        }
        
        const { data, error } = await supabase
            .from('orders')
            .update(updates)
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;

        // If marked as Com Motorista or Com Entregador, notify customer
        if (['Com Motorista', 'Com Entregador'].includes(status) && data && data.driver_id) {
            const assignedDriverObj = getDriverMeta(Number(data.driver_id));
            notifyCustomerOrderEvent({
                phone: data.phone,
                user_id: data.user_id,
                order_id: data.id,
                event: 'order_accepted',
                order: data,
                driver: assignedDriverObj
            }).catch(e => console.error('[Push] Notify customer accepted err:', e));
        }

        // If marked as Entregue, record delivered_at timestamp and generate 15% debt based on estimated profit for the assigned driver
        if (status === 'Entregue' && data) {
            // Notify customer that order was delivered
            notifyCustomerOrderEvent({
                phone: data.phone,
                user_id: data.user_id,
                order_id: data.id,
                event: 'order_delivered',
                order: data
            }).catch(e => console.error('[Push] Notify customer delivered err:', e));
            const deliveryTimestamp = req.body.delivered_at || new Date().toISOString();
            const assignedDriverId = data.driver_id || driver_id;
            updateOrderMeta(data.id, {
                delivered_at: deliveryTimestamp,
                delivered_by: assignedDriverId || null
            });

            if (assignedDriverId) {
                const numDId = Number(assignedDriverId);
                const orderTotal = Number(data.total) || 150;
                const { estimatedProfit, platformFee, driverNetProfit } = calculateOrderProfitAndFee(data);
                const now = new Date();
                const dueAt = new Date(now.getTime() + 2 * 60 * 60 * 1000); // 2 hours countdown

                const newDebt = {
                    id: 'DEBT-' + Date.now(),
                    order_id: data.id,
                    order_total: orderTotal,
                    profit: estimatedProfit,
                    net_profit: driverNetProfit,
                    amount: platformFee,
                    percentage: 15,
                    created_at: now.toISOString(),
                    due_at: dueAt.toISOString(),
                    status: 'Pendente',
                    payment_proof: null,
                    overdue_warned: false,
                    notes: `Taxa de 15% sobre o lucro estimado de ${estimatedProfit} MT (Lucro Líquido do Entregador: ${driverNetProfit} MT)`
                };

                await updateDriverMeta(numDId, {
                    pending_debt: newDebt,
                    is_blocked: true,
                    is_online: false
                });

                console.log(`[DEBT] Created 15% profit-based debt of ${platformFee} MT for driver #${numDId} on order #${data.id} (Profit: ${estimatedProfit} MT, Net: ${driverNetProfit} MT). Due at: ${dueAt.toISOString()}`);
                // Notify driver of the fee/debt alert
                if (newDebt) {
                    notifyDriverFeeAlert(numDId, newDebt).catch(e => console.error('[Push] Notify driver fee err:', e));
                }
            }

            if (data.referral_code) {
                console.log(`Order #${id} marked as Entregue. Processing referral code: ${data.referral_code}`);
                await processReferralCommission(data);
            }
        }

        res.json(formatOrderResponse(data));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── DRIVERS METADATA & REPUTATION ENGINE (SUPABASE PERSISTENT) ─────────────
const DRIVERS_META_FILE = path.join(__dirname, 'data', 'drivers_meta.json');

function ensureDriversMetaDir() {
    const dir = path.dirname(DRIVERS_META_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(DRIVERS_META_FILE)) fs.writeFileSync(DRIVERS_META_FILE, '{}', 'utf8');
}

function loadDriversMeta() {
    ensureDriversMetaDir();
    try {
        const raw = fs.readFileSync(DRIVERS_META_FILE, 'utf8');
        return JSON.parse(raw) || {};
    } catch (_) {
        return {};
    }
}

function saveDriversMeta(data) {
    ensureDriversMetaDir();
    try {
        fs.writeFileSync(DRIVERS_META_FILE, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {
        console.error('Failed to save drivers meta:', e);
    }
}

function extractDriverMetadataFromPhoto(photoUrl) {
    if (!photoUrl || typeof photoUrl !== 'string') return { cleanPhotoUrl: photoUrl || '', meta: null };
    const marker = '#META:';
    const idx = photoUrl.indexOf(marker);
    if (idx === -1) return { cleanPhotoUrl: photoUrl, meta: null };
    const cleanPhotoUrl = photoUrl.substring(0, idx);
    try {
        const parsed = JSON.parse(photoUrl.substring(idx + marker.length));
        return { cleanPhotoUrl, meta: parsed };
    } catch (_) {
        return { cleanPhotoUrl, meta: null };
    }
}

function sanitizeDriverForResponse(driverWithMeta) {
    if (!driverWithMeta) return driverWithMeta;
    let cleanPhoto = driverWithMeta.photo_url || '';
    if (typeof cleanPhoto === 'string' && cleanPhoto.includes('#META:')) {
        cleanPhoto = cleanPhoto.split('#META:')[0];
    }
    let cleanDocPhoto = driverWithMeta.doc_photo_url || '';
    if (typeof cleanDocPhoto === 'string' && cleanDocPhoto.startsWith('data:image')) {
        cleanDocPhoto = ''; // Never leak huge base64 in list responses
    }
    return {
        ...driverWithMeta,
        photo_url: cleanPhoto,
        doc_photo_url: cleanDocPhoto
    };
}

function getDriverMeta(driverId, driverRow = null) {
    const metaMap = loadDriversMeta();
    const idKey = String(driverId);
    
    // Extract persistent metadata from Supabase photo_url if driverRow provided
    let photoMeta = null;
    if (driverRow && driverRow.photo_url) {
        const extracted = extractDriverMetadataFromPhoto(driverRow.photo_url);
        if (extracted && extracted.meta) {
            photoMeta = extracted.meta;
        }
    }

    const merged = {
        ...(photoMeta || {}),
        ...(metaMap[idKey] || {})
    };

    if (Object.keys(merged).length > 0) {
        // Enforce strict consistency with Supabase active state
        if (driverRow) {
            if (driverRow.active === true && (!merged.approval_status || merged.approval_status === 'Pendente')) {
                merged.approval_status = 'Aprovado';
            } else if (driverRow.active === false && merged.approval_status === 'Aprovado') {
                merged.approval_status = 'Pendente';
            }
        }
        metaMap[idKey] = merged;
        return merged;
    }

    // Default for driver without metadata:
    const isApproved = driverRow ? Boolean(driverRow.active) : false;
    const defaultMeta = {
        approval_status: isApproved ? 'Aprovado' : 'Pendente',
        is_online: false,
        last_seen_at: null,
        doc_type: 'BI',
        doc_number: '',
        doc_photo_url: '',
        vehicle_type: 'Mota',
        vehicle_plate: '',
        bairro: 'Beira',
        pin: idKey === '7' ? '1234' : '', // Legacy driver 7 has '1234'
        warnings: [],
        earnings_rate_per_delivery: 150
    };
    metaMap[idKey] = defaultMeta;
    saveDriversMeta(metaMap);
    return defaultMeta;
}

async function updateDriverMeta(driverId, updates, persistToSupabase = true) {
    const metaMap = loadDriversMeta();
    const idKey = String(driverId);

    // If driver not in memory cache, fetch existing record from Supabase first
    let d = null;
    if (persistToSupabase || !metaMap[idKey]) {
        try {
            const res = await supabase.from('drivers').select('id, photo_url, active').eq('id', driverId).single();
            d = res.data;
        } catch (_) {}
    }

    const current = metaMap[idKey] || getDriverMeta(driverId, d);
    const updated = { ...current, ...updates };

    // Maintain consistent approval status unless explicitly overridden in updates
    if (updates.approval_status !== undefined) {
        updated.approval_status = updates.approval_status;
    } else if (d) {
        if (d.active === true && (!updated.approval_status || updated.approval_status === 'Pendente')) {
            updated.approval_status = 'Aprovado';
        } else if (d.active === false && updated.approval_status === 'Aprovado') {
            updated.approval_status = 'Pendente';
        }
    }

    metaMap[idKey] = updated;
    saveDriversMeta(metaMap);

    if (persistToSupabase && d) {
        try {
            const { cleanPhotoUrl } = extractDriverMetadataFromPhoto(d.photo_url);
            const newPhotoUrl = `${cleanPhotoUrl}#META:${JSON.stringify(updated)}`;
            const supabaseUpdates = { photo_url: newPhotoUrl };
            if (updated.approval_status !== undefined) {
                supabaseUpdates.active = updated.approval_status === 'Aprovado';
            }
            await supabase.from('drivers').update(supabaseUpdates).eq('id', driverId);
        } catch (err) {
            console.error('Failed to sync driver meta to Supabase:', err.message);
        }
    }

    return updated;
}

// Hydrate drivers metadata from Supabase on startup
async function syncDriversMetaFromSupabase() {
    try {
        const { data: drivers, error } = await supabase.from('drivers').select('*');
        if (error || !drivers) return;
        const metaMap = loadDriversMeta();
        let changed = false;

        for (const d of drivers) {
            const idKey = String(d.id);
            const { meta, cleanPhotoUrl } = extractDriverMetadataFromPhoto(d.photo_url);

            let effectiveStatus;
            if (d.active === true) {
                effectiveStatus = (meta && meta.approval_status && meta.approval_status !== 'Pendente') ? meta.approval_status : 'Aprovado';
            } else {
                effectiveStatus = (meta && meta.approval_status && meta.approval_status !== 'Aprovado') ? meta.approval_status : 'Pendente';
            }

            if (meta) {
                metaMap[idKey] = {
                    ...(metaMap[idKey] || {}),
                    ...meta,
                    approval_status: effectiveStatus
                };
                if (metaMap[idKey].doc_photo_url && typeof metaMap[idKey].doc_photo_url === 'string' && metaMap[idKey].doc_photo_url.startsWith('data:image')) {
                    metaMap[idKey].doc_photo_url = meta.doc_photo_url && !meta.doc_photo_url.startsWith('data:image') ? meta.doc_photo_url : '';
                }
                changed = true;
            } else if (!metaMap[idKey]) {
                metaMap[idKey] = {
                    approval_status: effectiveStatus,
                    is_online: false,
                    last_seen_at: null,
                    doc_type: 'BI',
                    doc_number: '',
                    doc_photo_url: '',
                    vehicle_type: 'Mota',
                    vehicle_plate: '',
                    bairro: 'Beira',
                    pin: idKey === '7' ? '1234' : '',
                    warnings: [],
                    earnings_rate_per_delivery: 150
                };
                changed = true;
                const newPhotoUrl = `${cleanPhotoUrl}#META:${JSON.stringify(metaMap[idKey])}`;
                await supabase.from('drivers').update({ photo_url: newPhotoUrl }).eq('id', d.id);
            }
        }

        if (changed) {
            saveDriversMeta(metaMap);
            console.log('Synchronized drivers metadata from Supabase successfully.');
        }
    } catch (e) {
        console.error('Error syncing drivers meta from Supabase:', e.message);
    }
}

function normalizeDriverPhone(phone) {
    if (!phone) return '';
    const digits = String(phone).replace(/\D/g, '');
    if (digits.startsWith('258') && digits.length === 12) {
        return digits.substring(3);
    }
    return digits;
}

const REGISTERED_USERS_FILE = path.join(__dirname, 'data', 'registered_users.json');

function ensureRegisteredUsersFile() {
    const dir = path.dirname(REGISTERED_USERS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(REGISTERED_USERS_FILE)) fs.writeFileSync(REGISTERED_USERS_FILE, '{}', 'utf8');
}

function loadRegisteredUsers() {
    try {
        ensureRegisteredUsersFile();
        const raw = fs.readFileSync(REGISTERED_USERS_FILE, 'utf8');
        return JSON.parse(raw) || {};
    } catch (_) {
        return {};
    }
}

function saveRegisteredUser(userObj) {
    try {
        const users = loadRegisteredUsers();
        const normPhone = normalizeDriverPhone(userObj.phone);
        const key = normPhone || userObj.user_id || userObj.email;
        if (!key) return;
        users[key] = {
            ...users[key],
            ...userObj,
            phone: normPhone,
            updated_at: new Date().toISOString()
        };
        ensureRegisteredUsersFile();
        fs.writeFileSync(REGISTERED_USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
    } catch (e) {
        console.error('Error saving registered user:', e);
    }
}

// POST /api/auth/check-phone - Check if phone number is already registered to any account
app.post('/api/auth/check-phone', async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) {
            return res.status(400).json({ error: 'Número de telefone é obrigatório.' });
        }
        const norm = normalizeDriverPhone(phone);
        if (!norm || norm.length < 8) {
            return res.status(400).json({ error: 'Número de telefone inválido.' });
        }

        // 1. Check in drivers
        const { data: drivers } = await supabase
            .from('drivers')
            .select('id, phone');

        if (drivers && Array.isArray(drivers)) {
            const driverMatch = drivers.some(d => d.phone && normalizeDriverPhone(d.phone) === norm);
            if (driverMatch) {
                return res.json({ exists: true, message: 'Número de celular já usado.' });
            }
        }

        // 2. Check in referrals (client accounts with #TEL: tag in user_name)
        const { data: refUsers } = await supabase
            .from('referrals')
            .select('id, user_name')
            .ilike('user_name', `%#TEL:${norm}%`)
            .limit(1);

        if (refUsers && refUsers.length > 0) {
            return res.json({ exists: true, message: 'Número de celular já usado.' });
        }

        // 3. Check in registered users store
        const userAccounts = loadRegisteredUsers();
        const foundInFile = Object.values(userAccounts).some(u => u.phone && normalizeDriverPhone(u.phone) === norm);
        if (foundInFile) {
            return res.json({ exists: true, message: 'Número de celular já usado.' });
        }

        res.json({ exists: false });
    } catch (err) {
        console.error('Check phone error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── DRIVERS ENDPOINTS ────────────────────────────────────────────────
// GET approved drivers for customer tracking & selection
app.get('/api/drivers', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('drivers')
            .select('*')
            .order('name', { ascending: true });
        if (error) throw error;
        
        const metaMap = loadDriversMeta();
        const tenMinsAgo = Date.now() - 10 * 60 * 1000;

        const merged = (data || []).map(d => {
            const { meta: photoMeta, cleanPhotoUrl } = extractDriverMetadataFromPhoto(d.photo_url);
            const meta = { ...(getDriverMeta(d.id, d) || {}), ...(metaMap[String(d.id)] || {}), ...(photoMeta || {}) };
            const isOnline = meta.is_online && meta.last_seen_at && new Date(meta.last_seen_at).getTime() > tenMinsAgo;
            let effectiveStatus = meta.approval_status;
            if (d.active === true && (!effectiveStatus || effectiveStatus === 'Pendente')) {
                effectiveStatus = 'Aprovado';
            } else if (d.active === false && effectiveStatus === 'Aprovado') {
                effectiveStatus = 'Pendente';
            } else if (!effectiveStatus) {
                effectiveStatus = d.active ? 'Aprovado' : 'Pendente';
            }
            return sanitizeDriverForResponse({
                ...d,
                ...meta,
                photo_url: cleanPhotoUrl,
                is_online: isOnline,
                approval_status: effectiveStatus
            });
        }).filter(d => d.approval_status === 'Aprovado' && d.active === true);

        res.json(merged);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET all drivers for Admin Dashboard
app.get('/api/drivers/admin/all', async (req, res) => {
    try {
        const { data: drivers, error } = await supabase
            .from('drivers')
            .select('*')
            .order('created_at', { ascending: false });
        if (error) throw error;

        const { data: orders } = await supabase
            .from('orders')
            .select('id, driver_id, status, total, items, created_at');

        const metaMap = loadDriversMeta();
        const tenMinsAgo = Date.now() - 10 * 60 * 1000;

        const enrichedDrivers = (drivers || []).map(d => {
            const { meta: photoMeta, cleanPhotoUrl } = extractDriverMetadataFromPhoto(d.photo_url);
            const meta = { ...(photoMeta || {}), ...(getDriverMeta(d.id, d) || {}), ...(metaMap[String(d.id)] || {}) };

            const isOnline = meta.is_online && meta.last_seen_at && new Date(meta.last_seen_at).getTime() > tenMinsAgo;
            const driverOrders = (orders || []).filter(o => o.driver_id === d.id);
            const deliveredOrders = driverOrders.filter(o => o.status === 'Entregue');
            const activeOrders = driverOrders.filter(o => ['Processando', 'Preparando', 'Com Motorista', 'Com Entregador'].includes(o.status));
            const totalEarnings = deliveredOrders.reduce((acc, o) => acc + (calculateOrderProfitAndFee(o).driverNetProfit || 0), 0);
            let effectiveStatus = meta.approval_status;
            if (d.active === true && (!effectiveStatus || effectiveStatus === 'Pendente')) {
                effectiveStatus = 'Aprovado';
            } else if (d.active === false && effectiveStatus === 'Aprovado') {
                effectiveStatus = 'Pendente';
            } else if (!effectiveStatus) {
                effectiveStatus = d.active ? 'Aprovado' : 'Pendente';
            }

            return sanitizeDriverForResponse({
                ...d,
                ...meta,
                photo_url: cleanPhotoUrl,
                approval_status: effectiveStatus,
                is_online: isOnline,
                is_blocked: Boolean(meta.pending_debt && meta.pending_debt.status !== 'Pago'),
                pending_debt: meta.pending_debt || null,
                total_delivered: deliveredOrders.length,
                active_orders_count: activeOrders.length,
                total_orders: driverOrders.length,
                total_earnings: totalEarnings,
                warnings_count: (meta.warnings || []).length
            });
        });

        res.json(enrichedDrivers);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST Driver Self-Registration (Onboarding with BI / Carta upload)
app.post('/api/drivers/register', upload.fields([
    { name: 'photo', maxCount: 1 },
    { name: 'doc_photo', maxCount: 1 }
]), async (req, res) => {
    try {
        const { name, phone, bairro, doc_type, doc_number, pin } = req.body;

        // Strict validation: ALL fields and photos are strictly mandatory
        if (!name || !String(name).trim()) {
            return res.status(400).json({ error: 'O nome completo é obrigatório.' });
        }
        if (!phone || !String(phone).trim()) {
            return res.status(400).json({ error: 'O número de celular / WhatsApp é obrigatório.' });
        }
        if (!bairro || !String(bairro).trim()) {
            return res.status(400).json({ error: 'A localização (província e bairro) é obrigatória.' });
        }
        if (!doc_type || !String(doc_type).trim()) {
            return res.status(400).json({ error: 'O tipo de documento de identificação é obrigatório.' });
        }
        if (!doc_number || !String(doc_number).trim()) {
            return res.status(400).json({ error: 'O número do documento é obrigatório.' });
        }
        if (!pin || String(pin).trim().length !== 4) {
            return res.status(400).json({ error: 'O PIN de acesso deve conter exatamente 4 dígitos.' });
        }
        if (!req.files || !req.files['doc_photo'] || !req.files['doc_photo'][0]) {
            return res.status(400).json({ error: 'A fotografia do documento (BI / Carta) é obrigatória.' });
        }

        const normalizedPhone = normalizeDriverPhone(phone);
        if (!normalizedPhone || normalizedPhone.length < 8) {
            return res.status(400).json({ error: 'Por favor introduza um número de celular válido.' });
        }

        // Verify if phone is already used in drivers
        const { data: existingDrivers } = await supabase
            .from('drivers')
            .select('id, phone');

        if (existingDrivers && Array.isArray(existingDrivers)) {
            const driverExists = existingDrivers.some(d => d.phone && normalizeDriverPhone(d.phone) === normalizedPhone);
            if (driverExists) {
                return res.status(400).json({ error: 'Número de celular já usado.' });
            }
        }

        // Verify if phone is already used in client accounts
        const { data: refPhoneMatch } = await supabase
            .from('referrals')
            .select('id, user_name')
            .ilike('user_name', `%#TEL:${normalizedPhone}%`)
            .limit(1);

        if (refPhoneMatch && refPhoneMatch.length > 0) {
            return res.status(400).json({ error: 'Número de celular já usado.' });
        }

        // Upload Profile Photo (Optional: Catbox -> Supabase -> Base64 data URL persistent fallback)
        let photoUrl = '/assets/logo_original.png';
        if (req.files && req.files['photo'] && req.files['photo'][0]) {
            const photoFile = req.files['photo'][0];
            photoUrl = await uploadOrBase64(photoFile, 'drivers') || `/uploads/drivers/${photoFile.filename}`;
        }

        // Upload Document Photo (Catbox -> Supabase -> Base64 data URL persistent fallback)
        const docFile = req.files['doc_photo'][0];
        const docPhotoUrl = await uploadOrBase64(docFile, 'drivers') || `/uploads/drivers/${docFile.filename}`;

        // Insert into Supabase drivers table as INACTIVE until Admin approves
        const { data: newDriver, error: insertErr } = await supabase
            .from('drivers')
            .insert([{
                name: name.trim(),
                phone: phone.trim(),
                photo_url: photoUrl,
                active: false // Inactive until approved by Admin
            }])
            .select()
            .single();

        if (insertErr) throw insertErr;

        // Save extended meta with 'Pendente' status and persist to Supabase
        const meta = await updateDriverMeta(newDriver.id, {
            approval_status: 'Pendente',
            is_online: false,
            last_seen_at: new Date().toISOString(),
            doc_type: doc_type.trim(),
            doc_number: String(doc_number).trim(),
            doc_photo_url: docPhotoUrl,
            bairro: String(bairro).trim(),
            pin: String(pin).trim(),
            warnings: [],
            earnings_rate_per_delivery: 150
        }, true);

        // Send instant Ntfy alert to Admin about new driver signup
        try {
            sendNtfyAlert({
                title: '🛵 Novo Cadastro de Entregador!',
                message: `${name} cadastrou-se como entregador (${bairro}). Documento: ${doc_type} ${doc_number}. Aguarda aprovação.`
            });
        } catch (_) {}

        res.status(201).json({
            ...newDriver,
            ...meta,
            message: 'Cadastro submetido com sucesso! A sua conta está sob análise pelo Administrador.'
        });
    } catch (err) {
        console.error('Error registering driver:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST Driver Login (Phone + PIN)
app.post('/api/drivers/login', async (req, res) => {
    try {
        const { phone, pin } = req.body || {};
        if (!phone || !pin || !String(pin).trim()) {
            return res.status(400).json({ error: 'Por favor introduza o número de telefone e o PIN de 4 dígitos.' });
        }

        const inputNormalized = normalizeDriverPhone(phone);

        const { data: drivers, error } = await supabase
            .from('drivers')
            .select('*');

        if (error) throw error;

        const driver = (drivers || []).find(d => normalizeDriverPhone(d.phone) === inputNormalized);

        if (!driver) {
            return res.status(404).json({ error: 'Nenhum entregador encontrado com este número de telefone.' });
        }

        const meta = getDriverMeta(driver.id, driver);
        const driverPin = meta.pin || '1234';

        if (String(pin).trim() !== String(driverPin).trim()) {
            return res.status(401).json({ error: 'PIN de acesso incorreto.' });
        }

        // Update heartbeat (without re-writing full Supabase record every time)
        await updateDriverMeta(driver.id, { last_seen_at: new Date().toISOString() }, false);

        res.json(sanitizeDriverForResponse({
            ...driver,
            ...meta,
            id: driver.id
        }));
    } catch (err) {
        console.error('Driver login error:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET Driver Dashboard & Live Stats
app.get('/api/drivers/:id/dashboard', async (req, res) => {
    try {
        const { id } = req.params;
        const numId = Number(id);

        const { data: driver, error: driverErr } = await supabase
            .from('drivers')
            .select('*')
            .eq('id', numId)
            .single();

        if (driverErr || !driver) {
            return res.status(404).json({ error: 'Entregador não encontrado.' });
        }

        const meta = getDriverMeta(numId, driver);

        // Fetch driver assigned orders
        const { data: orders, error: ordersErr } = await supabase
            .from('orders')
            .select('*')
            .eq('driver_id', numId)
            .order('created_at', { ascending: false });

        // Fetch unassigned orders waiting for a driver to accept (ONLY IF DRIVER IS ONLINE)
        const isDriverOnline = Boolean(meta.is_online);
        let poolOrders = [];
        if (isDriverOnline) {
            const { data } = await supabase
                .from('orders')
                .select('*')
                .is('driver_id', null)
                .in('status', ['Aprovado', 'Processando', 'Preparando', 'Pendente'])
                .order('created_at', { ascending: false });
            poolOrders = (data || []).filter(o => {
                if (['Aprovado', 'Processando', 'Preparando'].includes(o.status)) return true;
                if (o.status === 'Pendente' || !o.status) {
                    const om = getOrderMeta(o.id);
                    return Boolean(om?.sent_to_driver_pool);
                }
                return false;
            });
        }

        const driverOrders = orders || [];
        
        // MASK CUSTOMER DATA & SEPARATE AVAILABLE VS EXPIRED (24h rule)
        const availableOrders = [];
        const expiredOrders = [];

        (poolOrders || []).forEach(order => {
            const formatted = formatOrderResponse(order);
            const maskedOrder = {
                ...formatted,
                customer_name: 'Cliente Tchapo Tchapo (Disponível após aceitar)',
                customer_phone: null,
                phone: null,
                address: null, // Oculto antes de aceitar - apenas província e bairro visíveis
                is_masked: true
            };

            if (formatted.is_pool_expired) {
                expiredOrders.push(maskedOrder);
            } else {
                availableOrders.push(maskedOrder);
            }
        });

        // Check 2h debt status and auto-issue warning if overdue
        if (meta.pending_debt && meta.pending_debt.status === 'Pendente') {
            const dueTime = new Date(meta.pending_debt.due_at).getTime();
            const nowTime = Date.now();
            if (nowTime > dueTime && !meta.pending_debt.overdue_warned) {
                // Auto add warning for overdue debt
                const overdueWarning = {
                    id: 'W-' + Date.now(),
                    date: new Date().toISOString(),
                    reason: `Atraso no repasse da comissão de 15% da empresa (${meta.pending_debt.amount} MT) após o prazo de 2 horas no pedido #${meta.pending_debt.order_id}.`,
                    severity: 'Média',
                    notes: 'Advertência gerada automaticamente pelo sistema devido ao não pagamento da comissão dentro do prazo regulamentar.'
                };
                const existingWarnings = meta.warnings || [];
                meta.warnings = [overdueWarning, ...existingWarnings];
                meta.pending_debt.overdue_warned = true;
                meta.is_blocked = true;
                await updateDriverMeta(numId, {
                    warnings: meta.warnings,
                    pending_debt: meta.pending_debt,
                    is_blocked: true
                });
            }
        }
        const delivered = driverOrders.filter(o => o.status === 'Entregue');
        const activeOrders = driverOrders.filter(o => ['Processando', 'Preparando', 'Com Motorista', 'Com Entregador'].includes(o.status));

        // Date calculations using Mozambique time (CAT = UTC+2) and actual delivery timestamp
        const now = Date.now();
        const catOffsetMs = 2 * 60 * 60 * 1000;
        const todayStr = new Date(now + catOffsetMs).toISOString().slice(0, 10);
        const oneWeekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
        const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);

        const getOrderDeliveryDate = (o) => {
            const om = getOrderMeta(o.id);
            return om?.delivered_at || o.created_at || new Date().toISOString();
        };
        const toCatDateStr = (isoStr) => {
            const ms = new Date(isoStr).getTime();
            return isNaN(ms) ? '' : new Date(ms + catOffsetMs).toISOString().slice(0, 10);
        };

        const todayDelivered = delivered.filter(o => toCatDateStr(getOrderDeliveryDate(o)) === todayStr);
        const weekDelivered = delivered.filter(o => new Date(getOrderDeliveryDate(o)) >= oneWeekAgo);
        const monthDelivered = delivered.filter(o => new Date(getOrderDeliveryDate(o)) >= thirtyDaysAgo);

        const sumDriverNetProfit = (list) => list.reduce((acc, o) => acc + (calculateOrderProfitAndFee(o).driverNetProfit || 0), 0);
        const rate = meta.earnings_rate_per_delivery || 150;
        const todayEarnings = sumDriverNetProfit(todayDelivered);
        const weekEarnings = sumDriverNetProfit(weekDelivered);
        const monthEarnings = sumDriverNetProfit(monthDelivered);
        const totalEarnings = sumDriverNetProfit(delivered);

        // Career goals / Metas track the driver's accumulated net profit
        const totalSales = totalEarnings;
        const salesTarget = 5000;
        const rewardUnlocked = totalSales >= salesTarget;
        const rewardProgress = Math.min(100, Math.round((totalSales / salesTarget) * 100));

        res.json({
            driver: {
                ...driver,
                ...meta,
                is_blocked: Boolean(meta.pending_debt && meta.pending_debt.status !== 'Pago')
            },
            rejection_reason: meta.rejection_reason || meta.approval_notes || '',
            pending_debt: meta.pending_debt || null,
            debt_history: meta.debt_history || [],
            stats: {
                today_earnings: todayEarnings,
                week_earnings: weekEarnings,
                month_earnings: monthEarnings,
                total_earnings: totalEarnings,
                saldo: totalEarnings,
                pending_debt_amount: meta.pending_debt && meta.pending_debt.status !== 'Pago' ? meta.pending_debt.amount : 0,
                today_deliveries: todayDelivered.length,
                week_deliveries: weekDelivered.length,
                month_deliveries: monthDelivered.length,
                total_deliveries: delivered.length,
                active_deliveries: activeOrders.length,
                rate_per_delivery: rate,
                total_sales: totalSales,
                sales_target: salesTarget,
                reward_unlocked: rewardUnlocked,
                reward_progress: rewardProgress
            },
            available_orders: availableOrders,
            expired_orders: expiredOrders,
            active_orders: activeOrders.map(formatOrderResponse),
            recent_deliveries: delivered.map(formatOrderResponse),
            pending_expiration_request: getDriverPendingExpirationRequest(numId),
            has_pending_request: Boolean(getDriverPendingExpirationRequest(numId)),
            warnings: meta.warnings || []
        });
    } catch (err) {
        console.error('Driver dashboard error:', err);
        res.status(500).json({ error: err.message });
    }
});


// PUT Accept Order (Driver claims an available order)
app.put('/api/orders/:id/accept', async (req, res) => {
    try {
        const { id } = req.params;
        const { driver_id } = req.body;
        if (!driver_id) {
            return res.status(400).json({ error: 'ID do entregador é obrigatório.' });
        }

        const numDriverId = Number(driver_id);

        // Fetch current order to ensure it is not already taken
        const { data: order, error: orderErr } = await supabase
            .from('orders')
            .select('*')
            .eq('id', id)
            .single();

        if (orderErr || !order) {
            return res.status(404).json({ error: 'Pedido não encontrado.' });
        }

        if (order.driver_id && Number(order.driver_id) !== numDriverId) {
            return res.status(409).json({ error: 'Este pedido já foi aceito por outro entregador.' });
        }

        // Check if driver is online
        const driverMeta = getDriverMeta(numDriverId);
        if (!driverMeta.is_online) {
            return res.status(403).json({
                error: 'Você está offline! Deve ficar online para poder aceitar pedidos.'
            });
        }

        // Check if driver has an unpaid pending debt
        if (driverMeta.pending_debt && driverMeta.pending_debt.status !== 'Pago') {
            return res.status(403).json({
                error: `Não pode aceitar novos pedidos enquanto tiver uma comissão/dívida pendente de ${driverMeta.pending_debt.amount} MT. Por favor regularize o pagamento para desbloquear a sua conta.`
            });
        }

        // Check if driver already has an active order in progress
        const { data: currentActiveOrders } = await supabase
            .from('orders')
            .select('id')
            .eq('driver_id', numDriverId)
            .in('status', ['Processando', 'Preparando', 'Com Motorista', 'Com Entregador']);

        if (currentActiveOrders && currentActiveOrders.length > 0) {
            return res.status(400).json({
                error: 'Já possui um pedido em andamento! Deve concluir a entrega atual e efetuar o pagamento da plataforma antes de aceitar outro pedido.'
            });
        }

        // Check if driver has a pending request for an expired order
        const pendingExpReq = getDriverPendingExpirationRequest(numDriverId);
        if (pendingExpReq) {
            return res.status(400).json({
                error: `Você possui uma solicitação pendente para o Pedido #${pendingExpReq.order_id}! Aguarde a decisão (aprovação ou recusa) do Administrador antes de aceitar novos pedidos.`
            });
        }

        // Check if order has expired after 24 hours
        const currentMeta = getOrderMeta(id);
        const poolExpiresAt = currentMeta?.pool_expires_at 
            ? new Date(currentMeta.pool_expires_at).getTime() 
            : (currentMeta?.pool_approved_at ? new Date(new Date(currentMeta.pool_approved_at).getTime() + 24 * 60 * 60 * 1000).getTime() : 0);
        if (poolExpiresAt && Date.now() >= poolExpiresAt) {
            return res.status(400).json({
                error: 'Este pedido ultrapassou o prazo de 24 horas para aceitação direta. Por favor, envie uma solicitação ao Administrador na aba Pedidos Expirados.'
            });
        }

        // Set status to Com Entregador (or keep if already in transit)
        const newStatus = ['Aprovado', 'Processando', 'Preparando', 'Pendente'].includes(order.status)
            ? 'Com Entregador'
            : (order.status || 'Com Entregador');

        const { data: updated, error: updateErr } = await supabase
            .from('orders')
            .update({
                driver_id: numDriverId,
                status: newStatus,
                created_at: new Date().toISOString()
            })
            .eq('id', id)
            .select()
            .single();

        if (updateErr) throw updateErr;

        updateOrderMeta(id, { sent_to_driver_pool: false });

        const assignedDriverObj = getDriverMeta(numDriverId);
        notifyCustomerOrderEvent({
            phone: updated.phone,
            user_id: updated.user_id,
            order_id: updated.id,
            event: 'order_accepted',
            order: updated,
            driver: assignedDriverObj
        }).catch(e => console.error('[Push] Notify customer accepted err:', e));

        res.json({
            success: true,
            order: formatOrderResponse(updated),
            message: 'Pedido aceito com sucesso! O cliente está a aguardar a entrega.'
        });
    } catch (err) {
        console.error('Error accepting order:', err);
        res.status(500).json({ error: err.message });
    }
});

// PUT Reject / Release Order (Driver releases an order back to the pool)
app.put('/api/orders/:id/reject', async (req, res) => {
    try {
        const { id } = req.params;
        const { driver_id } = req.body;

        const { data: order } = await supabase
            .from('orders')
            .select('*')
            .eq('id', id)
            .single();

        if (order && (!driver_id || Number(order.driver_id) === Number(driver_id))) {
            const { data: updated, error } = await supabase
                .from('orders')
                .update({
                    driver_id: null,
                    status: 'Pendente'
                })
                .eq('id', id)
                .select()
                .single();

            if (error) throw error;
            updateOrderMeta(id, { sent_to_driver_pool: true });
            return res.json({ success: true, order: formatOrderResponse(updated), message: 'Pedido devolvido à fila de disponíveis.' });
        }

        res.json({ success: true, message: 'Operação concluída.' });
    } catch (err) {
        console.error('Error rejecting order:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST Driver requests an expired order (+24h)
app.post('/api/orders/:id/request-expired', async (req, res) => {
    try {
        const { id } = req.params;
        const { driver_id } = req.body;
        if (!driver_id) {
            return res.status(400).json({ error: 'ID do entregador é obrigatório.' });
        }
        const numDriverId = Number(driver_id);
        const { data: driver } = await supabase
            .from('drivers')
            .select('*')
            .eq('id', numDriverId)
            .single();

        if (!driver) {
            return res.status(404).json({ error: 'Entregador não encontrado.' });
        }

        const driverMeta = getDriverMeta(numDriverId);
        if (!driverMeta.is_online) {
            return res.status(403).json({ error: 'Você está offline! Deve ficar online para solicitar pedidos.' });
        }
        if (driverMeta.pending_debt && driverMeta.pending_debt.status !== 'Pago') {
            return res.status(403).json({ error: 'Você possui uma taxa/comissão pendente. Regularize o pagamento para poder solicitar pedidos.' });
        }

        const pendingExpReq = getDriverPendingExpirationRequest(numDriverId);
        if (pendingExpReq && Number(pendingExpReq.order_id) !== Number(id)) {
            return res.status(400).json({
                error: `Você já possui uma solicitação de entrega pendente para o Pedido #${pendingExpReq.order_id}! Aguarde a decisão do Administrador antes de solicitar outro pedido.`
            });
        }

        const { data: order, error: orderErr } = await supabase
            .from('orders')
            .select('*')
            .eq('id', id)
            .single();

        if (orderErr || !order) {
            return res.status(404).json({ error: 'Pedido não encontrado.' });
        }

        if (order.driver_id) {
            return res.status(409).json({ error: 'Este pedido já foi atribuído a outro entregador.' });
        }

        // Set expiration request in orderMeta
        const expRequest = {
            driver_id: numDriverId,
            driver_name: driver.name,
            driver_phone: driver.phone,
            requested_at: new Date().toISOString(),
            status: 'Pendente'
        };

        updateOrderMeta(id, {
            expiration_request: expRequest
        });

        console.log(`[EXPIRED_REQUEST] Driver #${numDriverId} (${driver.name}) requested expired order #${id}.`);

        res.json({
            success: true,
            message: 'Solicitação de entrega enviada com sucesso! O Administrador foi notificado para aprovação.',
            order: formatOrderResponse(order)
        });
    } catch (err) {
        console.error('Error requesting expired order:', err);
        res.status(500).json({ error: err.message });
    }
});

// PUT Admin resolves expired order request (approve or reject)
app.put('/api/orders/:id/expiration-request', async (req, res) => {
    try {
        const { id } = req.params;
        const { action } = req.body; // 'approve' | 'reject'

        const { data: order, error: orderErr } = await supabase
            .from('orders')
            .select('*')
            .eq('id', id)
            .single();

        if (orderErr || !order) {
            return res.status(404).json({ error: 'Pedido não encontrado.' });
        }

        const orderMeta = getOrderMeta(id);
        const expRequest = orderMeta?.expiration_request;

        if (!expRequest || expRequest.status !== 'Pendente') {
            return res.status(400).json({ error: 'Nenhuma solicitação pendente encontrada para este pedido.' });
        }

        const requestingDriverId = Number(expRequest.driver_id);

        if (action === 'approve' || action === 'Aprovar') {
            // Assign order to this driver and transition to 'Com Entregador'
            const { data: updated, error: updateErr } = await supabase
                .from('orders')
                .update({
                    driver_id: requestingDriverId,
                    status: 'Com Entregador',
                    created_at: new Date().toISOString() // starts 4h delivery countdown timer
                })
                .eq('id', id)
                .select()
                .single();

            if (updateErr) throw updateErr;

            updateOrderMeta(id, {
                sent_to_driver_pool: false,
                expiration_request: {
                    ...expRequest,
                    status: 'Aprovado',
                    decided_at: new Date().toISOString()
                }
            });

            console.log(`[EXPIRED_REQUEST] Approved: Order #${id} assigned to driver #${requestingDriverId} (${expRequest.driver_name})`);

            return res.json({
                success: true,
                message: `Solicitação aprovada! O pedido #${id} foi atribuído a ${expRequest.driver_name} como uma entrega ativa.`,
                order: formatOrderResponse(updated)
            });
        } else if (action === 'reject' || action === 'Recusar') {
            updateOrderMeta(id, {
                expiration_request: {
                    ...expRequest,
                    status: 'Recusado',
                    decided_at: new Date().toISOString()
                }
            });

            console.log(`[EXPIRED_REQUEST] Rejected: Request for order #${id} by driver #${requestingDriverId}`);

            return res.json({
                success: true,
                message: 'Solicitação do entregador recusada.',
                order: formatOrderResponse(order)
            });
        } else {
            return res.status(400).json({ error: 'Ação inválida. Use approve ou reject.' });
        }
    } catch (err) {
        console.error('Error handling expiration request:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST Admin renews 24h pool window for an expired order
app.post('/api/orders/:id/renew-pool', async (req, res) => {
    try {
        const { id } = req.params;
        const nowIso = new Date().toISOString();
        updateOrderMeta(id, {
            sent_to_driver_pool: true,
            pool_approved_at: nowIso,
            pool_expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            expiration_request: null
        });

        const { data: order } = await supabase
            .from('orders')
            .select('*')
            .eq('id', id)
            .single();

        res.json({
            success: true,
            message: 'Prazo de 24 horas renovado na Central de Entregadores com sucesso!',
            order: formatOrderResponse(order)
        });
    } catch (err) {
        console.error('Error renewing pool:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST Admin / Test forces order pool expiration (for testing / demo)
app.post('/api/orders/:id/expire-pool', async (req, res) => {
    try {
        const { id } = req.params;
        const past25h = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
        const expiredAt = new Date(Date.now() - 60 * 1000).toISOString();
        updateOrderMeta(id, {
            sent_to_driver_pool: true,
            pool_approved_at: past25h,
            pool_expires_at: expiredAt,
            expiration_request: null
        });

        const { data: order } = await supabase
            .from('orders')
            .select('*')
            .eq('id', id)
            .single();

        res.json({
            success: true,
            message: `O pedido #${id} foi marcado como expirado (+24h) com sucesso!`,
            order: formatOrderResponse(order)
        });
    } catch (err) {
        console.error('Error expiring pool:', err);
        res.status(500).json({ error: err.message });
    }
});


// POST Driver submits debt payment proof (Supports both file upload and reference/code)
app.post('/api/drivers/:id/pay-debt', upload.single('receipt'), async (req, res) => {
    try {
        const { id } = req.params;
        const { reference, notes } = req.body;
        const numId = Number(id);
        const meta = getDriverMeta(numId);

        if (!meta.pending_debt) {
            return res.status(400).json({ error: 'Nenhuma dívida pendente encontrada.' });
        }

        let proofUrl = '';
        if (req.file) {
            proofUrl = `/uploads/drivers/${req.file.filename}`;
            try {
                const sPromise = uploadToSupabaseStorage('drivers', req.file);
                const tPromise = new Promise((resolve) => setTimeout(() => resolve(null), 3500));
                const sUrl = await Promise.race([sPromise, tPromise]);
                if (sUrl) proofUrl = sUrl;
            } catch (storageErr) {
                console.warn('Supabase storage upload skipped for receipt:', storageErr.message);
            }
        }

        const updatedDebt = {
            ...meta.pending_debt,
            status: 'Aguardando Confirmação',
            payment_proof: reference || notes || (proofUrl ? 'Comprovativo de Imagem Anexado' : 'Comprovativo submetido'),
            payment_proof_url: proofUrl || meta.pending_debt.payment_proof_url || null,
            paid_submission_at: new Date().toISOString()
        };

        await updateDriverMeta(numId, {
            pending_debt: updatedDebt
        });

        // Notify Admin via Ntfy
        sendSystemNtfyAlert(
            `🛵 Pagamento de Comissão Submetido pelo Entregador!`,
            `O entregador #${formatDriverId(numId)} submeteu ${updatedDebt.amount} MT ref: ${reference || 'Anexo de Comprovativo'}. Aceda ao admin para validar.`,
            ['moneybag', 'bell']
        );

        res.json({
            success: true,
            pending_debt: updatedDebt,
            message: 'Comprovativo enviado com sucesso! A administração irá validar e desbloquear a sua conta.'
        });
    } catch (err) {
        console.error('Error paying debt:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── FINANCIAL ENTRIES & REVENUE MANAGEMENT HELPERS ─────────────────────────
const FINANCE_FILE = path.join(__dirname, 'data', 'financial_entries.json');

function ensureFinanceDataDir() {
    const dir = path.dirname(FINANCE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(FINANCE_FILE)) fs.writeFileSync(FINANCE_FILE, '[]', 'utf8');
}

function readLocalFinanceEntries() {
    ensureFinanceDataDir();
    try {
        const raw = fs.readFileSync(FINANCE_FILE, 'utf8');
        return JSON.parse(raw) || [];
    } catch (_) {
        return [];
    }
}

function writeLocalFinanceEntries(entries) {
    ensureFinanceDataDir();
    fs.writeFileSync(FINANCE_FILE, JSON.stringify(entries, null, 2), 'utf8');
}

async function recordFinancialRevenue({
    type = 'receita',
    description,
    amount,
    category = 'Logística & Entregas',
    payment_method = 'eMola',
    entry_date = new Date().toISOString().slice(0, 10),
    notes = ''
}) {
    const numAmount = parseFloat(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
        console.warn('[Finance] Valor inválido para registo de receita:', amount);
        return null;
    }

    const newEntry = {
        type: (type || 'receita').toLowerCase(),
        description: description ? String(description).trim() : 'Taxa da Plataforma',
        amount: numAmount,
        category: category || 'Logística & Entregas',
        payment_method: payment_method || 'eMola',
        entry_date: entry_date || new Date().toISOString().slice(0, 10),
        notes: notes ? String(notes).trim() : '',
        created_at: new Date().toISOString()
    };

    let savedEntry = null;

    // 1. Try Supabase insert
    try {
        const { data, error } = await supabase
            .from('financial_entries')
            .insert([newEntry])
            .select()
            .single();

        if (!error && data) {
            savedEntry = data;
        } else if (error) {
            console.warn('[Finance] Supabase insert warning:', error.message);
        }
    } catch (err) {
        console.warn('[Finance] Supabase insert error:', err.message);
    }

    // 2. Local JSON sync / fallback
    try {
        const localList = readLocalFinanceEntries();
        const localEntry = savedEntry ? { ...savedEntry, id: Number(savedEntry.id) || Date.now() } : {
            id: Date.now(),
            ...newEntry
        };

        const exists = localList.some(e => String(e.id) === String(localEntry.id));
        if (!exists) {
            localList.unshift(localEntry);
            writeLocalFinanceEntries(localList);
        }

        if (!savedEntry) {
            savedEntry = localEntry;
        }
    } catch (localErr) {
        console.warn('[Finance] Local JSON backup error:', localErr.message);
    }

    console.log(`[Finance] Receita registada: ${numAmount} MT | "${newEntry.description}" | (${newEntry.payment_method})`);
    return savedEntry;
}

// PUT Admin confirms debt payment and unlocks driver
app.put('/api/drivers/:id/confirm-debt', async (req, res) => {
    try {
        const { id } = req.params;
        const numId = Number(id);
        const meta = getDriverMeta(numId);

        if (!meta.pending_debt) {
            return res.status(400).json({ error: 'Nenhuma dívida pendente para este entregador.' });
        }

        const clearedDebt = {
            ...meta.pending_debt,
            status: 'Pago',
            confirmed_at: new Date().toISOString()
        };

        const debtHistory = meta.debt_history || [];
        debtHistory.unshift(clearedDebt);

        await updateDriverMeta(numId, {
            pending_debt: null,
            debt_history: debtHistory,
            is_blocked: false
        });

        // Fetch driver information for ledger description
        let driverName = `Entregador #${formatDriverId(numId)}`;
        try {
            const { data: driverData } = await supabase
                .from('drivers')
                .select('name, phone')
                .eq('id', numId)
                .single();
            if (driverData && driverData.name) {
                driverName = driverData.name.trim();
            }
        } catch (_) {}

        // Detect payment method (eMola, M-Pesa, Dinheiro, Conta Bancária)
        let paymentMethod = 'eMola';
        const proofText = String(clearedDebt.payment_proof || '').toLowerCase();
        if (proofText.includes('mpesa') || proofText.includes('m-pesa')) {
            paymentMethod = 'M-Pesa';
        } else if (proofText.includes('banco') || proofText.includes('conta') || proofText.includes('ponto24')) {
            paymentMethod = 'Conta Bancária';
        } else if (proofText.includes('dinheiro') || proofText.includes('caixa')) {
            paymentMethod = 'Dinheiro';
        }

        // Automatically record platform fee in Finanças
        let financialEntry = null;
        try {
            const feeAmount = parseFloat(clearedDebt.amount) || 0;
            if (feeAmount > 0) {
                const orderRef = clearedDebt.order_id ? ` (Pedido #${clearedDebt.order_id})` : '';
                const proofInfo = clearedDebt.payment_proof ? ` Ref/Comprovativo: ${clearedDebt.payment_proof}` : '';
                financialEntry = await recordFinancialRevenue({
                    type: 'receita',
                    description: `Taxa da Plataforma - ${driverName}${orderRef}`,
                    amount: feeAmount,
                    category: 'Logística & Entregas',
                    payment_method: paymentMethod,
                    entry_date: new Date().toISOString().slice(0, 10),
                    notes: `Comissão/Taxa da plataforma liquidada por ${driverName}.${orderRef ? ` Pedido #${clearedDebt.order_id}.` : ''}${proofInfo}`
                });
            }
        } catch (finErr) {
            console.error('[Finance] Erro ao registar receita automaticamente:', finErr);
        }

        // Notify via Ntfy
        sendSystemNtfyAlert(
            `✅ Comissão Confirmada! Entregador #${formatDriverId(numId)} Desbloqueado`,
            `O pagamento de ${clearedDebt.amount} MT foi confirmado e registado nas Finanças. O entregador #${formatDriverId(numId)} já está liberado para entregas.`,
            ['white_check_mark', 'motorcycle']
        );

        res.json({
            success: true,
            message: 'Pagamento de comissão confirmado e registado nas Finanças! Entregador desbloqueado com sucesso.',
            cleared_debt: clearedDebt,
            financial_entry: financialEntry
        });
    } catch (err) {
        console.error('Error confirming debt:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET Admin list all drivers with debts
app.get('/api/drivers/admin/debts', async (req, res) => {
    try {
        const { data: drivers } = await supabase
            .from('drivers')
            .select('*');

        const allDrivers = drivers || [];
        const debtList = [];

        for (const d of allDrivers) {
            const m = getDriverMeta(d.id, d);
            if (m.pending_debt) {
                const dueTime = new Date(m.pending_debt.due_at).getTime();
                const isOverdue = Date.now() > dueTime;
                debtList.push({
                    driver_id: d.id,
                    driver_name: d.name,
                    driver_phone: d.phone,
                    debt: m.pending_debt,
                    is_overdue: isOverdue,
                    remaining_secs: Math.max(0, Math.floor((dueTime - Date.now()) / 1000))
                });
            }
        }

        res.json(debtList);
    } catch (err) {
        console.error('Error fetching admin debts:', err);
        res.status(500).json({ error: err.message });
    }
});

// PUT Toggle Driver Availability & Heartbeat (Online / Offline)
app.put('/api/drivers/:id/availability', async (req, res) => {
    try {
        const { id } = req.params;
        const { is_online } = req.body;

        const updatedMeta = await updateDriverMeta(id, {
            is_online: Boolean(is_online),
            last_seen_at: new Date().toISOString()
        });

        res.json({ success: true, is_online: updatedMeta.is_online, last_seen_at: updatedMeta.last_seen_at });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PUT Admin Update Driver Approval Status
app.put('/api/drivers/:id/approval', async (req, res) => {
    try {
        const { id } = req.params;
        const { approval_status, notes, reason } = req.body;

        if (!['Aprovado', 'Pendente', 'Recusado', 'Suspenso'].includes(approval_status)) {
            return res.status(400).json({ error: 'Estado de aprovação inválido.' });
        }

        const isApproved = approval_status === 'Aprovado';
        const rejectionReason = reason || notes || '';

        const updatedMeta = await updateDriverMeta(id, {
            approval_status,
            rejection_reason: rejectionReason,
            approval_notes: rejectionReason,
            approval_updated_at: new Date().toISOString(),
            is_online: isApproved ? undefined : false // force offline if not approved
        }, true);

        res.json({
            success: true,
            driver_id: id,
            approval_status: updatedMeta.approval_status,
            rejection_reason: updatedMeta.rejection_reason || '',
            active: isApproved
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST Admin Issue Driver Warning
app.post('/api/drivers/:id/warnings', async (req, res) => {
    try {
        const { id } = req.params;
        const { reason, severity, notes } = req.body;

        if (!reason) {
            return res.status(400).json({ error: 'O motivo da advertência é obrigatório.' });
        }

        const meta = getDriverMeta(id);
        const warnings = meta.warnings || [];

        const newWarning = {
            id: Date.now(),
            reason: String(reason).trim(),
            severity: severity || 'Leve', // Leve, Média, Grave
            notes: notes ? String(notes).trim() : '',
            issued_at: new Date().toISOString()
        };

        warnings.unshift(newWarning);
        await updateDriverMeta(id, { warnings });

        res.status(201).json({ success: true, warning: newWarning, total_warnings: warnings.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DELETE Admin Remove Warning
app.delete('/api/drivers/:id/warnings/:warningId', async (req, res) => {
    try {
        const { id, warningId } = req.params;
        const meta = getDriverMeta(id);
        const filtered = (meta.warnings || []).filter(w => String(w.id) !== String(warningId));
        await updateDriverMeta(id, { warnings: filtered });
        res.json({ success: true, remaining: filtered.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


// POST Admin create new driver directly
app.post('/api/drivers', async (req, res) => {
    try {
        const { name, phone, photo_url, vehicle_type, vehicle_plate, bairro, province, doc_type, doc_number, doc_photo_url, pin } = req.body;
        if (!name || !phone) {
            return res.status(400).json({ error: 'Nome e telefone são obrigatórios.' });
        }

        const { data: newDriver, error: insertErr } = await supabase
            .from('drivers')
            .insert([{
                name: name.trim(),
                phone: phone.trim(),
                photo_url: photo_url || '/assets/default_avatar.png',
                active: true
            }])
            .select()
            .single();

        if (insertErr) throw insertErr;

        const meta = await updateDriverMeta(newDriver.id, {
            approval_status: 'Aprovado',
            is_online: false,
            last_seen_at: new Date().toISOString(),
            doc_type: doc_type || 'BI',
            doc_number: doc_number ? String(doc_number).trim() : '',
            doc_photo_url: doc_photo_url || '',
            vehicle_type: vehicle_type || 'Mota',
            vehicle_plate: vehicle_plate ? String(vehicle_plate).trim() : '',
            province: province ? String(province).trim() : 'Sofala',
            bairro: bairro ? String(bairro).trim() : 'Beira',
            pin: pin ? String(pin).trim() : '1234',
            warnings: [],
            earnings_rate_per_delivery: 150
        });

        res.status(201).json({ ...newDriver, ...meta });
    } catch (err) {
        console.error('Error creating driver via admin:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST legacy driver upload photo
app.post('/api/drivers/upload', upload.single('photo'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Nenhum ficheiro enviado.' });
    }
    
    let publicUrl = await uploadOrBase64(req.file, 'drivers');
    
    if (publicUrl) {
        res.json({ photo_url: publicUrl });
    } else {
        const photoUrl = `/uploads/drivers/${req.file.filename}`;
        res.json({ photo_url: photoUrl });
    }
});

// PUT update basic driver info
app.put('/api/drivers/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { name, phone, photo_url, active, vehicle_type, vehicle_plate, bairro, province, pin, earnings_rate_per_delivery, doc_type, doc_number, doc_photo_url } = req.body;
        
        const updates = {};
        if (name !== undefined) updates.name = name;
        if (phone !== undefined) updates.phone = phone;
        if (photo_url !== undefined) updates.photo_url = photo_url;
        if (active !== undefined) updates.active = active;
        
        let data = null;
        if (Object.keys(updates).length > 0) {
            const { data: updated, error } = await supabase
                .from('drivers')
                .update(updates)
                .eq('id', id)
                .select()
                .single();
            if (error) throw error;
            data = updated;
        }

        const metaUpdates = {};
        if (vehicle_type !== undefined) metaUpdates.vehicle_type = vehicle_type;
        if (vehicle_plate !== undefined) metaUpdates.vehicle_plate = vehicle_plate;
        if (bairro !== undefined) metaUpdates.bairro = bairro;
        if (province !== undefined) metaUpdates.province = province;
        if (doc_type !== undefined) metaUpdates.doc_type = doc_type;
        if (doc_number !== undefined) metaUpdates.doc_number = doc_number;
        if (doc_photo_url !== undefined) metaUpdates.doc_photo_url = doc_photo_url;
        if (pin !== undefined) metaUpdates.pin = pin;
        if (earnings_rate_per_delivery !== undefined) metaUpdates.earnings_rate_per_delivery = Number(earnings_rate_per_delivery);

        const meta = await updateDriverMeta(id, metaUpdates);

        res.json({ ...data, ...meta });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// DELETE driver
app.delete('/api/drivers/:id', async (req, res) => {
    try {
        const { id } = req.params;
        await supabase.from('orders').update({ driver_id: null }).eq('driver_id', id);
        const { error } = await supabase.from('drivers').delete().eq('id', id);
        if (error) throw error;

        // Clean meta
        const meta = loadDriversMeta();
        delete meta[String(id)];
        saveDriversMeta(meta);

        res.json({ success: true, id });
    } catch (error) {
        console.error('Error deleting driver:', error);
        res.status(500).json({ error: error.message });
    }
});

// ─── PRODUCTS ENDPOINTS ────────────────────────────────────────────────
// Helper to resolve product image URLs dynamically to the backend host origin
function resolveSingleImg(img, baseUrl, PLACEHOLDER) {
    if (!img || typeof img !== 'string' || img.trim() === '') {
        return PLACEHOLDER;
    }
    const PROXY_HOSTS = ['files.catbox.moe', 'catbox.moe'];
    try {
        const parsed = new URL(img);
        const needsProxy = PROXY_HOSTS.some(h => parsed.hostname === h || parsed.hostname.endsWith('.' + h));
        if (needsProxy) {
            return `${baseUrl}/api/img?u=${encodeURIComponent(img)}`;
        }

        const LOCAL_HOSTS = [
            'localhost',
            '127.0.0.1',
            'tchapotchapo.store',
            'www.tchapotchapo.store',
            'tchapotchapo.com',
            'www.tchapotchapo.com',
            'tchapo-backend.onrender.com',
            'tchapo-backend-ywdr.onrender.com',
            'tchapo-backend-hszc.onrender.com'
        ];
        const isLocalHost = LOCAL_HOSTS.some(h => parsed.hostname === h || parsed.hostname.endsWith('.' + h));
        const isLocalPath = parsed.pathname.startsWith('/assets/') || parsed.pathname.startsWith('/uploads/');

        if (isLocalHost || isLocalPath) {
            return `${baseUrl}${parsed.pathname}${parsed.search}`;
        }

        return img;
    } catch (_) {
        const cleanPath = img.replace(/^\/+/, '');
        return `${baseUrl}/${cleanPath}`;
    }
}

function fixImageUrls(req, products) {
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    const baseUrl = `${protocol}://${host}`;
    const PLACEHOLDER = `${baseUrl}/assets/default_product.png`;

    const arrayProducts = Array.isArray(products) ? products : [products];
    const resolved = arrayProducts.map(p => {
        if (!p) return p;
        const mainImg = resolveSingleImg(p.image, baseUrl, PLACEHOLDER);
        let features = p.features;
        if (Array.isArray(features)) {
            features = features.map(f => {
                if (typeof f === 'string' && f.match(/^_img\d+:/)) {
                    const match = f.match(/^(_img\d+:)(.*)$/);
                    if (match) {
                        const prefix = match[1];
                        const url = match[2];
                        return prefix + resolveSingleImg(url, baseUrl, PLACEHOLDER);
                    }
                }
                return f;
            });
        }
        return {
            ...p,
            image: mainImg,
            features
        };
    });
    return Array.isArray(products) ? resolved : resolved[0];
}

// GET active products (storefront)
function getClicks(product) {
    if (!product || !product.features || !Array.isArray(product.features)) return 0;
    const flag = product.features.find(f => f.startsWith('_clicks:'));
    if (flag) {
        const val = parseInt(flag.split(':')[1], 10);
        return isNaN(val) ? 0 : val;
    }
    return 0;
}

// GET pickup prices list (including Kratos Empire catalog)
app.get('/api/pickup-prices', (req, res) => {
    res.json(STORE_PICKUP_PRICES);
});

// In-memory cache for active storefront products (60s TTL, invalidated on any admin product write)
let _activeProductsCache = { data: null, expiresAt: 0 };
function invalidateProductsCache() {
    _activeProductsCache = { data: null, expiresAt: 0 };
}

// GET active products (storefront) - Sorted by clicks descending
app.get('/api/products', async (req, res) => {
    try {
        const now = Date.now();
        if (_activeProductsCache.data && now < _activeProductsCache.expiresAt) {
            res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
            return res.json(fixImageUrls(req, _activeProductsCache.data));
        }

        const { data, error } = await supabase
            .from('products')
            .select('*')
            .eq('active', true);
        
        if (error) {
            console.error('Erro ao ler produtos do Supabase:', error.message);
            return res.json([]);
        }

        // Sort by clicks descending, fallback to ID descending
        const sorted = data.sort((a, b) => {
            const clicksA = getClicks(a);
            const clicksB = getClicks(b);
            if (clicksA !== clicksB) {
                return clicksB - clicksA;
            }
            return b.id - a.id;
        });

        _activeProductsCache = { data: sorted, expiresAt: Date.now() + 60 * 1000 };
        res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
        res.json(fixImageUrls(req, sorted));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST increment click count for product
app.post('/api/products/:id/click', async (req, res) => {
    try {
        const { id } = req.params;
        const { data: product, error: fetchError } = await supabase
            .from('products')
            .select('features')
            .eq('id', id)
            .single();
            
        if (fetchError) throw fetchError;
        
        let features = product.features || [];
        if (!Array.isArray(features)) {
            features = [];
        }
        
        const clickIndex = features.findIndex(f => f.startsWith('_clicks:'));
        if (clickIndex !== -1) {
            const currentClicks = parseInt(features[clickIndex].split(':')[1], 10) || 0;
            features[clickIndex] = `_clicks:${currentClicks + 1}`;
        } else {
            features.push(`_clicks:1`);
        }
        
        const { error: updateError } = await supabase
            .from('products')
            .update({ features })
            .eq('id', id);
            
        if (updateError) throw updateError;

        if (_activeProductsCache.data) {
            const cachedProd = _activeProductsCache.data.find(p => String(p.id) === String(id));
            if (cachedProd) {
                cachedProd.features = features;
            }
        }
        
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET all products (admin dashboard)
app.get('/api/products/admin', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('products')
            .select('*')
            .order('id', { ascending: false });
        
        if (error) throw error;
        res.json(fixImageUrls(req, data));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST new product
app.post('/api/products', async (req, res) => {
    try {
        const { name, price, category, image, desc, features, active } = req.body;
        const { data, error } = await supabase
            .from('products')
            .insert([{
                name,
                price: Number(price),
                category,
                image: image || 'assets/default_product.png',
                desc,
                features: Array.isArray(features) ? features : [],
                active: active !== undefined ? active : true
            }])
            .select()
            .single();
        
        if (error) throw error;
        invalidateProductsCache();
        res.status(201).json(fixImageUrls(req, data));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST upload photo for product
app.post('/api/products/upload', uploadProduct.single('photo'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Nenhum ficheiro enviado.' });
    }
    
    let publicUrl = await uploadToSupabaseStorage('products', req.file);
    
    if (!publicUrl) {
        console.log('Supabase storage failed for product photo, using Catbox fallback...');
        publicUrl = await uploadToCatbox(req.file);
    }
    
    if (publicUrl) {
        // If Catbox was used as fallback, wrap in our image proxy for reliability
        let finalUrl = publicUrl;
        try {
            const parsed = new URL(publicUrl);
            const PROXY_HOSTS = ['files.catbox.moe', 'catbox.moe'];
            if (PROXY_HOSTS.some(h => parsed.hostname === h)) {
                const proto = req.headers['x-forwarded-proto'] || req.protocol;
                const base = `${proto}://${req.get('host')}`;
                finalUrl = `${base}/api/img?u=${encodeURIComponent(publicUrl)}`;
            }
        } catch (_) {}
        res.json({ photo_url: finalUrl });
    } else {
        // Fallback to local file path (served by Express static middleware)
        const photoUrl = `/uploads/products/${req.file.filename}`;
        res.json({ photo_url: photoUrl });
    }
});

// PUT update product
app.put('/api/products/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { name, price, category, image, desc, features, active } = req.body;
        
        const updates = {};
        if (name !== undefined) updates.name = name;
        if (price !== undefined) updates.price = Number(price);
        if (category !== undefined) updates.category = category;
        if (image !== undefined) updates.image = image;
        if (desc !== undefined) updates.desc = desc;
        if (features !== undefined) updates.features = Array.isArray(features) ? features : [];
        if (active !== undefined) updates.active = (active === true || active === 'true');
        
        const { data, error } = await supabase
            .from('products')
            .update(updates)
            .eq('id', id)
            .select()
            .single();
            
        if (error) throw error;
        invalidateProductsCache();
        res.json(fixImageUrls(req, data));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// PATCH toggle product active status
app.patch('/api/products/:id/status', async (req, res) => {
    try {
        const { id } = req.params;
        const { active } = req.body;
        const isAct = (active === true || active === 'true');
        
        const { data, error } = await supabase
            .from('products')
            .update({ active: isAct })
            .eq('id', id)
            .select()
            .single();
            
        if (error) throw error;
        invalidateProductsCache();
        res.json(fixImageUrls(req, data));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST bulk toggle product active status
app.post('/api/products/bulk-status', async (req, res) => {
    try {
        const { active } = req.body;
        const isAct = (active === true || active === 'true');
        
        const { data, error } = await supabase
            .from('products')
            .update({ active: isAct })
            .neq('id', 0)
            .select('id');
            
        if (error) throw error;
        invalidateProductsCache();
        res.json({ success: true, count: data ? data.length : 0, active: isAct });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// DELETE product
app.delete('/api/products/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { error } = await supabase.from('products').delete().eq('id', id);
        if (error) throw error;
        invalidateProductsCache();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// DEBUG: raw items stored in Supabase for an order
app.get('/api/orders/:id/debug-items', async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase.from('orders').select('id, items').eq('id', id).single();
        if (error) throw error;
        const raw = typeof data.items === 'string' ? JSON.parse(data.items) : data.items;
        const summary = (raw || []).map(it => ({
            name: it.name || it.product_name,
            image: it.image || it.image_url || null
        }));
        res.json({ orderId: id, rawCount: (raw || []).length, summary });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// DELETE order
app.delete('/api/orders/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { error } = await supabase.from('orders').delete().eq('id', id);
        if (error) throw error;
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET PDF
app.get('/api/orders/:id/pdf', async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase
            .from('orders')
            .select('*')
            .eq('id', id)
            .single();
            
        if (error) throw error;
        const order = formatOrderResponse(data);

        const doc = new PDFDocument({ margin: 40 });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename=Pedido_${id}.pdf`);
        doc.pipe(res);

        // Header / Branding
        doc.fontSize(22).fillColor('#f59e0b').text('TCHAPO TCHAPO', { align: 'center' });
        doc.fontSize(10).fillColor('#6b7280').text('Entregas Rápidas em Moçambique', { align: 'center' });
        doc.moveDown(1.2);

        // Receipt Details Box
        doc.fontSize(14).fillColor('#111827').text(`Fatura / Recibo - Pedido #${order.id}`, { underline: true });
        doc.moveDown(0.5);
        doc.fontSize(10).fillColor('#374151');
        doc.text(`Data: ${new Date(order.created_at).toLocaleString('pt-MZ')}`);
        doc.text(`Cliente: ${order.customer_name}`);
        doc.text(`Telefone: ${order.phone || '—'}`);
        doc.text(`Bairro: ${order.bairro}`);
        doc.text(`Endereço: ${order.address}`);
        doc.text(`Horário de Entrega: ${order.time}`);
        doc.text(`Método de Pagamento: ${order.payment}`);
        doc.text(`Estado do Pedido: ${order.status}`);
        doc.moveDown(1.5);

        // Products List
        doc.fontSize(14).fillColor('#111827').text('Produtos Selecionados:', { underline: true });
        doc.moveDown(0.75);

        if (order.order_items && order.order_items.length > 0) {
            for (let index = 0; index < order.order_items.length; index++) {
                const item = order.order_items[index];
                const startY = doc.y;

                // Resolve image URL: use stored image, or fall back to products table by name
                let imageUrl = item.image || null;
                console.log(`[PDF] item "${item.product_name}" → stored image: ${imageUrl}`);
                if (!imageUrl) {
                    try {
                        const baseName = (item.product_name || '').split('(')[0].trim();
                        const { data: prodRows } = await supabase
                            .from('products')
                            .select('image')
                            .ilike('name', `%${baseName}%`)
                            .limit(1);
                        if (prodRows && prodRows.length > 0) imageUrl = prodRows[0].image;
                    } catch (_) {}
                }

                // Download and embed image (120x120)
                let hasImg = false;
                if (imageUrl) {
                    try {
                        const imgRes = await fetch(imageUrl);
                        if (imgRes.ok) {
                            const imgBuf = Buffer.from(await imgRes.arrayBuffer());
                            doc.image(imgBuf, 40, startY, { fit: [120, 120] });
                            hasImg = true;
                        } else {
                            console.warn(`PDF image HTTP ${imgRes.status} for: ${imageUrl}`);
                        }
                    } catch (imgErr) {
                        console.warn(`Failed to embed PDF image for "${item.product_name}":`, imgErr.message);
                    }
                }

                const textX = hasImg ? 172 : 40;
                const textTopY = hasImg ? startY + 10 : startY;
                doc.fontSize(12).fillColor('#111827').text(`${index + 1}. ${item.product_name}`, textX, textTopY);
                doc.fontSize(10).fillColor('#6b7280').text(`Quantidade: ${item.quantity}  |  Preço: ${Number(item.price).toLocaleString('pt-MZ')} MT`, textX, doc.y + 4);

                const itemBoxHeight = hasImg ? 135 : 50;
                doc.y = startY + itemBoxHeight;
                doc.x = 40;
            }
        } else {
            doc.fontSize(11).fillColor('#6b7280').text('Nenhum item encontrado para este pedido.');
        }

        doc.moveDown(1.5);
        doc.fontSize(16).fillColor('#111827').text(`Total: ${Number(order.total).toLocaleString('pt-MZ')} MT`, { align: 'right' });

        doc.end();
    } catch (error) {
        console.error('Error generating PDF:', error);
        res.status(500).json({ error: error.message });
    }
});

// ─── REFERRALS ENDPOINTS ──────────────────────────────────────────────

// GET user referral code and balance stats (or auto-generate code)
app.post('/api/referrals/my-code', async (req, res) => {
    try {
        const { user_id, email, name, phone } = req.body;
        if (!user_id || !email) {
            return res.status(400).json({ error: 'User ID and Email are required.' });
        }
        
        const normPhone = phone ? normalizeDriverPhone(phone) : '';

        // Find existing referral record
        let { data, error } = await supabase
            .from('referrals')
            .select('*')
            .eq('user_id', user_id)
            .maybeSingle();
            
        if (error) throw error;
        
        if (!data) {
            // Generate a unique referral code
            // format: JOSUE12AB (first name up to 6 chars + last 4 chars of user_id)
            const cleanName = (name || email.split('@')[0])
                .replace(/[^a-zA-Z]/g, '')
                .toUpperCase();
            const prefix = cleanName.substring(0, 6) || 'TCHAPO';
            const suffix = user_id.replace(/[^a-zA-Z0-9]/g, '').slice(-4).toUpperCase() || Math.random().toString(36).substring(2, 6).toUpperCase();
            let uniqueCode = `${prefix}${suffix}`;
            
            // Just in case it clashes, check and append a digit
            const { data: existingCode } = await supabase
                .from('referrals')
                .select('id')
                .eq('code', uniqueCode)
                .maybeSingle();
                
            if (existingCode) {
                uniqueCode = `${uniqueCode}${Math.floor(Math.random() * 10)}`;
            }
            
            const rawName = (name || email.split('@')[0]).split('#TEL:')[0].trim();
            const displayName = normPhone ? `${rawName} #TEL:${normPhone}` : rawName;

            const { data: newRecord, error: insertError } = await supabase
                .from('referrals')
                .insert([{
                    user_id,
                    user_email: email,
                    user_name: displayName,
                    code: uniqueCode,
                    balance: 0.00,
                    total_earned: 0.00,
                    total_withdrawn: 0.00
                }])
                .select()
                .single();
                
            if (insertError) throw insertError;
            data = newRecord;

            if (normPhone) {
                saveRegisteredUser({ user_id, email, name: rawName, phone: normPhone });
            }
        } else if (normPhone && (!data.user_name || !data.user_name.includes('#TEL:'))) {
            const rawName = (data.user_name || name || email.split('@')[0]).split('#TEL:')[0].trim();
            const displayName = `${rawName} #TEL:${normPhone}`;
            await supabase
                .from('referrals')
                .update({ user_name: displayName })
                .eq('id', data.id);
            data.user_name = displayName;
            saveRegisteredUser({ user_id, email, name: rawName, phone: normPhone });
        }
        
        const cleanResponse = {
            ...data,
            user_name: (data?.user_name || '').split('#TEL:')[0].trim()
        };
        res.json(cleanResponse);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET validate a referral code
app.get('/api/referrals/validate', async (req, res) => {
    try {
        const { code, user_id } = req.query;
        if (!code) {
            return res.status(400).json({ error: 'Code is required.' });
        }
        
        const { data, error } = await supabase
            .from('referrals')
            .select('*')
            .eq('code', code.trim().toUpperCase())
            .maybeSingle();
            
        if (error) throw error;
        
        if (!data) {
            return res.json({ valid: false, message: 'Código de indicação inválido.' });
        }
        
        if (user_id) {
            if (data.user_id === user_id) {
                return res.json({ valid: false, message: 'Não pode usar o seu próprio código.' });
            }
            
            // Check if this is the user's first purchase (excluding cancelled orders)
            const { data: userOrders, error: ordersError } = await supabase
                .from('orders')
                .select('id')
                .eq('user_id', user_id)
                .neq('status', 'Cancelado')
                .limit(1);
                
            if (ordersError) throw ordersError;
            
            if (userOrders && userOrders.length > 0) {
                return res.json({ valid: false, message: 'O desconto de indicação só é válido para a primeira compra.' });
            }
        }
        
        res.json({ valid: true, referrer_name: data.user_name || 'Usuário' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET referral transactions (earnings history)
app.get('/api/referrals/transactions', async (req, res) => {
    try {
        const { user_id } = req.query;
        if (!user_id) {
            return res.status(400).json({ error: 'User ID is required.' });
        }
        
        const { data, error } = await supabase
            .from('referral_transactions')
            .select('*')
            .eq('referrer_id', user_id)
            .order('created_at', { ascending: false });
            
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET referral withdrawals history for a user
app.get('/api/referrals/withdrawals', async (req, res) => {
    try {
        const { user_id } = req.query;
        if (!user_id) {
            return res.status(400).json({ error: 'User ID is required.' });
        }
        
        const { data, error } = await supabase
            .from('referral_withdrawals')
            .select('*')
            .eq('user_id', user_id)
            .order('created_at', { ascending: false });
            
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST request withdrawal (Saque)
app.post('/api/referrals/withdraw', async (req, res) => {
    try {
        const { user_id, amount, phone, payment_method } = req.body;
        const withdrawAmount = Number(amount);
        
        if (!user_id || !phone || isNaN(withdrawAmount)) {
            return res.status(400).json({ error: 'Campos obrigatórios em falta.' });
        }
        
        if (withdrawAmount < 50) {
            return res.status(400).json({ error: 'O saque mínimo é de 50 meticais.' });
        }
        
        // 1. Fetch user's referral balance
        const { data: referrer, error: refError } = await supabase
            .from('referrals')
            .select('*')
            .eq('user_id', user_id)
            .single();
            
        if (refError || !referrer) {
            return res.status(400).json({ error: 'Utilizador não registado no sistema de indicações.' });
        }
        
        if (Number(referrer.balance) < withdrawAmount) {
            return res.status(400).json({ error: 'Saldo insuficiente para este saque.' });
        }
        
        // 2. Insert withdrawal request (status Pendente)
        const { error: insertError } = await supabase
            .from('referral_withdrawals')
            .insert([{
                user_id,
                user_email: referrer.user_email,
                user_name: referrer.user_name || referrer.user_email.split('@')[0],
                amount: withdrawAmount,
                payment_phone: phone,
                payment_method: payment_method || 'M-Pesa',
                status: 'Pendente'
            }]);
            
        if (insertError) throw insertError;
        
        // 3. Deduct from balance to prevent double-spending
        const newBalance = Number(referrer.balance) - withdrawAmount;
        
        const { error: updateError } = await supabase
            .from('referrals')
            .update({ balance: newBalance })
            .eq('id', referrer.id);
            
        if (updateError) throw updateError;
        
        res.json({ success: true, message: 'Pedido de saque registado com sucesso!' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// GET admin - list all withdrawals
app.get('/api/referrals/admin/withdrawals', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('referral_withdrawals')
            .select('*')
            .order('created_at', { ascending: false });
            
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// PUT admin - update withdrawal status (Pago or Cancelado)
app.put('/api/referrals/admin/withdrawals/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body; // 'Pago' or 'Cancelado'
        
        if (status !== 'Pago' && status !== 'Cancelado') {
            return res.status(400).json({ error: 'Estado inválido.' });
        }
        
        // 1. Fetch current withdrawal request
        const { data: withdrawal, error: fetchError } = await supabase
            .from('referral_withdrawals')
            .select('*')
            .eq('id', id)
            .single();
            
        if (fetchError || !withdrawal) {
            return res.status(404).json({ error: 'Pedido de saque não encontrado.' });
        }
        
        if (withdrawal.status !== 'Pendente') {
            return res.status(400).json({ error: 'Este saque já foi processado.' });
        }
        
        // 2. If Pago, update status and increment referrals.total_withdrawn
        if (status === 'Pago') {
            const { error: updateWithdrawalError } = await supabase
                .from('referral_withdrawals')
                .update({ status: 'Pago' })
                .eq('id', id);
                
            if (updateWithdrawalError) throw updateWithdrawalError;
            
            // Increment total_withdrawn
            const { data: referrer, error: refError } = await supabase
                .from('referrals')
                .select('*')
                .eq('user_id', withdrawal.user_id)
                .single();
                
            if (!refError && referrer) {
                const newTotalWithdrawn = Number(referrer.total_withdrawn) + Number(withdrawal.amount);
                await supabase
                    .from('referrals')
                    .update({ total_withdrawn: newTotalWithdrawn })
                    .eq('id', referrer.id);
            }
        } 
        // 3. If Cancelado, refund referrals.balance
        else if (status === 'Cancelado') {
            const { error: updateWithdrawalError } = await supabase
                .from('referral_withdrawals')
                .update({ status: 'Cancelado' })
                .eq('id', id);
                
            if (updateWithdrawalError) throw updateWithdrawalError;
            
            const { data: referrer, error: refError } = await supabase
                .from('referrals')
                .select('*')
                .eq('user_id', withdrawal.user_id)
                .single();
                
            if (!refError && referrer) {
                const newBalance = Number(referrer.balance) + Number(withdrawal.amount);
                await supabase
                    .from('referrals')
                    .update({ balance: newBalance })
                    .eq('id', referrer.id);
            }
        }
        
        res.json({ success: true, message: `Pedido de saque marcado como ${status}!` });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// POST /api/users/heartbeat - Atualizar última atividade do utilizador
app.post('/api/users/heartbeat', async (req, res) => {
    try {
        const { user_id, user_email } = req.body;
        if (!user_id && !user_email) return res.status(400).json({ error: 'Informação do utilizador obrigatória.' });

        const now = new Date().toISOString();
        if (user_id) {
            await supabase.from('referrals').update({ last_seen_at: now }).eq('user_id', user_id);
        } else if (user_email) {
            await supabase.from('referrals').update({ last_seen_at: now }).eq('user_email', user_email);
        }
        res.json({ success: true, timestamp: now });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/users/admin - Listar contas criadas e estado de acesso
app.get('/api/users/admin', async (req, res) => {
    try {
        const { data: refUsers } = await supabase
            .from('referrals')
            .select('*')
            .order('created_at', { ascending: false });

        const { data: orders } = await supabase
            .from('orders')
            .select('customer_name, customer_phone, customer_email, created_at, user_id')
            .order('created_at', { ascending: false });

        const userMap = new Map();

        if (refUsers && Array.isArray(refUsers)) {
            refUsers.forEach(u => {
                const key = u.user_email || u.user_id;
                const rawName = u.user_name || (u.user_email ? u.user_email.split('@')[0] : 'Cliente');
                const phoneFromTag = rawName.includes('#TEL:') ? rawName.split('#TEL:')[1].trim() : '';
                const cleanName = rawName.split('#TEL:')[0].trim();
                userMap.set(key, {
                    id: u.user_id,
                    name: cleanName,
                    email: u.user_email || 'Sem email',
                    phone: phoneFromTag || u.user_phone || 'Sem telefone',
                    created_at: u.created_at,
                    last_seen_at: u.last_seen_at || u.created_at,
                    referral_code: u.referral_code || 'N/A',
                    balance: u.balance || 0,
                    order_count: 0
                });
            });
        }

        if (orders && Array.isArray(orders)) {
            orders.forEach(o => {
                const key = o.customer_email || o.user_id || o.customer_name;
                if (!userMap.has(key)) {
                    userMap.set(key, {
                        id: o.user_id || `order-${o.customer_name}`,
                        name: o.customer_name || 'Cliente',
                        email: o.customer_email || 'N/A',
                        phone: o.customer_phone || 'N/A',
                        created_at: o.created_at,
                        last_seen_at: o.created_at,
                        referral_code: 'N/A',
                        balance: 0,
                        order_count: 1
                    });
                } else {
                    const existing = userMap.get(key);
                    existing.order_count += 1;
                    if (new Date(o.created_at) > new Date(existing.last_seen_at)) {
                        existing.last_seen_at = o.created_at;
                    }
                    if ((!existing.phone || existing.phone === 'Sem telefone') && o.customer_phone) {
                        existing.phone = o.customer_phone;
                    }
                }
            });
        }

        const userList = Array.from(userMap.values()).map(u => {
            const tenMinsAgo = new Date(Date.now() - 10 * 60 * 1000);
            const isOnline = new Date(u.last_seen_at) > tenMinsAgo;
            return {
                ...u,
                is_online: isOnline
            };
        });

        res.json(userList);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── FINANCIAL ENTRIES & REVENUE MANAGEMENT ─────────────────────────────────
// Helpers (FINANCE_FILE, readLocalFinanceEntries, writeLocalFinanceEntries, recordFinancialRevenue)
// are defined above in the server initialization.


// GET all financial entries with optional filters & computed summary
app.get('/api/financial-entries', async (req, res) => {
    try {
        let entries = [];
        // Try Supabase first
        const { data, error } = await supabase
            .from('financial_entries')
            .select('*')
            .order('entry_date', { ascending: false });

        if (!error && data) {
            entries = data;
        } else {
            // Fallback to local storage
            entries = readLocalFinanceEntries();
        }

        const { type, category, payment_method, period, startDate, endDate } = req.query;

        let filtered = entries.map(e => ({
            ...e,
            id: Number(e.id),
            amount: Number(e.amount) || 0,
            created_at: e.created_at || new Date().toISOString()
        }));

        // Date / Period filter
        const now = new Date();
        if (period === 'today') {
            const todayStr = now.toISOString().slice(0, 10);
            filtered = filtered.filter(e => e.entry_date === todayStr);
        } else if (period === 'week') {
            const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
            filtered = filtered.filter(e => new Date(e.entry_date) >= oneWeekAgo);
        } else if (period === 'month') {
            const currentMonth = now.toISOString().slice(0, 7); // YYYY-MM
            filtered = filtered.filter(e => e.entry_date && e.entry_date.startsWith(currentMonth));
        } else if (startDate || endDate) {
            if (startDate) filtered = filtered.filter(e => e.entry_date >= startDate);
            if (endDate) filtered = filtered.filter(e => e.entry_date <= endDate);
        }

        // Type filter (receita, despesa, investimento, retirada)
        if (type && type !== 'all') {
            filtered = filtered.filter(e => (e.type || '').toLowerCase() === type.toLowerCase());
        }

        // Category filter
        if (category && category !== 'all') {
            filtered = filtered.filter(e => (e.category || '').toLowerCase() === category.toLowerCase());
        }

        // Payment method filter
        if (payment_method && payment_method !== 'all') {
            filtered = filtered.filter(e => (e.payment_method || '').toLowerCase() === payment_method.toLowerCase());
        }

        // Sort descending by date
        filtered.sort((a, b) => new Date(b.entry_date || b.created_at) - new Date(a.entry_date || a.created_at));

        // Compute summary metrics
        let total_revenue = 0;       // Receitas
        let total_expenses = 0;      // Despesas
        let total_investments = 0;   // Investimentos
        let total_withdrawals = 0;   // Retiradas

        filtered.forEach(e => {
            const t = (e.type || '').toLowerCase();
            const amt = Number(e.amount) || 0;
            if (t === 'receita') total_revenue += amt;
            else if (t === 'despesa') total_expenses += amt;
            else if (t === 'investimento') total_investments += amt;
            else if (t === 'retirada') total_withdrawals += amt;
        });

        const net_profit = total_revenue - total_expenses;
        const current_balance = (total_revenue + total_investments) - (total_expenses + total_withdrawals);

        res.json({
            entries: filtered,
            summary: {
                total_revenue,
                total_expenses,
                total_investments,
                total_withdrawals,
                net_profit,
                current_balance,
                total_count: filtered.length
            }
        });
    } catch (err) {
        console.error('Error fetching financial entries:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST new financial entry
app.post('/api/financial-entries', async (req, res) => {
    try {
        const { type, description, amount, category, payment_method, entry_date, notes } = req.body;

        const numAmount = parseFloat(amount);
        if (isNaN(numAmount) || numAmount < 0) {
            return res.status(400).json({ error: 'O valor deve ser um número positivo válido.' });
        }

        const validDesc = (description && description.trim()) ? description.trim() : (category || 'Lançamento Manual');

        const newEntry = {
            type: (type || 'receita').toLowerCase(),
            description: validDesc,
            amount: numAmount,
            category: category || 'Geral',
            payment_method: payment_method || 'Dinheiro',
            entry_date: entry_date || new Date().toISOString().slice(0, 10),
            notes: notes || '',
            created_at: new Date().toISOString()
        };

        // Try Supabase insert
        const { data, error } = await supabase
            .from('financial_entries')
            .insert([newEntry])
            .select()
            .single();

        if (!error && data) {
            return res.status(201).json(data);
        }

        // Local fallback
        const localList = readLocalFinanceEntries();
        const localEntry = {
            id: Date.now(),
            ...newEntry
        };
        localList.unshift(localEntry);
        writeLocalFinanceEntries(localList);

        res.status(201).json(localEntry);
    } catch (err) {
        console.error('Error creating financial entry:', err);
        res.status(500).json({ error: err.message });
    }
});

// PUT update financial entry
app.put('/api/financial-entries/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { type, description, amount, category, payment_method, entry_date, notes } = req.body;

        const updates = {};
        if (type !== undefined) updates.type = String(type).toLowerCase();
        if (description !== undefined) updates.description = String(description).trim();
        if (amount !== undefined) updates.amount = Number(amount);
        if (category !== undefined) updates.category = category;
        if (payment_method !== undefined) updates.payment_method = payment_method;
        if (entry_date !== undefined) updates.entry_date = entry_date;
        if (notes !== undefined) updates.notes = notes;

        // Try Supabase update
        const { data, error } = await supabase
            .from('financial_entries')
            .update(updates)
            .eq('id', id)
            .select()
            .single();

        if (!error && data) {
            return res.json(data);
        }

        // Local fallback
        const localList = readLocalFinanceEntries();
        const idx = localList.findIndex(e => String(e.id) === String(id));
        if (idx !== -1) {
            localList[idx] = { ...localList[idx], ...updates };
            writeLocalFinanceEntries(localList);
            return res.json(localList[idx]);
        }

        res.status(404).json({ error: 'Lançamento não encontrado.' });
    } catch (err) {
        console.error('Error updating financial entry:', err);
        res.status(500).json({ error: err.message });
    }
});

// DELETE financial entry
app.delete('/api/financial-entries/:id', async (req, res) => {
    try {
        const { id } = req.params;

        // Try Supabase delete
        const { error } = await supabase
            .from('financial_entries')
            .delete()
            .eq('id', id);

        // Also clean from local file
        const localList = readLocalFinanceEntries();
        const filtered = localList.filter(e => String(e.id) !== String(id));
        writeLocalFinanceEntries(filtered);

        res.json({ success: true, id });
    } catch (err) {
        console.error('Error deleting financial entry:', err);
        res.status(500).json({ error: err.message });
    }
});

// SYNC batch financial entries from persistent client storage
app.post('/api/financial-entries/sync', (req, res) => {
    try {
        const { entries } = req.body;
        if (!Array.isArray(entries)) {
            return res.status(400).json({ error: 'Array de lançamentos esperado.' });
        }

        const existing = readLocalFinanceEntries();
        const map = new Map();
        existing.forEach(e => map.set(String(e.id), e));
        entries.forEach(e => {
            if (e && e.id) map.set(String(e.id), e);
        });

        const merged = Array.from(map.values()).sort((a, b) => new Date(b.entry_date || b.created_at) - new Date(a.entry_date || a.created_at));
        writeLocalFinanceEntries(merged);

        res.json({ success: true, count: merged.length });
    } catch (err) {
        console.error('Error syncing financial entries:', err);
        res.status(500).json({ error: err.message });
    }
});
// Fallback para loja Tchapo Tchapo
app.get('*', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(__dirname, 'tchapo-tchapo', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Backend server running on http://localhost:${PORT}`);
    syncDriversMetaFromSupabase().catch(e => console.error('Driver sync startup error:', e));

    // 24/7 Anti-Sleep Keep-Alive Pinger (every 4 minutes via external edge)
    const KEEP_ALIVE_URLS = [
        'https://tchapotchapo.com/api/ping',
        'https://www.tchapotchapo.com/api/ping',
        'https://tchapotchapo.store/api/ping',
        'https://tchapo-backend-ywdr.onrender.com/api/ping'
    ];
    const runKeepAlivePing = async () => {
        for (const url of KEEP_ALIVE_URLS) {
            try {
                await fetch(url, { headers: { 'User-Agent': 'Tchapo-KeepAlive/1.0' } });
            } catch (_) {}
        }
    };
    setInterval(runKeepAlivePing, 4 * 60 * 1000);
    setTimeout(runKeepAlivePing, 15 * 1000);
});
