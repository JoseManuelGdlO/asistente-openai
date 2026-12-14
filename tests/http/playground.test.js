const request = require('supertest');
const { createTestApp, authHeader } = require('../helpers/createTestApp');

describe('Playground', () => {
  it('GET /playground/:clientId incluye pending y debounce', async () => {
    const flushAt = new Date(Date.now() + 2000);
    const { app } = createTestApp({
      commandManager: {
        getAssistantConfig: jest.fn().mockResolvedValue({ clientId: 'C1', prompt: 'hola' })
      },
      openAIManager: {
        getSession: jest.fn().mockResolvedValue({
          items: [{ type: 'message', role: 'user', content: 'previo' }],
          pendingMessages: ['sii', 'perdon'],
          flushAt,
          lockedUntil: null
        })
      }
    });

    const res = await request(app)
      .get('/playground/C1')
      .set(authHeader());

    expect(res.status).toBe(200);
    expect(res.body.userId).toBe('playground_C1');
    expect(res.body.pendingMessages).toEqual(['sii', 'perdon']);
    expect(res.body.flushAt).toBe(flushAt.toISOString());
    expect(res.body.locked).toBe(false);
    expect(typeof res.body.debounceMs).toBe('number');
  });

  it('POST /playground/:clientId/chat encola con debounce', async () => {
    const flushAt = new Date(Date.now() + 2500);
    const queueChatMessage = jest.fn().mockResolvedValue({
      accepted: true,
      reason: 'queued',
      flushAt
    });
    const { app, deps } = createTestApp({
      commandManager: {
        getAssistantConfig: jest.fn().mockResolvedValue({ clientId: 'C1' })
      },
      webhookManager: {
        debounceManager: { queueChatMessage }
      }
    });

    const res = await request(app)
      .post('/playground/C1/chat')
      .set(authHeader())
      .send({ message: 'sii perdoname' });

    expect(res.status).toBe(200);
    expect(res.body.queued).toBe(true);
    expect(res.body.reason).toBe('ai_queued');
    expect(queueChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'playground_C1',
      clientCode: 'C1',
      text: 'sii perdoname',
      flushContext: { origin: 'playground', clientId: 'C1' }
    }));
    expect(deps.openAIManager.processMessage).not.toHaveBeenCalled();
  });

  it('POST /playground/:clientId/chat ignora si hay lock', async () => {
    const queueChatMessage = jest.fn().mockResolvedValue({
      accepted: false,
      reason: 'locked'
    });
    const { app } = createTestApp({
      commandManager: {
        getAssistantConfig: jest.fn().mockResolvedValue({ clientId: 'C1' })
      },
      webhookManager: {
        debounceManager: { queueChatMessage }
      }
    });

    const res = await request(app)
      .post('/playground/C1/chat')
      .set(authHeader())
      .send({ message: 'otro' });

    expect(res.status).toBe(200);
    expect(res.body.locked).toBe(true);
    expect(res.body.reason).toBe('ignored_locked');
    expect(res.body.reply).toBe('');
  });

  function externalApp({ url = 'https://n8n.example/hook', forwardToN8n } = {}) {
    const forward = forwardToN8n || jest.fn().mockResolvedValue(undefined);
    const queueChatMessage = jest.fn();
    const { app, deps, playgroundBridge } = createTestApp({
      commandManager: {
        getClientConfig: jest.fn(() => ({
          C1: {
            externalBridge: true,
            externalWebhookUrl: url
          }
        }))
      },
      webhookManager: {
        forwardToN8n: forward,
        debounceManager: { queueChatMessage }
      }
    });
    return { app, deps, forward, queueChatMessage, playgroundBridge };
  }

  it('POST /playground/:clientId/chat reenvía al webhook del bot externo', async () => {
    const { app, deps, forward, queueChatMessage, playgroundBridge } = externalApp();

    const res = await request(app)
      .post('/playground/C1/chat')
      .set(authHeader())
      .send({ message: 'hola', phoneNumberId: ' 1014648871730756 ', from: ' 5216181556489 ' });

    expect(res.status).toBe(200);
    expect(res.body.reason).toBe('external_forwarded');
    expect(forward).toHaveBeenCalledWith({
      url: 'https://n8n.example/hook',
      payload: expect.objectContaining({
        messageId: expect.stringMatching(/^wamid\.playground\./),
        from: '5216181556489',
        phoneNumberId: '1014648871730756',
        text: 'hola',
        pushName: 'Prueba del panel',
        timestamp: expect.stringMatching(/^\d+$/)
      })
    });
    expect(queueChatMessage).not.toHaveBeenCalled();
    expect(deps.openAIManager.processMessage).not.toHaveBeenCalled();
    const messageId = forward.mock.calls[0][0].payload.messageId;
    expect(messageId).toMatch(/^wamid\.playground\./);
    expect(await playgroundBridge.readLog('C1')).toEqual([
      expect.objectContaining({ role: 'user', text: 'hola', messageId })
    ]);
  });

  it('si n8n falla, el turno del usuario ya está en el log', async () => {
    const { app, playgroundBridge, forward } = externalApp({
      forwardToN8n: jest.fn().mockRejectedValue(new Error('n8n respondió 500'))
    });
    const res = await request(app)
      .post('/playground/C1/chat')
      .set(authHeader())
      .send({ message: 'hola', phoneNumberId: '555', from: '5216181556489' });
    expect(res.status).toBe(502);
    expect(forward).toHaveBeenCalled();
    const log = await playgroundBridge.readLog('C1');
    expect(log).toHaveLength(1);
    expect(log[0]).toEqual(expect.objectContaining({ role: 'user', text: 'hola' }));
    expect(log[0].messageId).toMatch(/^wamid\.playground\./);
  });

  it('GET /playground/:clientId de un bot externo lee el log y no la sesión de OpenAI', async () => {
    const { app, deps, playgroundBridge } = externalApp();
    await playgroundBridge.saveTrial({
      messageId: 'wamid.playground.abc',
      clientId: 'C1',
      phoneNumberId: '555',
      from: '5216181556489',
      text: 'hola'
    });
    const res = await request(app).get('/playground/C1').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.externalBridge).toBe(true);
    expect(res.body.pendingMessages).toEqual([]);
    expect(res.body.locked).toBe(false);
    expect(res.body.items).toEqual([
      { type: 'message', role: 'user', content: 'hola', messageId: 'wamid.playground.abc' }
    ]);
    expect(deps.openAIManager.getSession).not.toHaveBeenCalled();
  });

  it('DELETE /playground/:clientId/bridge-log borra el log y deja la ficha inservible', async () => {
    const { app, playgroundBridge } = externalApp();
    await playgroundBridge.saveTrial({
      messageId: 'wamid.playground.abc',
      clientId: 'C1',
      phoneNumberId: '555',
      from: '5216181556489',
      text: 'hola'
    });
    const deleted = await request(app).delete('/playground/C1/bridge-log').set(authHeader());
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ ok: true });
    const res = await request(app).get('/playground/C1').set(authHeader());
    expect(res.body.items).toEqual([]);
    expect(await playgroundBridge.acceptPlaygroundReply({
      messageId: 'wamid.playground.abc',
      phoneNumberId: '555',
      text: 'tarde'
    })).toEqual({ found: false, reason: 'missing' });
  });

  it('POST /playground/:clientId/chat rechaza el puente sin phoneNumberId o sin URL https', async () => {
    const missingId = externalApp();
    const noId = await request(missingId.app)
      .post('/playground/C1/chat')
      .set(authHeader())
      .send({ message: 'hola', phoneNumberId: '   ' });

    expect(noId.status).toBe(400);
    expect(noId.body.error).toBe('phoneNumberId es requerido');
    expect(missingId.forward).not.toHaveBeenCalled();

    const missingFrom = externalApp();
    const noFrom = await request(missingFrom.app)
      .post('/playground/C1/chat')
      .set(authHeader())
      .send({ message: 'hola', phoneNumberId: '555', from: '   ' });

    expect(noFrom.status).toBe(400);
    expect(noFrom.body.error).toBe('from es requerido');
    expect(missingFrom.forward).not.toHaveBeenCalled();

    const badUrl = externalApp({ url: 'http://n8n.example/hook' });
    const http = await request(badUrl.app)
      .post('/playground/C1/chat')
      .set(authHeader())
      .send({ message: 'hola', phoneNumberId: '555', from: '5216181556489' });

    expect(http.status).toBe(400);
    expect(http.body.error).toBe('La respuesta externa requiere una URL https');
    expect(badUrl.forward).not.toHaveBeenCalled();
    expect(badUrl.queueChatMessage).not.toHaveBeenCalled();
  });
});
