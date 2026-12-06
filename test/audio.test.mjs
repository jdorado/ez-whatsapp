import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { Audio, maxAudioBytes } from '../src/audio.mjs';
import { Store, hash } from '../src/store.mjs';
import { Policy } from '../src/policy.mjs';
import { createTransport } from '../src/transport.mjs';
import * as baileys from '@whiskeysockets/baileys';

const contact = '15551234567@s.whatsapp.net';
const key = 'fixture-private-key-123456789';
const voice = () => ({ key: { id: 'voice-1', remoteJid: contact, fromMe: false }, messageTimestamp: Date.now() / 1000,
  message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 4, fileLength: 5, url: 'https://mmg.whatsapp.net/audio', mediaKey: Buffer.from('fixture') } } });
const row = () => ({ id: 'voice-1', chat: contact, participant: null, fromMe: false, source: 'notify', timestamp: Date.now() / 1000, type: 'audioMessage', text: null, mediaAvailable: true });
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ezwa-audio-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(dir); await store.init();
  const policy = new Policy(store); await policy.watch(contact, Date.now() + 3600000);
  let downloads = 0, requests = 0;
  const lib = { ...baileys, downloadContentFromMessage: async () => { downloads++; return Readable.from([Buffer.from('audio')]); } };
  const fetch = async (url, options) => {
    requests++;
    assert.equal(new URL(url).hostname, 'generativelanguage.googleapis.com');
    assert.equal(options.headers['x-goog-api-key'], key);
    assert.equal(JSON.parse(options.body).contents[0].parts[1].inlineData.data, Buffer.from('audio').toString('base64'));
    return new Response(JSON.stringify({ responseId: 'receipt-1', candidates: [{ content: { parts: [{ text: 'El proveedor llegó tarde.' }] } }] }));
  };
  const audio = new Audio(store, lib, fetch); await audio.init();
  await audio.configure({ geminiApiKey: 'AQ.' + 'a'.repeat(50) });
  await assert.rejects(audio.configure({ geminiApiKey: 'AQ.' + 'a'.repeat(30) + '\n' }), { code: 'INVALID_INPUT' });
  await audio.configure({ geminiApiKey: key });
  return { store, policy, audio, lib, fetch, counts: () => ({ downloads, requests }) };
}
test('watched voice captures a sourced transcript; credentials and originals stay private', async t => {
  const f = await fixture(t); const result = await f.audio.capture(voice(), row());
  assert.equal(result.text, 'El proveedor llegó tarde.');
  assert.equal(result.transcription.state, 'transcribed');
  assert.equal(result.transcription.responseId, 'receipt-1');
  const file = f.store.path(`audio/${hash(JSON.stringify([contact, 'voice-1', false, null]))}.bin`);
  assert.equal((await readFile(file)).toString(), 'audio'); assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(f.store.path('audio-config.json'))).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(f.audio.status()).includes(key)); assert.ok(!JSON.stringify(result).includes(key));
  await f.audio.configure({ geminiApiKey: null });
  assert.equal(f.audio.status().configured, false);
  assert.equal((await f.audio.capture(voice(), row())).transcription.state, 'unconfigured');
});
test('unwatched, outgoing, historical and revoked audio never reaches transcription', async t => {
  const f = await fixture(t);
  for (const candidate of [{ ...row(), chat: '15559999999@s.whatsapp.net' }, { ...row(), fromMe: true }, { ...row(), source: 'history' }])
    assert.equal((await f.audio.capture(voice(), candidate)).text, null);
  assert.deepEqual(f.counts(), { downloads: 0, requests: 0 });
  f.lib.downloadContentFromMessage = async () => { await f.policy.unwatch(contact); return Readable.from([Buffer.from('audio')]); };
  assert.equal((await f.audio.capture(voice(), row())).text, null);
  assert.equal(f.counts().requests, 0);
});
test('size and source validation rejects unsafe media before egress; streamed size is enforced', async t => {
  const f = await fixture(t);
  const oversized = voice(); oversized.message.audioMessage.fileLength = maxAudioBytes + 1;
  assert.equal((await f.audio.capture(oversized, row())).transcription.code, 'AUDIO_TOO_LARGE');
  for (const url of ['http://mmg.whatsapp.net/a', 'https://127.0.0.1/a', 'https://whatsapp.net.attacker.test/a', 'https://key@mmg.whatsapp.net/a']) {
    const message = voice(); message.message.audioMessage.url = url;
    assert.equal((await f.audio.capture(message, row())).transcription.code, 'AUDIO_SOURCE_INVALID');
  }
  assert.deepEqual(f.counts(), { downloads: 0, requests: 0 });
  f.lib.downloadContentFromMessage = async () => Readable.from([Buffer.alloc(maxAudioBytes), Buffer.from('x')]);
  assert.equal((await f.audio.capture(voice(), row())).transcription.code, 'AUDIO_TOO_LARGE');
  assert.equal(f.counts().requests, 0);
});
test('transcription errors preserve capture and never expose provider errors or retry', async t => {
  const f = await fixture(t); let calls = 0;
  f.audio.fetch = async () => { calls++; throw new Error(key); };
  const result = await f.audio.capture(voice(), row());
  assert.equal(result.text, null); assert.equal(result.transcription.code, 'TRANSCRIPTION_FAILED');
  assert.ok(!JSON.stringify(result).includes(key)); assert.equal(calls, 1);
});
test('real provider event path deduplicates speech and dispatches transcript through the existing watch', async t => {
  const f = await fixture(t); let socket;
  const lib = { ...f.lib, fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }), default: () => (socket = { ev: new EventEmitter(), user: { id: '15551230000:1@s.whatsapp.net' }, end() {} }) };
  const transport = await createTransport(f.store, lib, { fetch: f.fetch });
  t.after(() => transport.close()); await transport.start();
  socket.ev.emit('connection.update', { connection: 'open' });
  const until = async condition => { for (let i = 0; i < 200; i++) { if (await condition()) return; await new Promise(r => setTimeout(r, 5)); } assert.fail('Provider event did not settle'); };
  await until(() => transport.status().connected);
  socket.ev.emit('messages.upsert', { type: 'notify', messages: [voice(), voice()] });
  await until(async () => (await f.store.messages()).messages[0]?.transcription?.state === 'transcribed');
  await transport.close();
  assert.deepEqual(f.counts(), { downloads: 1, requests: 1 });
  const events = await f.policy.events(); assert.equal(events.events.length, 1);
  const content = JSON.parse(events.events[0].text);
  assert.equal(content.type, 'audioMessage'); assert.equal(content.text, 'El proveedor llegó tarde.');
  assert.equal(content.transcription.state, 'transcribed');
});
test('processing audio is durable but not dispatched; restart marks interrupted without retry', async t => {
  const f = await fixture(t);
  await f.store.ingest({ ...row(), transcription: { state: 'processing' } });
  assert.deepEqual(await f.policy.events(), { cursor: 0, events: [] });
  assert.deepEqual(await f.policy.check(['1']), { events: [] });
  await new Audio(f.store, f.lib, f.fetch).init();
  const events = await f.policy.events();
  assert.equal(events.cursor, 1);
  assert.equal(JSON.parse(events.events[0].text).transcription.code, 'TRANSCRIPTION_INTERRUPTED');
  assert.deepEqual(f.counts(), { downloads: 0, requests: 0 });
});
test('installed Baileys forwards download cancellation and propagates upstream body errors', { timeout: 2000 }, async t => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_url, options) => new Promise((_resolve, reject) => {
    assert.equal(options.redirect, 'error');
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  });
  await assert.rejects(baileys.getHttpStream('https://mmg.whatsapp.net/audio', { signal: AbortSignal.timeout(50), redirect: 'error' }));
  let cancelled = false;
  globalThis.fetch = async (_url, options) => new Response(new ReadableStream({
    start(controller) { options.signal.addEventListener('abort', () => controller.error(new Error('fixture upstream failure')), { once: true }); },
    cancel() { cancelled = true; }
  }));
  const stream = await baileys.downloadEncryptedContent('https://mmg.whatsapp.net/audio', { cipherKey: Buffer.alloc(32), iv: Buffer.alloc(16) }, { options: { signal: AbortSignal.timeout(50) } });
  await assert.rejects(async () => { for await (const _chunk of stream) {} }, /fixture upstream failure/);
  const oversized = await baileys.downloadEncryptedContent('https://mmg.whatsapp.net/audio', { cipherKey: Buffer.alloc(32), iv: Buffer.alloc(16) }, { options: { signal: new AbortController().signal } });
  oversized.destroy();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(cancelled, true);
});

test('provider transport uploads voice as push-to-talk audio and preserves the provider resend message', async t => {
  const f=await fixture(t);let socket,request,settings;
  const lib={ ...f.lib, fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }), default: options => {
    settings=options;
    return socket={ev:new EventEmitter(),user:{id:'15551230000:1@s.whatsapp.net'},end(){},
      sendMessage:async (_jid,content,{messageId}) => { request=content;return {key:{id:messageId},message:{audioMessage:{url:'https://mmg.whatsapp.net/fixture'}}}; }};
  }};
  const transport=await createTransport(f.store,lib,{fetch:f.fetch});t.after(()=>transport.close());await transport.start();
  socket.ev.emit('connection.update',{connection:'open'});
  for(let i=0;i<100&&!transport.status().connected;i++)await new Promise(r=>setTimeout(r,5));
  const audio=Buffer.from('OggSfixture OpusHead');
  await transport.send(contact,'Spoken fixture','fixture-audio-id','15551230000@s.whatsapp.net',audio);
  assert.deepEqual(request,{audio,mimetype:'audio/ogg; codecs=opus',ptt:true});
  const original=await settings.getMessage({id:'fixture-audio-id'});
  assert.equal(original.audioMessage.url,'https://mmg.whatsapp.net/fixture');assert.equal(original.conversation,undefined);
});

// Video capture reuses the same faithful speech operation, with no image reasoning.
test('video speech shares the configured transcriber and receipt without another download', async t => {
  const f=await fixture(t);
  f.audio.fetch=async (_url,options)=>{
    const body=JSON.parse(options.body);
    assert.equal(body.contents[0].parts[1].inlineData.mimeType,'video/mp4');
    assert.equal(body.contents[0].parts[1].inlineData.data,Buffer.from('mp4 fixture').toString('base64'));
    return new Response(JSON.stringify({responseId:'video-speech-1',candidates:[{content:{parts:[{text:'We close at six.'}]}}]}));
  };
  const result=await f.audio.transcribe(Buffer.from('mp4 fixture'),'video/mp4');
  assert.equal(result.text,'We close at six.');
  assert.equal(result.transcription.responseId,'video-speech-1');
  assert.equal(result.transcription.mimeType,'video/mp4');
  assert.equal(f.counts().downloads,0);
  assert.ok(!JSON.stringify(result).includes(key));
});
