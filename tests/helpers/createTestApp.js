const { createApp } = require('../../src/app');
const { MemoryPlaygroundBridgeStore } = require('../../src/services/externalBridge/playgroundBridgeStore');

const ADMIN_TOKEN = process.env.ADMIN_API_TOKEN || 'test-admin-token';

function fnAsync(value) {
  const impl = typeof value === 'function' ? value : async () => value;
  return jest.fn(impl);
}

function createStubDeps(overrides = {}) {
  const firebaseService = {
    getClientById: fnAsync(null),
    getClientStats: fnAsync({ total: 0 }),
    getClientByInviteToken: fnAsync(null),
    getClientByMetaPhoneNumberId: fnAsync(null),
    updateClient: fnAsync({ id: 'C1' }),
    confirmPanelLogin: fnAsync({ id: 'confirm-1', email: 'admin@asistente.local', confirmedAt: '2026-10-02T00:00:00.000Z' }),
    verifyPanelUser: fnAsync(null),
    getEditLock: fnAsync({ clientId: 'C1', held: false, isHolder: false, expiresAt: null }),
    acquireEditLock: fnAsync({ clientId: 'C1', held: true, isHolder: true, expiresAt: '2099-01-01T00:00:00.000Z' }),
    heartbeatEditLock: fnAsync({ clientId: 'C1', held: true, isHolder: true, expiresAt: '2099-01-01T00:00:00.000Z' }),
    releaseEditLock: fnAsync({ clientId: 'C1', held: false, isHolder: false, expiresAt: null }),
    assertEditLockHolder: fnAsync({ clientId: 'C1', held: true, isHolder: true, expiresAt: '2099-01-01T00:00:00.000Z' }),
    getBlacklist: fnAsync([]),
    addToBlacklist: fnAsync({ added: true, id: 'bl1' }),
    removeFromBlacklist: fnAsync(true),
    ...overrides.firebaseService
  };

  const commandManager = {
    getAllBotsStatus: jest.fn(() => ({})),
    getClientConfig: jest.fn(() => ({})),
    executeCommand: fnAsync('ok'),
    createClient: fnAsync({ client: { id: 'C1' }, assistant: { clientId: 'C1' } }),
    updateClient: fnAsync({ id: 'C1' }),
    deleteClient: fnAsync({ id: 'C1' }),
    listAssistants: fnAsync([]),
    getAssistantConfig: fnAsync(null),
    updateAssistant: fnAsync({ clientId: 'C1' }),
    saveAssistantVersion: fnAsync({ assistant: { clientId: 'C1' }, version: { id: 'v1', label: '', promptExcerpt: '' } }),
    listAssistantVersions: fnAsync([]),
    getAssistantVersion: fnAsync(null),
    restoreAssistantVersion: fnAsync({ clientId: 'C1' }),
    reloadClients: fnAsync(),
    firebaseService,
    ...overrides.commandManager
  };

  const webhookManager = {
    verifyWebhookToken: jest.fn((token) => token === process.env.ULTRAMSG_WEBHOOK_TOKEN),
    handleWebhook: fnAsync({ processed: false, reason: 'invalid_message_format' }),
    handleOwnWebhook: fnAsync({ processed: false, reason: 'invalid_message_format' }),
    handleMetaWebhook: fnAsync({ processed: false, reason: 'no_inbound_messages' }),
    commandManager,
    ...overrides.webhookManager
  };

  const openAIManager = {
    resetSessions: fnAsync(0),
    listSessions: fnAsync([]),
    deleteSessionsByUserId: fnAsync(0),
    deleteSessionsByClientCode: fnAsync(0),
    deleteSession: fnAsync(true),
    getSession: fnAsync(null),
    processMessage: fnAsync({ reply: 'ok', tools: [], locked: false }),
    firebaseService,
    ...overrides.openAIManager
  };

  const userContextManager = {
    markAgendaSent: jest.fn(),
    getUserContext: jest.fn((userId) => ({
      lastMessageType: null,
      lastMessageTime: null,
      confirmationCount: 0,
      isWaitingForConfirmation: false,
      userId
    })),
    clearUserContext: jest.fn(),
    ...overrides.userContextManager
  };

  const schedulerController = {
    getTasksStatus: jest.fn(() => ({ ok: true, tasks: {} })),
    runTaskManually: fnAsync({ ok: true }),
    stopAllTasks: jest.fn(() => ({ ok: true })),
    restartTasks: jest.fn(() => ({ ok: true })),
    ...overrides.schedulerController
  };

  const documentStore = {
    list: fnAsync([]),
    save: fnAsync({ documentoId: 'lista_precios', filename: 'lista_precios.pdf', size: 10 }),
    delete: fnAsync(true),
    ...overrides.documentStore
  };

  const ultraMsgManager = {
    getAllInstances: jest.fn(() => []),
    getAllInstancesStatus: fnAsync({}),
    getInstance: jest.fn(() => null),
    getInstanceInfo: fnAsync({}),
    getInstanceStatus: fnAsync({}),
    isConnected: fnAsync(false),
    sendMessage: fnAsync({ sent: true }),
    instances: new Map(),
    ...overrides.ultraMsgManager
  };

  return {
    ultraMsgManager,
    openAIManager,
    webhookManager,
    userContextManager,
    schedulerController,
    documentStore,
    reinitUltraMsgInstances: overrides.reinitUltraMsgInstances || fnAsync(),
    firebaseService,
    commandManager,
    metaSignup: overrides.metaSignup,
    agendaService: overrides.agendaService || null,
    externalBridge: overrides.externalBridge || null
  };
}

function createTestApp(overrides = {}) {
  const playgroundBridge = overrides.playgroundBridge || new MemoryPlaygroundBridgeStore();
  const deps = createStubDeps(overrides);
  if (!overrides.metaSignup) {
    delete deps.metaSignup;
  }
  deps.playgroundBridge = playgroundBridge;
  const app = createApp(deps);
  return { app, deps, adminToken: ADMIN_TOKEN, playgroundBridge };
}

function authHeader(token = ADMIN_TOKEN) {
  return { Authorization: `Bearer ${token}` };
}

module.exports = {
  ADMIN_TOKEN,
  createStubDeps,
  createTestApp,
  authHeader
};
