const request = require('supertest');
const { createTestApp } = require('../helpers/createTestApp');
const { MemoryPlaygroundBridgeStore } = require('../../src/services/externalBridge/playgroundBridgeStore');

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

  async function savedTrial(playgroundBridge, messageId = 'wamid.playground.abc') {
    await playgroundBridge.saveTrial({
      messageId,
      clientId: 'C1',
      phoneNumberId: '555',
      from: '5216181556489',
      text: 'hola'
    });
    return messageId;
  }

  it('send con wamid.playground. registrado no llama a Graph y deja el texto en el log', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const playgroundBridge = new MemoryPlaygroundBridgeStore();
    const { app, deps } = bridgeApp({ playgroundBridge });
    const messageId = await savedTrial(playgroundBridge);
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', to: '5216181556489', text: 'respuesta', messageId });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, sent: true, playground: true });
    expect(deps.externalBridge.metaWhatsappManager.sendMessage).not.toHaveBeenCalled();
    expect(deps.externalBridge.typingRefresh.stopPhone).toHaveBeenCalledWith('555');
    expect(await playgroundBridge.readLog('C1')).toEqual([
      expect.objectContaining({ role: 'user', text: 'hola', messageId }),
      expect.objectContaining({ role: 'assistant', text: 'respuesta', messageId })
    ]);
  });

  it('dos send con el mismo messageId de prueba agregan dos burbujas', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const playgroundBridge = new MemoryPlaygroundBridgeStore();
    const { app } = bridgeApp({ playgroundBridge });
    const messageId = await savedTrial(playgroundBridge);
    for (const text of ['uno', 'uno']) {
      const res = await request(app)
        .post('/api/whatsapp/send')
        .set('Authorization', 'Bearer bridge-secret')
        .send({ phoneNumberId: '555', to: '5216181556489', text, messageId });
      expect(res.status).toBe(200);
    }
    const assistants = (await playgroundBridge.readLog('C1')).filter((entry) => entry.role === 'assistant');
    expect(assistants.map((entry) => entry.text)).toEqual(['uno', 'uno']);
  });

  it('send con wamid.playground. desconocido responde 404 y no llama a Graph', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const { app, deps } = bridgeApp();
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({
        phoneNumberId: '555',
        to: '5216181556489',
        text: 'respuesta',
        messageId: 'wamid.playground.no-existe'
      });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Prueba de playground no encontrada');
    expect(deps.externalBridge.metaWhatsappManager.sendMessage).not.toHaveBeenCalled();
    expect(deps.externalBridge.typingRefresh.stopPhone).not.toHaveBeenCalled();
  });

  it('send con wamid.playground. y otro phoneNumberId responde 404', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const playgroundBridge = new MemoryPlaygroundBridgeStore();
    const { app, deps } = bridgeApp({ playgroundBridge });
    const messageId = await savedTrial(playgroundBridge);
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '999', to: '5216181556489', text: 'respuesta', messageId });
    expect(res.status).toBe(404);
    expect(deps.externalBridge.metaWhatsappManager.sendMessage).not.toHaveBeenCalled();
    expect((await playgroundBridge.readLog('C1')).some((entry) => entry.role === 'assistant')).toBe(false);
  });

  it('send sin messageId sigue llamando a sendMessage con el teléfono completo', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const { app, deps } = bridgeApp();
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', to: '5216181556489', text: 'hola' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, sent: true });
    expect(deps.externalBridge.metaWhatsappManager.sendMessage).toHaveBeenCalledWith(
      '5216181556489',
      'hola',
      externalClient
    );
  });

  it('send con messageId real sigue llamando a sendMessage', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const { app, deps } = bridgeApp();
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', to: '5216181556489', text: 'hola', messageId: 'wamid.REAL' });
    expect(res.status).toBe(200);
    expect(deps.externalBridge.metaWhatsappManager.sendMessage).toHaveBeenCalledWith(
      '5216181556489',
      'hola',
      externalClient
    );
  });

  it('send playground sin META_ACCESS_TOKEN responde 200 y no 404', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const playgroundBridge = new MemoryPlaygroundBridgeStore();
    const getClientByMetaPhoneNumberId = jest.fn().mockResolvedValue(null);
    const { app, deps } = bridgeApp({
      playgroundBridge,
      firebaseService: { getClientByMetaPhoneNumberId }
    });
    const messageId = await savedTrial(playgroundBridge);
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', to: '5216181556489', text: 'respuesta', messageId });
    expect(res.status).toBe(200);
    expect(res.body.playground).toBe(true);
    expect(getClientByMetaPhoneNumberId).not.toHaveBeenCalled();
    expect(deps.externalBridge.metaWhatsappManager.sendMessage).not.toHaveBeenCalled();
  });

  it('typing con el prefijo no llama a showTyping ni exige el bot de Meta', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const getClientByMetaPhoneNumberId = jest.fn().mockResolvedValue(null);
    const { app, deps } = bridgeApp({
      firebaseService: { getClientByMetaPhoneNumberId }
    });
    const res = await request(app)
      .post('/api/whatsapp/typing')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', messageId: 'wamid.playground.abc' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(deps.externalBridge.metaWhatsappManager.showTyping).not.toHaveBeenCalled();
    expect(getClientByMetaPhoneNumberId).not.toHaveBeenCalled();
  });

  it('texto vacío de una prueba registrada no agrega burbuja ni llama a Graph', async () => {
    process.env.BRIDGE_API_TOKEN = 'bridge-secret';
    const playgroundBridge = new MemoryPlaygroundBridgeStore();
    const { app, deps } = bridgeApp({ playgroundBridge });
    const messageId = await savedTrial(playgroundBridge);
    const res = await request(app)
      .post('/api/whatsapp/send')
      .set('Authorization', 'Bearer bridge-secret')
      .send({ phoneNumberId: '555', to: '5216181556489', text: '   ', messageId });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, sent: false });
    expect(deps.externalBridge.metaWhatsappManager.sendMessage).not.toHaveBeenCalled();
    expect(deps.externalBridge.typingRefresh.stopPhone).toHaveBeenCalledWith('555');
    expect(await playgroundBridge.readLog('C1')).toHaveLength(1);
  });
});
