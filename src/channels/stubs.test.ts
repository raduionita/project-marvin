import { test, expect } from 'bun:test';

import Engine from '../engine.js';
import TelegramChannel from './telegram.js';
import WhatsAppChannel from './whatsapp.js';
import { Message } from '../types.js';

function buildEngine(): Engine {
  const engine = new Engine();
  engine.state = 'load';
  return engine;
}

const message: Message = { role: 'assistant', content: 'hello', group: '1' };

test('telegram stub reports a failed delivery instead of throwing', async () => {
  const channel = new TelegramChannel(buildEngine());
  await channel.load();

  const reply = await channel.sendMessage(message);

  expect(reply.ok).toBe(false);
  expect(reply.error).toContain('not implemented');
  await channel.drop();
});

test('telegram stub info returns no groups instead of throwing', async () => {
  const channel = new TelegramChannel(buildEngine());
  expect(await channel.info()).toEqual({ groups: {} });
});

test('whatsapp stub reports a failed delivery instead of throwing', async () => {
  const channel = new WhatsAppChannel(buildEngine());
  await channel.load();

  const reply = await channel.sendMessage(message);

  expect(reply.ok).toBe(false);
  expect(reply.error).toContain('not implemented');
  await channel.drop();
});

test('whatsapp stub info returns no groups instead of throwing', async () => {
  const channel = new WhatsAppChannel(buildEngine());
  expect(await channel.info()).toEqual({ groups: {} });
});
