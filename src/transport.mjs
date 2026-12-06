import * as baileys from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { unlink } from 'node:fs/promises';
import { authState } from './auth.mjs';
import { normalize, recipient } from './messages.mjs';
import { History } from './history.mjs';
import { Documents } from './documents.mjs';
import { Audio } from './audio.mjs';
import { atomic, fail, readJSON, writeJSON, privateDir, hash } from './store.mjs';

export async function createTransport(store, lib = baileys, options = {}) {
  const audio = new Audio(store, lib, options.fetch);
  await audio.init();
  const documents = new Documents(store, lib, (bytes,mime) => audio.transcribe(bytes,mime));
  await documents.init();
  const history = new History(store, async (message, row) => documents.capture(message, row, () => !stopped && status.connected, true), async (message, row) => {
    await audio.remember(message, row);
    return await audio.request(row, () => !stopped && status.connected) ?? row;
  });
  let auth = await authState(store.dir, lib);
  await privateDir(store.path('outgoing'));
  const logger = pino({ level: 'silent' });
  let socket, timer, stopped = false, attempts = 0, pairingRestarts = 0;
  let status = { connected: false, state: 'starting', account: null, qrPath: null };
  let events = Promise.resolve();
  const qrPath = store.qrPath || process.env.EZ_WHATSAPP_QR_PATH || store.path('pairing.png');
  const removeQR = async () => { await unlink(qrPath).catch(e => { if (e.code !== 'ENOENT') throw e; }); status.qrPath = null; };
  const fatal = () => { status = { ...status, connected: false, state: 'storage-error' }; stopped = true; clearTimeout(timer); socket?.end(new Error('Storage failure')); };
  const enqueue = fn => { events = events.then(fn).catch(fatal); };
  const api = {
    onReceipt: async () => {},
    status: () => ({ ...status, audio: audio.status(), ...(status.qrPath ? { qrAgeMs: Date.now() - Date.parse(status.qrCreatedAt), qrRemainingMs: Math.max(0, Date.parse(status.qrCreatedAt) + status.qrRefreshAfterMs - Date.now()) } : {}) }),
    audioConfigure: value => audio.configure(value),
    async audioTranscribe(args) {
      const chat = recipient(args.chat), seq = args.seq;
      if (!Number.isSafeInteger(seq) || seq < 1) throw fail('INVALID_INPUT', 'Supply --seq with one captured incoming audio message');
      const row = (await store.messages(seq - 1, 1)).messages[0];
      const alternate = /^\d+@lid$/.test(row?.chat) && row.phoneJid === chat;
      if (!row || row.seq !== seq || (row.chat !== chat && !alternate) || row.type !== 'audioMessage' || row.fromMe)
        throw fail('NOT_FOUND', 'Incoming audio is not in this account and chat');
      const current = socket, stillCurrent = () => !stopped && status.connected && current === socket;
      const result = await audio.request(row, stillCurrent);
      if (result) return { message: result };
      if (!stillCurrent()) throw fail('UNAVAILABLE', 'WhatsApp must be connected to recover audio');
      const recovery = await history.requestAudio(row, (count, key, timestamp) => {
        if (!stillCurrent()) throw fail('UNAVAILABLE', 'Connection changed');
        return current.fetchMessageHistory(count, key, timestamp);
      });
      return { message: await store.readMessage(row), recovery };
    },
    async start() { await removeQR(); await connect(); },
    async setup() {
      await events;
      if (!stopped && status.state === 'needs-link' && !auth.state.creds.me) {
        attempts = 0; pairingRestarts = 0;
        await connect();
      }
      return api.status();
    },
    async close() { stopped = true; clearTimeout(timer); socket?.end(undefined); await events; await history.queue; await auth.flush(); await removeQR(); },
    documentRead: row => documents.read(row),
    documentReplay: (chat, seq) => documents.replay(chat, seq),
    historyStatus: () => history.status(),
    async historyRequest(args) {
      if (stopped || !status.connected) throw fail('UNAVAILABLE', 'WhatsApp must be connected to request history');
      const current = socket;
      return history.request(args, (count, key, timestamp) => {
        if (stopped || !status.connected || socket !== current) throw fail('UNAVAILABLE', 'Connection changed');
        return current.fetchMessageHistory(count, key, timestamp);
      });
    },
    async repair() {
      await events;
      if (stopped || status.connected || status.state !== 'needs-attention' || status.disconnectCode !== lib.DisconnectReason.loggedOut)
        throw fail('REPAIR_NOT_ALLOWED', 'Repair requires a logged-out (401) session; inspect doctor');
      // Claim the transition before awaiting I/O so concurrent requests cannot reset twice.
      status = { connected: false, state: 'repairing', account: null, qrPath: null };
      const previous = socket;
      socket = null;
      clearTimeout(timer);
      try {
        await auth.retire();
        previous?.end(undefined);
        await removeQR();
        auth = await authState(store.dir, lib, true);
        await auth.save();
        attempts = 0; pairingRestarts = 0;
        await connect();
        return api.status();
      } catch (error) { fatal(); throw error; }
    },
    async verify(jid) {
      if (!status.connected) throw fail('UNAVAILABLE', 'WhatsApp is not connected');
      if (jid.endsWith('@g.us')) {
        const group = await socket.groupMetadata(jid);
        return { exists: Boolean(group?.id), jid, kind: 'group' };
      }
      if (jid.endsWith('@lid')) {
        // Exact LID addressing is supported only for an observed local conversation.
        const rows = await store.messages(0, 1, jid);
        return { exists: rows.messages.length > 0, jid, kind: 'observed-lid' };
      }
      const result = await socket.onWhatsApp(jid);
      return { exists: result?.[0]?.exists === true, jid: result?.[0]?.jid ?? jid, kind: 'phone' };
    },
    async send(jid, text, messageId, expectedAccount, audio) {
      // Provider protocol resend requests need the original payload, not another user send.
      await writeJSON(store.path(`outgoing/${hash(messageId)}.json`), audio ? {} : { conversation: text });
      if (expectedAccount && (!status.connected || status.account?.jid !== expectedAccount)) throw fail('ACCOUNT_MISMATCH', 'Task account changed before dispatch');
      const result = await socket.sendMessage(jid, audio ? { audio, mimetype: 'audio/ogg; codecs=opus', ptt: true } : { text }, { messageId });
      if (audio && result?.message) await writeJSON(store.path(`outgoing/${hash(messageId)}.json`), result.message);
      return { id: result?.key?.id };
    }
  };
  async function connect() {
    if (stopped) return;
    status = { ...status, connected: false, state: 'connecting' };
    // The pinned Baileys build hardcodes a WhatsApp Web revision that WhatsApp eventually rejects (close code 405);
    // ask WhatsApp for the current one on every connect. On fetch failure or timeout Baileys returns its bundled version.
    const { version } = await lib.fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) });
    if (stopped) return;
    socket = lib.default({
      auth: auth.state, logger, version, markOnlineOnConnect: false, emitOwnEvents: false,
      getMessage: async key => key.id ? await readJSON(store.path(`outgoing/${hash(key.id)}.json`), undefined) : undefined
    });
    const current = socket;
    let qrCount = 0;
    const currentAuth = auth;
    current.ev.on('creds.update', () => enqueue(() => current === socket && !stopped ? currentAuth.save() : undefined));
    current.ev.on('connection.update', update => {
      const receivedAt = new Date().toISOString();
      enqueue(async () => {
      if (current !== socket || stopped) return;
      if (update.qr) {
        const qrCreatedAt = receivedAt;
        // Baileys rc14 rotates the first QR after 60s, later references after 20s.
        // Report that window, but leave the actual timer with the provider.
        const qrRefreshAfterMs = ++qrCount === 1 ? 60000 : 20000;
        await atomic(qrPath, await QRCode.toBuffer(update.qr, { type: 'png', width: 640, margin: 4 }));
        status = { ...status, state: 'needs-scan', qrPath, qrCreatedAt, qrRefreshAfterMs };
      }
      if (update.connection === 'open') {
        attempts = 0; await removeQR();
        const jid = lib.jidNormalizedUser(current.user.id);
        const identity = await readJSON(store.path('identity.json'), null);
        if (identity && identity.jid !== jid) {
          status = { connected: false, state: 'account-mismatch', account: { jid }, qrPath: null };
          stopped = true; current.end(new Error('Account mismatch')); return;
        }
        if (!identity) await writeJSON(store.path('identity.json'), { jid });
        status = { connected: true, state: 'connected', account: { jid: lib.jidNormalizedUser(current.user.id), name: current.user.name ?? null }, qrPath: null };
      }
      if (update.connection === 'close') {
        await removeQR();
        const code = update.lastDisconnect?.error?.output?.statusCode;
        const terminal = [lib.DisconnectReason.loggedOut, lib.DisconnectReason.badSession, lib.DisconnectReason.connectionReplaced, lib.DisconnectReason.forbidden].includes(code);
        // Unlinked QR sessions stop on expiry/failure, as in the legacy bridge.
        // Only a successful pairing's bounded 515 restart may continue before me exists.
        const paired = Boolean(auth.state.creds.me);
        const pairingRestart = code === lib.DisconnectReason.restartRequired && ++pairingRestarts <= 3;
        const reconnect = !terminal && (paired || pairingRestart);
        status = { ...status, connected: false, state: terminal ? 'needs-attention' : reconnect ? 'reconnecting' : 'needs-link', disconnectCode: code ?? null };
        if (reconnect) {
          // Transport lifecycle only; never retries a user operation or chooses a fallback tool.
          const delay = code === lib.DisconnectReason.restartRequired ? 0 : Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5));
          timer = setTimeout(connect, delay);
        }
      }
      });
    });
    current.ev.on('messaging-history.set', batch => enqueue(async () => {
      if (current !== socket || stopped || !status.connected) return;
      await history.receive(batch, lib.normalizeMessageContent, lib.proto.HistorySync.HistorySyncType.ON_DEMAND);
    }));
    current.ev.on('messages.upsert', batch => enqueue(async () => {
      if (current !== socket || stopped) return;
      for (const message of batch.messages) {
        const row = normalize(message, lib.normalizeMessageContent, batch.type);
        if (row && !await store.hasMessage(row)) {
          const stillCurrent = () => current === socket && !stopped && status.connected;
          if (await audio.processing(row, stillCurrent)) {
            await store.ingest({ ...row, transcription: { state: 'processing' } });
            const captured = await audio.capture(message, await store.readMessage(row), stillCurrent);
            await store.updateMessage({ ...captured, transcription: captured.transcription?.state === 'processing' ? { state: 'skipped' } : captured.transcription });
          } else if (['documentMessage','imageMessage','videoMessage'].includes(row.type) && !row.fromMe && await documents.target(row)) {
            await store.ingest({ ...row, document: { state: 'processing' } });
            const captured = await documents.capture(message, await store.readMessage(row), stillCurrent);
            await store.updateMessage({ ...captured, document: captured.document?.state === 'processing' ? { state: 'failed', code: 'DOCUMENT_CAPTURE_CANCELLED' } : captured.document });
          } else await store.ingest(await audio.capture(message, row, stillCurrent));
        }
        if (message.key?.fromMe && message.key.id) await api.onReceipt(message.key.id, 'accepted');
      }
    }));
    current.ev.on('messages.update', updates => enqueue(async () => {
      if (current !== socket || stopped) return;
      for (const { key, update } of updates) {
        if (!key.fromMe || !key.id) continue;
        const s = update.status;
        if (s >= 4) await api.onReceipt(key.id, 'read');
        else if (s === 3) await api.onReceipt(key.id, 'delivered');
        else if (s === 2) await api.onReceipt(key.id, 'accepted');
      }
    }));
    current.ev.on('message-receipt.update', updates => enqueue(async () => {
      if (current !== socket || stopped) return;
      for (const { key, receipt } of updates) {
        // Group receipts are per participant; do not claim whole-group delivery.
        if (!key.fromMe || key.remoteJid?.endsWith('@g.us')) continue;
        if (receipt.readTimestamp || receipt.playedTimestamp) await api.onReceipt(key.id, 'read');
        else if (receipt.receiptTimestamp) await api.onReceipt(key.id, 'delivered');
      }
    }));
  }
  return api;
}
