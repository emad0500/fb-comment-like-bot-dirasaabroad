const express = require('express');
const axios = require('axios');
const { Redis } = require('@upstash/redis');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const GLOBAL_CONFIG_KEY = 'dirasa:global_config';

// 1. تحقق فيسبوك من Webhook
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// 2. استقبال التعليقات والرد التلقائي على أي بوست في الصفحة
app.post('/webhook', async (req, res) => {
  const body = req.body;

  if (body.object === 'page') {
    for (const entry of body.entry || []) {
      const pageId = entry.id;

      for (const change of entry.changes || []) {
        if (change.field === 'feed' && change.value && change.value.item === 'comment') {
          const val = change.value;

          // نرد فقط على التعليقات الجديدة (add) ونستبعد تعليقات الصفحة نفسها أو الردود الفرعية
          if (val.verb !== 'add') continue;
          if (val.from && val.from.id === pageId) continue;
          if (val.parent_id && val.parent_id !== val.post_id) continue;

          const commentId = val.comment_id;
          if (!commentId) continue;

          try {
            // منع تكرار الرد على نفس التعليق
            const lockKey = `dirasa:replied:${commentId}`;
            const alreadyReplied = await redis.get(lockKey);
            if (alreadyReplied) continue;

            // قراءة الإعدادات العامة للرد التلقائي
            const config = await redis.get(GLOBAL_CONFIG_KEY);
            if (!config || !config.enabled || !config.replyText) continue;

            await redis.set(lockKey, '1', { ex: 86400 * 7 });

            // عمل Like للتعليق
            await axios.post(
              `https://graph.facebook.com/v21.0/${commentId}/likes`,
              null,
              { params: { access_token: PAGE_ACCESS_TOKEN } }
            ).catch(err => console.error('Like error:', err.response?.data || err.message));

            // إرسال الرد التلقائي على التعليق
            await axios.post(
              `https://graph.facebook.com/v21.0/${commentId}/comments`,
              { message: config.replyText },
              { params: { access_token: PAGE_ACCESS_TOKEN } }
            );
          } catch (error) {
            console.error('Webhook processing error:', error.response?.data || error.message);
          }
        }
      }
    }
    return res.status(200).send('EVENT_RECEIVED');
  }
  return res.sendStatus(404);
});

// 3. لوحة التحكم لضبط رسالة الرد الموحدة وتشغيل/إيقاف البوت
app.get('/admin', async (req, res) => {
  const config = (await redis.get(GLOBAL_CONFIG_KEY)) || {
    enabled: true,
    replyText: 'أهلاً بك! تفاصيل المقال والرابط المباشر موجودة في أول تعليق مثبت بالمنشور 👇'
  };

  res.send(`
    <!DOCTYPE html>
    <html lang="ar" dir="rtl">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>إعدادات الرد واللايك التلقائي - Dirasa Abroad</title>
      <style>
        body { font-family: Tahoma, Arial, sans-serif; background: #f0f2f5; margin: 0; padding: 30px 15px; }
        .card { max-width: 560px; margin: auto; background: #fff; padding: 25px; border-radius: 12px; box-shadow: 0 2px 10px rgba(0,0,0,0.08); }
        h2 { margin-top: 0; color: #1877f2; }
        label { display: block; font-weight: bold; margin: 15px 0 8px; }
        textarea { width: 100%; height: 120px; padding: 12px; border: 1px solid #ccc; border-radius: 8px; font-size: 15px; box-sizing: border-box; font-family: inherit; }
        .toggle { display: flex; align-items: center; gap: 10px; margin: 15px 0; font-size: 16px; }
        button { background: #1877f2; color: #fff; border: none; padding: 12px 24px; border-radius: 8px; font-size: 16px; cursor: pointer; width: 100%; font-weight: bold; }
        button:hover { background: #166fe5; }
        .note { background: #e7f3ff; color: #0c5460; padding: 12px; border-radius: 8px; font-size: 14px; margin-bottom: 15px; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>إعدادات البوت العام - Dirasa Abroad</h2>
        <div class="note">يعمل هذا البوت تلقائياً على <strong>جميع منشورات الصفحة</strong> بدون الحاجة لإضافة Post ID.</div>
        <form method="POST" action="/admin">
          <div class="toggle">
            <input type="checkbox" id="enabled" name="enabled" ${config.enabled ? 'checked' : ''} style="width:20px;height:20px;" />
            <label for="enabled" style="margin:0;">تفعيل اللايك والرد التلقائي على كل المنشورات</label>
          </div>
          <label for="replyText">نص الرد التلقائي الموحد:</label>
          <textarea id="replyText" name="replyText" required>${config.replyText}</textarea>
          <button type="submit">حفظ الإعدادات</button>
        </form>
      </div>
    </body>
    </html>
  `);
});

app.post('/admin', async (req, res) => {
  const enabled = req.body.enabled === 'on';
  const replyText = (req.body.replyText || '').trim();

  await redis.set(GLOBAL_CONFIG_KEY, { enabled, replyText });
  res.redirect('/admin');
});

module.exports = app;
