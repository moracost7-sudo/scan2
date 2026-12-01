// نقطة النهاية: تستقبل صورة صفحة وترجّع النص بتنسيقه (عناوين، فقرات، جداول) كـ JSON
// المزوّد الافتراضي: Gemini (مفتاح مجاني). لو عايز Claude: PROVIDER=claude
const PROVIDER = (process.env.PROVIDER || 'gemini').toLowerCase();

const SYSTEM = `You are a meticulous document transcriber (OCR with layout).
Transcribe the page image EXACTLY as written: do not translate, summarize, correct spelling, or add text. Keep Arabic diacritics and digits as they appear.
Reading order: right-to-left for Arabic text. Merge lines that belong to the same paragraph into one paragraph (no line breaks inside a paragraph).
Preserve structure: headings (level 1-3 by visual prominence), paragraphs, list items (keep their bullet/number inside the text), tables (rows of cell strings), and per-block alignment (start = beginning edge of the text direction, end = opposite edge, center, justify).
Set rtl=true for Arabic/Hebrew blocks, false for Latin blocks. Mark bold/italic/underline runs where visible. Include headers, footers and page numbers as separate paragraphs. For pictures or logos write a short paragraph like "[صورة: وصف قصير]".
If a word is unreadable, write your best reading; never invent content.`;

const JSON_SPEC = `
Answer with JSON only, no markdown fences, exactly this shape:
{"blocks":[{"type":"heading|paragraph|list_item|table","level":1,"rtl":true,"align":"start|center|end|justify","runs":[{"text":"...","bold":false,"italic":false,"underline":false}],"rows":[["cell","cell"]]}]}
"runs" is used for heading/paragraph/list_item; "rows" only for table; "level" only for heading.`;

const TOOL = {
  name: 'transcribe_page',
  description: 'Return the page content as ordered structured blocks.',
  input_schema: {
    type: 'object',
    properties: { blocks: { type: 'array', items: { type: 'object', properties: {
      type: { type: 'string', enum: ['heading', 'paragraph', 'list_item', 'table'] },
      level: { type: 'integer' }, rtl: { type: 'boolean' },
      align: { type: 'string', enum: ['start', 'center', 'end', 'justify'] },
      runs: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, bold: { type: 'boolean' }, italic: { type: 'boolean' }, underline: { type: 'boolean' } }, required: ['text'] } },
      rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
    }, required: ['type'] } } },
    required: ['blocks'],
  },
};

async function viaGemini(image) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { status: 500, error: 'لازم تضبط GEMINI_API_KEY في إعدادات فيرسال.' };
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM + JSON_SPEC }] },
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'image/jpeg', data: image } }, { text: 'Transcribe this page.' }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 16000 },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const st = r.status === 429 ? 429 : [400, 401, 403, 404].includes(r.status) ? 502 : r.status;
    return { status: st, error: j.error?.message || 'خطأ من Gemini' + (r.status === 404 ? ' (راجع GEMINI_MODEL)' : '') };
  }
  const c = j.candidates?.[0];
  if (!c) return { status: 502, error: 'Gemini رفض الصفحة: ' + (j.promptFeedback?.blockReason || 'بدون رد') };
  if (c.finishReason === 'MAX_TOKENS') return { status: 502, error: 'الصفحة طويلة زيادة عن حد الرد.' };
  const text = (c.content?.parts || []).map(p => p.text || '').join('').replace(/^\s*```(?:json)?|```\s*$/g, '').trim();
  try { const o = JSON.parse(text); return { blocks: Array.isArray(o) ? o : o.blocks }; }
  catch { return { status: 502, error: 'رد Gemini مش JSON صالح، أعد المحاولة.' }; }
}

async function viaClaude(image) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { status: 500, error: 'لازم تضبط ANTHROPIC_API_KEY في إعدادات فيرسال.' };
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5', max_tokens: 12000, temperature: 0,
      system: SYSTEM + ' Always answer by calling the transcribe_page tool.',
      tools: [TOOL], tool_choice: { type: 'tool', name: 'transcribe_page' },
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } }, { type: 'text', text: 'Transcribe this page.' }] }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j.error?.message || 'خطأ من الـ API';
    if (/credit balance|billing/i.test(msg)) return { status: 402, error: 'الرصيد خلص.', credit: true };
    return { status: [401, 403].includes(r.status) ? 502 : r.status, error: msg };
  }
  if (j.stop_reason === 'max_tokens') return { status: 502, error: 'الصفحة طويلة زيادة عن حد الرد.' };
  const t = (j.content || []).find(c => c.type === 'tool_use');
  return t ? { blocks: t.input.blocks } : { status: 502, error: 'الرد جه من غير نتيجة.' };
}

const clean = bl => (Array.isArray(bl) ? bl : []).filter(b => b && typeof b === 'object').map(b => {
  if (b.type === 'table') b.rows = (Array.isArray(b.rows) ? b.rows : []).map(r => (Array.isArray(r) ? r : []).map(String));
  else if (!Array.isArray(b.runs)) b.runs = [{ text: String(b.text || '') }];
  return b;
});

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const pw = process.env.APP_PASSWORD;
  if (!pw) return res.status(500).json({ error: 'لازم تضبط APP_PASSWORD في إعدادات فيرسال.' });
  if (req.headers['x-app-password'] !== pw) return res.status(401).json({ error: 'كلمة السر غلط.' });
  const { image } = req.body || {};
  if (!image || typeof image !== 'string' || image.length > 4_000_000)
    return res.status(400).json({ error: 'الصورة ناقصة أو كبيرة زيادة.' });
  try {
    const out = await (PROVIDER === 'claude' ? viaClaude : viaGemini)(image);
    if (out.error) return res.status(out.status).json({ error: out.error, credit: !!out.credit });
    return res.status(200).json({ blocks: clean(out.blocks) });
  } catch (e) {
    return res.status(502).json({ error: 'فشل الاتصال: ' + e.message });
  }
};
