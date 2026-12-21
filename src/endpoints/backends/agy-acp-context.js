// SPDX-License-Identifier: AGPL-3.0-or-later
// AGY ACP (Native) channel for SillyTavern — long-prompt budgeting; see README
//
// agy flattens the text blocks of one session/prompt turn into a single user
// request and silently cuts the TAIL of it at about 192,000 UTF-8 bytes
// (observed with agy 1.5.20). The cap applies to each prompt turn, not to the
// session: two turns of ~175 KB and ~150 KB in one session both arrived
// intact. So a prompt that is too long for one turn is sent ahead in pieces
// ("preload" turns, the model only acknowledges them), and the real turn with
// the header, the newest context and the latest message comes last.
// A different model or token limit does not change this byte cap.

/** Byte budget per prompt turn: the observed ~192,000-byte cap minus room for agy's own envelope. */
export const ACP_TEXT_LIMIT = 190_000;
/** At most this many prompt turns (preload turns + the real turn) per request. */
export const ACP_MAX_TURNS = 3;

const PRELOAD_ROOM = 600; // wrapper bytes reserved per preload turn
const CONTINUED = '[continued from the previous part]\n';
const PRELOAD_ACK = 'OK';
const PRELOAD_NOTE = '[The parts sent before this message belong to this same turn\'s context. Use all of it when you respond.]';

/** UTF-8 bytes of all text blocks (images are not counted against the cap). */
export function textBytes(blocks) {
    return blocks.reduce((n, block) => n + (block.type === 'text' ? Buffer.byteLength(block.text) : 0), 0);
}

function preloadText(i, n, chunk) {
    return `[SillyTavern long context · part ${i}/${n} (this turn's context continues)]\n` +
        `This is part of the story context for the current turn. Remember all of it; the next part follows. Do not continue the story, do not summarize, do not call any tools. Reply only: ${PRELOAD_ACK}\n\n` +
        chunk + `\n\n[end of part ${i}/${n}]`;
}

const PRELOAD_HEAD = /^\[SillyTavern long context · part \d+\/\d+[^\n]*\n[^\n]*\n\n/;
const PRELOAD_TAIL = /\n\n\[end of part \d+\/\d+\]$/;

/** Rejoin split turns to the text they came from (tests and diagnostics). */
export function rejoinTurns(turns) {
    const last = turns.at(-1);
    const strip = t => t.replace(PRELOAD_HEAD, '').replace(PRELOAD_TAIL, '');
    const pre = turns.slice(0, -1).map(t => strip(t[0].text)).join('');
    const body = last.slice(turns.length > 1 ? 2 : 1).filter(b => b.type === 'text').map(b => b.text);
    if (turns.length > 1 && body[0]?.startsWith(CONTINUED)) body[0] = pre + body[0].slice(CONTINUED.length);
    else if (pre) body.unshift(pre);
    return { header: last[0].text, body: body.join('\n\n') };
}

// Cut text into pieces of at most `room` UTF-8 bytes, preferring line breaks.
function chunkText(text, room, preferBreaks = true) {
    const out = [];
    let rest = text;
    while (Buffer.byteLength(rest) > room) {
        // Largest char prefix within `room` bytes.
        let lo = 0, hi = rest.length;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (Buffer.byteLength(rest.slice(0, mid)) <= room) lo = mid; else hi = mid - 1;
        }
        let cut = lo;
        // Never split a surrogate pair.
        if (cut > 0 && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
        if (preferBreaks) {
            const nl = rest.lastIndexOf('\n', cut - 1);
            if (nl > cut * 0.5) cut = nl + 1;
        }
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    if (rest) out.push(rest);
    return out;
}

/**
 * Split one rendered full prompt into ACP prompt turns. The last turn keeps the
 * header, the newest text blocks (always including the latest message) and all
 * images; older text goes ahead verbatim, in order, as text-only preload turns.
 * Returns [blocks] when it already fits, or null when the last turn alone
 * cannot fit or more than `maxTurns` turns would be needed.
 */
export function splitPromptTurns(blocks, maxTurns = ACP_MAX_TURNS, limit = ACP_TEXT_LIMIT) {
    if (textBytes(blocks) <= limit) return [blocks];
    const [header, ...rest] = blocks;
    if (header?.type !== 'text') return null;
    const note = { type: 'text', text: PRELOAD_NOTE };
    const tail = [];
    let i = rest.length - 1;
    while (i >= 0 && rest[i].type !== 'text') tail.unshift(rest[i--]);
    if (i >= 0) tail.unshift(rest[i--]); // latest message text
    let used = textBytes([header, note, ...tail]);
    if (used > limit) return null;
    while (i >= 0 && rest[i].type === 'text' && used + textBytes([rest[i]]) <= limit) {
        used += textBytes([rest[i]]);
        tail.unshift(rest[i--]);
    }
    const older = rest.slice(0, i + 1);
    if (older.some(b => b.type !== 'text')) return null;
    if (!older.length) return [[header, ...tail]];
    // Cutting at line breaks reads nicer but can cost a turn; if it does, retry
    // with plain byte cuts so a prompt that fits is never refused.
    return fillTurns(header, note, tail, older, used, maxTurns, limit, true)
        ?? fillTurns(header, note, tail, older, used, maxTurns, limit, false);
}

function fillTurns(header, note, tailIn, older, used, maxTurns, limit, preferBreaks) {
    const tail = [...tailIn];
    // The newest part of the older text fills the last turn's spare room (kept
    // next to the latest message); only what remains goes ahead as preload turns.
    let text = older.map(b => b.text).join('\n\n');
    const room = limit - used - Buffer.byteLength(CONTINUED) - 2;
    let carry = '';
    if (room > 0) {
        let lo = 0, hi = text.length; // smallest start index whose suffix fits
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (Buffer.byteLength(text.slice(mid)) <= room) hi = mid; else lo = mid + 1;
        }
        let start = lo;
        if (start > 0 && start < text.length && /[\uDC00-\uDFFF]/.test(text[start])) start++;
        const nl = text.indexOf('\n', start);
        if (preferBreaks && start > 0 && nl >= 0 && nl - start < (text.length - start) / 2) start = nl + 1;
        carry = text.slice(start);
        text = text.slice(0, start);
    }
    const pieces = text ? chunkText(text, limit - PRELOAD_ROOM, preferBreaks) : [];
    if (pieces.length + 1 > maxTurns) return null;
    const turns = pieces.map((p, k) => [{ type: 'text', text: preloadText(k + 1, pieces.length, p) }]);
    if (carry) tail.unshift({ type: 'text', text: (pieces.length ? CONTINUED : '') + carry });
    turns.push(pieces.length ? [header, note, ...tail] : [header, ...tail]);
    return turns;
}

/**
 * Budget one full prompt. Fits: one turn, unchanged. Too long: split losslessly
 * into at most `maxTurns` turns. Otherwise `turns` is null and the caller must
 * refuse the request before opening a session (nothing is shortened or dropped).
 */
export function planPromptTurns(blocks, maxTurns = ACP_MAX_TURNS, limit = ACP_TEXT_LIMIT) {
    const original = textBytes(blocks);
    if (original <= limit) return { turns: [blocks], original, bytes: original, steps: [] };
    const turns = splitPromptTurns(blocks, maxTurns, limit);
    if (!turns) return { turns: null, original, bytes: original, steps: [] };
    return { turns, original, bytes: textBytes(turns.flat()), steps: [`split${turns.length}`] };
}
