#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Offline stand-in for `agy acp` used by the tests: JSON-RPC over stdio, no network, no model.
// FAKE_AGY_MODE picks the behaviour, FAKE_AGY_LOG receives one JSON line per prompt/cancel.
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const MODE = process.env.FAKE_AGY_MODE || 'ok';
const LOG = process.env.FAKE_AGY_LOG || '';
// The real agy silently cuts the tail of one prompt turn at about this many bytes.
const AGY_CAP = 192000;
const SESSION = 'fixture-session';

const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const log = obj => { if (LOG) fs.appendFileSync(LOG, JSON.stringify(obj) + '\n'); };
const update = (sessionUpdate, extra) => send({
    jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate, ...extra } },
});
const say = (kind, text) => update(kind, { content: { type: 'text', text } });

let pending = null;
const lines = readline.createInterface({ input: process.stdin });
process.stdin.on('end', () => process.exit(0));
lines.on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
    if (method === 'session/new') {
        return send({ jsonrpc: '2.0', id, result: {
            sessionId: SESSION,
            models: { currentModelId: 'fake-a', availableModels: [{ modelId: 'fake-a', name: 'Fake A' }, { modelId: 'fake-b' }] },
        } });
    }
    if (method === 'session/set_model') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'session/cancel') {
        log({ cancel: true });
        if (pending !== null) send({ jsonrpc: '2.0', id: pending, result: { stopReason: 'cancelled' } });
        pending = null;
        return;
    }
    if (method === 'session/prompt') {
        const text = params.prompt.filter(p => p.type === 'text').map(p => p.text).join('');
        const bytes = Buffer.byteLength(text);
        const preload = text.includes('Reply only: OK');
        log({ preload, bytes, text, images: params.prompt.filter(p => p.type === 'image').length });
        if (bytes > AGY_CAP) process.exit(3); // the channel must never send an over-cap turn
        const stage = preload ? 'preload' : 'story';
        if (MODE === `hang-${stage}`) { pending = id; return; }
        if (MODE === `tool-${stage}`) {
            pending = id;
            update('tool_call', { toolCallId: 't1', title: 'Read file', kind: 'read' });
            return;
        }
        if (MODE === `refuse-${stage}`) return send({ jsonrpc: '2.0', id, result: { stopReason: 'refusal' } });
        say('agent_thought_chunk', preload ? 'think-ack' : 'think-story');
        say('agent_message_chunk', preload ? 'OK' : 'story-ok');
        return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
    }
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unsupported' } });
});
