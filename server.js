const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const { Client, LocalAuth } = require('whatsapp-web.js');
const http = require('http');
const WebSocket = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(cors());
app.use(bodyParser.json());
app.use(express.static('.'));

let qrCodeData = '';
let waStatus = 'Disconnected';

// Runtime config (can be updated from Admin Panel or env)
let runtimeConfig = {
    fbPageToken: process.env.FB_PAGE_TOKEN || '',
    fbVerifyToken: process.env.FB_VERIFY_TOKEN || 'MY_CUSTOM_VERIFY_TOKEN',
    aiApiKey: process.env.AI_API_KEY || '',
    waPrompt: 'You are a helpful sales assistant for WhatsApp customers. Convince politely and collect Name, Phone, Product, Address, and Price to confirm order.',
    fbPrompt: 'You are a helpful sales assistant for Facebook Messenger customers. Convince politely and collect Name, Phone, Product, Address, and Price to confirm order.',
    waWebsite: '',
    fbWebsite: '',
    websites: []
};

// WhatsApp Web Client Initialization
const waClient = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        headless: true,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu'
        ]
    }
});

waClient.on('qr', (qr) => {
    qrCodeData = qr;
    waStatus = 'Scan Required';
    broadcast({ type: 'WA_QR', qr: qr });
});

waClient.on('ready', () => {
    waStatus = 'Connected';
    qrCodeData = '';
    broadcast({ type: 'WA_STATUS', status: 'Connected' });
    console.log('WhatsApp Web Client is ready!');
});

waClient.on('disconnected', () => {
    waStatus = 'Disconnected';
    qrCodeData = '';
    broadcast({ type: 'WA_STATUS', status: 'Disconnected' });
});

waClient.on('message', async (msg) => {
    if (msg.fromMe) return;
    const chatData = {
        id: msg.id._serialized || Date.now().toString(),
        platform: 'whatsapp',
        sender: msg.from,
        senderName: msg._data?.notifyName || msg.from,
        text: msg.body || '',
        timestamp: new Date().toISOString()
    };
    broadcast({ type: 'NEW_MESSAGE', data: chatData });
});

waClient.initialize().catch(err => {
    console.error('WhatsApp init error:', err.message);
});

function broadcast(data) {
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(data));
        }
    });
}

// Get or update runtime config from Admin Panel
app.get('/api/config', (req, res) => {
    res.json({
        waStatus,
        qr: qrCodeData,
        config: {
            ...runtimeConfig,
            aiApiKey: runtimeConfig.aiApiKey ? '********' : ''
        }
    });
});

app.post('/api/config', (req, res) => {
    const incoming = req.body || {};
    if (incoming.aiApiKey && incoming.aiApiKey !== '********') {
        runtimeConfig.aiApiKey = incoming.aiApiKey;
    }
    const safeKeys = ['fbPageToken', 'fbVerifyToken', 'waPrompt', 'fbPrompt', 'waWebsite', 'fbWebsite', 'websites'];
    safeKeys.forEach(k => {
        if (incoming[k] !== undefined) {
            runtimeConfig[k] = incoming[k];
        }
    });
    res.json({ success: true });
});

// WhatsApp Connection API Endpoint
app.get('/api/whatsapp/status', (req, res) => {
    res.json({ status: waStatus, qr: qrCodeData });
});

// Facebook Messenger Webhook Verification
app.get('/api/facebook/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode && token) {
        if (mode === 'subscribe' && token === runtimeConfig.fbVerifyToken) {
            res.status(200).send(challenge);
        } else {
            res.sendStatus(403);
        }
    } else {
        res.sendStatus(400);
    }
});

// Facebook Messenger Incoming Messages
app.post('/api/facebook/webhook', (req, res) => {
    const body = req.body;
    if (body.object === 'page') {
        (body.entry || []).forEach(entry => {
            (entry.messaging || []).forEach(webhook_event => {
                const sender_psid = webhook_event.sender && webhook_event.sender.id;
                if (sender_psid && webhook_event.message && webhook_event.message.text) {
                    const chatData = {
                        id: webhook_event.message.mid || Date.now().toString(),
                        platform: 'facebook',
                        sender: sender_psid,
                        senderName: `FB User (${sender_psid})`,
                        text: webhook_event.message.text,
                        timestamp: new Date().toISOString()
                    };
                    broadcast({ type: 'NEW_MESSAGE', data: chatData });
                }
            });
        });
        res.status(200).send('EVENT_RECEIVED');
    } else {
        res.sendStatus(404);
    }
});

// Send Message Endpoint (From Dashboard)
app.post('/api/send-message', async (req, res) => {
    const { platform, recipient, message } = req.body;
    if (!platform || !recipient || !message) {
        return res.status(400).json({ error: 'platform, recipient, and message are required' });
    }

    try {
        if (platform === 'whatsapp') {
            if (waStatus !== 'Connected') {
                return res.status(400).json({ error: 'WhatsApp is not connected yet' });
            }
            await waClient.sendMessage(recipient, message);
            res.json({ success: true });
        } else if (platform === 'facebook') {
            if (!runtimeConfig.fbPageToken) {
                return res.status(400).json({ error: 'Facebook Page Access Token is missing' });
            }
            const fbRes = await fetch(
                `https://graph.facebook.com/v19.0/me/messages?access_token=${encodeURIComponent(runtimeConfig.fbPageToken)}`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        recipient: { id: recipient },
                        message: { text: message }
                    })
                }
            );
            const result = await fbRes.json();
            if (!fbRes.ok) {
                return res.status(400).json({ error: result.error?.message || 'Facebook send failed' });
            }
            res.json({ success: true, fbResponse: result });
        } else {
            res.status(400).json({ error: 'Unsupported platform' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
