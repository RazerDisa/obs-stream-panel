'use strict';
// Свой клиент Edge: протокол как у edge-tts — заголовки, cookie muid, speech.config и ssml, разбор звука.
const test = require('node:test');
const assert = require('node:assert');
const { WebSocketServer } = require('ws');
const edge = require('../../lib/tts/edge.js');

function server(behave) {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0 }, () => resolve({ wss, url: `ws://127.0.0.1:${wss.address().port}/edge/v1?x=1` }));
    wss.on('connection', (ws, req) => behave(ws, req));
  });
}
const audioFrame = (payload, path = 'audio') => {
  const head = Buffer.from(`X-RequestId:1\r\nContent-Type:audio/mpeg\r\nPath:${path}\r\n`);
  const len = Buffer.alloc(2); len.writeUInt16BE(head.length);
  return Buffer.concat([len, head, payload]);
};

test('успешный синтез: заголовки, сообщения и склейка звука', async () => {
  let seen;
  const { wss, url } = await server((ws, req) => {
    const msgs = [];
    ws.on('message', (m) => {
      msgs.push(String(m));
      if (msgs.length === 2) {
        seen = { headers: req.headers, msgs };
        ws.send('X-RequestId:1\r\nPath:turn.start\r\n\r\n{}');
        ws.send(audioFrame(Buffer.alloc(600, 1)));
        ws.send(audioFrame(Buffer.alloc(400, 2)));
        ws.send('X-RequestId:1\r\nPath:turn.end\r\n\r\n{}');
      }
    });
  });
  try {
    const buf = await edge.synthesize('Привет & <мир>\u000b', 'ru-RU-DmitryNeural', { url, rate: '+10%', pitch: '-5Hz' });
    assert.equal(buf.length, 1000);
    assert.match(seen.headers.cookie, /^muid=[0-9A-F]{32};$/);
    assert.equal(seen.headers.origin, 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold');
    assert.match(seen.headers['user-agent'], /Edg\/143/);
    assert.match(seen.msgs[0], /Path:speech\.config[\s\S]*audio-24khz-48kbitrate-mono-mp3/);
    assert.match(seen.msgs[1], /Path:ssml/);
    assert.match(seen.msgs[1], /X-Timestamp:\w{3} \w{3} \d{2} \d{4} \d{2}:\d{2}:\d{2} GMT\+0000 \(Coordinated Universal Time\)Z/);
    assert.match(seen.msgs[1], /<voice name='ru-RU-DmitryNeural'><prosody pitch='-5Hz' rate='\+10%'/);
    assert.match(seen.msgs[1], /Привет &amp; &lt;мир&gt; </, 'текст экранирован, управляющие символы убраны');
  } finally { wss.close(); }
});

test('сервис закрыл соединение без звука — понятная ошибка с кодом, помечена как временная', async () => {
  const { wss, url } = await server((ws) => {
    ws.on('message', () => { ws.send('X-RequestId:1\r\nPath:turn.start\r\n\r\n{}'); ws.terminate(); });
  });
  try {
    await assert.rejects(edge.synthesize('Привет', 'ru-RU-DmitryNeural', { url }), (e) => {
      assert.match(e.message, /не прислав звук \(код 1006/);
      assert.equal(e.transient, true);
      return true;
    });
  } finally { wss.close(); }
});

test('turn.end без звука — ошибка «без звука», не временная', async () => {
  const { wss, url } = await server((ws) => {
    let n = 0;
    ws.on('message', () => { if (++n === 2) ws.send('X-RequestId:1\r\nPath:turn.end\r\n\r\n{}'); });
  });
  try {
    await assert.rejects(edge.synthesize('Привет', 'xx-XX-Nobody', { url }), (e) => {
      assert.match(e.message, /без звука/);
      assert.equal(e.transient, undefined);
      return true;
    });
  } finally { wss.close(); }
});

test('токен Sec-MS-GEC v2 меняется раз в 5 минут', async () => {
  const t = Date.parse('2026-12-21T18:00:10Z');
  assert.equal(await edge.secMsGec(t), await edge.secMsGec(t + 200_000));
  assert.notEqual(await edge.secMsGec(t), await edge.secMsGec(t + 300_000));
  assert.match(await edge.secMsGec(t), /^[0-9A-F]{16}-[0-9A-F]{64}$/);
});
