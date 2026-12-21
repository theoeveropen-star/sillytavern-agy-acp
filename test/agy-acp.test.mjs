// SPDX-License-Identifier: AGPL-3.0-or-later
// Offline tests: node --test test/agy-acp.test.mjs
// No network, no real agy, no model. The backend runs inside a throw-away mini SillyTavern tree
// (only a stub src/util.js) and spawns test/fake-agy.cjs instead of agy.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-test-'));
const backends = path.join(temp, 'st', 'src', 'endpoints', 'backends');
fs.mkdirSync(backends, { recursive: true });
for (const f of ['agy-acp.js', 'agy-acp-context.js']) {
    fs.copyFileSync(path.join(REPO, 'src', 'endpoints', 'backends', f), path.join(backends, f));
}
// Stand-in for SillyTavern's src/util.js (only getConfigValue is used).
fs.writeFileSync(path.join(temp, 'st', 'src', 'util.js'),
    'export function getConfigValue(key, fallback) { return globalThis.__agyTestConfig?.[key] ?? fallback; }\n');
fs.writeFileSync(path.join(temp, 'st', 'package.json'), '{"type":"module"}\n');
const fake = path.join(temp, 'fake-agy');
fs.copyFileSync(path.join(HERE, 'fake-agy.cjs'), fake);
fs.chmodSync(fake, 0o700);
const LOG = path.join(temp, 'agy.jsonl');

Object.assign(process.env, {
    AGY_BIN: fake,
    AGY_SOURCE_OAUTH_TOKEN: path.join(temp, 'absent-token'),
    AGY_SOURCE_INSTALL_ID: path.join(temp, 'absent-id'),
    AGY_ACP_HOME: path.join(temp, 'home'),
    AGY_ACP_WORKDIR: path.join(temp, 'work'),
    FAKE_AGY_LOG: LOG,
    FAKE_AGY_MODE: 'ok',
});
const { handleAgyAcpGenerate: generate, handleAgyAcpStatus: status } = await import(path.join(backends, 'agy-acp.js'));
const { ACP_TEXT_LIMIT: limit, planPromptTurns, rejoinTurns, splitPromptTurns, textBytes } =
    await import(path.join(backends, 'agy-acp-context.js'));

after(() => {
    process.emit('SIGTERM'); // the module's own shutdown handler closes every agy it started
    fs.rmSync(temp, { recursive: true, force: true });
});

class Response extends EventEmitter {
    headers = {};
    chunks = [];
    code = 200;
    writableEnded = false;
    headersSent = false;
    setHeader(k, v) { this.headers[k] = v; }
    flushHeaders() { this.headersSent = true; }
    status(code) { this.code = code; return this; }
    send(body) { this.body = body; this.headersSent = true; this.writableEnded = true; return this; }
    write(s) { this.headersSent = true; this.chunks.push(s); return true; }
    end() { this.writableEnded = true; }
    sse() {
        return this.chunks.join('').split('\n\n').filter(l => l.startsWith('data: ') && l !== 'data: [DONE]')
            .map(l => JSON.parse(l.slice(6)));
    }
}

const turnsLog = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const resetLog = () => fs.rmSync(LOG, { force: true });
async function run(chat, messages, { type = 'normal', stream = false, mode = 'ok' } = {}) {
    process.env.FAKE_AGY_MODE = mode;
    resetLog();
    const response = new Response();
    await generate({ body: { acp_chat_id: chat, acp_request_type: type, stream, messages } }, response);
    return response;
}
const row = (role, text, images = []) => ({ role, text, images });
const msg = (role, content) => ({ role, content });
const header = { type: 'text', text: '[SillyTavern Story Context]\nhead' };
const picture = { type: 'image', mimeType: 'image/png', data: 'AQID' };
// Rendered like buildFullPromptBlocks: header, scenario, history, latest message, images.
const longBlocks = () => [
    header,
    { type: 'text', text: '[Scenario, Character & Preset]\n' + '设'.repeat(40000) + '\n' + '定🌏'.repeat(5000) },
    { type: 'text', text: '[Conversation History]\n\n' + ('史'.repeat(99) + '\n').repeat(400) },
    { type: 'text', text: '[Current User Message]\nnow' },
    picture,
];
// A chat whose history alone is ~250 KB: needs a preload turn.
const longChat = () => [
    msg('system', 'card and preset'),
    msg('user', 'opening'),
    msg('assistant', '旧'.repeat(64500) + 'END-OF-OLD'),
    msg('user', 'middle'),
    msg('assistant', '<content>latest scene</content>'),
    msg('user', 'input'),
];

// ---- pure budgeting ---------------------------------------------------------

test('prompts under the cap are sent unchanged as one turn (images kept)', () => {
    const blocks = [header, { type: 'text', text: '[Current User Message]\nhi' }, picture];
    const plan = planPromptTurns(blocks);
    assert.deepEqual(plan.turns, [blocks]);
    assert.equal(plan.turns[0], blocks);
    assert.deepEqual(plan.steps, []);
});

test('the cap counts UTF-8 bytes of all text blocks: exact fit is one turn, one byte over is not', () => {
    const base = textBytes([header, { type: 'text', text: '例🌏' }]);
    const fits = [header, { type: 'text', text: '例🌏' + 'x'.repeat(limit - base) }];
    assert.equal(textBytes(fits), limit);
    assert.equal(planPromptTurns(fits).turns.length, 1);
    // One byte over with nothing older to move: the latest message alone is too long -> refuse.
    const over = [header, { type: 'text', text: fits[1].text + '!' }];
    assert.equal(planPromptTurns(over).turns, null);
    assert.equal(splitPromptTurns(over), null);
});

test('splitter keeps every byte in order, the header and images in the last turn, each turn under the cap', () => {
    const blocks = longBlocks();
    const turns = splitPromptTurns(blocks);
    assert.ok(turns.length >= 2 && turns.length <= 3, `turns=${turns.length}`);
    for (const t of turns) assert.ok(textBytes(t) <= limit);
    const last = turns.at(-1);
    assert.equal(last[0], blocks[0], 'header leads the real turn');
    assert.deepEqual(last.at(-1), picture, 'images stay with the real turn');
    assert.equal(last.at(-2), blocks[3], 'latest message is the last text');
    assert.ok(turns.slice(0, -1).every(t => t.length === 1 && t[0].type === 'text'), 'preload turns are text only');
    assert.deepEqual(rejoinTurns(turns), { header: blocks[0].text, body: blocks.slice(1, 4).map(b => b.text).join('\n\n') });
    assert.ok(textBytes(last) > 150000, 'the real turn is filled with the newest context first');
    for (const t of turns) assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(t.map(b => b.text || '').join('')), 'no split surrogate pair');
});

test('splitter caps the number of turns; plan refuses instead of shortening', () => {
    const blocks = longBlocks();
    assert.equal(splitPromptTurns(blocks, 2).length, 2);
    assert.equal(splitPromptTurns(blocks, 1), null);
    const huge = [header, { type: 'text', text: '[Conversation History]\n' + '巨'.repeat(250000) }, { type: 'text', text: 'q' }];
    const plan = planPromptTurns(huge);
    assert.equal(plan.turns, null, '~750 KB needs more than 3 turns');
    assert.equal(plan.original, textBytes(huge));
    const two = planPromptTurns(longBlocks());
    assert.deepEqual(two.steps, [`split${two.turns.length}`]);
});

test('known limit: an image-only latest message cannot be split when the older text block alone is over the cap', () => {
    const blocks = [header, { type: 'text', text: 'h'.repeat(limit) }, picture];
    assert.equal(splitPromptTurns(blocks), null);
});

// ---- request handler against the fake agy -----------------------------------

test('status: lists the fake models and advertises the per-turn limit', async () => {
    const response = new Response();
    await status({}, response);
    assert.equal(response.code, 200);
    assert.deepEqual(response.body.data.map(m => m.id), ['fake-a', 'fake-b']);
    assert.equal(response.headers['X-AGY-ACP-Text-Limit'], String(limit));
});

test('background requests get 403, a prompt that cannot be split gets 413 before agy is started', async () => {
    assert.equal((await run('gate', [msg('user', 'x')], { type: 'quiet' })).code, 403);
    const big = await run('too-big', [msg('user', '大'.repeat(65000))]);
    assert.equal(big.code, 413);
    assert.ok(!big.body.error.message.includes('大'.repeat(8)), 'error does not echo the prompt');
    assert.deepEqual(turnsLog(), [], 'agy never saw a prompt');
});

test('multi-user SillyTavern: generate and status both refuse with 403', async () => {
    globalThis.__agyTestConfig = { enableUserAccounts: true };
    try {
        assert.equal((await run('multi', [msg('user', 'x')])).code, 403);
        const response = new Response();
        await status({}, response);
        assert.equal(response.code, 403);
    } finally {
        delete globalThis.__agyTestConfig;
    }
});

test('long history goes ahead verbatim as a preload turn; only the real turn reaches the chat; then warm reuse', async () => {
    const messages = longChat();
    const first = await run('split', messages);
    assert.equal(first.code, 200);
    assert.equal(first.headers['X-AGY-ACP-Mode'], 'new');
    assert.equal(first.headers['X-AGY-ACP-Turns'], '2');
    assert.equal(first.body.choices[0].message.content, 'story-ok');
    assert.equal(first.body.choices[0].message.reasoning_content, 'think-story', 'acknowledgements are not streamed');
    const sent = turnsLog();
    assert.deepEqual(sent.map(t => t.preload), [true, false]);
    for (const t of sent) assert.ok(t.bytes <= limit);
    assert.equal(Number(first.headers['X-AGY-ACP-Text-Bytes']), sent.reduce((n, t) => n + t.bytes, 0));
    assert.ok(sent[1].text.startsWith('[SillyTavern Story Context]') && sent[1].text.endsWith('[Current User Message]\ninput'));
    const joined = sent[0].text.replace(/^\[SillyTavern long context[^\n]*\n[^\n]*\n\n/, '').replace(/\n\n\[end of part \d+\/\d+\]$/, '') +
        sent[1].text.split('[continued from the previous part]\n')[1];
    for (const part of ['card and preset', 'opening', '旧'.repeat(64500) + 'END-OF-OLD', 'middle', '<content>latest scene</content>']) {
        assert.ok(joined.includes(part), 'nothing shortened');
    }
    assert.ok(joined.indexOf('opening') < joined.indexOf('END-OF-OLD') && joined.indexOf('END-OF-OLD') < joined.indexOf('latest scene'), 'order kept');

    // The finished split turn committed normally, so the next plain message warm-reuses the session.
    messages.push(msg('assistant', 'story-ok'));
    const tooBig = await run('split', [...messages, msg('user', 'input'.repeat(41000))]);
    assert.equal(tooBig.code, 413, 'warm path respects the cap and refuses before touching the session');
    const warm = await run('split', [...messages, msg('user', 'input-2')]);
    assert.equal(warm.headers['X-AGY-ACP-Mode'], 'warm', 'the refused request did not close the session');
    assert.equal(warm.headers['X-AGY-ACP-Turns'], '1');
    assert.equal(Number(warm.headers['X-AGY-ACP-Text-Bytes']), Buffer.byteLength('input-2'));
    assert.deepEqual(turnsLog().map(t => t.text), ['input-2']);
});

test('warm reuse whose incremental update is over the cap falls back to a fresh, split session', async () => {
    const messages = [msg('system', 'card'), msg('user', 'hello')];
    assert.equal((await run('warm-cap', messages)).headers['X-AGY-ACP-Mode'], 'new');
    // A newly triggered lorebook entry of ~210 KB would make the incremental prompt too long.
    const next = [msg('system', 'card'), msg('system', '设'.repeat(70000)), msg('user', 'hello'), msg('assistant', 'story-ok'), msg('user', 'again')];
    const response = await run('warm-cap', next);
    assert.equal(response.code, 200);
    assert.equal(response.headers['X-AGY-ACP-Mode'], 'new');
    assert.equal(response.headers['X-AGY-ACP-Turns'], '2');
    for (const t of turnsLog()) assert.ok(t.bytes <= limit);
});

test('streaming split turn: SSE carries only the real turn', async () => {
    const response = await run('split-stream', longChat(), { stream: true });
    assert.equal(response.headers['X-AGY-ACP-Turns'], '2');
    const events = response.sse();
    const content = events.map(e => e.choices?.[0]?.delta?.content || '').join('');
    const reasoning = events.map(e => e.choices?.[0]?.delta?.reasoning_content || '').join('');
    assert.equal(content, 'story-ok');
    assert.equal(reasoning, 'think-story');
    assert.equal(events.at(-1).choices[0].finish_reason, 'stop');
    assert.ok(response.writableEnded);
});

test('client stop during a preload turn: cancel, no story turn, session dropped (no warm reuse later)', async () => {
    const messages = longChat();
    process.env.FAKE_AGY_MODE = 'hang-preload';
    resetLog();
    const response = new Response();
    const pending = generate({ body: { acp_chat_id: 'abort', acp_request_type: 'normal', messages } }, response);
    for (let i = 0; i < 200 && turnsLog().length === 0; i++) await new Promise(r => setTimeout(r, 20));
    response.emit('close');
    await pending;
    const log = turnsLog();
    assert.deepEqual(log.map(t => t.cancel ? 'cancel' : t.preload ? 'preload' : 'story'), ['preload', 'cancel']);
    // Same chat continued as if the turn had finished: must start fresh, not warm-reuse.
    const next = await run('abort', [...messages, msg('assistant', 'story-ok'), msg('user', 'go on')]);
    assert.equal(next.headers['X-AGY-ACP-Mode'], 'new');
});

test('a preload turn that does not end with end_turn fails the request (502) and drops the session', async () => {
    const response = await run('refuse', longChat(), { mode: 'refuse-preload' });
    assert.equal(response.code, 502);
    assert.match(response.body.error.message, /long context part 1\/1 was not accepted \(stopReason=refusal\)/);
    assert.deepEqual(turnsLog().map(t => t.preload), [true], 'the real turn was never sent');
    const next = await run('refuse', [...longChat(), msg('assistant', 'story-ok'), msg('user', 'go on')]);
    assert.equal(next.headers['X-AGY-ACP-Mode'], 'new');
});

test('a tool call during a preload turn stops the request like any other tool call', async () => {
    const response = await run('tool-pre', longChat(), { mode: 'tool-preload' });
    assert.equal(response.code, 502);
    assert.match(response.body.error.message, /tried to use a tool \(Read file\)/);
    assert.deepEqual(turnsLog().filter(t => !t.cancel).map(t => t.preload), [true]);
});

test('a tool call during the real turn still stops it (streaming)', async () => {
    const response = await run('tool-story', [msg('user', 'hi')], { mode: 'tool-story', stream: true });
    const events = response.sse();
    assert.match(events.at(-1).error.message, /tried to use a tool/);
    assert.ok(response.writableEnded);
});
