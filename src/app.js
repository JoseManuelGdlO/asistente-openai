const express = require('express');
const crypto = require('crypto');
const path = require('path');
const cors = require('cors');
const multer = require('multer');
const requireAdminAuth = require('./middleware/requireAdminAuth');
const { readDebounceConfig } = require('./services/messageDebounceManager');
const { publicMetaSignupConfig } = require('./services/metaConfig');
const {
  createInviteToken,
  inviteUrlFor,
  inviteFields,
  sanitizeClient,
  sanitizeClientsMap,
  assertInviteUsable
} = require('./services/metaInviteService');
const {
  createCalendarInviteToken,
  calendarInviteFields,
  calendarInviteUrlFor
} = require('./services/configuracion/agenda/invite');
const defaultMetaSignup = require('./services/metaSignupService');
const {
  verifyMetaWebhookChallenge,
  verifyMetaSignature,
  parseMetaRawBody
} = require('./services/metaWebhook');
const { parseAssistantVersionBody } = require('./services/assistantVersionInput');
const { sendHttpError } = require('./utils/httpError');
const { describeFirestoreTarget } = require('./services/firestoreEnv');
const { mountAgendaRoutes } = require('./services/configuracion/agenda/routes');
const { mountBlacklistRoutes } = require('./services/blacklist/routes');
const { mountExternalBridgeRoutes } = require('./services/externalBridge/routes');
const { createPlaygroundBridgeStore } = require('./services/externalBridge/playgroundBridgeStore');
const { externalBridgeWrite, isHttpsWebhookUrl, buildN8nPayload, PLAYGROUND_MESSAGE_PREFIX } = require('./services/externalBridge/contract');
const TypingRefresh = require('./services/externalBridge/typingRefresh');

const ULTRAMSG_FIELD_KEYS = ['ULTRAMSG_TOKEN', 'ULTRAMSG_INSTANCE_ID', 'ULTRAMSG_WEBHOOK_TOKEN'];

function hasUltraMsgFields(data) {
  if (!data || typeof data !== 'object') return false;
  return ULTRAMSG_FIELD_KEYS.some((key) => typeof data[key] === 'string' && data[key].trim() !== '');
}

function stripEmptyUltraMsgFields(data) {
  const next = { ...data };
  ULTRAMSG_FIELD_KEYS.forEach((key) => {
    if (next[key] === '' || next[key] == null) {
      delete next[key];
    }
  });
  return next;
}

function playgroundUserId(clientId) {
  return `playground_${clientId}`;
}

function playgroundClientRecord(webhookManager, clientId) {
  const config = webhookManager?.commandManager?.getClientConfig?.();
  if (!config || typeof config !== 'object') return null;
  return config[clientId] || null;
}

async function forwardPlaygroundExternal(webhookManager, client, phoneNumberId, from, message, store, clientId) {
  const url = String(client?.externalWebhookUrl || '').trim();
  if (!isHttpsWebhookUrl(url)) {
    const error = new Error('La respuesta externa requiere una URL https');
    error.status = 400;
    throw error;
  }
  const messageId = `${PLAYGROUND_MESSAGE_PREFIX}${crypto.randomUUID()}`;
  const payload = buildN8nPayload({
    id: messageId,
    from,
    phoneNumberId,
    body: message,
    pushName: 'Prueba del panel',
    timestamp: String(Math.floor(Date.now() / 1000))
  });
  await store.saveTrial({ messageId, clientId, phoneNumberId, from, text: message });
  if (typeof webhookManager?.forwardToN8n !== 'function') {
    const error = new Error('El reenvío externo no está disponible');
    error.status = 500;
    throw error;
  }
  await webhookManager.forwardToN8n({ url, payload });
  return payload;
}

function assistantVersionHttpStatus(error) {
  if (error.code === 'CLIENT_NOT_FOUND' || error.code === 'ASSISTANT_NOT_FOUND' || error.code === 'VERSION_NOT_FOUND') {
    return 404;
  }
  if (
    error.code === 'INVALID_LABEL'
    || error.code === 'LABEL_TOO_LONG'
    || error.code === 'INVALID_PROMPT'
    || error.code === 'INVALID_TOOLS'
    || error.code === 'INVALID_CONFIG'
    || error.code === 'INVALID_SCHEMA'
  ) {
    return 400;
  }
  return 500;
}

async function resetPlaygroundSession(openAIManager, clientId) {
  try {
    await openAIManager.deleteSession(playgroundUserId(clientId), clientId);
    return true;
  } catch (resetError) {
    console.error('Error reseteando sesión playground:', resetError.message);
    return false;
  }
}

function sendAssistantVersionError(res, error, fallback) {
  const status = assistantVersionHttpStatus(error);
  console.error(fallback, error);
  res.status(status).json({
    ok: false,
    error: status === 500 ? fallback : error.message,
    details: error.message
  });
}

function readEditorId(req) {
  const header = req.get('x-editor-id') || req.get('X-Editor-Id') || '';
  const fromBody = req.body && typeof req.body.editorId === 'string' ? req.body.editorId : '';
  return String(header || fromBody || '').trim();
}

function readEditorEmail(req) {
  const header = req.get('x-editor-email') || '';
  const fromBody = req.body && typeof req.body.editorEmail === 'string' ? req.body.editorEmail : '';
  return String(header || fromBody || '').trim().toLowerCase();
}

function sendEditLockError(res, error, fallback) {
  if (error.code === 'INVALID_EDITOR') {
    return res.status(400).json({ ok: false, error: error.message, code: error.code });
  }
  if (error.code === 'EDIT_LOCK_NOT_HOLDER' || error.code === 'EDIT_LOCK_HELD') {
    return res.status(409).json({
      ok: false,
      error: error.message || 'Otro usuario está editando este bot',
      code: error.code
    });
  }
  console.error(fallback, error);
  return res.status(500).json({
    ok: false,
    error: fallback,
    details: error.message
  });
}

async function requireEditLockHolder(firebaseService, req, res, clientId) {
  const editorId = readEditorId(req);
  try {
    await firebaseService.assertEditLockHolder(clientId, editorId);
    return true;
  } catch (error) {
    sendEditLockError(res, error, 'Error verificando bloqueo de edición');
    return false;
  }
}

function matchPanelLogin(body) {
  const expectedEmail = String(process.env.LOGIN_EMAIL || '').trim().toLowerCase();
  const expectedPassword = String(process.env.LOGIN_PASSWORD || '');
  const adminToken = process.env.ADMIN_API_TOKEN;
  if (!expectedEmail || !expectedPassword || !adminToken) {
    return {
      ok: false,
      status: 503,
      error: 'El inicio de sesión no está configurado'
    };
  }

  const email = String((body && body.email) || '').trim().toLowerCase();
  const password = String((body && body.password) || '');
  const emailHash = crypto.createHash('sha256').update(email).digest();
  const expectedEmailHash = crypto.createHash('sha256').update(expectedEmail).digest();
  const passwordHash = crypto.createHash('sha256').update(password).digest();
  const expectedPasswordHash = crypto.createHash('sha256').update(expectedPassword).digest();
  const matches = crypto.timingSafeEqual(emailHash, expectedEmailHash)
    && crypto.timingSafeEqual(passwordHash, expectedPasswordHash);

  if (!matches) {
    return {
      ok: false,
      status: 401,
      error: 'Correo o contraseña incorrectos'
    };
  }

  return { ok: true, email, token: adminToken };
}

function timestampToIso(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') {
    return value.toDate().toISOString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function timestampToMs(value) {
  if (!value) return null;
  if (typeof value.toMillis === 'function') {
    return value.toMillis();
  }
  if (typeof value.toDate === 'function') {
    return value.toDate().getTime();
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isSessionLockedNow(session) {
  const ms = timestampToMs(session?.lockedUntil);
  return Number.isFinite(ms) && ms > Date.now();
}

function createUploadPdf() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const mime = (file.mimetype || '').toLowerCase();
      const name = (file.originalname || '').toLowerCase();
      if (mime.includes('pdf') || name.endsWith('.pdf')) {
        return cb(null, true);
      }
      return cb(new Error('Solo se permiten archivos PDF'));
    }
  });
}

/**
 * Crea la app Express con dependencias inyectadas (sin listen ni intervalos).
 * @param {Object} deps
 */
function createApp(deps = {}) {
  const {
    ultraMsgManager,
    openAIManager,
    webhookManager,
    userContextManager,
    schedulerController,
    documentStore,
    reinitUltraMsgInstances = async () => {},
    metaSignup = defaultMetaSignup
  } = deps;

  const firebaseService = deps.firebaseService
    || webhookManager?.commandManager?.firebaseService
    || null;
  const playgroundBridge = deps.playgroundBridge || createPlaygroundBridgeStore(firebaseService);
  const commandManager = webhookManager?.commandManager || null;

  const app = express();
  const uploadPdf = createUploadPdf();
  const metaRaw = express.raw({ type: 'application/json', limit: '1mb' });

  app.use(cors());

  const handleMetaChallenge = (req, res) => {
    const result = verifyMetaWebhookChallenge(req.query);
    if (result.ok) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send(result.challenge);
    }
    return res.status(403).json({ ok: false, error: 'Challenge de webhook inválido.' });
  };

  const handleMetaEvents = async (req, res) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}), 'utf8');
      const signature = req.headers['x-hub-signature-256'] || req.headers['x-hub-signature'];
      const verified = verifyMetaSignature(raw, signature);
      if (!verified.ok) {
        return res.status(401).json({ ok: false, error: 'Firma de webhook de Meta inválida.' });
      }
      const payload = parseMetaRawBody(raw);
      const result = await webhookManager.handleMetaWebhook(payload);
      return res.status(200).json({ ok: true, ...result });
    } catch (error) {
      console.error('Error processing Meta webhook:', error.message);
      return res.sendStatus(500);
    }
  };

  app.get('/api/webhooks/meta', handleMetaChallenge);
  app.get('/api/webhooks/meta/whatsapp', handleMetaChallenge);
  app.post('/api/webhooks/meta', metaRaw, handleMetaEvents);
  app.post('/api/webhooks/meta/whatsapp', metaRaw, handleMetaEvents);

  app.use(express.json());

  // ==================== ENDPOINTS DE WEBHOOK ====================

  app.get('/webhook', (req, res) => {
    const token = req.query['token'];

    if (webhookManager.verifyWebhookToken(token)) {
      console.log('UltraMsg webhook verified successfully');
      res.status(200).send('OK');
    } else {
      console.log('UltraMsg webhook verification failed');
      res.sendStatus(403);
    }
  });

  app.post('/webhook', async (req, res) => {
    try {
      const data = req.body?.data || {};
      const from = (data.from || '?').toString().replace('@c.us', '');
      const to = (data.to || '?').toString().replace('@c.us', '');
      const bodyPreview = typeof data.body === 'string' ? (data.body.length > 60 ? data.body.slice(0, 60) + '…' : data.body) : '';
      console.log(`Origen: UltraMsg | De: ${from} | Para: ${to} | Mensaje: "${bodyPreview}"`);
      const webhookToken = req.headers['x-webhook-token'] || req.query.token;

      const result = await webhookManager.handleWebhook(req.body, webhookToken);

      if (result.processed) {
        if (result.reason === 'group_message_ignored') {
          console.log('📱 Mensaje de grupo ignorado exitosamente');
        } else if (result.reason === 'blacklisted') {
          console.log('[BLACKLIST] Mensaje ignorado por contacto bloqueado (UltraMsg)');
        } else if (result.reason === 'document_ignored') {
          console.log('📎 Documento recibido sin /upload; ignorado (UltraMsg)');
        } else if (result.reason === 'empty_message') {
          console.log('Mensaje vacío ignorado (UltraMsg)');
        } else if (result.reason === 'confirmation_processed') {
          console.log('Mensaje de confirmación procesado (UltraMsg)');
        } else if (result.reason === 'client_not_found') {
          console.log('Consultorio no identificado; se envió aviso (UltraMsg)');
        } else if (result.reason === 'bot_inactive') {
          console.log('Bot inactivo; aviso solo a admin o mensaje ignorado (UltraMsg)');
        } else if (result.reason === 'assistant_missing') {
          console.log('Assistant faltante; se envió aviso (UltraMsg)');
        } else if (result.reason === 'media_download_failed') {
          console.log('Error descargando adjunto; se envió aviso (UltraMsg)');
        } else if (result.reason === 'ai_queued') {
          console.log('Mensaje encolado para debounce (UltraMsg)');
        } else if (result.reason === 'ignored_locked') {
          console.log('Mensaje ignorado: sesión ocupada (UltraMsg)');
        } else {
          console.log('Mensaje procesado exitosamente');
        }
      } else {
        console.log('Mensaje no procesado:', result.reason);
      }

      res.sendStatus(200);
    } catch (error) {
      const errMsg = error.response?.data?.message || error.message || (typeof error.response?.data === 'object' ? JSON.stringify(error.response?.data) : error.response?.data);
      const code = error.response?.status ? ` [${error.response.status}]` : '';
      console.error('Error processing webhook:', errMsg + code);
      return res.sendStatus(500);
    }
  });

  app.post('/webhook-own', async (req, res) => {
    try {
      const norm = req.body?.normalized || {};
      const from = (norm.from || '?').toString().replace('@s.whatsapp.net', '').split('@')[0];
      const to = (norm.to || '?').toString().replace('@s.whatsapp.net', '').split('@')[0];
      const text = norm.content?.text || '';
      const bodyPreview = typeof text === 'string' ? (text.length > 60 ? text.slice(0, 60) + '…' : text) : '';
      console.log(`Origen: Mi sistema | De: ${from} | Para: ${to} | Mensaje: "${bodyPreview}"`);

      const result = await webhookManager.handleOwnWebhook(req.body);

      if (result.processed) {
        if (result.reason === 'group_message_ignored') {
          console.log('📱 Mensaje de grupo ignorado exitosamente (own system)');
        } else if (result.reason === 'blacklisted') {
          console.log('[BLACKLIST] Mensaje ignorado por contacto bloqueado (own system)');
        } else if (result.reason === 'not_text_message') {
          console.log('📎 Mensaje no textual (imagen/audio/etc.) — se envió aviso al usuario (own system)');
        } else if (result.reason === 'confirmation_processed') {
          console.log('Mensaje de confirmación procesado (own system)');
        } else if (result.reason === 'bot_inactive') {
          console.log('Bot inactivo; aviso solo a admin o mensaje ignorado (own system)');
        } else if (result.reason === 'assistant_missing') {
          console.log('Assistant faltante; se envió aviso (own system)');
        } else if (result.reason === 'ai_queued') {
          console.log('Mensaje encolado para debounce (own system)');
        } else if (result.reason === 'ignored_locked') {
          console.log('Mensaje ignorado: sesión ocupada (own system)');
        } else {
          console.log('Mensaje procesado exitosamente (own system)');
        }
      } else {
        console.log('Mensaje no procesado (own system):', result.reason);
      }

      res.sendStatus(200);
    } catch (error) {
      const errMsg = error.response?.data?.message || error.message || (typeof error.response?.data === 'object' ? JSON.stringify(error.response?.data) : error.response?.data);
      const code = error.response?.status ? ` [${error.response.status}]` : '';
      console.error('Error processing own webhook:', errMsg + code);
      return res.sendStatus(500);
    }
  });

  // ==================== ENDPOINTS DE GESTIÓN DE SESIONES ====================

  app.post('/reset_sessions', requireAdminAuth, async (req, res) => {
    try {
      const deleted = await openAIManager.resetSessions();
      res.json({
        ok: true,
        message: 'Todas las sesiones de usuario han sido reseteadas.',
        deleted
      });
    } catch (error) {
      console.error('Error reseteando sesiones:', error);
      res.status(500).json({
        ok: false,
        error: 'Error reseteando sesiones',
        details: error.message
      });
    }
  });

  app.get('/sessions', requireAdminAuth, async (req, res) => {
    try {
      const filters = {};
      if (req.query.userId) filters.userId = String(req.query.userId);
      if (req.query.clientCode) filters.clientCode = String(req.query.clientCode);

      const parsedPage = Number.parseInt(req.query.page, 10);
      const parsedLimit = Number.parseInt(req.query.limit, 10);
      const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, 100)
        : 20;

      const all = await openAIManager.listSessions(filters);
      const total = all.length;
      const totalPages = Math.max(1, Math.ceil(total / limit) || 1);
      const safePage = Math.min(page, totalPages);
      const start = (safePage - 1) * limit;
      const sessions = all.slice(start, start + limit);

      res.json({
        ok: true,
        count: sessions.length,
        total,
        page: safePage,
        limit,
        totalPages,
        sessions
      });
    } catch (error) {
      console.error('Error listando sesiones:', error);
      res.status(500).json({
        ok: false,
        error: 'Error listando sesiones',
        details: error.message
      });
    }
  });

  app.delete('/sessions/user/:userId', requireAdminAuth, async (req, res) => {
    try {
      const { userId } = req.params;
      const deleted = await openAIManager.deleteSessionsByUserId(userId);
      res.json({
        ok: true,
        message: `Sesiones eliminadas para usuario: ${userId}`,
        deleted
      });
    } catch (error) {
      console.error('Error eliminando sesiones del usuario:', error);
      res.status(500).json({
        ok: false,
        error: 'Error eliminando sesiones del usuario',
        details: error.message
      });
    }
  });

  app.delete('/sessions/client/:clientCode', requireAdminAuth, async (req, res) => {
    try {
      const { clientCode } = req.params;
      const deleted = await openAIManager.deleteSessionsByClientCode(clientCode);
      res.json({
        ok: true,
        message: `Sesiones eliminadas para el bot: ${clientCode}`,
        deleted
      });
    } catch (error) {
      console.error('Error eliminando sesiones del consultorio:', error);
      res.status(500).json({
        ok: false,
        error: 'Error eliminando sesiones del consultorio',
        details: error.message
      });
    }
  });

  app.get('/sessions/:userId/:clientCode', requireAdminAuth, async (req, res) => {
    try {
      const { userId, clientCode } = req.params;
      const session = await openAIManager.getSession(userId, clientCode);
      if (!session) {
        return res.status(404).json({
          ok: false,
          error: 'Sesión no encontrada'
        });
      }
      res.json({
        ok: true,
        session: {
          id: session.id || `${userId}_${clientCode}`,
          userId: session.userId || userId,
          clientCode: session.clientCode || clientCode,
          items: Array.isArray(session.items) ? session.items : [],
          pendingMessages: Array.isArray(session.pendingMessages) ? session.pendingMessages : [],
          createdAt: timestampToIso(session.createdAt),
          updatedAt: timestampToIso(session.updatedAt),
          lockedUntil: timestampToIso(session.lockedUntil),
          flushAt: timestampToIso(session.flushAt),
          locked: isSessionLockedNow(session)
        }
      });
    } catch (error) {
      console.error('Error obteniendo sesión:', error);
      res.status(500).json({
        ok: false,
        error: 'Error obteniendo sesión',
        details: error.message
      });
    }
  });

  app.delete('/sessions/:userId/:clientCode', requireAdminAuth, async (req, res) => {
    try {
      const { userId, clientCode } = req.params;
      await openAIManager.deleteSession(userId, clientCode);
      res.json({
        ok: true,
        message: `Sesión eliminada: ${userId}_${clientCode}`
      });
    } catch (error) {
      console.error('Error eliminando sesión:', error);
      res.status(500).json({
        ok: false,
        error: 'Error eliminando sesión',
        details: error.message
      });
    }
  });

  // ==================== ENDPOINTS DE CONTEXTO DE USUARIO ====================

  app.post('/mark-agenda-sent', (req, res) => {
    try {
      const { userId } = req.body;

      if (!userId) {
        return res.status(400).json({
          ok: false,
          error: 'userId es requerido'
        });
      }

      userContextManager.markAgendaSent(userId);

      console.log(`=== Agenda marcada como enviada para usuario: ${userId} ===`);

      res.json({
        ok: true,
        message: `Usuario ${userId} marcado como agenda enviada`,
        context: userContextManager.getUserContext(userId)
      });
    } catch (error) {
      console.error('Error al marcar agenda enviada:', error);
      res.status(500).json({
        ok: false,
        error: 'Error al marcar agenda enviada',
        details: error.message
      });
    }
  });

  app.get('/user-context/:userId', (req, res) => {
    try {
      const { userId } = req.params;
      const context = userContextManager.getUserContext(userId);

      res.json({
        ok: true,
        userId: userId,
        context: context
      });
    } catch (error) {
      console.error('Error al obtener contexto del usuario:', error);
      res.status(500).json({
        ok: false,
        error: 'Error al obtener contexto del usuario',
        details: error.message
      });
    }
  });

  app.post('/clear-user-context/:userId', (req, res) => {
    try {
      const { userId } = req.params;
      userContextManager.clearUserContext(userId);

      console.log(`=== Contexto limpiado para usuario: ${userId} ===`);

      res.json({
        ok: true,
        message: `Contexto limpiado para usuario ${userId}`
      });
    } catch (error) {
      console.error('Error al limpiar contexto del usuario:', error);
      res.status(500).json({
        ok: false,
        error: 'Error al limpiar contexto del usuario',
        details: error.message
      });
    }
  });

  // ==================== ENDPOINTS DE SCHEDULER ====================

  app.get('/scheduler/status', requireAdminAuth, (req, res) => {
    try {
      const result = schedulerController.getTasksStatus();
      res.json(result);
    } catch (error) {
      res.status(500).json(error);
    }
  });

  app.post('/scheduler/run/:taskName', requireAdminAuth, async (req, res) => {
    try {
      const { taskName } = req.params;
      const result = await schedulerController.runTaskManually(taskName);
      res.json(result);
    } catch (error) {
      res.status(500).json(error);
    }
  });

  app.post('/scheduler/stop', requireAdminAuth, (req, res) => {
    try {
      const result = schedulerController.stopAllTasks();
      res.json(result);
    } catch (error) {
      res.status(500).json(error);
    }
  });

  app.post('/scheduler/restart', requireAdminAuth, (req, res) => {
    try {
      const result = schedulerController.restartTasks();
      res.json(result);
    } catch (error) {
      res.status(500).json(error);
    }
  });

  // ==================== ENDPOINTS DE CONFIGURACIÓN DE GRUPOS ====================

  app.get('/group-settings', (req, res) => {
    try {
      res.json({
        ok: true,
        groupBehavior: {
          respondInGroups: false,
          description: 'Los mensajes de grupos son ignorados automáticamente'
        },
        detection: {
          enabled: true,
          methods: [
            'Verifica si from termina en @g.us',
            'Verifica si chat.isGroup es true',
            'Verifica si chat.id termina en @g.us'
          ]
        }
      });
    } catch (error) {
      console.error('Error al obtener configuración de grupos:', error);
      res.status(500).json({
        ok: false,
        error: 'Error al obtener configuración de grupos',
        details: error.message
      });
    }
  });

  // ==================== ENDPOINTS DE COMANDOS ====================

  app.get('/bots/status', requireAdminAuth, (req, res) => {
    try {
      const status = webhookManager.commandManager.getAllBotsStatus();
      res.json({
        ok: true,
        bots: status,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      console.error('Error al obtener estado de bots:', error);
      res.status(500).json({
        ok: false,
        error: 'Error al obtener estado de bots',
        details: error.message
      });
    }
  });

  async function calendarSummary(clientId) {
    const service = deps.agendaService || null;
    if (!service || typeof service.publicSummary !== 'function') return null;
    try {
      return await service.publicSummary(clientId);
    } catch (error) {
      console.error('Error leyendo el resumen de agenda:', error.message);
      return null;
    }
  }

  app.get('/clients', requireAdminAuth, async (req, res) => {
    try {
      const clients = sanitizeClientsMap(webhookManager.commandManager.getClientConfig());
      await Promise.all(Object.values(clients).map(async (client) => {
        const summary = await calendarSummary(client.id);
        if (summary) client.calendar = summary;
      }));
      res.json({
        ok: true,
        clients,
        count: Object.keys(clients).length
      });
    } catch (error) {
      console.error('Error al obtener configuración de clientes:', error);
      res.status(500).json({
        ok: false,
        error: 'Error al obtener configuración de clientes',
        details: error.message
      });
    }
  });

  app.post('/bots/command', requireAdminAuth, async (req, res) => {
    try {
      const { clientId, command, phoneNumber } = req.body;

      if (!clientId || !command) {
        return res.status(400).json({
          ok: false,
          error: 'clientId y command son requeridos'
        });
      }

      const result = await webhookManager.commandManager.executeCommand(
        clientId,
        command,
        phoneNumber || 'admin@system'
      );

      res.json({
        ok: true,
        result: result,
        clientId: clientId,
        command: command
      });
    } catch (error) {
      console.error('Error al ejecutar comando:', error);
      res.status(500).json({
        ok: false,
        error: 'Error al ejecutar comando',
        details: error.message
      });
    }
  });

  app.get('/bots/:clientId/edit-lock', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      const editorId = readEditorId(req);
      const lock = await firebaseService.getEditLock(clientId, editorId);
      res.json({ ok: true, lock });
    } catch (error) {
      return sendEditLockError(res, error, 'Error obteniendo bloqueo de edición');
    }
  });

  app.post('/bots/:clientId/edit-lock/acquire', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      const editorId = readEditorId(req);
      if (!editorId) {
        return res.status(400).json({ ok: false, error: 'Se requiere X-Editor-Id', code: 'INVALID_EDITOR' });
      }
      const lock = await firebaseService.acquireEditLock(clientId, editorId, {
        email: readEditorEmail(req)
      });
      res.json({ ok: true, lock });
    } catch (error) {
      return sendEditLockError(res, error, 'Error adquiriendo bloqueo de edición');
    }
  });

  app.post('/bots/:clientId/edit-lock/heartbeat', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      const editorId = readEditorId(req);
      if (!editorId) {
        return res.status(400).json({ ok: false, error: 'Se requiere X-Editor-Id', code: 'INVALID_EDITOR' });
      }
      const lock = await firebaseService.heartbeatEditLock(clientId, editorId);
      res.json({ ok: true, lock });
    } catch (error) {
      return sendEditLockError(res, error, 'Error renovando bloqueo de edición');
    }
  });

  app.post('/bots/:clientId/edit-lock/release', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      const editorId = readEditorId(req);
      if (!editorId) {
        return res.status(400).json({ ok: false, error: 'Se requiere X-Editor-Id', code: 'INVALID_EDITOR' });
      }
      const lock = await firebaseService.releaseEditLock(clientId, editorId);
      res.json({ ok: true, lock });
    } catch (error) {
      return sendEditLockError(res, error, 'Error liberando bloqueo de edición');
    }
  });

  // ==================== ENDPOINTS DE GESTIÓN DE CLIENTES ====================

  app.post('/clients', requireAdminAuth, async (req, res) => {
    try {
      if (!req.body.name || !req.body.adminPhone) {
        return res.status(400).json({
          ok: false,
          error: 'name y adminPhone son requeridos'
        });
      }

      const prepared = externalBridgeWrite(req.body);
      if (!prepared.ok) {
        return res.status(400).json({ ok: false, error: prepared.error });
      }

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

      const normalizedPrompt = typeof prompt === 'string' ? prompt : '';
      const invite = createInviteToken();
      const calendarInvite = createCalendarInviteToken();

      const clientPayload = stripEmptyUltraMsgFields({
        id,
        name,
        adminPhone,
        botStatus: botStatus || 'active',
        prompt: normalizedPrompt,
        tools,
        config,
        responseSchema,
        ULTRAMSG_TOKEN,
        ULTRAMSG_INSTANCE_ID,
        ULTRAMSG_WEBHOOK_TOKEN,
        ...inviteFields(invite),
        ...calendarInviteFields(calendarInvite)
      });
      if (assistantPhone) {
        clientPayload.assistantPhone = assistantPhone;
      }
      if (Object.prototype.hasOwnProperty.call(prepared.body, 'externalBridge')) {
        clientPayload.externalBridge = externalBridge;
      }
      if (Object.prototype.hasOwnProperty.call(prepared.body, 'externalWebhookUrl')) {
        clientPayload.externalWebhookUrl = externalWebhookUrl;
      }

      const result = await webhookManager.commandManager.createClient(
        clientPayload,
        { prompt: normalizedPrompt, tools, config, responseSchema }
      );

      if (hasUltraMsgFields(clientPayload)) {
        await reinitUltraMsgInstances();
      }

      res.status(201).json({
        ok: true,
        client: sanitizeClient(result.client),
        assistant: result.assistant,
        inviteUrl: inviteUrlFor(req, invite.token),
        inviteExpiresAt: invite.expiresAt,
        calendarInviteUrl: calendarInviteUrlFor(req, calendarInvite.token),
        calendarInviteExpiresAt: calendarInvite.expiresAt,
        message: 'Cliente y Assistant creados exitosamente'
      });
    } catch (error) {
      console.error('Error creando cliente:', error);
      res.status(500).json({
        ok: false,
        error: 'Error creando cliente',
        details: error.message
      });
    }
  });

  app.put('/clients/:clientId', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      if (!(await requireEditLockHolder(firebaseService, req, res, clientId))) return;
      const prepared = externalBridgeWrite(req.body);
      if (!prepared.ok) {
        return res.status(400).json({ ok: false, error: prepared.error });
      }
      const updateData = stripEmptyUltraMsgFields(prepared.body);

      const updatedClient = await webhookManager.commandManager.updateClient(clientId, updateData);

      if (hasUltraMsgFields(updateData)) {
        await reinitUltraMsgInstances();
      }

      res.json({
        ok: true,
        client: sanitizeClient(updatedClient),
        message: 'Cliente actualizado exitosamente'
      });
    } catch (error) {
      console.error('Error actualizando cliente:', error);
      res.status(500).json({
        ok: false,
        error: 'Error actualizando cliente',
        details: error.message
      });
    }
  });

  app.delete('/clients/:clientId', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;

      const result = await webhookManager.commandManager.deleteClient(clientId);

      res.json({
        ok: true,
        result: result,
        message: 'Cliente y Assistant eliminados exitosamente'
      });
    } catch (error) {
      console.error('Error eliminando cliente:', error);
      res.status(500).json({
        ok: false,
        error: 'Error eliminando cliente',
        details: error.message
      });
    }
  });

  app.get('/assistants', requireAdminAuth, async (req, res) => {
    try {
      const assistants = await webhookManager.commandManager.listAssistants();
      res.json({
        ok: true,
        assistants,
        count: assistants.length
      });
    } catch (error) {
      console.error('Error listando Assistants:', error);
      res.status(500).json({
        ok: false,
        error: 'Error listando Assistants',
        details: error.message
      });
    }
  });

  app.get('/assistants/:clientId', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      const assistant = await webhookManager.commandManager.getAssistantConfig(clientId);

      if (!assistant) {
        return res.status(404).json({
          ok: false,
          error: 'Assistant no encontrado'
        });
      }

      res.json({
        ok: true,
        assistant
      });
    } catch (error) {
      console.error('Error obteniendo Assistant:', error);
      res.status(500).json({
        ok: false,
        error: 'Error obteniendo Assistant',
        details: error.message
      });
    }
  });

  app.put('/assistants/:clientId', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      if (!(await requireEditLockHolder(firebaseService, req, res, clientId))) return;
      const { prompt, tools, config, responseSchema } = req.body;

      const updated = await webhookManager.commandManager.updateAssistant(clientId, {
        prompt,
        tools,
        config,
        responseSchema
      });

      let playgroundReset = false;
      try {
        await openAIManager.deleteSession(playgroundUserId(clientId), clientId);
        playgroundReset = true;
      } catch (resetError) {
        console.error('Error reseteando sesión playground al guardar Assistant:', resetError.message);
      }

      res.json({
        ok: true,
        assistant: updated,
        playgroundReset,
        message: 'Assistant actualizado exitosamente'
      });
    } catch (error) {
      console.error('Error actualizando Assistant:', error);
      const status = error.code === 'CLIENT_NOT_FOUND' || error.code === 'ASSISTANT_NOT_FOUND'
        ? 404
        : 500;
      res.status(status).json({
        ok: false,
        error: status === 404 ? error.message : 'Error actualizando Assistant',
        details: error.message
      });
    }
  });

  app.post('/assistants/:clientId/versions', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      if (!(await requireEditLockHolder(firebaseService, req, res, clientId))) return;
      const parsed = parseAssistantVersionBody(req.body);
      const result = await webhookManager.commandManager.saveAssistantVersion(clientId, parsed);
      const playgroundReset = await resetPlaygroundSession(openAIManager, clientId);
      res.json({
        ok: true,
        assistant: result.assistant,
        version: result.version,
        playgroundReset,
        message: 'Versión guardada'
      });
    } catch (error) {
      sendAssistantVersionError(res, error, 'Error guardando versión del Assistant');
    }
  });

  app.get('/assistants/:clientId/versions', requireAdminAuth, async (req, res) => {
    try {
      const versions = await webhookManager.commandManager.listAssistantVersions(req.params.clientId);
      res.json({ ok: true, versions });
    } catch (error) {
      sendAssistantVersionError(res, error, 'Error listando versiones');
    }
  });

  app.get('/assistants/:clientId/versions/:versionId', requireAdminAuth, async (req, res) => {
    try {
      const version = await webhookManager.commandManager.getAssistantVersion(
        req.params.clientId,
        req.params.versionId
      );
      if (!version) {
        return res.status(404).json({ ok: false, error: 'Versión no encontrada' });
      }
      res.json({ ok: true, version });
    } catch (error) {
      sendAssistantVersionError(res, error, 'Error obteniendo versión');
    }
  });

  app.post('/assistants/:clientId/versions/:versionId/restore', requireAdminAuth, async (req, res) => {
    try {
      const { clientId, versionId } = req.params;
      if (!(await requireEditLockHolder(firebaseService, req, res, clientId))) return;
      const assistant = await webhookManager.commandManager.restoreAssistantVersion(clientId, versionId);
      const playgroundReset = await resetPlaygroundSession(openAIManager, clientId);
      res.json({
        ok: true,
        assistant,
        playgroundReset,
        message: 'Versión restaurada'
      });
    } catch (error) {
      sendAssistantVersionError(res, error, 'Error restaurando versión');
    }
  });

  app.get('/playground/:clientId', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      const externalClient = playgroundClientRecord(webhookManager, clientId);
      if (externalClient?.externalBridge === true) {
        const entries = await playgroundBridge.readLog(clientId);
        const debounce = readDebounceConfig();
        return res.json({
          ok: true,
          userId: playgroundUserId(clientId),
          clientId,
          externalBridge: true,
          items: entries.map((entry) => ({
            type: 'message',
            role: entry.role === 'user' ? 'user' : 'assistant',
            content: entry.text,
            messageId: entry.messageId
          })),
          pendingMessages: [],
          flushAt: null,
          locked: false,
          debounceMs: debounce.debounceMs,
          debounceMaxMs: debounce.maxMs
        });
      }
      const assistant = await webhookManager.commandManager.getAssistantConfig(clientId);
      if (!assistant) {
        return res.status(404).json({
          ok: false,
          error: 'Assistant no encontrado'
        });
      }

      const userId = playgroundUserId(clientId);
      const session = await openAIManager.getSession(userId, clientId);
      const debounce = readDebounceConfig();
      res.json({
        ok: true,
        userId,
        clientId,
        items: Array.isArray(session?.items) ? session.items : [],
        pendingMessages: Array.isArray(session?.pendingMessages) ? session.pendingMessages : [],
        flushAt: timestampToIso(session?.flushAt),
        locked: isSessionLockedNow(session),
        debounceMs: debounce.debounceMs,
        debounceMaxMs: debounce.maxMs
      });
    } catch (error) {
      console.error('Error leyendo playground:', error);
      res.status(500).json({
        ok: false,
        error: 'Error leyendo playground',
        details: error.message
      });
    }
  });

  app.delete('/playground/:clientId/bridge-log', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      const externalClient = playgroundClientRecord(webhookManager, clientId);
      if (externalClient?.externalBridge !== true) {
        return res.status(404).json({ ok: false, error: 'Bot externo no encontrado' });
      }
      await playgroundBridge.clearClient(clientId);
      return res.json({ ok: true });
    } catch (error) {
      console.error('Error borrando log de prueba del puente:', error.message);
      return res.status(500).json({ ok: false, error: 'No se pudo borrar la conversación de prueba' });
    }
  });

  app.post('/playground/:clientId/chat', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;
      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      const reset = Boolean(req.body?.reset);

      if (!message) {
        return res.status(400).json({
          ok: false,
          error: 'message es requerido'
        });
      }

      const externalClient = playgroundClientRecord(webhookManager, clientId);
      if (externalClient?.externalBridge === true) {
        const phoneNumberId = typeof req.body?.phoneNumberId === 'string'
          ? req.body.phoneNumberId.trim()
          : '';
        const from = typeof req.body?.from === 'string' ? req.body.from.trim() : '';
        if (!phoneNumberId) {
          return res.status(400).json({
            ok: false,
            error: 'phoneNumberId es requerido'
          });
        }
        if (!from) {
          return res.status(400).json({
            ok: false,
            error: 'from es requerido'
          });
        }
        if (!isHttpsWebhookUrl(externalClient.externalWebhookUrl)) {
          return res.status(400).json({
            ok: false,
            error: 'La respuesta externa requiere una URL https'
          });
        }
        try {
          const payload = await forwardPlaygroundExternal(
            webhookManager,
            externalClient,
            phoneNumberId,
            from,
            message,
            playgroundBridge,
            clientId
          );
          return res.json({ ok: true, reason: 'external_forwarded', payload });
        } catch (error) {
          const status = error.status || 502;
          console.error('Error reenviando playground externo:', error.message);
          return res.status(status).json({
            ok: false,
            error: error.message || 'No se pudo enviar el mensaje al webhook'
          });
        }
      }

      const assistant = await webhookManager.commandManager.getAssistantConfig(clientId);
      if (!assistant) {
        return res.status(404).json({
          ok: false,
          error: 'Assistant no encontrado'
        });
      }

      const userId = playgroundUserId(clientId);
      if (reset) {
        await openAIManager.deleteSession(userId, clientId);
      }

      const captured = [];
      const fakeTransport = {
        sendDocument: async (to, { filename, caption } = {}) => {
          captured.push({ to, filename, caption: caption || '' });
          return { mocked: true };
        }
      };

      const processContext = {
        ultraMsgManager: fakeTransport,
        documentStore,
        returnTrace: true,
        origin: 'playground'
      };

      const debounceManager = webhookManager?.debounceManager;
      if (debounceManager && typeof debounceManager.queueChatMessage === 'function') {
        const queued = await debounceManager.queueChatMessage({
          userId,
          clientCode: clientId,
          text: message,
          flushContext: {
            origin: 'playground',
            clientId
          },
          processContext
        });

        if (!queued.accepted) {
          return res.json({
            ok: true,
            userId,
            queued: false,
            reason: 'ignored_locked',
            reply: '',
            tools: [],
            simulatedDocuments: [],
            locked: true
          });
        }

        if (queued.reason === 'processed') {
          const payload = typeof queued.reply === 'string'
            ? { reply: queued.reply, tools: [], locked: false, items: [] }
            : (queued.reply || {});
          return res.json({
            ok: true,
            userId,
            queued: false,
            reason: 'ai_reply',
            reply: payload.reply,
            tools: payload.tools || [],
            simulatedDocuments: captured,
            locked: Boolean(payload.locked)
          });
        }

        return res.json({
          ok: true,
          userId,
          queued: true,
          reason: 'ai_queued',
          reply: '',
          tools: [],
          simulatedDocuments: [],
          locked: false,
          flushAt: queued.flushAt ? timestampToIso(queued.flushAt) : null
        });
      }

      const result = await openAIManager.processMessage(userId, message, clientId, processContext);
      const payload = typeof result === 'string'
        ? { reply: result, tools: [], locked: false, items: [] }
        : result;

      res.json({
        ok: true,
        reply: payload.reply,
        userId,
        tools: payload.tools || [],
        simulatedDocuments: captured,
        locked: Boolean(payload.locked)
      });
    } catch (error) {
      console.error('Error en playground chat:', error);
      res.status(500).json({
        ok: false,
        error: 'Error procesando mensaje del playground',
        details: error.message
      });
    }
  });

  app.get('/clients/status', requireAdminAuth, async (req, res) => {
    try {
      const currentClients = webhookManager.commandManager.getClientConfig();
      const clientsInfo = Object.entries(currentClients).map(([id, client]) => ({
        id: id,
        name: client.name,
        adminPhone: client.adminPhone,
        assistantPhone: client.assistantPhone,
        botStatus: client.botStatus,
        status: client.status,
        lastUpdated: client.updatedAt
      }));

      res.json({
        ok: true,
        count: Object.keys(currentClients).length,
        clients: clientsInfo,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      console.error('Error obteniendo estado de clientes:', error);
      res.status(500).json({
        ok: false,
        error: 'Error obteniendo estado de clientes',
        details: error.message
      });
    }
  });

  app.get('/clients/stats/overview', requireAdminAuth, async (req, res) => {
    try {
      const stats = await webhookManager.commandManager.firebaseService.getClientStats();

      res.json({
        ok: true,
        stats: stats
      });
    } catch (error) {
      console.error('Error obteniendo estadísticas:', error);
      res.status(500).json({
        ok: false,
        error: 'Error obteniendo estadísticas',
        details: error.message
      });
    }
  });

  app.post('/clients/reload', requireAdminAuth, async (req, res) => {
    try {
      console.log('🔄 Iniciando recarga de clientes desde Firebase...');

      const beforeCount = Object.keys(webhookManager.commandManager.getClientConfig()).length;
      const beforeClients = Object.keys(webhookManager.commandManager.getClientConfig());

      await webhookManager.commandManager.reloadClients();

      const afterCount = Object.keys(webhookManager.commandManager.getClientConfig()).length;
      const afterClients = Object.keys(webhookManager.commandManager.getClientConfig());

      const addedClients = afterClients.filter(id => !beforeClients.includes(id));
      const removedClients = beforeClients.filter(id => !afterClients.includes(id));

      console.log('✅ Recarga completada:');
      console.log(`- Antes: ${beforeCount} clientes`);
      console.log(`- Después: ${afterCount} clientes`);
      console.log(`- Agregados: ${addedClients.length}`);
      console.log(`- Removidos: ${removedClients.length}`);

      const currentClients = webhookManager.commandManager.getClientConfig();
      const clientsInfo = Object.entries(currentClients).map(([id, client]) => ({
        id: id,
        name: client.name,
        adminPhone: client.adminPhone,
        assistantPhone: client.assistantPhone,
        botStatus: client.botStatus,
        status: client.status
      }));

      res.json({
        ok: true,
        message: 'Clientes recargados exitosamente',
        summary: {
          beforeCount: beforeCount,
          afterCount: afterCount,
          added: addedClients.length,
          removed: removedClients.length,
          changes: addedClients.length > 0 || removedClients.length > 0
        },
        changes: {
          added: addedClients,
          removed: removedClients
        },
        clients: clientsInfo,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      console.error('❌ Error recargando clientes:', error);
      res.status(500).json({
        ok: false,
        error: 'Error recargando clientes',
        details: error.message,
        timestamp: new Date().toISOString()
      });
    }
  });

  app.get('/clients/:clientId', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;

      const client = await webhookManager.commandManager.firebaseService.getClientById(clientId);

      if (!client) {
        return res.status(404).json({
          ok: false,
          error: 'Cliente no encontrado'
        });
      }

      const safeClient = sanitizeClient(client);
      const summary = await calendarSummary(clientId);
      if (summary) safeClient.calendar = summary;

      res.json({
        ok: true,
        client: safeClient
      });
    } catch (error) {
      console.error('Error obteniendo cliente:', error);
      res.status(500).json({
        ok: false,
        error: 'Error obteniendo cliente',
        details: error.message
      });
    }
  });

  app.post('/clients/:clientId/meta/invite', requireAdminAuth, async (req, res) => {
    try {
      if (!(await requireEditLockHolder(firebaseService, req, res, req.params.clientId))) return;
      const result = await metaSignup.regenerateInvite({
        firebaseService,
        clientId: req.params.clientId
      });
      if (commandManager?.reloadClients) {
        await commandManager.reloadClients();
      }
      res.json({
        ok: true,
        client: sanitizeClient(result.client),
        inviteUrl: inviteUrlFor(req, result.invite.token),
        inviteExpiresAt: result.invite.expiresAt
      });
    } catch (error) {
      return sendHttpError(res, error);
    }
  });

  app.post('/clients/:clientId/meta/disconnect', requireAdminAuth, async (req, res) => {
    try {
      if (!(await requireEditLockHolder(firebaseService, req, res, req.params.clientId))) return;
      const result = await metaSignup.disconnectMetaWhatsapp({
        firebaseService,
        commandManager,
        clientId: req.params.clientId
      });
      res.json({
        ok: true,
        client: sanitizeClient(result.client),
        inviteUrl: inviteUrlFor(req, result.invite.token),
        inviteExpiresAt: result.invite.expiresAt
      });
    } catch (error) {
      return sendHttpError(res, error);
    }
  });

  // ==================== ENDPOINTS DE DOCUMENTOS (ADMIN) ====================

  app.get('/clients/:clientId/documents', requireAdminAuth, async (req, res) => {
    try {
      const { clientId } = req.params;

      const client = await webhookManager.commandManager.firebaseService.getClientById(clientId);
      if (!client) {
        return res.status(404).json({
          ok: false,
          error: 'Cliente no encontrado'
        });
      }

      const documents = await documentStore.list(clientId);

      res.json({
        ok: true,
        clientId,
        count: documents.length,
        documents
      });
    } catch (error) {
      console.error('Error listando documentos:', error);
      res.status(500).json({
        ok: false,
        error: 'Error listando documentos',
        details: error.message
      });
    }
  });

  app.post(
    '/clients/:clientId/documents',
    requireAdminAuth,
    (req, res, next) => {
      uploadPdf.single('file')(req, res, (err) => {
        if (err) {
          const status = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
          return res.status(status).json({
            ok: false,
            error: err.message || 'Error al procesar el archivo'
          });
        }
        return next();
      });
    },
    async (req, res) => {
      try {
        const { clientId } = req.params;
        const documentoId = req.body?.documento_id || req.body?.documentoId;

        if (!documentoId) {
          return res.status(400).json({
            ok: false,
            error: 'documento_id es requerido (campo form)'
          });
        }

        if (!req.file || !req.file.buffer) {
          return res.status(400).json({
            ok: false,
            error: 'Archivo PDF requerido (campo multipart "file")'
          });
        }

        const client = await webhookManager.commandManager.firebaseService.getClientById(clientId);
        if (!client) {
          return res.status(404).json({
            ok: false,
            error: 'Cliente no encontrado'
          });
        }

        const saved = await documentStore.save(
          clientId,
          documentoId,
          req.file.buffer,
          req.file.originalname,
          req.file.mimetype
        );

        res.status(201).json({
          ok: true,
          message: 'Documento subido exitosamente',
          clientId,
          document: {
            documentoId: saved.documentoId,
            filename: saved.filename,
            size: saved.size
          }
        });
      } catch (error) {
        console.error('Error subiendo documento:', error);
        const status = /inválido|Solo se permiten|vacío/i.test(error.message) ? 400 : 500;
        res.status(status).json({
          ok: false,
          error: 'Error subiendo documento',
          details: error.message
        });
      }
    }
  );

  app.delete('/clients/:clientId/documents/:documentoId', requireAdminAuth, async (req, res) => {
    try {
      const { clientId, documentoId } = req.params;

      const client = await webhookManager.commandManager.firebaseService.getClientById(clientId);
      if (!client) {
        return res.status(404).json({
          ok: false,
          error: 'Cliente no encontrado'
        });
      }

      const deleted = await documentStore.delete(clientId, documentoId);
      if (!deleted) {
        return res.status(404).json({
          ok: false,
          error: `Documento no encontrado: ${documentoId}`
        });
      }

      res.json({
        ok: true,
        message: 'Documento eliminado exitosamente',
        clientId,
        documentoId
      });
    } catch (error) {
      console.error('Error eliminando documento:', error);
      const status = /inválido/i.test(error.message) ? 400 : 500;
      res.status(status).json({
        ok: false,
        error: 'Error eliminando documento',
        details: error.message
      });
    }
  });

  // ==================== ENDPOINTS DE GESTIÓN DE INSTANCIAS ULTRAMSG ====================

  app.get('/ultramsg/instances', requireAdminAuth, async (req, res) => {
    try {
      const instances = ultraMsgManager.getAllInstances();
      const statuses = await ultraMsgManager.getAllInstancesStatus();

      const instancesInfo = instances.map(instance => ({
        instanceId: instance.instanceId,
        name: instance.name,
        status: statuses[instance.instanceId] || { error: 'No se pudo obtener estado' }
      }));

      res.json({
        ok: true,
        instances: instancesInfo,
        total: instances.length,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      console.error('Error obteniendo estado de instancias:', error);
      res.status(500).json({
        ok: false,
        error: 'Error obteniendo estado de instancias',
        details: error.message
      });
    }
  });

  app.get('/ultramsg/instances/:instanceId', requireAdminAuth, async (req, res) => {
    try {
      const { instanceId } = req.params;

      const instance = ultraMsgManager.getInstance(instanceId);
      if (!instance) {
        return res.status(404).json({
          ok: false,
          error: 'Instancia no encontrada'
        });
      }

      const info = await ultraMsgManager.getInstanceInfo(instanceId);
      const status = await ultraMsgManager.getInstanceStatus(instanceId);
      const isConnected = await ultraMsgManager.isConnected(instanceId);

      res.json({
        ok: true,
        instance: {
          ...instance,
          info: info,
          status: status,
          connected: isConnected
        }
      });
    } catch (error) {
      console.error('Error obteniendo información de instancia:', error);
      res.status(500).json({
        ok: false,
        error: 'Error obteniendo información de instancia',
        details: error.message
      });
    }
  });

  app.post('/ultramsg/instances/:instanceId/send', requireAdminAuth, async (req, res) => {
    try {
      const { instanceId } = req.params;
      const { to, message } = req.body;

      if (!to || !message) {
        return res.status(400).json({
          ok: false,
          error: 'to y message son requeridos'
        });
      }

      const instance = ultraMsgManager.getInstance(instanceId);
      if (!instance) {
        return res.status(404).json({
          ok: false,
          error: 'Instancia no encontrada'
        });
      }

      const response = await ultraMsgManager.sendMessage(to, message, instanceId);

      res.json({
        ok: true,
        response: response,
        instanceName: instance.name
      });
    } catch (error) {
      console.error('Error enviando mensaje:', error);
      res.status(500).json({
        ok: false,
        error: 'Error enviando mensaje',
        details: error.message
      });
    }
  });

  // ==================== ENDPOINTS DE UTILIDAD ====================

  app.get('/health', (req, res) => {
    res.json({
      status: 'OK',
      firestore: describeFirestoreTarget()
    });
  });

  app.post('/test', (req, res) => {
    console.log('=== Test endpoint recibido ===');
    console.log('Headers:', JSON.stringify(req.headers, null, 2));
    console.log('Body:', JSON.stringify(req.body, null, 2));
    res.json({
      status: 'OK',
      message: 'Test endpoint working',
      timestamp: new Date().toISOString(),
      body: req.body
    });
  });

  app.post('/auth/login', (req, res) => {
    const result = matchPanelLogin(req.body);
    if (!result.ok) {
      return res.status(result.status).json({ ok: false, error: result.error });
    }
    return res.json({ ok: true, token: result.token });
  });

  app.post('/auth/login/confirm', async (req, res) => {
    if (!process.env.ADMIN_API_TOKEN) {
      return res.status(503).json({
        ok: false,
        error: 'El inicio de sesión no está configurado'
      });
    }

    const firebaseService = webhookManager?.commandManager?.firebaseService;
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');
    let authenticatedEmail = null;

    if (firebaseService && typeof firebaseService.verifyPanelUser === 'function') {
      try {
        const user = await firebaseService.verifyPanelUser({ email, password });
        if (user && user.email) authenticatedEmail = user.email;
      } catch (err) {
        console.error('Error verificando usuario en Firebase:', err.message);
        return res.status(err.status || 502).json({
          ok: false,
          error: err.status ? err.message : 'No se pudo verificar el usuario en Firebase'
        });
      }
    }

    if (!authenticatedEmail) {
      const result = matchPanelLogin(req.body);
      if (!result.ok) {
        return res.status(result.status).json({ ok: false, error: result.error });
      }
      authenticatedEmail = result.email;
    }

    if (!firebaseService || typeof firebaseService.confirmPanelLogin !== 'function') {
      return res.status(503).json({
        ok: false,
        error: 'Firebase no está disponible para confirmar el inicio de sesión'
      });
    }

    try {
      const confirmation = await firebaseService.confirmPanelLogin({ email: authenticatedEmail });
      return res.json({
        ok: true,
        token: process.env.ADMIN_API_TOKEN,
        confirmation
      });
    } catch (err) {
      console.error('Error confirmando login en Firebase:', err.message);
      return res.status(502).json({
        ok: false,
        error: 'No se pudo confirmar el inicio de sesión en Firebase'
      });
    }
  });

  app.get('/public/meta/config', (_req, res) => {
    const config = publicMetaSignupConfig();
    res.json({
      ok: true,
      configured: config.configured,
      appId: config.appId,
      configId: config.configId,
      graphVersion: config.graphVersion,
      featureType: config.featureType,
      sessionInfoVersion: config.sessionInfoVersion
    });
  });

  app.get('/public/meta/invite/:token', async (req, res) => {
    try {
      if (!firebaseService?.getClientByInviteToken) {
        return res.status(503).json({ ok: false, error: 'Servicio no disponible' });
      }
      const client = await firebaseService.getClientByInviteToken(req.params.token);
      assertInviteUsable(client);
      const config = publicMetaSignupConfig();
      res.json({
        ok: true,
        botName: client.name || client.id,
        status: 'pending',
        configured: config.configured,
        config
      });
    } catch (error) {
      return sendHttpError(res, error);
    }
  });

  app.post('/public/meta/signup', async (req, res) => {
    try {
      const result = await metaSignup.completeEmbeddedSignup({
        firebaseService,
        commandManager,
        token: req.body?.token,
        code: req.body?.code,
        wabaId: req.body?.wabaId || req.body?.waba_id,
        phoneNumberId: req.body?.phoneNumberId || req.body?.phone_number_id,
        businessId: req.body?.businessId || req.body?.business_id,
        event: req.body?.event
      });
      res.status(201).json({
        ok: true,
        displayPhoneNumber: result.displayPhoneNumber,
        coexistenceEnabled: result.coexistenceEnabled,
        phoneNumberId: result.phoneNumberId,
        wabaId: result.wabaId
      });
    } catch (error) {
      return sendHttpError(res, error);
    }
  });

  // ==================== PANEL ADMIN (SPA) ====================

  const publicDir = path.join(__dirname, '../public');
  app.use(express.static(publicDir));
  app.get('/', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });
  app.get('/terminos', (_req, res) => {
    res.sendFile(path.join(publicDir, 'terminos.html'));
  });
  app.get('/privacidad', (_req, res) => {
    res.sendFile(path.join(publicDir, 'privacidad.html'));
  });
  app.get('/eliminar-datos', (_req, res) => {
    res.sendFile(path.join(publicDir, 'eliminar-datos.html'));
  });
  app.get('/vincular/:token', (_req, res) => {
    res.sendFile(path.join(publicDir, 'vincular.html'));
  });

  mountAgendaRoutes(app, {
    agendaService: deps.agendaService || null,
    requireAdminAuth,
    requireEditLock: (req, res, clientId) => requireEditLockHolder(firebaseService, req, res, clientId),
    commandManager,
    firebaseService
  });

  mountBlacklistRoutes(app, {
    firebaseService,
    requireAdminAuth,
    requireEditLock: (req, res, clientId) => requireEditLockHolder(firebaseService, req, res, clientId),
    commandManager
  });

  const bridge = deps.externalBridge || {};
  if (webhookManager && !webhookManager.typingRefresh) {
    webhookManager.typingRefresh = new TypingRefresh();
  }
  mountExternalBridgeRoutes(app, {
    firebaseService,
    metaWhatsappManager: bridge.metaWhatsappManager || webhookManager?.metaWhatsappManager,
    typingRefresh: bridge.typingRefresh || webhookManager?.typingRefresh,
    playgroundBridge
  });

  return app;
}

module.exports = {
  createApp,
  hasUltraMsgFields,
  stripEmptyUltraMsgFields,
  playgroundUserId
};
