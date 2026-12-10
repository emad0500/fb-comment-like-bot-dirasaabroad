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

const RULES_HASH_KEY = process.env.REDIS_RULES_KEY || 'fb_comment_like_only_rules';
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || 'dirasa_like_reply_verify_2026';
const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN;
const GRAPH_API = 'https://graph.facebook.com/v21.0';

const DEFAULT_REPLIES = [
  'أهلاً بك يا {name} 🌟، رابط التفاصيل والشروط مثبت في أول تعليق بالأعلى.',
  '{name} ✨، هتلاقي كافة التفاصيل والشروط في أول تعليق مثبت أعلى المنشور.',
  'تم توضيح التفاصيل الكاملة والشروط يا {name} 📌، هتلاقي الرابط في أول تعليق مثبت.',
  '{name} 🎯، رابط الشروط والتفاصيل موجود في أول تعليق مثبت بالمنشور.',
  'للاطلاع على التفاصيل والشروط كاملة يا {name} 🚀، ستجد الرابط في أول تعليق مثبت بالأعلى.'
];

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);
}

function extractFirstName(fullName) {
  const clean = String(fullName || '').trim();
  if (!clean) return 'صديقنا';
  const firstPart = clean.split(/\s+/)[0];
  return firstPart || 'صديقنا';
}

function extractTargetIds(input) {
  const clean = String(input || '').trim();
  if (!clean) return [];

  const ids = new Set();

  const pairMatch = clean.match(/\b(\d+)_(\d+)\b/);
  if (pairMatch) {
    ids.add(`${pairMatch[1]}_${pairMatch[2]}`);
    ids.add(pairMatch[2]);
    return Array.from(ids);
  }

  const urlPatterns = [
    /\/reel\/(\d+)/,
    /\/videos\/(\d+)/,
    /\/posts\/(\d+)/,
    /story_fbid=(\d+)/,
    /[?&]v=(\d+)/,
    /[?&]fbid=(\d+)/
  ];

  for (const regex of urlPatterns) {
    const m = clean.match(regex);
    if (m && m[1]) {
      ids.add(m[1]);
      return Array.from(ids);
    }
  }

  const digitsOnly = clean.match(/^\d+$/);
  if (digitsOnly) {
    ids.add(digitsOnly[0]);
    return Array.from(ids);
  }

  return [clean.split('?')[0].replace(/\/$/, '')];
}

function getComparableIncomingSet(incomingIds) {
  const allowed = new Set();
  for (const raw of incomingIds || []) {
    const s = String(raw || '').trim();
    if (!s) continue;
    allowed.add(s);
    if (s.includes('_')) {
      const parts = s.split('_');
      if (parts[1]) allowed.add(parts[1]);
    }
  }
  return allowed;
}

function buildPersonalizedReply(customLines, commenterName) {
  const pool = Array.isArray(customLines) && customLines.length > 0
    ? customLines
    : DEFAULT_REPLIES;
  const idx = Math.floor(Math.random() * pool.length);
  const template = pool[idx];
  const firstName = extractFirstName(commenterName);

  if (template.includes('{name}')) {
    return template.replace(/\{name\}/g, firstName);
  }
  return `${firstName} 🌟، ${template}`;
}

app.get('/', (req, res) => {
  res.redirect('/admin');
});

app.get('/admin', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  let rulesHtml = '';
  let statusBanner = '';

  if (req.query.msg === 'added') {
    statusBanner = '<div class="alert success">تم حفظ البوست وإعدادات الرد واللايك بنجاح!</div>';
  } else if (req.query.msg === 'deleted') {
    statusBanner = '<div class="alert danger">تم حذف البوست من القائمة.</div>';
  }

  try {
    const rules = (await redis.hgetall(RULES_HASH_KEY)) || {};
    const entries = Object.entries(rules);

    if (entries.length === 0) {
      rulesHtml = '<p class="empty">لا توجد بوستات مضافة حالياً. أضف أول بوست من الأعلى.</p>';
    } else {
      for (const [id, raw] of entries) {
        const rule = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const lines = Array.isArray(rule.replies) && rule.replies.length > 0
          ? rule.replies
          : DEFAULT_REPLIES;
        const enableLike = rule.like !== false;

        rulesHtml += `
          <div class="rule-card">
            <div class="rule-header">
              <span class="badge">ID: ${escapeHtml(id)}</span>
              <form method="POST" action="/admin/delete" style="margin:0;">
                <input type="hidden" name="postId" value="${escapeHtml(id)}">
                <button type="submit" class="btn-del">حذف</button>
              </form>
            </div>
            <div class="rule-body">
              <p><strong>👍 لايك تلقائي على الكومنت:</strong> ${enableLike ? 'مفعّل' : 'متوقف'}</p>
              <p><strong>💬 جمل الرد العشوائي (${lines.length} جمل):</strong></p>
              <ul>${lines.map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul>
            </div>
          </div>
        `;
      }
    }
  } catch (err) {
    console.error('REDIS_GET_ERROR:', err.message);
    rulesHtml = `<div class="alert danger">خطأ في الاتصال بقاعدة البيانات: ${escapeHtml(err.message)}</div>`;
  }

  const defaultTextareaValue = DEFAULT_REPLIES.join('\n');

  res.send(`
    <!DOCTYPE html>
    <html dir="rtl" lang="ar">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>لوحة تحكم الرد واللايك على الكومنتات</title>
      <style>
        body { font-family: Tahoma, Arial, sans-serif; background: #f0f2f5; margin: 0; padding: 20px; color: #1c1e21; }
        .container { max-width: 680px; margin: auto; background: #fff; padding: 24px; border-radius: 12px; box-shadow: 0 2px 12px rgba(0,0,0,0.08); }
        h2 { text-align: center; margin-top: 0; color: #0866ff; }
        label { display: block; margin-top: 14px; font-weight: bold; font-size: 14px; }
        input[type="text"], textarea { width: 100%; padding: 11px; margin-top: 6px; border: 1px solid #ccd0d5; border-radius: 8px; box-sizing: border-box; font-size: 14px; }
        .hint { font-size: 12px; color: #65676b; margin-top: 4px; }
        .checkbox-row { display: flex; align-items: center; gap: 8px; margin-top: 14px; font-size: 14px; font-weight: bold; }
        .checkbox-row input { width: auto; margin: 0; }
        .btn-save { width: 100%; margin-top: 18px; padding: 12px; background: #0866ff; color: #fff; border: none; border-radius: 8px; font-size: 16px; font-weight: bold; cursor: pointer; }
        .btn-save:hover { background: #0055d4; }
        .rule-card { border: 1px solid #e4e6eb; border-radius: 8px; padding: 14px; margin-top: 12px; background: #f7f8fa; }
        .rule-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #e4e6eb; padding-bottom: 8px; margin-bottom: 8px; }
        .badge { background: #e7f3ff; color: #0866ff; padding: 4px 10px; border-radius: 6px; font-weight: bold; font-family: monospace; font-size: 13px; }
        .btn-del { background: #fa383e; color: #fff; border: none; padding: 5px 12px; border-radius: 6px; cursor: pointer; font-size: 12px; }
        .rule-body p { margin: 6px 0; line-height: 1.6; font-size: 14px; }
        .rule-body ul { margin: 6px 0 0 0; padding-right: 20px; line-height: 1.7; font-size: 13.5px; }
        .alert { padding: 10px; border-radius: 8px; margin-bottom: 15px; text-align: center; font-weight: bold; }
        .success { background: #d4edda; color: #155724; }
        .danger { background: #f8d7da; color: #721c24; }
        .empty { text-align: center; color: #65676b; padding: 20px; }
      </style>
    </head>
    <body>
      <div class="container">
        <h2>إدارة الرد واللايك على الكومنتات 👍💬</h2>
        ${statusBanner}
        <form method="POST" action="/admin/add">
          <label>رابط البوست / الريلز أو الـ ID:</label>
          <input type="text" name="postId" required placeholder="مثال: https://www.facebook.com/reel/123456789 أو الرقم فقط">

          <label>جمل الرد العشوائي على الكومنت (استخدم {name} لوضع الاسم الأول تلقائياً):</label>
          <textarea name="replies" rows="6" required>${escapeHtml(defaultTextareaValue)}</textarea>
          <div class="hint">كل سطر يمثل جملة؛ يتم اختيار جملة عشوائياً في كل رد وكتابة الاسم الأول للمعلّق مكان {name}.</div>

          <label class="checkbox-row">
            <input type="checkbox" name="like" value="1" checked>
            <span>عمل لايك تلقائي على الكومنت أيضاً</span>
          </label>

          <button type="submit" class="btn-save">حفظ وتفعيل البوست</button>
        </form>

        <hr style="margin: 25px 0; border: 0; border-top: 1px solid #e4e6eb;">
        <h3>البوستات المحفوظة والمفعّلة حالياً:</h3>
        ${rulesHtml}
      </div>
    </body>
    </html>
  `);
});

app.post('/admin/add', async (req, res) => {
  try {
    const { postId, replies, like } = req.body;
    const rawInput = String(postId || '').trim();
    const targetIds = extractTargetIds(rawInput);
    const primaryId = targetIds[0] || rawInput;

    const lines = String(replies || '')
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);

    if (!primaryId || lines.length === 0) {
      return res.status(400).send('يرجى إدخال معرف البوست وجملة رد واحدة على الأقل.');
    }

    await redis.hset(RULES_HASH_KEY, {
      [primaryId]: JSON.stringify({
        replies: lines,
        ids: targetIds,
        like: like === '1' || like === 'true' || like === true
      })
    });

    console.log('SAVED_NEW_RULE:', primaryId, 'IDS:', JSON.stringify(targetIds));
    res.redirect('/admin?msg=added');
  } catch (err) {
    console.error('REDIS_ADD_ERROR:', err.message);
    res.status(500).send('خطأ في الحفظ: ' + err.message);
  }
});

app.post('/admin/delete', async (req, res) => {
  try {
    const { postId } = req.body;
    if (postId) {
      await redis.hdel(RULES_HASH_KEY, postId);
      console.log('DELETED_RULE:', postId);
    }
    res.redirect('/admin?msg=deleted');
  } catch (err) {
    console.error('REDIS_DELETE_ERROR:', err.message);
    res.status(500).send('خطأ في الحذف: ' + err.message);
  }
});

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('WEBHOOK_VERIFIED');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  try {
    const body = req.body;
    if (body.object !== 'page') {
      return res.sendStatus(404);
    }

    for (const entry of body.entry || []) {
      const pageId = String(entry.id);

      for (const change of entry.changes || []) {
        if (
          change.field === 'feed' &&
          change.value?.item === 'comment' &&
          change.value?.verb === 'add'
        ) {
          const val = change.value;
          const commentId = val.comment_id;
          const senderId = String(val.from?.id || '');
          const commenterName = val.from?.name || '';

          if (!commentId || senderId === pageId) continue;
          if (val.parent_id && val.parent_id !== val.post_id) continue;

          const incomingIds = [
            val.post_id,
            val.video_id,
            val.photo_id,
            val.parent_id
          ]
            .filter(Boolean)
            .map(String);

          console.log('INCOMING_IDS:', JSON.stringify(incomingIds), 'COMMENT_ID:', commentId, 'NAME:', commenterName);
          await processCommentAction(commentId, incomingIds, commenterName);
        }
      }
    }

    return res.status(200).send('EVENT_RECEIVED');
  } catch (err) {
    console.error('WEBHOOK_ERROR:', err.message);
    return res.status(200).send('EVENT_RECEIVED');
  }
});

async function processCommentAction(commentId, incomingIds, commenterName) {
  try {
    const rules = (await redis.hgetall(RULES_HASH_KEY)) || {};
    const keys = Object.keys(rules);
    console.log('SAVED_KEYS:', JSON.stringify(keys));
    if (keys.length === 0) return;

    const allowedIncoming = getComparableIncomingSet(incomingIds);

    const matchedKey = keys.find(savedId => {
      const rawRule = rules[savedId];
      const parsed = typeof rawRule === 'string' ? JSON.parse(rawRule) : (rawRule || {});
      const ruleIds = Array.isArray(parsed.ids) && parsed.ids.length > 0 ? parsed.ids : [savedId];
      return ruleIds.some(id => allowedIncoming.has(String(id).trim()));
    });

    console.log('MATCHED_KEY:', matchedKey || 'NONE');
    if (!matchedKey) return;

    const rule = typeof rules[matchedKey] === 'string'
      ? JSON.parse(rules[matchedKey])
      : rules[matchedKey];

    const enableLike = rule.like !== false;
    const replyText = buildPersonalizedReply(rule.replies, commenterName);

    if (!PAGE_ACCESS_TOKEN) {
      console.error('MISSING_PAGE_ACCESS_TOKEN');
      return;
    }

    if (enableLike) {
      try {
        await axios.post(
          `${GRAPH_API}/${commentId}/likes`,
          {},
          { params: { access_token: PAGE_ACCESS_TOKEN } }
        );
        console.log('LIKE_SENT_SUCCESS:', commentId);
      } catch (likeErr) {
        console.error('LIKE_API_ERROR:', JSON.stringify(likeErr.response?.data || likeErr.message));
      }
    }

    if (replyText) {
      try {
        await axios.post(
          `${GRAPH_API}/${commentId}/comments`,
          { message: replyText },
          { params: { access_token: PAGE_ACCESS_TOKEN } }
        );
        console.log('REPLY_SENT_SUCCESS:', commentId);
      } catch (replyErr) {
        console.error('REPLY_API_ERROR:', JSON.stringify(replyErr.response?.data || replyErr.message));
      }
    }
  } catch (err) {
    console.error('PROCESS_ACTION_ERROR:', JSON.stringify(err.response?.data || err.message));
  }
}

module.exports = app;
