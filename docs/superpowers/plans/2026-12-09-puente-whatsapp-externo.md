# Puente externo de WhatsApp Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Un bot con el switch de respuesta externa reenvía el texto de WhatsApp Cloud API a una URL y deja que n8n pida el indicador de «escribiendo» y el envío, sin pasar por OpenAI.

**Architecture:** Funciones puras arman el JSON y validan la URL. `handleMetaWebhook` corta antes de `processMessage` cuando `externalBridge === true`. Dos rutas nuevas, con `BRIDGE_API_TOKEN`, buscan el bot por `phoneNumberId` y usan el token de Meta que ya está guardado. El panel solo muestra el switch y la URL.

**Tech Stack:** Node.js, Express, Jest, supertest, Firestore (campos nuevos en el cliente existente).

## Global Constraints

- Spec: `docs/superpowers/specs/2026-12-09-puente-whatsapp-externo-design.md`.
- `externalBridge` solo cuenta encendido cuando es el booleano `true`.
- `externalWebhookUrl` tiene que ser `https`. Apagar el switch no borra la URL.
- Un solo `BRIDGE_API_TOKEN` de entorno. El token de admin no autoriza `/api/whatsapp/typing` ni `/api/whatsapp/send`.
- El token de Meta no se envía a n8n ni se devuelve en un error.
- Solo texto. UltraMsg y `/webhook-own` no cambian.
- No se espera un `reply` de n8n. El `POST` hacia n8n tiene tope de 8 segundos y solo exige 2xx.
- «Escribiendo» se renueva cada 20 segundos y se apaga a los 90 segundos, al fallar el reenvío, o cuando `send` actúa sobre ese `phoneNumberId`.
- Un bot sin el switch sigue entrando a `processMessage`.

## File Structure

| File | Responsibility |
| --- | --- |
| `src/services/externalBridge/contract.js` | URL `https`, cuerpo hacia n8n, validación del body de alta/edición |
| `src/services/externalBridge/forward.js` | `POST` a n8n con timeout |
| `src/services/externalBridge/typingRefresh.js` | Renovador de «escribiendo» por mensaje y corte por número |
| `src/services/externalBridge/routes.js` | `POST /api/whatsapp/typing` y `POST /api/whatsapp/send` |
| `src/middleware/requireBridgeAuth.js` | Bearer de `BRIDGE_API_TOKEN` |
| `src/services/metaWebhook.js` | `pushName` y `timestamp` en cada mensaje extraído |
| `src/controllers/webhookManager.js` | Corte externo dentro de `handleMetaWebhook` |
| `src/app.js` | Validar el switch al crear o editar el bot, y montar las rutas |
| `public/js/app.js` | Switch y campo de URL en el formulario del bot |
| `docker-compose.yml` | Variable `BRIDGE_API_TOKEN` |
| `tests/unit/externalBridge.test.js` | Contrato, forward y typing |
| `tests/unit/metaWebhook.test.js` | Forma nueva del mensaje extraído |
| `tests/unit/webhookManager.test.js` | Corte antes de OpenAI y dedup |
| `tests/http/external-bridge.test.js` | Auth y respuestas de typing/send |
| `tests/http/clients.test.js` | `400` sin URL `https` y `PUT` que no borra la URL |
| `tests/helpers/createTestApp.js` | Stub `getClientByMetaPhoneNumberId` |

---

### Task 1: Contrato del puente y campos del mensaje de Meta

**Files:**
- Create: `src/services/externalBridge/contract.js`
- Create: `tests/unit/externalBridge.test.js`
- Modify: `src/services/metaWebhook.js`
- Modify: `tests/unit/metaWebhook.test.js`

**Interfaces:**
- Consumes: objeto mensaje de `extractMetaInboundMessages` (`id`, `from`, `body`, `phoneNumberId`, `pushName`, `timestamp`)
- Produces:
  - `isHttpsWebhookUrl(value: string) -> boolean`
  - `buildN8nPayload(message) -> { messageId, from, phoneNumberId, text, pushName, timestamp }`
  - `externalBridgeWrite(body) -> { ok: true, body } | { ok: false, error: string }`

- [ ] **Step 1: Write the failing test**

Create `tests/unit/externalBridge.test.js`:

```js
const {
  isHttpsWebhookUrl,
  buildN8nPayload,
  externalBridgeWrite
} = require('../../src/services/externalBridge/contract');

describe('externalBridge contract', () => {
  it('acepta solo URLs https', () => {
    expect(isHttpsWebhookUrl('https://n8n.example/webhook/abc')).toBe(true);
    expect(isHttpsWebhookUrl('http://n8n.example/webhook/abc')).toBe(false);
    expect(isHttpsWebhookUrl('')).toBe(false);
    expect(isHttpsWebhookUrl('no-es-url')).toBe(false);
  });

  it('arma el cuerpo hacia n8n sin recortar el 521', () => {
    expect(buildN8nPayload({
      id: 'wamid.1',
      from: '5216181556489',
      phoneNumberId: '555',
      body: 'hola',
      pushName: 'Ana',
      timestamp: '1733760000'
    })).toEqual({
      messageId: 'wamid.1',
      from: '5216181556489',
      phoneNumberId: '555',
      text: 'hola',
      pushName: 'Ana',
      timestamp: '1733760000'
    });
  });

  it('exige URL https cuando el switch viene encendido', () => {
    expect(externalBridgeWrite({ externalBridge: true }).ok).toBe(false);
    expect(externalBridgeWrite({
      externalBridge: true,
      externalWebhookUrl: 'http://n8n.example/hook'
    }).ok).toBe(false);
    const ok = externalBridgeWrite({
      name: 'Saru',
      externalBridge: true,
      externalWebhookUrl: ' https://n8n.example/hook '
    });
    expect(ok).toEqual({
      ok: true,
      body: {
        name: 'Saru',
        externalBridge: true,
        externalWebhookUrl: 'https://n8n.example/hook'
      }
    });
  });

  it('con el switch apagado no incluye la URL si el body no la trae', () => {
    expect(externalBridgeWrite({ name: 'Saru', externalBridge: false })).toEqual({
      ok: true,
      body: { name: 'Saru', externalBridge: false }
    });
  });

  it('un body sin campos del puente se devuelve igual', () => {
    expect(externalBridgeWrite({ name: 'Saru' })).toEqual({
      ok: true,
      body: { name: 'Saru' }
    });
  });
});
```

In `tests/unit/metaWebhook.test.js`, replace the expected object of `extrae mensajes de texto por phone_number_id` so it also expects `pushName: ''` and `timestamp: ''`. Add this test after it:

```js
it('copia el nombre del contacto y el timestamp', () => {
  const messages = extractMetaInboundMessages({
    entry: [{
      changes: [{
        field: 'messages',
        value: {
          metadata: { phone_number_id: '555', display_phone_number: '52618' },
          contacts: [{ profile: { name: 'Ana' }, wa_id: '52111' }],
          messages: [{
            id: 'm1',
            from: '52111',
            timestamp: '1733760000',
            type: 'text',
            text: { body: 'hola' }
          }]
        }
      }]
    }]
  });
  expect(messages[0].pushName).toBe('Ana');
  expect(messages[0].timestamp).toBe('1733760000');
  expect(messages[0].from).toBe('52111');
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx jest tests/unit/externalBridge.test.js tests/unit/metaWebhook.test.js --no-coverage`

Expected: FAIL. `contract` no existe y el objeto extraído no tiene `pushName` ni `timestamp`.

- [ ] **Step 3: Write the minimal implementation**

Create `src/services/externalBridge/contract.js`:

```js
function isHttpsWebhookUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'https:';
  } catch (error) {
    return false;
  }
}

function buildN8nPayload(message) {
  const source = message || {};
  return {
    messageId: String(source.id || ''),
    from: String(source.from || ''),
    phoneNumberId: String(source.phoneNumberId || ''),
    text: String(source.body || ''),
    pushName: String(source.pushName || ''),
    timestamp: String(source.timestamp || '')
  };
}

function externalBridgeWrite(body) {
  const source = body && typeof body === 'object' ? body : {};
  const hasFlag = Object.prototype.hasOwnProperty.call(source, 'externalBridge');
  const hasUrl = Object.prototype.hasOwnProperty.call(source, 'externalWebhookUrl');
  if (!hasFlag && !hasUrl) return { ok: true, body: source };

  const next = { ...source };
  if (next.externalBridge === true) {
    const url = String(next.externalWebhookUrl || '').trim();
    if (!isHttpsWebhookUrl(url)) {
      return { ok: false, error: 'La respuesta externa requiere una URL https' };
    }
    next.externalBridge = true;
    next.externalWebhookUrl = url;
    return { ok: true, body: next };
  }

  if (hasFlag) next.externalBridge = false;
  if (!hasUrl) delete next.externalWebhookUrl;
  else if (next.externalWebhookUrl && !isHttpsWebhookUrl(String(next.externalWebhookUrl).trim())) {
    return { ok: false, error: 'La URL del webhook debe ser https' };
  } else if (hasUrl) {
    next.externalWebhookUrl = String(next.externalWebhookUrl || '').trim();
  }
  return { ok: true, body: next };
}

module.exports = {
  isHttpsWebhookUrl,
  buildN8nPayload,
  externalBridgeWrite
};
```

In `extractMetaInboundMessages`, before the `for (const message of inbound)` loop, add:

```js
const pushName = String(value.contacts?.[0]?.profile?.name || '');
```

Add `pushName` and `timestamp: String(message.timestamp || '')` to both the text object and the document object.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx jest tests/unit/externalBridge.test.js tests/unit/metaWebhook.test.js --no-coverage`

Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/services/externalBridge/contract.js src/services/metaWebhook.js tests/unit/externalBridge.test.js tests/unit/metaWebhook.test.js
git commit -m "$(cat <<'EOF'
Definir el contrato del puente externo de WhatsApp.

EOF
)"
```

---

### Task 2: Reenvío a n8n y renovador de «escribiendo»

**Files:**
- Create: `src/services/externalBridge/forward.js`
- Create: `src/services/externalBridge/typingRefresh.js`
- Modify: `tests/unit/externalBridge.test.js`
- Modify: `src/controllers/webhookManager.js` (solo construir `this.typingRefresh` y `this.forwardToN8n`)

**Interfaces:**
- Consumes: `buildN8nPayload` no se usa aquí. `forwardToN8n` recibe el cuerpo ya armado.
- Produces:
  - `forwardToN8n({ url, payload, fetchImpl = fetch, timeoutMs = 8000 }) -> Promise<void>`
  - `TypingRefresh.start({ phoneNumberId, messageId, showTyping }) -> () => void`
  - `TypingRefresh.stopMessage(messageId) -> boolean`
  - `TypingRefresh.stopPhone(phoneNumberId) -> boolean`
  - `webhookManager.typingRefresh`, `webhookManager.forwardToN8n`

- [ ] **Step 1: Write the failing tests**

Append to `tests/unit/externalBridge.test.js`:

```js
const { forwardToN8n } = require('../../src/services/externalBridge/forward');
const TypingRefresh = require('../../src/services/externalBridge/typingRefresh');

describe('forwardToN8n', () => {
  it('hace POST JSON y termina cuando n8n responde 2xx', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    await forwardToN8n({
      url: 'https://n8n.example/hook',
      payload: { text: 'hola' },
      fetchImpl
    });
    expect(fetchImpl).toHaveBeenCalledWith('https://n8n.example/hook', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ text: 'hola' })
    }));
  });

  it('lanza si n8n no acepta', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(forwardToN8n({
      url: 'https://n8n.example/hook',
      payload: { text: 'hola' },
      fetchImpl
    })).rejects.toThrow('n8n respondió 500');
  });

  it('aborta al vencer el tiempo', async () => {
    const fetchImpl = jest.fn((url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }));
    await expect(forwardToN8n({
      url: 'https://n8n.example/hook',
      payload: { text: 'hola' },
      fetchImpl,
      timeoutMs: 20
    })).rejects.toThrow('aborted');
  });
});

describe('TypingRefresh', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('muestra typing al empezar, lo renueva a los 20s y lo corta a los 90s', () => {
    const refresh = new TypingRefresh();
    const showTyping = jest.fn().mockResolvedValue({ ok: true });
    refresh.start({ phoneNumberId: '555', messageId: 'm1', showTyping });
    expect(showTyping).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(20000);
    expect(showTyping).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(70000);
    expect(showTyping).toHaveBeenCalledTimes(5);
    jest.advanceTimersByTime(20000);
    expect(showTyping).toHaveBeenCalledTimes(5);
  });

  it('stopPhone corta el renovador de ese número', () => {
    const refresh = new TypingRefresh();
    const showTyping = jest.fn().mockResolvedValue({ ok: true });
    refresh.start({ phoneNumberId: '555', messageId: 'm1', showTyping });
    expect(refresh.stopPhone('555')).toBe(true);
    jest.advanceTimersByTime(20000);
    expect(showTyping).toHaveBeenCalledTimes(1);
  });

  it('un fallo de showTyping no rompe el renovador', async () => {
    const refresh = new TypingRefresh();
    const showTyping = jest.fn().mockRejectedValue(new Error('meta down'));
    refresh.start({ phoneNumberId: '555', messageId: 'm1', showTyping });
    await Promise.resolve();
    jest.advanceTimersByTime(20000);
    expect(showTyping).toHaveBeenCalledTimes(2);
  });
});
```

- [ ] **Step 2: Run the new tests and confirm they fail**

Run: `npx jest tests/unit/externalBridge.test.js --no-coverage`

Expected: FAIL. `forward` y `typingRefresh` no existen.

- [ ] **Step 3: Write the minimal implementation**

Create `src/services/externalBridge/forward.js`:

```js
async function forwardToN8n({ url, payload, fetchImpl = fetch, timeoutMs = 8000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`n8n respondió ${response.status}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { forwardToN8n };
```

Create `src/services/externalBridge/typingRefresh.js`:

```js
const REFRESH_MS = 20000;
const MAX_MS = 90000;

class TypingRefresh {
  constructor() {
    this.timers = new Map();
  }

  start({ phoneNumberId, messageId, showTyping }) {
    this.stopMessage(messageId);
    const tick = () => {
      Promise.resolve()
        .then(() => showTyping())
        .catch((error) => {
          console.error('No se pudo mostrar typing:', error.message);
        });
    };
    tick();
    const interval = setInterval(tick, REFRESH_MS);
    const timeout = setTimeout(() => this.stopMessage(messageId), MAX_MS);
    if (typeof interval.unref === 'function') interval.unref();
    if (typeof timeout.unref === 'function') timeout.unref();
    this.timers.set(messageId, { phoneNumberId, interval, timeout });
    return () => this.stopMessage(messageId);
  }

  stopMessage(messageId) {
    const entry = this.timers.get(messageId);
    if (!entry) return false;
    clearInterval(entry.interval);
    clearTimeout(entry.timeout);
    this.timers.delete(messageId);
    return true;
  }

  stopPhone(phoneNumberId) {
    let stopped = false;
    for (const [messageId, entry] of this.timers.entries()) {
      if (entry.phoneNumberId === phoneNumberId) {
        this.stopMessage(messageId);
        stopped = true;
      }
    }
    return stopped;
  }
}

module.exports = TypingRefresh;
```

Add these requires at the top of `src/controllers/webhookManager.js`, with the other requires:

```js
const { forwardToN8n } = require('../services/externalBridge/forward');
const TypingRefresh = require('../services/externalBridge/typingRefresh');
```

Inside the constructor, after `this.metaWhatsappManager = ...`, assign:

```js
this.forwardToN8n = forwardToN8n;
this.typingRefresh = new TypingRefresh();
```

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx jest tests/unit/externalBridge.test.js tests/unit/webhookManager.test.js --no-coverage`

Expected: PASS. El constructor nuevo no cambia los tests viejos de `WebhookManager`.

- [ ] **Step 5: Commit**

```bash
git add src/services/externalBridge/forward.js src/services/externalBridge/typingRefresh.js src/controllers/webhookManager.js tests/unit/externalBridge.test.js
git commit -m "$(cat <<'EOF'
Reenviar a n8n y renovar el indicador de escribiendo.

EOF
)"
```

---

### Task 3: Rutas de typing y send

**Files:**
- Create: `src/middleware/requireBridgeAuth.js`
- Create: `src/services/externalBridge/routes.js`
- Create: `tests/http/external-bridge.test.js`
- Modify: `src/app.js`
- Modify: `tests/helpers/createTestApp.js`
- Modify: `tests/setup.js` (no fijar `BRIDGE_API_TOKEN`; cada test lo pone y lo restaura)

**Interfaces:**
- Consumes: `firebaseService.getClientByMetaPhoneNumberId(phoneNumberId)`, `metaWhatsappManager.showTyping(messageId, client)`, `metaWhatsappManager.sendMessage(to, text, client)`, `typingRefresh.stopPhone(phoneNumberId)`
- Produces: `requireBridgeAuth(req, res, next)`, `mountExternalBridgeRoutes(app, deps)`

- [ ] **Step 1: Add the firebase stub**

In `createStubDeps`, before `...overrides.firebaseService`, add:

```js
getClientByMetaPhoneNumberId: fnAsync(null),
```

`createStubDeps` hoy no copia claves sueltas del override. En el objeto que regresa, agrega:

```js
externalBridge: overrides.externalBridge || null,
```

Sin eso, `createTestApp({ externalBridge })` no le llega a `createApp` ni a `deps.externalBridge` en el test.

- [ ] **Step 2: Write the failing HTTP tests**

Create `tests/http/external-bridge.test.js`:

```js
const request = require('supertest');
const { createTestApp } = require('../helpers/createTestApp');

const externalClient = {
  id: 'C1',
  externalBridge: true,
  META_PHONE_NUMBER_ID: '555',
  META_ACCESS_TOKEN: 'meta-token-secreto'
};

function bridgeApp(overrides = {}) {
  return createTestApp({
    firebaseService: {
      getClientByMetaPhoneNumberId: jest.fn().mockResolvedValue(externalClient)
    },
    externalBridge: {
      metaWhatsappManager: {
        showTyping: jest.fn().mockResolvedValue({ ok: true }),
        sendMessage: jest.fn().mockResolvedValue({ ok: true })
      },
      typingRefresh: { stopPhone: jest.fn().mockReturnValue(true) }
    },
    ...overrides
  });
}

describe('rutas del puente WhatsApp', () => {
  const previous = process.env.BRIDGE_API_TOKEN;

  afterEach(() => {
    if (previous === undefined) delete process.env.BRIDGE_API_TOKEN;
    else process.env.BRIDGE_API_TOKEN = previous;
  });

  it('503 si no hay BRIDGE_API_TOKEN', async () => {
    delete process.env.BRIDGE_API_TOKEN;
    const { app } = bridgeApp();
    const res = await request(app).post('/api/whatsapp/send').send({});
    expect(res.status).toBe(503);
  });

  it('401 si el bearer no es el del puente', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const { app } = bridgeApp();
    const res = await request(app)
      .post('/api/whatsapp/typing')
      .set('Authorization', 'Bearer test-admin-token')
      .send({ phoneNumberId: '555', messageId: 'wamid.1' });
    expect(res.status).toBe(401);
  });

  it('400 si falta un campo', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const { app } = bridgeApp();
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555' });
    expect(res.status).toBe(400);
  });

  it('404 si el bot no es externo', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const { app } = bridgeApp({
      firebaseService: {
        getClientByMetaPhoneNumberId: jest.fn().mockResolvedValue({
          ...externalClient,
          externalBridge: false
        })
      }
    });
    const res = await request(app)
      .post('/api/whatsapp/typing')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', messageId: 'wamid.1' });
    expect(res.status).toBe(404);
  });

  it('send con texto vacío no llama a Meta y apaga typing', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const { app, deps } = bridgeApp();
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', to: '5216181556489', text: '   ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, sent: false });
    expect(deps.externalBridge.metaWhatsappManager.sendMessage).not.toHaveBeenCalled();
    expect(deps.externalBridge.typingRefresh.stopPhone).toHaveBeenCalledWith('555');
  });

  it('send pasa el teléfono completo y no devuelve el token si Meta falla', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const sendMessage = jest.fn().mockRejectedValue(new Error('falló meta-token-secreto'));
    const { app } = bridgeApp({
      externalBridge: {
        metaWhatsappManager: { showTyping: jest.fn(), sendMessage },
        typingRefresh: { stopPhone: jest.fn() }
      }
    });
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', to: '5216181556489', text: 'hola' });
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('meta-token-secreto');
    expect(sendMessage).toHaveBeenCalledWith('5216181556489', 'hola', externalClient);
  });

  it('typing llama a showTyping', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const { app, deps } = bridgeApp();
    const res = await request(app)
      .post('/api/whatsapp/typing')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', messageId: 'wamid.1' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(deps.externalBridge.metaWhatsappManager.showTyping).toHaveBeenCalledWith('wamid.1', externalClient);
  });
});
```

- [ ] **Step 3: Run the tests and confirm they fail**

Run: `npx jest tests/http/external-bridge.test.js --no-coverage`

Expected: FAIL with 404 porque las rutas no existen.

- [ ] **Step 4: Write the minimal implementation**

Create `src/middleware/requireBridgeAuth.js`:

```js
const crypto = require('crypto');

function tokensMatch(provided, expected) {
  const left = Buffer.from(String(provided));
  const right = Buffer.from(String(expected));
  if (left.length !== right.length) {
    crypto.timingSafeEqual(right, right);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function requireBridgeAuth(req, res, next) {
  const expected = String(process.env.BRIDGE_API_TOKEN || '');
  if (!expected) {
    return res.status(503).json({ ok: false, error: 'BRIDGE_API_TOKEN no está configurado en el servidor' });
  }
  const header = req.headers.authorization || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!provided || !tokensMatch(provided, expected)) {
    return res.status(401).json({ ok: false, error: 'No autorizado' });
  }
  return next();
}

module.exports = requireBridgeAuth;
```

Create `src/services/externalBridge/routes.js`:

```js
const requireBridgeAuth = require('../../middleware/requireBridgeAuth');

async function loadExternalClient(firebaseService, phoneNumberId) {
  const id = String(phoneNumberId || '').trim();
  if (!id || !firebaseService?.getClientByMetaPhoneNumberId) return null;
  const client = await firebaseService.getClientByMetaPhoneNumberId(id);
  if (!client || client.externalBridge !== true) return null;
  if (!client.META_PHONE_NUMBER_ID || !client.META_ACCESS_TOKEN) return null;
  return client;
}

function mountExternalBridgeRoutes(app, deps) {
  const firebaseService = deps.firebaseService;
  const metaWhatsappManager = deps.metaWhatsappManager;
  const typingRefresh = deps.typingRefresh;

  app.post('/api/whatsapp/typing', requireBridgeAuth, async (req, res) => {
    const phoneNumberId = String(req.body?.phoneNumberId || '').trim();
    const messageId = String(req.body?.messageId || '').trim();
    if (!phoneNumberId || !messageId) {
      return res.status(400).json({ ok: false, error: 'phoneNumberId y messageId son requeridos' });
    }
    try {
      const client = await loadExternalClient(firebaseService, phoneNumberId);
      if (!client) return res.status(404).json({ ok: false, error: 'Bot externo no encontrado' });
      await metaWhatsappManager.showTyping(messageId, client);
      return res.json({ ok: true });
    } catch (error) {
      console.error('Error mostrando typing del puente:', error.message);
      return res.status(502).json({ ok: false, error: 'No se pudo mostrar escribiendo en WhatsApp' });
    }
  });

  app.post('/api/whatsapp/send', requireBridgeAuth, async (req, res) => {
    const phoneNumberId = String(req.body?.phoneNumberId || '').trim();
    const to = String(req.body?.to || '').trim();
    if (!phoneNumberId || !to || !Object.prototype.hasOwnProperty.call(req.body || {}, 'text')) {
      return res.status(400).json({ ok: false, error: 'phoneNumberId, to y text son requeridos' });
    }
    const text = String(req.body.text || '');
    try {
      const client = await loadExternalClient(firebaseService, phoneNumberId);
      if (!client) return res.status(404).json({ ok: false, error: 'Bot externo no encontrado' });
      if (typingRefresh) typingRefresh.stopPhone(phoneNumberId);
      if (!text.trim()) return res.json({ ok: true, sent: false });
      await metaWhatsappManager.sendMessage(to, text, client);
      return res.json({ ok: true, sent: true });
    } catch (error) {
      console.error('Error enviando mensaje del puente:', error.message);
      return res.status(502).json({ ok: false, error: 'No se pudo enviar el mensaje de WhatsApp' });
    }
  });
}

module.exports = { mountExternalBridgeRoutes };
```

In `src/app.js`, add the requires next to `mountBlacklistRoutes`:

```js
const { mountExternalBridgeRoutes } = require('./services/externalBridge/routes');
const TypingRefresh = require('./services/externalBridge/typingRefresh');
```

Al final de `createApp`, junto a `mountBlacklistRoutes` (ahí `firebaseService` ya existe y `express.json()` ya corrió):

```js
const bridge = deps.externalBridge || {};
if (webhookManager && !webhookManager.typingRefresh) {
  webhookManager.typingRefresh = new TypingRefresh();
}
mountExternalBridgeRoutes(app, {
  firebaseService,
  metaWhatsappManager: bridge.metaWhatsappManager || webhookManager?.metaWhatsappManager,
  typingRefresh: bridge.typingRefresh || webhookManager?.typingRefresh
});
```

- [ ] **Step 5: Run the tests and confirm they pass**

Run: `npx jest tests/http/external-bridge.test.js tests/http/meta-webhook.test.js --no-coverage`

Expected: PASS. El webhook de Meta existente sigue en 401 cuando la firma no coincide.

- [ ] **Step 6: Commit**

```bash
git add src/middleware/requireBridgeAuth.js src/services/externalBridge/routes.js src/app.js tests/http/external-bridge.test.js tests/helpers/createTestApp.js
git commit -m "$(cat <<'EOF'
Exponer typing y envío de WhatsApp para el puente externo.

EOF
)"
```

---

### Task 4: Guardar el switch al crear o editar el bot

**Files:**
- Modify: `src/app.js` (`POST /clients` and `PUT /clients/:clientId`)
- Modify: `tests/http/clients.test.js`

**Interfaces:**
- Consumes: `externalBridgeWrite(body)`
- Produces: `400` con `La respuesta externa requiere una URL https` cuando el switch viene encendido sin URL `https`. Un `PUT` con `externalBridge: false` y sin URL llama a `updateClient` sin `externalWebhookUrl`.

- [ ] **Step 1: Write the failing tests**

Append to `tests/http/clients.test.js`:

```js
it('PUT /clients/:id 400 si la respuesta externa no trae URL https', async () => {
  const { app, deps } = createTestApp();
  const res = await request(app)
    .put('/clients/C1')
    .set(authHeader())
    .send({ externalBridge: true, externalWebhookUrl: 'http://inseguro.example/hook' });
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/https/);
  expect(deps.commandManager.updateClient).not.toHaveBeenCalled();
});

it('PUT /clients/:id con el switch apagado no borra la URL guardada', async () => {
  const { app, deps } = createTestApp({
    commandManager: {
      updateClient: jest.fn().mockResolvedValue({ id: 'C1', externalBridge: false })
    }
  });
  const res = await request(app)
    .put('/clients/C1')
    .set(authHeader())
    .send({ externalBridge: false, name: 'Saru' });
  expect(res.status).toBe(200);
  const payload = deps.commandManager.updateClient.mock.calls[0][1];
  expect(payload.externalBridge).toBe(false);
  expect(payload).not.toHaveProperty('externalWebhookUrl');
  expect(payload.name).toBe('Saru');
});

it('POST /clients guarda la URL https cuando el switch viene encendido', async () => {
  const { app, deps } = createTestApp({
    commandManager: {
      createClient: jest.fn().mockResolvedValue({
        client: { id: 'C1' },
        assistant: { clientId: 'C1' }
      })
    }
  });
  const res = await request(app)
    .post('/clients')
    .set(authHeader())
    .send({
      name: 'Saru',
      adminPhone: '521111',
      externalBridge: true,
      externalWebhookUrl: 'https://n8n.example/hook'
    });
  expect(res.status).toBe(201);
  const payload = deps.commandManager.createClient.mock.calls[0][0];
  expect(payload.externalBridge).toBe(true);
  expect(payload.externalWebhookUrl).toBe('https://n8n.example/hook');
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx jest tests/http/clients.test.js --no-coverage`

Expected: FAIL. El `PUT` con `http` hoy responde 200 y `updateClient` recibe la URL insegura. El `PUT` apagado incluye `externalWebhookUrl` ausente solo después de la validación; hoy el body se reenvía tal cual, así que `externalBridge: false` sí llega, pero el caso `http` no da 400.

- [ ] **Step 3: Write the minimal implementation**

In `src/app.js`:

```js
const { externalBridgeWrite } = require('./services/externalBridge/contract');
```

In `POST /clients`, after checking `name` y `adminPhone`:

```js
const prepared = externalBridgeWrite(req.body);
if (!prepared.ok) {
  return res.status(400).json({ ok: false, error: prepared.error });
}
```

Build `clientPayload` from `prepared.body` instead of `req.body` for `externalBridge` and `externalWebhookUrl`. The simplest way: replace the destructuring source.

```js
const {
  id,
  name,
  adminPhone,
  assistantPhone,
  prompt,
  tools,
  config,
  responseSchema,
  botStatus,
  externalBridge,
  externalWebhookUrl,
  ULTRAMSG_TOKEN,
  ULTRAMSG_INSTANCE_ID,
  ULTRAMSG_WEBHOOK_TOKEN
} = prepared.body;
```

Pass `externalBridge` and `externalWebhookUrl` into `clientPayload` only when they are present on `prepared.body`:

```js
if (Object.prototype.hasOwnProperty.call(prepared.body, 'externalBridge')) {
  clientPayload.externalBridge = externalBridge;
}
if (Object.prototype.hasOwnProperty.call(prepared.body, 'externalWebhookUrl')) {
  clientPayload.externalWebhookUrl = externalWebhookUrl;
}
```

In `PUT /clients/:clientId`, after the edit-lock check:

```js
const prepared = externalBridgeWrite(req.body);
if (!prepared.ok) {
  return res.status(400).json({ ok: false, error: prepared.error });
}
const updateData = stripEmptyUltraMsgFields(prepared.body);
```

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx jest tests/http/clients.test.js --no-coverage`

Expected: PASS, incluido el `PUT /clients/:id` que ya existía con `{ name: 'Nuevo' }`.

- [ ] **Step 5: Commit**

```bash
git add src/app.js tests/http/clients.test.js
git commit -m "$(cat <<'EOF'
Validar el switch de respuesta externa al guardar el bot.

EOF
)"
```

---

### Task 5: Cortar el webhook de Meta antes de OpenAI

**Files:**
- Modify: `src/controllers/webhookManager.js` (`handleMetaWebhook` y un método `forwardExternalInbound`)
- Modify: `tests/unit/webhookManager.test.js`

**Interfaces:**
- Consumes: `isHttpsWebhookUrl`, `buildN8nPayload`, `this.forwardToN8n`, `this.typingRefresh`, `this.metaWhatsappManager.showTyping`, `this.commandManager.getClientByMetaPhoneNumberId`, `this.commandManager.clientConfig`, `this.commandManager.botStatus`
- Produces: `forwardExternalInbound(message, client) -> Promise<{ processed, reason, clientId }>`
  - Razones: `bot_inactive`, `external_non_text`, `external_webhook_missing`, `external_forwarded`
  - Si `forwardToN8n` lanza, el método también lanza, después de `typingRefresh.stopMessage(message.id)`

Un bot está inactivo si `client.botStatus === 'inactive'` o si `commandManager.botStatus.get(client.id) === 'inactive'`. `/off` actualiza el mapa en memoria y Firestore, y puede dejar `clientConfig.botStatus` viejo hasta el próximo reload. No uses `isBotActive()`: si el id no está en el mapa devuelve falso y cortaría un bot activo.

- [ ] **Step 1: Write the failing tests**

Append a `describe('puente externo', ...)` to `tests/unit/webhookManager.test.js`. `createManager` ya está en ese archivo. Cada test arma el payload de Meta y espía `processMessage`.

```js
function metaPayload(message) {
  return {
    entry: [{
      changes: [{
        field: 'messages',
        value: {
          metadata: { phone_number_id: '555', display_phone_number: '52618' },
          contacts: [{ profile: { name: 'Ana' } }],
          messages: [message]
        }
      }]
    }]
  };
}

function externalManager(clientPatch = {}, commandPatch = {}) {
  const created = createManager({
    commandManager: {
      getClientByMetaPhoneNumberId: jest.fn().mockResolvedValue('C1'),
      clientConfig: {
        C1: {
          id: 'C1',
          externalBridge: true,
          externalWebhookUrl: 'https://n8n.example/hook',
          botStatus: 'active',
          META_PHONE_NUMBER_ID: '555',
          META_ACCESS_TOKEN: 'meta-token',
          ...clientPatch
        }
      },
      ...commandPatch
    }
  });
  created.wm.forwardToN8n = jest.fn().mockResolvedValue(undefined);
  jest.spyOn(created.wm, 'processMessage');
  return created;
}

describe('puente externo', () => {
  it('reenvía el texto y no llama a processMessage', async () => {
    const { wm } = externalManager();
    const result = await wm.handleMetaWebhook(metaPayload({
      id: 'wamid.1',
      from: '5216181556489',
      timestamp: '1733760000',
      type: 'text',
      text: { body: 'hola' }
    }));
    expect(result.reason).toBe('external_forwarded');
    expect(wm.processMessage).not.toHaveBeenCalled();
    expect(wm.forwardToN8n).toHaveBeenCalledWith({
      url: 'https://n8n.example/hook',
      payload: {
        messageId: 'wamid.1',
        from: '5216181556489',
        phoneNumberId: '555',
        text: 'hola',
        pushName: 'Ana',
        timestamp: '1733760000'
      }
    });
    expect(wm.metaWhatsappManager.showTyping).toHaveBeenCalledWith('wamid.1', expect.objectContaining({ id: 'C1' }));
  });

  it('un bot sin switch sigue a processMessage', async () => {
    const { wm } = externalManager({ externalBridge: false });
    wm.processMessage.mockResolvedValue({ response: null, reason: 'ai_queued' });
    await wm.handleMetaWebhook(metaPayload({
      id: 'wamid.2',
      from: '5216181556489',
      type: 'text',
      text: { body: 'hola' }
    }));
    expect(wm.forwardToN8n).not.toHaveBeenCalled();
    expect(wm.processMessage).toHaveBeenCalled();
  });

  it('no reenvía si está inactivo, si no es texto o si la URL no es https', async () => {
    const inactive = externalManager({ botStatus: 'inactive' });
    await inactive.wm.handleMetaWebhook(metaPayload({
      id: 'wamid.3', from: '5211', type: 'text', text: { body: 'hola' }
    }));
    expect(inactive.wm.forwardToN8n).not.toHaveBeenCalled();
    expect(inactive.wm.processMessage).not.toHaveBeenCalled();

    const document = externalManager();
    await document.wm.handleMetaWebhook(metaPayload({
      id: 'wamid.4',
      from: '5211',
      type: 'document',
      document: { id: 'doc', filename: 'a.pdf' }
    }));
    expect(document.wm.forwardToN8n).not.toHaveBeenCalled();
    expect(document.wm.processMessage).not.toHaveBeenCalled();

    const badUrl = externalManager({ externalWebhookUrl: 'http://n8n.example/hook' });
    const missing = await badUrl.wm.handleMetaWebhook(metaPayload({
      id: 'wamid.5', from: '5211', type: 'text', text: { body: 'hola' }
    }));
    expect(missing.reason).toBe('external_webhook_missing');
    expect(badUrl.wm.processMessage).not.toHaveBeenCalled();
  });

  it('si n8n no acepta, suelta el dedup y apaga typing', async () => {
    const { wm, firebaseService } = externalManager();
    wm.forwardToN8n.mockRejectedValue(new Error('n8n respondió 500'));
    const stopMessage = jest.spyOn(wm.typingRefresh, 'stopMessage');
    await expect(wm.handleMetaWebhook(metaPayload({
      id: 'wamid.6', from: '5211', type: 'text', text: { body: 'hola' }
    }))).rejects.toThrow('n8n respondió 500');
    expect(firebaseService.releaseWebhookMessage).toHaveBeenCalledWith('meta:wamid.6');
    expect(firebaseService.markWebhookMessageCompleted).not.toHaveBeenCalled();
    expect(stopMessage).toHaveBeenCalledWith('wamid.6');
  });

  it('un segundo webhook con el mismo id no reenvía', async () => {
    const { wm, firebaseService } = externalManager();
    firebaseService.tryClaimWebhookMessage
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const payload = metaPayload({
      id: 'wamid.7', from: '5211', type: 'text', text: { body: 'hola' }
    });
    await wm.handleMetaWebhook(payload);
    const second = await wm.handleMetaWebhook(payload);
    expect(second.reason).toBe('already_processed');
    expect(wm.forwardToN8n).toHaveBeenCalledTimes(1);
  });

  it('si showTyping falla, el reenvío sigue', async () => {
    const { wm } = externalManager();
    wm.metaWhatsappManager.showTyping.mockRejectedValue(new Error('typing down'));
    const result = await wm.handleMetaWebhook(metaPayload({
      id: 'wamid.8', from: '5211', type: 'text', text: { body: 'hola' }
    }));
    expect(result.reason).toBe('external_forwarded');
    expect(wm.forwardToN8n).toHaveBeenCalled();
  });
});
```

`createManager` sustituye `commandManager` completo. El override de este describe debe conservar `isBotActive: jest.fn(() => true)` porque el objeto de `createManager` hace spread de `overrides.commandManager` al final y puede borrar `isBotActive`. Estos tests no llaman `isBotActive`. El spread deja `getClientByMetaPhoneNumberId` y `clientConfig`. Está bien.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx jest tests/unit/webhookManager.test.js --no-coverage`

Expected: FAIL. El texto externo entra a `processMessage` y `forwardToN8n` no se llama.

- [ ] **Step 3: Write the minimal implementation**

Add the requires at the top of `webhookManager.js`:

```js
const { isHttpsWebhookUrl, buildN8nPayload } = require('../services/externalBridge/contract');
```

Add this method to `WebhookManager`:

```js
externalClientIsInactive(client) {
  if (client?.botStatus === 'inactive') return true;
  const mapStatus = this.commandManager.botStatus?.get?.(client.id);
  return mapStatus === 'inactive';
}

async forwardExternalInbound(message, client) {
  if (this.externalClientIsInactive(client)) {
    return { processed: true, reason: 'bot_inactive', clientId: client.id };
  }
  if (message.type !== 'text') {
    return { processed: true, reason: 'external_non_text', clientId: client.id };
  }
  if (!isHttpsWebhookUrl(client.externalWebhookUrl)) {
    console.error('Bot externo sin URL https:', client.id);
    return { processed: true, reason: 'external_webhook_missing', clientId: client.id };
  }
  this.typingRefresh.start({
    phoneNumberId: message.phoneNumberId,
    messageId: message.id,
    showTyping: () => this.metaWhatsappManager.showTyping(message.id, client)
  });
  try {
    await this.forwardToN8n({
      url: String(client.externalWebhookUrl).trim(),
      payload: buildN8nPayload(message)
    });
    return { processed: true, reason: 'external_forwarded', clientId: client.id };
  } catch (error) {
    this.typingRefresh.stopMessage(message.id);
    throw error;
  }
}
```

Replace the body of the `withWebhookDedup` callback inside `handleMetaWebhook`:

```js
const clientId = await this.commandManager.getClientByMetaPhoneNumberId(message.phoneNumberId);
const client = clientId ? this.resolveClientRecord(clientId) : null;
if (client?.externalBridge === true) {
  return this.forwardExternalInbound(message, client);
}
const result = await this.processMessage(
  {
    id: message.id,
    from: message.from,
    to: message.to,
    body: message.body,
    type: message.type,
    media: message.mediaId || null,
    filename: message.filename || '',
    phoneNumberId: message.phoneNumberId
  },
  null,
  { origin: 'meta', clientId, client }
);
return {
  processed: true,
  response: result.response,
  userId: message.from,
  reason: result.reason,
  clientId
};
```

`resolveClientRecord` lee `commandManager.clientConfig`. Un `updateClient` ya hace `reloadClients()`, así que el switch guardado entra en memoria.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx jest tests/unit/webhookManager.test.js tests/http/meta-webhook.test.js --no-coverage`

Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/controllers/webhookManager.js tests/unit/webhookManager.test.js
git commit -m "$(cat <<'EOF'
Reenviar los mensajes de un bot externo antes de OpenAI.

EOF
)"
```

---

### Task 6: Switch en el panel y variable de entorno

**Files:**
- Modify: `public/js/app.js` (`clientFormFields` y `readClientForm`)
- Modify: `docker-compose.yml`

**Interfaces:**
- Consumes: `PUT /clients/:id` y `POST /clients` del task 4
- Produces: checkbox `#client-external-bridge` y input `#client-external-url`. Encendido, el body lleva `externalBridge: true` y `externalWebhookUrl`. Apagado, el body lleva `externalBridge: false` y no lleva `externalWebhookUrl`.

No hay harness de DOM en este repo. La verificación automática de esta tarea es la suite de clientes y del puente. La comprobación visual es el checklist de abajo.

- [ ] **Step 1: Add the fields to the bot form**

In `clientFormFields`, after the `Estado del bot` select, add:

```js
const externalOn = client.externalBridge === true;
```

And this markup:

```html
<div>
  <label>
    <input id="client-external-bridge" type="checkbox">
    Respuesta externa
  </label>
  <p class="hint">Si está activo, el mensaje de WhatsApp se reenvía a n8n y este bot no usa OpenAI.</p>
</div>
<div id="client-external-url-wrap">
  <label for="client-external-url">URL del webhook</label>
  <input id="client-external-url" type="url" placeholder="https://…">
</div>
```

Set the checkbox `checked` attribute when `externalOn` is true. Set the input value to `escapeHtml(client.externalWebhookUrl || '')`. Hide `#client-external-url-wrap` with the `hidden` attribute when `externalOn` is false.

After `renderClientForm` and `renderConsultorioTab` paint the form, bind the checkbox:

```js
const externalToggle = document.getElementById('client-external-bridge');
const externalWrap = document.getElementById('client-external-url-wrap');
if (externalToggle && externalWrap) {
  externalToggle.addEventListener('change', () => {
    externalWrap.hidden = !externalToggle.checked;
  });
}
```

Put that binding in both `renderClientForm` and `renderConsultorioTab`, after assigning `innerHTML`. The edit form is inside `renderConsultorioTab`. The create form is `renderClientForm`.

In `readClientForm`, before `return body`:

```js
const externalToggle = document.getElementById('client-external-bridge');
if (externalToggle) {
  body.externalBridge = externalToggle.checked;
  if (externalToggle.checked) {
    body.externalWebhookUrl = document.getElementById('client-external-url').value.trim();
  }
}
```

The existing loop that disables `#client-form input` when `canEdit` is false also disables these controls. Do not add another lock.

- [ ] **Step 2: Document the env var**

In `docker-compose.yml`, inside `environment`, next to `ADMIN_API_TOKEN`:

```yaml
BRIDGE_API_TOKEN: ${BRIDGE_API_TOKEN:-}
```

- [ ] **Step 3: Run the automated tests**

Run: `npx jest tests/http/clients.test.js tests/http/external-bridge.test.js tests/unit/externalBridge.test.js tests/unit/webhookManager.test.js tests/unit/metaWebhook.test.js tests/http/meta-webhook.test.js --no-coverage`

Expected: PASS

- [ ] **Step 4: Check the form by hand**

With the panel abierto en un bot:

- El switch se ve debajo de «Estado del bot».
- Apagado, la URL no se ve. Guardar manda `externalBridge: false` y el servidor no recibe `externalWebhookUrl`.
- Encendido, la URL es obligatoria y tiene que empezar por `https`. Una URL `http` muestra el error del `400`.
- Apagar el switch otra vez no vacía la URL guardada: al volver a encenderlo, el campo sigue lleno.

- [ ] **Step 5: Commit**

```bash
git add public/js/app.js docker-compose.yml
git commit -m "$(cat <<'EOF'
Agregar el switch de respuesta externa en la ficha del bot.

EOF
)"
```

---

## Self-review

Spec coverage:

- Switch, URL y `BRIDGE_API_TOKEN`: tasks 3, 4 y 6.
- Corte antes de `processMessage`: task 5.
- Cuerpo hacia n8n, `pushName` y `timestamp`: tasks 1 y 5.
- Tope de 8 segundos, dedup que se suelta, typing que se apaga: tasks 2 y 5.
- Renovador de 20 segundos y corte a los 90: task 2.
- `typing` y `send` con 503, 401, 400, 404, 502 y texto vacío: task 3.
- `521` se conserva en el `to` que se le pasa a `sendMessage`: task 3.
- Bot inactivo, mensaje no texto y URL inválida no caen a OpenAI: task 5.
- Firma inválida y webhook sin mensajes: tests existentes de Meta, no se tocan.
- Fuera de alcance (historial, token por bot, media, UltraMsg, reply síncrono): no hay tarea para eso.

No quedan `TBD`. `forwardToN8n`, `TypingRefresh.start`, `TypingRefresh.stopPhone`, `TypingRefresh.stopMessage`, `externalBridgeWrite`, `buildN8nPayload` y `mountExternalBridgeRoutes` usan los mismos nombres en todas las tareas.
