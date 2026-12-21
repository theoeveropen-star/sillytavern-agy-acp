// SPDX-License-Identifier: AGPL-3.0-or-later
// AGY ACP (Native) channel for SillyTavern — modifies SillyTavern 1.19.1; see README
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { getConfigValue } from '../../util.js';
import { ACP_MAX_TURNS, ACP_TEXT_LIMIT, planPromptTurns, textBytes } from './agy-acp-context.js';

function resolveAgyBinary() {
    if (process.env.AGY_BIN && process.env.AGY_BIN.trim()) {
        return process.env.AGY_BIN.trim();
    }
    const homeBin = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
    if (fs.existsSync(homeBin)) {
        return homeBin;
    }
    return 'agy';
}

// This file lives in <SillyTavern>/src/endpoints/backends/.
const ST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const AGY_BIN = resolveAgyBinary();
const SOURCE_HOME = process.env.AGY_SOURCE_HOME || os.homedir();
const SOURCE_OAUTH_TOKEN = process.env.AGY_SOURCE_OAUTH_TOKEN || path.join(SOURCE_HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
const SOURCE_INSTALL_ID = process.env.AGY_SOURCE_INSTALL_ID || path.join(SOURCE_HOME, '.gemini', 'antigravity-cli', 'installation_id');

/**
 * Isolated HOME and workdir for agy. Default: <SillyTavern data root>/_agy-acp/{acp-home,acp-workdir}
 * (data/ is git-ignored by SillyTavern). Resolved lazily so ST's DATA_ROOT and chdir are already applied.
 */
function getAcpDirs() {
    const dataRoot = typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT
        ? path.resolve(globalThis.DATA_ROOT)
        : path.join(ST_ROOT, 'data');
    const base = path.join(dataRoot, '_agy-acp');
    return {
        home: path.resolve(process.env.AGY_ACP_HOME || path.join(base, 'acp-home')),
        workdir: path.resolve(process.env.AGY_ACP_WORKDIR || path.join(base, 'acp-workdir')),
    };
}

// Hard gate: ONLY human-triggered main chat actions may use native AGY ACP.
// Background extensions / quiet prompts / auto-summaries must stay on regular API profiles.
const ALLOWED_MAIN_CHAT_TYPES = new Set([
    'normal',
    'regenerate',
    'swipe',
    'continue',
    'impersonate',
]);

function positiveIntEnv(name, fallback) {
    const value = Number.parseInt(process.env[name] ?? '', 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

const SESSION_IDLE_MS = 20 * 60 * 1000;
const RPC_DEFAULT_TIMEOUT_MS = 45 * 1000;
const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const SSE_KEEPALIVE_MS = 15 * 1000;
const CANCEL_GRACE_MS = 5 * 1000;
const MAX_CHAT_ID_LENGTH = 128;
const MAX_LIVE_PROCESSES = positiveIntEnv('AGY_ACP_MAX_SESSIONS', 4);

/** @type {Map<string, any>} chatKey -> session entry */
const sessionPool = new Map();
/** @type {Set<AcpProcess>} every agy process spawned by this module that has not exited yet */
const liveProcs = new Set();

function bi(en, zh) {
    return `${en} / ${zh}`;
}

function stripControl(value) {
    // eslint-disable-next-line no-control-regex
    return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

function sanitizeForLog(value, max = 200) {
    const clean = stripControl(value).trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function sanitizeChatId(raw) {
    const clean = typeof raw === 'string' ? stripControl(raw).trim() : '';
    if (!clean) return 'default-chat';
    if (clean.length <= MAX_CHAT_ID_LENGTH) return clean;
    // Keep long ids distinct: prefix + short hash, total = MAX_CHAT_ID_LENGTH.
    const hash = sha256(clean).slice(0, 16);
    return `${clean.slice(0, MAX_CHAT_ID_LENGTH - hash.length - 1)}~${hash}`;
}

function userAccountsEnabled() {
    return !!getConfigValue('enableUserAccounts', false, 'boolean');
}

const MULTI_USER_MESSAGE = bi(
    'AGY ACP is disabled because SillyTavern user accounts are enabled (enableUserAccounts: true). All accounts would share one personal agy login, which the Antigravity terms do not allow. Use it only on a single-user SillyTavern.',
    'SillyTavern 开启了多用户（enableUserAccounts: true），AGY ACP 已停用：所有用户会共用同一个个人 agy 登录，Antigravity 条款不允许这样共享额度。请只在单用户酒馆里使用。',
);

/**
 * Makes dst a symlink to src (fallback: a fresh copy, mode 600). Never reads the file contents itself.
 * A symlink that already points at src is kept; anything else at dst is replaced on every call.
 */
function linkOrCopyFile(src, dst) {
    const srcAbs = path.resolve(src);
    let dstStat = null;
    try { dstStat = fs.lstatSync(dst); } catch { /* missing */ }

    if (dstStat?.isSymbolicLink()) {
        try {
            if (path.resolve(path.dirname(dst), fs.readlinkSync(dst)) === srcAbs) return;
        } catch { /* fall through and replace */ }
    }
    if (dstStat) {
        fs.rmSync(dst, { force: true });
    }
    if (!fs.existsSync(srcAbs)) return;
    try {
        fs.symlinkSync(srcAbs, dst);
    } catch {
        fs.copyFileSync(srcAbs, dst, fs.constants.COPYFILE_EXCL);
        try { fs.chmodSync(dst, 0o600); } catch { /* ignore */ }
    }
}

function ensureIsolatedEnv() {
    const { home, workdir } = getAcpDirs();
    const cliDir = path.join(home, '.gemini', 'antigravity-cli');
    const cfgDir = path.join(home, '.gemini', 'config');
    const xdg = {
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_DATA_HOME: path.join(home, '.local', 'share'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
        XDG_STATE_HOME: path.join(home, '.local', 'state'),
    };
    const win = process.platform === 'win32'
        ? {
            APPDATA: path.join(home, 'AppData', 'Roaming'),
            LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        }
        : {};
    for (const dir of [cliDir, cfgDir, workdir, ...Object.values(xdg), ...Object.values(win)]) {
        fs.mkdirSync(dir, { recursive: true });
    }

    const mcpPath = path.join(cfgDir, 'mcp_config.json');
    if (!fs.existsSync(mcpPath)) {
        fs.writeFileSync(mcpPath, '{"mcpServers":{}}\n', { mode: 0o600 });
    }

    linkOrCopyFile(SOURCE_OAUTH_TOKEN, path.join(cliDir, 'antigravity-oauth-token'));
    linkOrCopyFile(SOURCE_INSTALL_ID, path.join(cliDir, 'installation_id'));

    const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ...xdg,
        ...win,
    };
    for (const key of [
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'GOOGLE_APPLICATION_CREDENTIALS',
        'GOOGLE_CLOUD_PROJECT',
        'GOOGLE_CLOUD_LOCATION',
        'GOOGLE_GEMINI_BASE_URL',
    ]) {
        delete env[key];
    }
    return { env, workdir };
}

class AcpProcess {
    constructor() {
        const { env, workdir } = ensureIsolatedEnv();
        this.workdir = workdir;
        this.closed = false;
        this.closeRequested = false;
        this.nextId = 1;
        /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
        this.pending = new Map();
        /** @type {((method: string, params: any) => void) | null} */
        this.onNotify = null;
        this.stderrTail = '';

        this.proc = spawn(
            AGY_BIN,
            ['acp', '--disable-telemetry', '--include-default-customizations=false'],
            {
                cwd: workdir,
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
            },
        );
        liveProcs.add(this);

        // Without these listeners an agy that exits early turns the next stdin write into an
        // unhandled EPIPE 'error' event, which SillyTavern treats as fatal.
        this.proc.stdin.on('error', (err) => {
            this._rejectAll(new Error(`AGY ACP stdin error: ${err.code || err.message}${this._stderrSuffix()}`));
            this.close();
        });
        this.proc.stdout.on('error', () => { /* reported through exit/close */ });
        this.proc.stderr.on('error', () => { /* ignore */ });

        this.rl = readline.createInterface({ input: this.proc.stdout });
        this.rl.on('line', (line) => this._handleLine(line));

        this.proc.stderr.on('data', (chunk) => {
            this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4000);
        });

        this.proc.on('exit', (code, signal) => {
            this.closed = true;
            liveProcs.delete(this);
            // Give stdout a moment to deliver already-written responses, then fail whatever is left.
            setTimeout(() => {
                this._rejectAll(new Error(`AGY ACP process exited (code=${code}, signal=${signal})${this._stderrSuffix()}`));
            }, 500).unref();
        });
        this.proc.on('close', (code, signal) => {
            this._rejectAll(new Error(`AGY ACP process exited (code=${code}, signal=${signal})${this._stderrSuffix()}`));
        });

        this.proc.on('error', (err) => {
            this.closed = true;
            liveProcs.delete(this);
            this._rejectAll(new Error(`Failed to run agy (${AGY_BIN}): ${err.message}`));
        });
    }

    _stderrSuffix() {
        const tail = sanitizeForLog(this.stderrTail.split('\n').filter(Boolean).slice(-3).join(' | '), 300);
        return tail ? ` — stderr: ${tail}` : '';
    }

    _rejectAll(err) {
        for (const entry of this.pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(err);
        }
        this.pending.clear();
    }

    _write(obj) {
        const stdin = this.proc.stdin;
        if (this.closed || !stdin || stdin.destroyed || !stdin.writable) {
            throw new Error('AGY ACP process stdin is closed');
        }
        // Async write failures (EPIPE) also arrive on the stdin 'error' listener.
        stdin.write(JSON.stringify(obj) + '\n', (err) => {
            if (err) this._rejectAll(new Error(`AGY ACP stdin write failed: ${err.code || err.message}${this._stderrSuffix()}`));
        });
    }

    _handleLine(raw) {
        const line = raw.trim();
        if (!line) return;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            return;
        }

        // Incoming request from server (e.g. session/request_permission)
        if (msg.method && msg.id !== undefined) {
            if (msg.method === 'session/request_permission') {
                // SillyTavern roleplay sessions must NEVER execute local tools or shell commands.
                try {
                    this._write({
                        jsonrpc: '2.0',
                        id: msg.id,
                        result: { outcome: { outcome: 'cancelled' } },
                    });
                } catch { /* ignore */ }
                // Let the active turn treat this as a tool attempt as well.
                this._notify(msg.method, msg.params || {});
                return;
            }
            try {
                this._write({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32601, message: 'Unsupported client request in SillyTavern ACP mode' },
                });
            } catch { /* ignore */ }
            return;
        }

        // Notification from server (e.g. session/update)
        if (msg.method && msg.id === undefined) {
            this._notify(msg.method, msg.params || {});
            return;
        }

        // Response to our RPC call
        if (msg.id !== undefined && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
                const detail = msg.error.message || JSON.stringify(msg.error);
                const err = new Error(`ACP error (${msg.error.code ?? 'unknown'}): ${detail}`);
                err.acpCode = msg.error.code;
                entry.reject(err);
            } else {
                entry.resolve(msg.result);
            }
        }
    }

    _notify(method, params) {
        if (!this.onNotify) return;
        try {
            this.onNotify(method, params);
        } catch (err) {
            console.warn('[AGY-ACP] Notification handler error:', err);
        }
    }

    call(method, params, timeoutMs = RPC_DEFAULT_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            if (this.closed) {
                return reject(new Error('AGY ACP process is closed'));
            }
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`ACP RPC timeout on ${method}`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            try {
                this._write({ jsonrpc: '2.0', id, method, params });
            } catch (err) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(err);
            }
        });
    }

    tell(method, params) {
        try {
            this._write({ jsonrpc: '2.0', method, params });
        } catch { /* ignore */ }
    }

    close() {
        if (this.closeRequested) return;
        this.closeRequested = true;
        this.closed = true;
        this.onNotify = null;
        this._rejectAll(new Error('AGY ACP process closed'));
        try { this.rl.close(); } catch { /* ignore */ }
        try { this.proc.stdin.end(); } catch { /* ignore */ }
        if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
        try { this.proc.kill('SIGTERM'); } catch { /* ignore */ }
        setTimeout(() => {
            try {
                if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill('SIGKILL');
            } catch { /* ignore */ }
        }, 1500).unref();
    }
}

function sha256(str) {
    return crypto.createHash('sha256').update(str).digest('hex');
}

function extractParts(content) {
    if (typeof content === 'string') {
        return { text: content, images: [] };
    }
    if (!Array.isArray(content)) {
        return { text: String(content ?? ''), images: [] };
    }
    const textChunks = [];
    const images = [];
    for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
            textChunks.push(part.text);
        } else if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
            const url = part.image_url.url;
            const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(url);
            if (match) {
                images.push({ mimeType: match[1], data: match[2], hash: sha256(match[2]).slice(0, 16) });
            }
        }
    }
    return { text: textChunks.join('\n'), images };
}

function normalizeMessages(messages) {
    const systems = [];
    const dialog = [];
    for (const msg of Array.isArray(messages) ? messages : []) {
        if (!msg || typeof msg !== 'object') continue;
        const role = String(msg.role || 'user');
        const { text, images } = extractParts(msg.content);
        const trimmed = text.trim();
        if (!trimmed && images.length === 0) continue;

        if (role === 'system') {
            systems.push({ text: trimmed, hash: sha256(trimmed) });
        } else if (role === 'user' || role === 'assistant') {
            const sig = sha256(`${role}\0${trimmed}\0${images.map(i => i.hash).join(',')}`);
            dialog.push({ role, text: trimmed, images, sig });
        }
    }
    return { systems, dialog };
}

function buildFullPromptBlocks(systems, dialog, reqType) {
    const blocks = [];
    const headerLines = [
        '[SillyTavern Story Context]',
        'Follow the scenario, character persona, writing style, and instructions below directly in-character. Do not call local coding tools or mention coding environments. Output only the story/character response.',
    ];
    blocks.push({ type: 'text', text: headerLines.join('\n') });

    if (systems.length > 0) {
        const sysJoined = systems.map(s => s.text).join('\n\n---\n\n');
        blocks.push({ type: 'text', text: `[Scenario, Character & Preset]\n${sysJoined}\n[End Scenario & Preset]` });
    }

    if (dialog.length > 0) {
        const history = dialog.slice(0, -1);
        const latest = dialog[dialog.length - 1];

        if (history.length > 0) {
            const histLines = ['[Conversation History]'];
            for (const item of history) {
                const tag = item.role === 'assistant' ? 'Assistant' : 'User';
                histLines.push(`${tag}:\n${item.text}`);
            }
            histLines.push('[End Conversation History]');
            blocks.push({ type: 'text', text: histLines.join('\n\n') });
        }

        if (latest.role === 'assistant' && reqType === 'continue') {
            blocks.push({
                type: 'text',
                text: `[Continue the following Assistant response seamlessly without repeating it]\n${latest.text}`,
            });
        } else {
            const label = latest.role === 'assistant' ? '[Latest Message / Continue From Here]' : '[Current User Message]';
            if (latest.text) {
                blocks.push({ type: 'text', text: `${label}\n${latest.text}` });
            }
            for (const img of latest.images) {
                blocks.push({ type: 'image', mimeType: img.mimeType, data: img.data });
            }
        }
    }

    return blocks;
}

function buildIncrementalPromptBlocks(newSystems, latestMsg) {
    const blocks = [];
    if (newSystems.length > 0) {
        blocks.push({
            type: 'text',
            text: `[Dynamic World Info / Context Update]\n${newSystems.map(s => s.text).join('\n\n---\n\n')}\n[End Update]`,
        });
    }
    if (latestMsg.text) {
        blocks.push({ type: 'text', text: latestMsg.text });
    }
    for (const img of latestMsg.images) {
        blocks.push({ type: 'image', mimeType: img.mimeType, data: img.data });
    }
    return blocks;
}

function extractAvailableModels(setup) {
    const list = setup?.models?.availableModels;
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const models = [];
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const id = typeof item.modelId === 'string' ? item.modelId.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({
            id,
            name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
        });
    }
    return models;
}

/** Drops this exact entry from the pool (only if it is still the one stored) and stops its process. */
function closeEntry(entry) {
    if (!entry) return;
    if (sessionPool.get(entry.chatKey) === entry) {
        sessionPool.delete(entry.chatKey);
    }
    entry.dropped = true;
    if (entry.proc) {
        try { entry.proc.close(); } catch { /* ignore */ }
    }
}

function liveProcessCount() {
    let count = 0;
    for (const proc of liveProcs) {
        if (!proc.closed) count++;
    }
    return count;
}

/** Makes room for one more agy process by evicting least-recently-used idle sessions. */
function ensureCapacity(exceptEntry = null) {
    while (liveProcessCount() >= MAX_LIVE_PROCESSES) {
        let victim = null;
        for (const entry of sessionPool.values()) {
            if (entry === exceptEntry || entry.busy || !entry.proc || entry.proc.closed) continue;
            if (!victim || entry.lastUsedAt < victim.lastUsedAt) victim = entry;
        }
        if (!victim) return false;
        console.info(`[AGY-ACP] evicting idle session chat=${victim.chatKey} (limit ${MAX_LIVE_PROCESSES})`);
        closeEntry(victim);
    }
    return true;
}

function capacityError() {
    const err = new Error(bi(
        `Too many AGY ACP sessions are generating right now (limit ${MAX_LIVE_PROCESSES}, AGY_ACP_MAX_SESSIONS). Try again when one finishes.`,
        `同时生成的 AGY ACP 会话太多（上限 ${MAX_LIVE_PROCESSES}，见 AGY_ACP_MAX_SESSIONS），请等其中一个结束后再试。`,
    ));
    err.httpStatus = 429;
    return err;
}

setInterval(() => {
    const now = Date.now();
    for (const entry of Array.from(sessionPool.values())) {
        if (entry.busy) continue;
        if (!entry.proc || entry.proc.closed || now - entry.lastUsedAt > SESSION_IDLE_MS) {
            closeEntry(entry);
        }
    }
}, 60 * 1000).unref();

function shutdownAll() {
    for (const entry of Array.from(sessionPool.values())) {
        closeEntry(entry);
    }
    for (const proc of Array.from(liveProcs)) {
        proc.close();
    }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, shutdownAll);
}
process.once('exit', () => {
    for (const proc of liveProcs) {
        try { proc.proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
});

async function initAcpSession(proc, desiredModel) {
    const init = await proc.call('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'SillyTavern', version: '1.0-acp-native' },
    });
    if (init?.protocolVersion !== 1) {
        throw new Error(`Unexpected ACP protocolVersion: ${init?.protocolVersion}`);
    }
    const setup = await proc.call('session/new', {
        cwd: proc.workdir,
        mcpServers: [],
    });
    const sessionId = setup?.sessionId;
    if (!sessionId) {
        throw new Error('AGY ACP did not return a sessionId');
    }
    const availableModels = extractAvailableModels(setup);
    let activeModel = setup?.models?.currentModelId || '';
    if (desiredModel && desiredModel !== 'default' && desiredModel !== activeModel) {
        const known = availableModels.some(m => m.id === desiredModel);
        if (known) {
            await proc.call('session/set_model', { sessionId, modelId: desiredModel });
            activeModel = desiredModel;
        }
    }
    return { sessionId, activeModel, availableModels, setup };
}

export async function handleAgyAcpStatus(_request, statusResponse) {
    statusResponse.setHeader('X-AGY-ACP-Text-Limit', String(ACP_TEXT_LIMIT));
    if (userAccountsEnabled()) {
        return statusResponse.status(403).send({ error: { message: MULTI_USER_MESSAGE }, data: [] });
    }
    const t0 = Date.now();
    let proc = null;
    try {
        if (!ensureCapacity()) throw capacityError();
        proc = new AcpProcess();
        const { availableModels, setup } = await initAcpSession(proc, '');
        console.info(`[AGY-ACP] status ok models=${availableModels.length} ms=${Date.now() - t0}`);
        return statusResponse.send({
            data: availableModels,
            acp_current_model: setup?.models?.currentModelId || null,
        });
    } catch (error) {
        console.error(`[AGY-ACP] Status probe failed (${Date.now() - t0}ms):`, error.message);
        return statusResponse.status(error.httpStatus || 502).send({
            error: { message: error.httpStatus ? error.message : bi(`AGY ACP handshake failed: ${error.message}`, `AGY ACP 握手失败：${error.message}`) },
            data: [],
        });
    } finally {
        proc?.close();
    }
}

function makeOpenAIChunk(id, model, delta, finishReason = null, usage = undefined) {
    const payload = {
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
            {
                index: 0,
                delta,
                finish_reason: finishReason,
            },
        ],
    };
    if (usage) payload.usage = usage;
    return payload;
}

function formatUsage(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    const input = Number(raw.inputTokens ?? 0);
    const output = Number(raw.outputTokens ?? 0);
    const cached = Number(raw.cachedReadTokens ?? 0);
    const writes = Number(raw.cachedWriteTokens ?? 0);
    const total = Number(raw.totalTokens ?? (input + output));
    const promptTokens = (input + output === total) ? input : (input + cached + writes);
    return {
        prompt_tokens: promptTokens,
        completion_tokens: output,
        total_tokens: total,
        prompt_tokens_details: {
            cached_tokens: cached,
        },
    };
}

function canWarmReuse(entry, reqType, desiredModel, dialog) {
    if (
        !entry ||
        entry.dropped ||
        !entry.ready ||
        !entry.proc ||
        entry.proc.closed ||
        reqType !== 'normal' ||
        (desiredModel && desiredModel !== 'default' && entry.modelId !== desiredModel) ||
        dialog.length !== entry.committedDialog.length + 1 ||
        dialog[dialog.length - 1].role !== 'user'
    ) {
        return false;
    }
    for (let i = 0; i < entry.committedDialog.length; i++) {
        if (dialog[i].sig !== entry.committedDialog[i].sig) return false;
    }
    return true;
}

export async function handleAgyAcpGenerate(request, response) {
    const body = request.body || {};
    const reqType = typeof body.acp_request_type === 'string' ? body.acp_request_type.trim() : '';

    // HARD GATE: reject quiet/background/extension/unmarked requests
    if (!ALLOWED_MAIN_CHAT_TYPES.has(reqType)) {
        const label = sanitizeForLog(reqType || 'unmarked/background', 64);
        console.warn(`[AGY-ACP] Blocked non-main-chat request (type=${label})`);
        return response.status(403).send({
            error: {
                message: bi(
                    `AGY ACP only serves requests started by hand from the main chat; blocked a background/quiet request (${label}). Bind automatic extensions to a regular API Connection Profile.`,
                    `AGY ACP 仅允许主聊天框人工触发，已拦截后台/静默请求 (${label})。请为自动扩展绑定普通 API Connection Profile。`,
                ),
            },
        });
    }

    if (userAccountsEnabled()) {
        console.warn('[AGY-ACP] Refused: enableUserAccounts is on');
        return response.status(403).send({ error: { message: MULTI_USER_MESSAGE } });
    }

    const userHandle = request.user?.profile?.handle || 'default-user';
    const chatId = sanitizeChatId(body.acp_chat_id);
    const chatKey = `${userHandle}::${chatId}`;
    const desiredModel = typeof body.model === 'string' ? body.model.trim() : '';
    const isStream = Boolean(body.stream);

    const { systems, dialog } = normalizeMessages(body.messages);
    if (dialog.length === 0 && systems.length === 0) {
        return response.status(400).send({
            error: { message: bi('Empty messages payload for AGY ACP', 'AGY ACP 收到的消息为空') },
        });
    }

    // Everything up to the first await below runs synchronously, so the busy flag / placeholder
    // reserves this chat's slot before any other request for the same chat can look at the pool.
    const existing = sessionPool.get(chatKey);
    if (existing?.busy) {
        return response.status(409).send({
            error: {
                message: bi(
                    'This chat already has an AGY ACP generation in progress. Wait for it to finish or press Stop.',
                    '当前聊天已有正在进行的 AGY ACP 生成，请先等待完成或点击停止。',
                ),
            },
        });
    }

    // Budget the prompt before touching the pool: a request that cannot be sent intact is
    // refused here, before any session is opened or the previous one is closed.
    // Warm reuse sends only the incremental blocks, so it is allowed only when those fit one turn.
    let warm = canWarmReuse(existing, reqType, desiredModel, dialog);
    let promptBlocks = null;
    /** @type {any[][]} text-only turns sent (and acknowledged) before the real turn */
    let preloadTurns = [];
    if (warm) {
        const newSystems = systems.filter(s => !existing.committedSystemHashes.has(s.hash));
        promptBlocks = buildIncrementalPromptBlocks(newSystems, dialog[dialog.length - 1]);
        if (textBytes(promptBlocks) > ACP_TEXT_LIMIT) {
            warm = false;
            promptBlocks = null;
        }
    }
    if (!warm) {
        const plan = planPromptTurns(buildFullPromptBlocks(systems, dialog, reqType));
        if (!plan.turns) {
            console.warn(`[AGY-ACP] prompt too long chat=${chatId} bytes=${plan.original} limit=${ACP_TEXT_LIMIT}x${ACP_MAX_TURNS}; refused before opening a session`);
            return response.status(413).send({
                error: {
                    message: bi(
                        `AGY ACP: the prompt is ${plan.original} bytes. agy cuts each prompt turn at about 192,000 bytes, and this prompt cannot be split into at most ${ACP_MAX_TURNS} turns of ${ACP_TEXT_LIMIT} bytes without cutting it (the latest message alone may be too long). Nothing was sent. Lower the context size or shorten the latest message / added lore.`,
                        `AGY ACP：本次请求共 ${plan.original} 字节。agy 每一轮输入超过约 192,000 字节就会截掉结尾，而这次请求无法在不删内容的前提下拆成最多 ${ACP_MAX_TURNS} 轮、每轮 ${ACP_TEXT_LIMIT} 字节（可能是最新一条消息本身就太长）。什么都没有发送。请调小上下文长度，或缩短最新消息、附加的设定。`,
                    ),
                },
            });
        }
        promptBlocks = plan.turns.at(-1);
        preloadTurns = plan.turns.slice(0, -1);
        if (plan.steps.length) {
            console.info(`[AGY-ACP] long prompt chat=${chatId} bytes=${plan.original} sent=${plan.bytes} steps=${plan.steps.join(',')}`);
        }
    }
    const turnCount = preloadTurns.length + 1;
    const sentBytes = textBytes([...preloadTurns.flat(), ...promptBlocks]);

    let entry;
    let mode;
    if (warm) {
        entry = existing;
        mode = 'warm';
    } else {
        if (existing) closeEntry(existing);
        entry = {
            chatKey,
            proc: null,
            sessionId: null,
            modelId: '',
            ready: false,
            dropped: false,
            committedDialog: [],
            committedSystemHashes: new Set(),
            busy: true,
            lastUsedAt: Date.now(),
        };
        sessionPool.set(chatKey, entry);
        mode = 'new';
    }
    entry.busy = true;
    entry.lastUsedAt = Date.now();

    let aborted = false;
    /** @type {string|null} */
    let toolBlocked = null;
    let cancelKillTimer = null;
    let keepaliveTimer = null;

    const onClientClose = () => {
        if (response.writableEnded || aborted) return;
        aborted = true;
        if (entry.ready && entry.proc && !entry.proc.closed) {
            entry.proc.tell('session/cancel', { sessionId: entry.sessionId });
            // If agy ignores the cancel, don't keep the chat busy until TURN_TIMEOUT_MS.
            cancelKillTimer = setTimeout(() => {
                console.warn(`[AGY-ACP] agy did not stop ${CANCEL_GRACE_MS}ms after session/cancel; killing it (chat=${chatId})`);
                closeEntry(entry);
            }, CANCEL_GRACE_MS);
            cancelKillTimer.unref?.();
        } else {
            // Still starting up: nothing to cancel yet, stop the process right away.
            console.info(`[AGY-ACP] client left during session start; stopping agy (chat=${chatId})`);
            closeEntry(entry);
        }
    };
    response.on('close', onClientClose);

    const cleanup = () => {
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        if (cancelKillTimer) clearTimeout(cancelKillTimer);
        response.off('close', onClientClose);
        if (entry.proc) entry.proc.onNotify = null;
        entry.busy = false;
        entry.lastUsedAt = Date.now();
    };

    try {
        if (mode === 'new') {
            if (!ensureCapacity(entry)) throw capacityError();
            entry.proc = new AcpProcess();
            const opened = await initAcpSession(entry.proc, desiredModel);
            if (aborted || entry.dropped) throw new Error('AGY ACP session start aborted');
            entry.sessionId = opened.sessionId;
            entry.modelId = opened.activeModel;
            entry.ready = true;
        }
    } catch (error) {
        cleanup();
        closeEntry(entry);
        if (aborted) {
            console.info(`[AGY-ACP] session start aborted by client (chat=${chatId})`);
            return;
        }
        console.error('[AGY-ACP] Failed to open ACP session:', error.message);
        if (response.headersSent) return;
        return response.status(error.httpStatus || 502).send({
            error: {
                message: error.httpStatus
                    ? error.message
                    : bi(`AGY ACP session start failed: ${error.message}`, `AGY ACP 会话初始化失败：${error.message}`),
            },
        });
    }

    const completionId = `chatcmpl-acp-${crypto.randomBytes(6).toString('hex')}`;
    const modelForResponse = entry.modelId || desiredModel || 'agy-acp';
    let fullContent = '';
    let fullReasoning = '';
    // True while preload turns run: their acknowledgements never reach the chat.
    let preloading = false;

    if (isStream) {
        response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        response.setHeader('Cache-Control', 'no-cache, no-transform');
        response.setHeader('Connection', 'keep-alive');
        response.setHeader('X-Accel-Buffering', 'no');
        response.setHeader('X-AGY-ACP-Mode', mode);
        response.setHeader('X-AGY-ACP-Turns', String(turnCount));
        response.setHeader('X-AGY-ACP-Text-Bytes', String(sentBytes));
        response.flushHeaders?.();
        keepaliveTimer = setInterval(() => {
            if (!response.writableEnded) {
                try {
                    response.write(': keepalive\n\n');
                    response.flush?.();
                } catch { /* ignore */ }
            }
        }, SSE_KEEPALIVE_MS);
        keepaliveTimer.unref?.();
    } else {
        response.setHeader('X-AGY-ACP-Mode', mode);
        response.setHeader('X-AGY-ACP-Turns', String(turnCount));
        response.setHeader('X-AGY-ACP-Text-Bytes', String(sentBytes));
    }

    const sendError = (message) => {
        if (response.writableEnded) return;
        if (isStream) {
            response.write(`data: ${JSON.stringify({ error: { message } })}\n\n`);
            response.write('data: [DONE]\n\n');
            response.flush?.();
            response.end();
        } else {
            response.status(502).send({ error: { message } });
        }
    };

    // agy runs some tools (e.g. file reads) without asking for permission, so the only reliable
    // stop is the first tool_call update: cancel, drop the whole session, fail the turn.
    const blockTool = (title) => {
        if (toolBlocked !== null) return;
        toolBlocked = sanitizeForLog(title || 'unknown tool', 120) || 'unknown tool';
        console.warn(`[AGY-ACP] tool use blocked chat=${chatId} tool="${toolBlocked}"; session dropped`);
        if (entry.proc && !entry.proc.closed) {
            entry.proc.tell('session/cancel', { sessionId: entry.sessionId });
        }
        closeEntry(entry);
    };

    entry.proc.onNotify = (method, params) => {
        if (params?.sessionId !== entry.sessionId) return;
        if (method === 'session/request_permission') {
            const call = params.toolCall || {};
            blockTool(call.title || call.kind || call.toolCallId);
            return;
        }
        if (method !== 'session/update') return;
        const update = params.update || {};
        const kind = update.sessionUpdate;
        if (kind === 'tool_call' || kind === 'tool_call_update') {
            blockTool(update.title || update.kind || update.toolCallId);
            return;
        }
        if (toolBlocked !== null || preloading) return;
        const text = typeof update.content?.text === 'string' ? update.content.text : '';
        if (!text) return;

        if (kind === 'agent_thought_chunk') {
            fullReasoning += text;
            if (isStream && !response.writableEnded) {
                const chunk = makeOpenAIChunk(completionId, modelForResponse, { reasoning_content: text });
                response.write(`data: ${JSON.stringify(chunk)}\n\n`);
                response.flush?.();
            }
        } else if (kind === 'agent_message_chunk') {
            fullContent += text;
            if (isStream && !response.writableEnded) {
                const chunk = makeOpenAIChunk(completionId, modelForResponse, { content: text });
                response.write(`data: ${JSON.stringify(chunk)}\n\n`);
                response.flush?.();
            }
        }
    };

    const toolMessage = () => bi(
        `AGY ACP: the model tried to use a tool (${toolBlocked}); this channel is chat-only, the turn was stopped.`,
        `AGY ACP：模型试图调用工具（${toolBlocked}），本通道只用于聊天，本轮已中止。`,
    );

    try {
        // Long prompts: older context goes ahead as text-only turns, each under the per-turn cap.
        // Tool attempts are still caught above; anything but a clean end_turn fails the request.
        preloading = true;
        for (const [i, turn] of preloadTurns.entries()) {
            const pre = await entry.proc.call(
                'session/prompt',
                { sessionId: entry.sessionId, prompt: turn },
                TURN_TIMEOUT_MS,
            );
            if (toolBlocked !== null) {
                sendError(toolMessage());
                return;
            }
            if (aborted) {
                closeEntry(entry);
                console.info(`[AGY-ACP] turn stopped by client during preload ${i + 1}/${preloadTurns.length} chat=${chatId}`);
                return;
            }
            const stop = typeof pre?.stopReason === 'string' ? sanitizeForLog(pre.stopReason, 40) : 'unknown';
            if (stop !== 'end_turn') {
                // Wrapped in the bilingual "turn failed" message below.
                throw new Error(`long context part ${i + 1}/${preloadTurns.length} was not accepted (stopReason=${stop})`);
            }
        }
        preloading = false;
        const result = await entry.proc.call(
            'session/prompt',
            { sessionId: entry.sessionId, prompt: promptBlocks },
            TURN_TIMEOUT_MS,
        );
        const usage = formatUsage(result?.usage);
        const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'unknown';

        if (toolBlocked !== null) {
            sendError(toolMessage());
            return;
        }
        if (aborted) {
            closeEntry(entry);
            console.info(`[AGY-ACP] turn stopped by client chat=${chatId} stopReason=${stopReason}`);
            return;
        }

        const hasContent = fullContent.trim().length > 0;
        let finishReason = null;
        let errorMessage = null;
        if (stopReason === 'refusal') {
            errorMessage = bi('AGY ACP: the model refused to answer (stopReason=refusal).', 'AGY ACP：模型拒绝回答（stopReason=refusal）。');
        } else if (!hasContent) {
            errorMessage = bi(`AGY ACP returned an empty reply (stopReason=${stopReason}).`, `AGY ACP 返回了空回复（stopReason=${stopReason}）。`);
        } else if (stopReason === 'end_turn') {
            finishReason = 'stop';
        } else if (stopReason === 'max_tokens') {
            finishReason = 'length';
        } else if (stopReason === 'cancelled') {
            errorMessage = bi('AGY ACP: the turn was cancelled by agy before it finished (stopReason=cancelled).', 'AGY ACP：本轮在完成前被 agy 取消（stopReason=cancelled）。');
        } else {
            finishReason = 'stop';
        }

        if (stopReason === 'end_turn' && finishReason === 'stop') {
            const assistantText = fullContent.trim();
            const assistantSig = sha256(`assistant\0${assistantText}\0`);
            entry.committedDialog = [
                ...dialog,
                { role: 'assistant', text: assistantText, images: [], sig: assistantSig },
            ];
            for (const s of systems) {
                entry.committedSystemHashes.add(s.hash);
            }
            console.info(
                `[AGY-ACP] turn ok chat=${chatId} mode=${mode} turns=${turnCount} model=${modelForResponse}` +
                (usage ? ` in=${usage.prompt_tokens} cached=${usage.prompt_tokens_details.cached_tokens} out=${usage.completion_tokens}` : ''),
            );
        } else {
            console.warn(`[AGY-ACP] turn ended chat=${chatId} stopReason=${stopReason} content=${hasContent ? 'yes' : 'empty'}; session closed`);
            closeEntry(entry);
        }

        if (errorMessage) {
            sendError(errorMessage);
        } else if (isStream) {
            if (!response.writableEnded) {
                const finalChunk = makeOpenAIChunk(completionId, modelForResponse, {}, finishReason, usage);
                response.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
                response.write('data: [DONE]\n\n');
                response.flush?.();
                response.end();
            }
        } else if (!response.writableEnded) {
            response.send({
                id: completionId,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: modelForResponse,
                choices: [
                    {
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: fullContent,
                            ...(fullReasoning ? { reasoning_content: fullReasoning } : {}),
                        },
                        finish_reason: finishReason,
                    },
                ],
                ...(usage ? { usage } : {}),
            });
        }
    } catch (error) {
        closeEntry(entry);
        if (toolBlocked !== null) {
            sendError(toolMessage());
        } else if (aborted) {
            console.info(`[AGY-ACP] turn stopped by client chat=${chatId} (${error.message})`);
        } else {
            console.error('[AGY-ACP] Turn failed:', error.message);
            sendError(bi(`AGY ACP turn failed: ${error.message}`, `AGY ACP 生成失败：${error.message}`));
        }
    } finally {
        cleanup();
    }
}
