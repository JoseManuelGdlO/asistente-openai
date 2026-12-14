const {
  MemoryPlaygroundBridgeStore,
  FirestorePlaygroundBridgeStore
} = require('../../src/services/externalBridge/playgroundBridgeStore');

function fakeDb() {
  const docs = new Map();

  function snapshot(path) {
    const exists = docs.has(path);
    const data = exists ? docs.get(path) : undefined;
    return {
      exists,
      data() {
        if (!data) return undefined;
        return {
          ...data,
          messages: Array.isArray(data.messages) ? data.messages.map((entry) => ({ ...entry })) : data.messages
        };
      }
    };
  }

  function makeRef(path) {
    return {
      path,
      async get() {
        return snapshot(path);
      }
    };
  }

  function collection(name) {
    return {
      name,
      doc(id) {
        return makeRef(`${name}/${id}`);
      },
      where(field, op, value) {
        return {
          async get() {
            const found = [];
            for (const [path, data] of docs.entries()) {
              if (!path.startsWith(`${name}/`)) continue;
              if (op === '==' && data[field] === value) {
                found.push({ ref: makeRef(path) });
              }
            }
            return { docs: found, empty: found.length === 0 };
          }
        };
      }
    };
  }

  return {
    docs,
    collection,
    batch() {
      const ops = [];
      return {
        delete(ref) {
          ops.push(ref.path);
          return this;
        },
        async commit() {
          for (const path of ops) docs.delete(path);
        }
      };
    },
    async runTransaction(fn) {
      const writes = [];
      const tx = {
        async get(ref) {
          return snapshot(ref.path);
        },
        set(ref, data) {
          writes.push([ref.path, data]);
        }
      };
      await fn(tx);
      for (const [path, data] of writes) docs.set(path, data);
    }
  };
}

function trial(overrides = {}) {
  return {
    messageId: 'wamid.playground.abc',
    clientId: 'C1',
    phoneNumberId: '555',
    from: '5216181556489',
    text: 'hola',
    ...overrides
  };
}

function storeCases(label, createStore) {
  describe(label, () => {
    let store;

    beforeEach(() => {
      store = createStore();
    });

    it('saveTrial guarda la ficha y el turno del usuario', async () => {
      await store.saveTrial(trial());
      expect(await store.readLog('C1')).toEqual([
        expect.objectContaining({ role: 'user', text: 'hola', messageId: 'wamid.playground.abc' })
      ]);
    });

    it('saveTrial rechaza un messageId que no es de la prueba', async () => {
      await expect(store.saveTrial(trial({ messageId: 'wamid.real' }))).rejects.toThrow(
        'messageId de prueba inválido'
      );
      expect(await store.readLog('C1')).toEqual([]);
    });

    it('acceptPlaygroundReply agrega burbujas de asistente, incluso si el texto se repite', async () => {
      await store.saveTrial(trial());
      const first = await store.acceptPlaygroundReply({
        messageId: 'wamid.playground.abc',
        phoneNumberId: '555',
        text: 'uno'
      });
      const second = await store.acceptPlaygroundReply({
        messageId: 'wamid.playground.abc',
        phoneNumberId: '555',
        text: 'uno'
      });
      expect(first).toEqual({ found: true, sent: true, clientId: 'C1' });
      expect(second).toEqual({ found: true, sent: true, clientId: 'C1' });
      expect(await store.readLog('C1')).toEqual([
        expect.objectContaining({ role: 'user', text: 'hola' }),
        expect.objectContaining({ role: 'assistant', text: 'uno', messageId: 'wamid.playground.abc' }),
        expect.objectContaining({ role: 'assistant', text: 'uno', messageId: 'wamid.playground.abc' })
      ]);
    });

    it('acceptPlaygroundReply con texto vacío no agrega burbuja', async () => {
      await store.saveTrial(trial());
      const outcome = await store.acceptPlaygroundReply({
        messageId: 'wamid.playground.abc',
        phoneNumberId: '555',
        text: '   '
      });
      expect(outcome).toEqual({ found: true, sent: false, clientId: 'C1' });
      expect(await store.readLog('C1')).toHaveLength(1);
    });

    it('un messageId desconocido no cambia el log', async () => {
      await store.saveTrial(trial());
      const outcome = await store.acceptPlaygroundReply({
        messageId: 'wamid.playground.no-existe',
        phoneNumberId: '555',
        text: 'respuesta'
      });
      expect(outcome).toEqual({ found: false, reason: 'missing' });
      expect(await store.readLog('C1')).toHaveLength(1);
    });

    it('un phoneNumberId distinto no agrega burbuja', async () => {
      await store.saveTrial(trial());
      const outcome = await store.acceptPlaygroundReply({
        messageId: 'wamid.playground.abc',
        phoneNumberId: '999',
        text: 'respuesta'
      });
      expect(outcome).toEqual({ found: false, reason: 'phone_mismatch' });
      expect((await store.readLog('C1')).some((entry) => entry.role === 'assistant')).toBe(false);
    });

    it('clearClient borra el log y deja la ficha inservible', async () => {
      await store.saveTrial(trial());
      await store.clearClient('C1');
      expect(await store.readLog('C1')).toEqual([]);
      expect(await store.acceptPlaygroundReply({
        messageId: 'wamid.playground.abc',
        phoneNumberId: '555',
        text: 'tarde'
      })).toEqual({ found: false, reason: 'missing' });
    });
  });
}

storeCases('memoria', () => new MemoryPlaygroundBridgeStore());

describe('firestore', () => {
  let db;

  storeCases('firestore', () => {
    db = fakeDb();
    return new FirestorePlaygroundBridgeStore({
      db,
      firestoreTarget: { prefix: 'QA_' }
    });
  });

  it('escribe en las colecciones con prefijo QA_', async () => {
    db = fakeDb();
    const store = new FirestorePlaygroundBridgeStore({
      db,
      firestoreTarget: { prefix: 'QA_' }
    });
    await store.saveTrial(trial());
    const paths = [...db.docs.keys()];
    expect(paths).toEqual(expect.arrayContaining([
      'QA_playground_bridge_tickets/wamid.playground.abc',
      'QA_playground_bridge_logs/C1'
    ]));
  });
});
