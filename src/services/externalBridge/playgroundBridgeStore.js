const { collectionName } = require('../firestoreEnv');
const { isPlaygroundMessageId } = require('./contract');

function userEntry({ messageId, text }) {
  return { role: 'user', text: String(text || ''), messageId, at: new Date().toISOString() };
}

function assistantEntry({ messageId, text }) {
  return { role: 'assistant', text: String(text || ''), messageId, at: new Date().toISOString() };
}

class MemoryPlaygroundBridgeStore {
  constructor() {
    this.tickets = new Map();
    this.logs = new Map();
  }

  async saveTrial({ messageId, clientId, phoneNumberId, from, text }) {
    if (!isPlaygroundMessageId(messageId)) {
      throw new Error('messageId de prueba inválido');
    }
    const ticket = {
      messageId,
      clientId: String(clientId),
      phoneNumberId: String(phoneNumberId),
      from: String(from),
      text: String(text || '')
    };
    this.tickets.set(messageId, ticket);
    const messages = this.logs.get(ticket.clientId) || [];
    messages.push(userEntry(ticket));
    this.logs.set(ticket.clientId, messages);
  }

  async acceptPlaygroundReply({ messageId, phoneNumberId, text }) {
    const ticket = this.tickets.get(String(messageId || ''));
    if (!ticket) return { found: false, reason: 'missing' };
    if (ticket.phoneNumberId !== String(phoneNumberId || '')) {
      return { found: false, reason: 'phone_mismatch' };
    }
    if (!String(text || '').trim()) {
      return { found: true, sent: false, clientId: ticket.clientId };
    }
    const messages = this.logs.get(ticket.clientId) || [];
    messages.push(assistantEntry({ messageId: ticket.messageId, text }));
    this.logs.set(ticket.clientId, messages);
    return { found: true, sent: true, clientId: ticket.clientId };
  }

  async readLog(clientId) {
    return (this.logs.get(String(clientId)) || []).map((entry) => ({ ...entry }));
  }

  async clearClient(clientId) {
    const id = String(clientId);
    this.logs.delete(id);
    for (const [messageId, ticket] of this.tickets.entries()) {
      if (ticket.clientId === id) this.tickets.delete(messageId);
    }
  }
}

class FirestorePlaygroundBridgeStore {
  constructor(firebaseService) {
    const prefix = firebaseService.firestoreTarget?.prefix || '';
    this.db = firebaseService.db;
    this.tickets = this.db.collection(collectionName('playground_bridge_tickets', prefix));
    this.logs = this.db.collection(collectionName('playground_bridge_logs', prefix));
  }

  async saveTrial({ messageId, clientId, phoneNumberId, from, text }) {
    if (!isPlaygroundMessageId(messageId)) {
      throw new Error('messageId de prueba inválido');
    }
    const ticket = {
      messageId,
      clientId: String(clientId),
      phoneNumberId: String(phoneNumberId),
      from: String(from),
      text: String(text || '')
    };
    const logRef = this.logs.doc(ticket.clientId);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(logRef);
      const messages = Array.isArray(snap.data()?.messages) ? snap.data().messages.slice() : [];
      messages.push(userEntry(ticket));
      tx.set(this.tickets.doc(messageId), ticket);
      tx.set(logRef, { clientId: ticket.clientId, messages });
    });
  }

  async acceptPlaygroundReply({ messageId, phoneNumberId, text }) {
    const ticketRef = this.tickets.doc(String(messageId || ''));
    const outcome = { found: false, reason: 'missing' };
    await this.db.runTransaction(async (tx) => {
      const ticketSnap = await tx.get(ticketRef);
      if (!ticketSnap.exists) {
        outcome.found = false;
        outcome.reason = 'missing';
        return;
      }
      const ticket = ticketSnap.data();
      if (ticket.phoneNumberId !== String(phoneNumberId || '')) {
        outcome.found = false;
        outcome.reason = 'phone_mismatch';
        return;
      }
      if (!String(text || '').trim()) {
        outcome.found = true;
        outcome.sent = false;
        outcome.clientId = ticket.clientId;
        delete outcome.reason;
        return;
      }
      const logRef = this.logs.doc(ticket.clientId);
      const logSnap = await tx.get(logRef);
      const messages = Array.isArray(logSnap.data()?.messages) ? logSnap.data().messages.slice() : [];
      messages.push(assistantEntry({ messageId: ticket.messageId, text }));
      tx.set(logRef, { clientId: ticket.clientId, messages });
      outcome.found = true;
      outcome.sent = true;
      outcome.clientId = ticket.clientId;
      delete outcome.reason;
    });
    return outcome;
  }

  async readLog(clientId) {
    const snap = await this.logs.doc(String(clientId)).get();
    const messages = snap.exists && Array.isArray(snap.data()?.messages) ? snap.data().messages : [];
    return messages.map((entry) => ({ ...entry }));
  }

  async clearClient(clientId) {
    const id = String(clientId);
    const snap = await this.tickets.where('clientId', '==', id).get();
    const batch = this.db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    batch.delete(this.logs.doc(id));
    await batch.commit();
  }
}

function createPlaygroundBridgeStore(firebaseService) {
  if (firebaseService?.db) return new FirestorePlaygroundBridgeStore(firebaseService);
  if (process.env.NODE_ENV === 'test') return new MemoryPlaygroundBridgeStore();
  throw new Error('El log de prueba del puente requiere Firestore');
}

module.exports = {
  MemoryPlaygroundBridgeStore,
  FirestorePlaygroundBridgeStore,
  createPlaygroundBridgeStore
};
