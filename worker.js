import html from './index.html';

const MAX_COMMENTS = 50;
const MAX_LENGTH = 280;
const RATE_LIMIT_MS = 120_000;
const COMMENT_TTL_SECONDS = 30 * 24 * 60 * 60;
const CENSOR_ENDPOINT = 'https://www.purgomalum.com/service/json';
const MAINTENANCE_DURATION_MS = 10 * 60 * 1000;
const MAINTENANCE_START_KEY = 'maintenance:started';
const CENSOR_MIGRATION_KEY = 'migration:censor-v1';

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

function maintenancePage(until) {
  const backAt = new Date(until).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short'
  });

  return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Maintenance — samulige.space</title>
  <style>
    body {
      font-family: 'JetBrains Mono', monospace;
      background: #1e1e1e;
      color: #d4d4d4;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 1rem;
      text-align: center;
    }
    h1 { font-size: 1.5rem; }
    p { opacity: 0.7; line-height: 1.5; }
  </style>
</head>
<body>
  <h1>brief maintenance</h1>
  <p>ppl are posting illegal content lemme add a censor</p>
  <p>back around ${backAt}</p>
</body>
</html>`, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const maintenance = await maintenanceCheck(env);
    if (maintenance) return maintenance;

    if (url.pathname === '/api/comments') {
      if (request.method === 'GET') return listComments(env);
      if (request.method === 'POST') return addComment(request, env);
      return json({ error: 'Method not allowed' }, 405);
    }

    return page();
  }
};

async function maintenanceCheck(env) {
  if (!env.COMMENTS) return null;

  let started = Number(await env.COMMENTS.get(MAINTENANCE_START_KEY));

  if (!started) {
    started = Date.now();
    await env.COMMENTS.put(MAINTENANCE_START_KEY, String(started));
  }

  const until = started + MAINTENANCE_DURATION_MS;

  if (Date.now() >= until) {
    return null;
  }

  await censorExistingComments(env);
  return maintenancePage(until);
}

async function censorExistingComments(env) {
  if (await env.COMMENTS.get(CENSOR_MIGRATION_KEY)) return;

  const { keys } = await env.COMMENTS.list({
    prefix: 'comment:',
    limit: 1000
  });

  for (const key of keys) {
    const comment = await env.COMMENTS.get(key.name, 'json');
    if (!comment || typeof comment.text !== 'string') continue;

    const censored = await censorText(comment.text);
    if (censored === comment.text) continue;

    await env.COMMENTS.put(
      key.name,
      JSON.stringify({ ...comment, text: censored }),
      { expirationTtl: COMMENT_TTL_SECONDS }
    );
  }

  await env.COMMENTS.put(CENSOR_MIGRATION_KEY, '1', {
    expirationTtl: 86400
  });
}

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

  comments.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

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

  let censoredText;
  try {
    censoredText = await censorText(text);
  } catch (_) {
    return json({ error: 'Could not censor comment right now' }, 503);
  }

  const id = `${now}-${crypto.randomUUID().slice(0, 8)}`;
  const comment = {
    id,
    text: censoredText,
    createdAt: new Date(now).toISOString()
  };

  await env.COMMENTS.put(`comment:${id}`, JSON.stringify(comment), {
    expirationTtl: COMMENT_TTL_SECONDS
  });

  await pruneComments(env);

  return json(comment, 201);
}

async function pruneComments(env) {
  const { keys } = await env.COMMENTS.list({
    prefix: 'comment:',
    limit: 1000
  });

  if (keys.length <= MAX_COMMENTS) return;

  const stale = keys.slice(0, keys.length - MAX_COMMENTS);
  await Promise.all(stale.map((key) => env.COMMENTS.delete(key.name)));
}

async function censorText(text) {
  const url = new URL(CENSOR_ENDPOINT);
  url.searchParams.set('text', text);

  const response = await fetch(url);
  if (!response.ok) throw new Error('Censor request failed');

  const data = await response.json();
  if (typeof data.result !== 'string') {
    throw new Error(data.error || 'Invalid censor response');
  }

  return data.result;
}
