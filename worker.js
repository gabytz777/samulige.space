import html from './index.html';

const MAX_COMMENTS = 50;
const MAX_LENGTH = 280;
const RATE_LIMIT_MS = 10_000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function page() {
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/comments') {
      if (request.method === 'GET') return listComments(env);
      if (request.method === 'POST') return addComment(request, env);
      return json({ error: 'Method not allowed' }, 405);
    }

    return page();
  }
};

async function listComments(env) {
  if (!env.COMMENTS) {
    return json({ error: 'Comments are not configured' }, 500);
  }

  const { keys } = await env.COMMENTS.list({
    prefix: 'comment:',
    limit: MAX_COMMENTS,
    reverse: true
  });

  const comments = await Promise.all(
    keys.map((key) => env.COMMENTS.get(key.name, 'json'))
  );

  return json(comments.filter(Boolean));
}

async function addComment(request, env) {
  if (!env.COMMENTS) {
    return json({ error: 'Comments are not configured' }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch (_) {
    return json({ error: 'Invalid request' }, 400);
  }

  const text = typeof body.text === 'string' ? body.text.trim() : '';

  if (!text) {
    return json({ error: 'Comment cannot be empty' }, 400);
  }

  if (text.length > MAX_LENGTH) {
    return json({ error: `Max ${MAX_LENGTH} characters` }, 400);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rateKey = `rate:${ip}`;
  const now = Date.now();
  const last = await env.COMMENTS.get(rateKey);

  if (last && now - Number(last) < RATE_LIMIT_MS) {
    return json({ error: 'Slow down a bit' }, 429);
  }

  await env.COMMENTS.put(rateKey, String(now), { expirationTtl: 60 });

  const id = `${now}-${crypto.randomUUID().slice(0, 8)}`;
  const comment = {
    id,
    text,
    createdAt: new Date(now).toISOString()
  };

  await env.COMMENTS.put(`comment:${id}`, JSON.stringify(comment));

  return json(comment, 201);
}
