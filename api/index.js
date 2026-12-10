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

// مصفوفة الردود الثلاثة المتنوعة (يتم استبدال {name} تلقائياً بأول اسم لصاحب التعليق)
const REPLY_TEMPLATES = [
  'أهلاً بك يا {name} 👋 كل التفاصيل والرابط المباشر مثبتين في أول تعليق بالمنشور 👇',
  'منورنا يا {name} ✨ هتلاقي كل التفاصيل الكاملة في أول تعليق مثبت 👇',
  'مرحباً {name} 🌟 جميع التفاصيل والمعلومات المطلوبة موجودة في أول تعليق مثبت تحت البوست 👇',
];

function getRandomReply(fullName) {
  const firstName =
    fullName && typeof fullName === 'string' && fullName.trim().length > 0
      ? fullName.trim().split(/\s+/)[0]
      : 'بك';

  const randomTemplate =
    REPLY_TEMPLATES[Math.floor(Math.random() * REPLY_TEMPLATES.length)];

  return randomTemplate.replace('{name}', firstName);
}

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

// 2. استقبال التعليقات والرد التلقائي المباشر بـ 3 جمل متنوعة + الاسم الأول
app.post('/webhook', async (req, res) => {
  const body = req.body;

  if (body.object === 'page') {
    for (const entry of body.entry || []) {
      const pageId = entry.id;

      for (const change of entry.changes || []) {
        if (change.field === 'feed' && change.value && change.value.item === 'comment') {
          const val = change.value;

          // الرد على التعليقات الجديدة فقط وتجاهل تعليقات الصفحة نفسها أو الردود الفرعية
          if (val.verb !== 'add') continue;
          if (val.from && val.from.id === pageId) continue;
          if (val.parent_id && val.parent_id !== val.post_id) continue;

          const commentId = val.comment_id;
          if (!commentId || !PAGE_ACCESS_TOKEN) continue;

          try {
            // منع تكرار الرد على نفس التعليق
            const lockKey = `dirasa:replied:${commentId}`;
            const alreadyReplied = await redis.get(lockKey);
            if (alreadyReplied) continue;

            await redis.set(lockKey, '1', { ex: 86400 * 7 });

            // اختيار رد عشوائي مع أول اسم لصاحب التعليق
            const replyMessage = getRandomReply(val.from?.name);

            // عمل Like للتعليق
            await axios
              .post(
                `https://graph.facebook.com/v21.0/${commentId}/likes`,
                null,
                { params: { access_token: PAGE_ACCESS_TOKEN } }
              )
              .catch((err) => console.error('Like error:', err.response?.data || err.message));

            // إرسال الرد التلقائي على التعليق
            await axios.post(
              `https://graph.facebook.com/v21.0/${commentId}/comments`,
              { message: replyMessage },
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

module.exports = app;
