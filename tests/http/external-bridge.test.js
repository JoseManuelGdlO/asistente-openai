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
