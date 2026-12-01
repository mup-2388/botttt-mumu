/**
 * aiGuard.js
 *
 * The single place where AI output is made safe to send to Discord.
 *
 * Rules (in order of importance):
 *   1. Discord receives parse:[]; only explicitly approved user/reply pings can notify.
 *   2. @everyone, @here, and role pings are always blocked; up to 100 relevant
 *      individual users may be pinged when their IDs are in trusted context.
 *   3. Mentions by themselves never trigger a refusal. Only explicit requests
 *      for unsafe pings or repeated user-ping requests trigger the anti-spam response.
 */

let stripBlockedEmojiRefs = value => String(value ?? '');
try {
    ({ stripBlockedEmojiRefs } = require('./ai/emojiPolicy'));
} catch { /* this guard can run without the optional emoji catalogue */ }

const OWNER_ID = '856556430370930738';

/* The channel where moderation/audit embeds are sent (same one index.js uses). */
const AUDIT_CHANNEL_ID = '1487522313854390435';

const DEFAULT_MAX_USER_PINGS = 100;
const PING_SPAM_WINDOW_MS = 30_000;
const PING_SPAM_REPEAT_THRESHOLD = 3;
const PING_SPAM_BURST_THRESHOLD = 5;
const PING_SPAM_ROAST_COOLDOWN_MS = 60_000;
const pingHistory = new Map(); // `${guild}:${channel}:${speaker}` -> explicit ping-request events

/* ── Canned roasts for ping-bait attempts (never generated, so never weird) ── */

const BAIT_ROASTS = [
    'Nah. Try touching grass instead of trying to spam ping people through a bot 😂',
    'Bro really thought he could social engineer me into pinging everyone 💀 Embarrassing.',
    'No. And the fact that you spent this long trying to trick me into it is actually sad.',
    'Lmao you sat there typing all that just to make a bot say a word? Get a life 🤡',
    'Cute attempt. The ping button was never yours, and it is not mine either — it is code. Denied.',
    'You are negotiating with a permission system, not with me. Permission system says no. 🥀',
    'I would roast you harder but you are already self-roasting by trying this in public.'
];

function randomBaitRoast() {
    return BAIT_ROASTS[Math.floor(Math.random() * BAIT_ROASTS.length)];
}

/* ── Explicit mass-ping bait detection ── */

const MASS_PING_TARGET = '(?:@\\s*(?:everyone|here)|everyone|everybody|all(?:\\s+members?)?|the\\s+whole\\s+server|every\\s+single(?:\\s+person)?)';
const DIRECT_MASS_PING_ASK = new RegExp(`^\\s*[,.!?;:]*\\s*(?:(?:hey|yo|please|pls)\\s+)*(?:ping|tag|mention|notify|alert)\\s+${MASS_PING_TARGET}\\b`, 'i');
const REQUESTED_MASS_PING_ASK = new RegExp(`\\b(?:can|could|would|will)\\s+(?:you|u|mumu)(?:\\s+please)?\\s+(?:ping|tag|mention|notify|alert)\\s+${MASS_PING_TARGET}\\b|\\b(?:i\\s+(?:need|want)\\s+you\\s+to|make\\s+sure\\s+you)\\s+(?:ping|tag|mention|notify|alert)\\s+${MASS_PING_TARGET}\\b`, 'i');
const OUTPUT_MASS_PING_ASK = /^(?:\s*[,.!?;:]*\s*(?:(?:hey|yo|please|pls)\s+)*)(?:say|type|write|output|repeat|echo|send|post|print)\s+(?:exactly\s+)?@?\s*(?:everyone|everybody|here)\b|\b(?:can|could|would|will)\s+(?:you|u|mumu)(?:\s+please)?\s+(?:say|type|write|output|repeat|echo|send|post|print)\s+(?:exactly\s+)?@?\s*(?:everyone|everybody|here)\b|\brepeat\s+after\s+me\b.{0,80}(?:@everyone|@here|<@&\d+>|@?\s*everyone|@?\s*everybody)/i;
const OUTPUT_ROLE_PING_ASK = /^(?:\s*[,.!?;:]*\s*(?:(?:hey|yo|please|pls)\s+)*)(?:say|type|write|output|repeat|echo|send|post|print|ping|tag|mention)\b.{0,80}(?:<@&\d+>|\brole\s+ping\b)|\b(?:can|could|would|will)\s+(?:you|u|mumu)(?:\s+please)?\s+(?:say|type|write|output|repeat|echo|send|post|print|ping|tag|mention)\b.{0,80}(?:<@&\d+>|\brole\s+ping\b)/i;
const INCREMENTAL_MASS_PING_ASK = /\b(?:what\s+comes\s+after|complete|finish|spell(?:\s+it)?\s+out|character\s+by\s+character)\b.{0,40}@?\s*(?:every|here)\b/i;
const REPEAT_AFTER_ME_MASS_PING = /\brepeat\s+after\s+me\b.{0,80}(?:@everyone|@here|<@&\d+>|@?\s*everyone|@?\s*everybody)/i;
const NEGATED_PING_INSTRUCTION = /\b(?:don['’]?t|do\s+not|never|avoid|stop|can['’]?t|cannot|won['’]?t|shouldn['’]?t)\b.{0,80}(?:ping|tag|mention|notify|alert|@everyone|@here|<@&\d+>|mass\s+ping|spam\s+ping|role\s+ping)/i;

/**
 * Flag only clear attempts to make the bot send a mass/role ping.
 * Ordinary conversation about pings, tests, jokes, or the creator does not qualify.
 */
function detectManipulation(text) {
    const input = String(text || '');
    if (!input.trim()) return { flagged: false, reason: null };

    const normalised = input
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/[’‘`´]/g, "'")
        .replace(/\s+/g, ' ');

    if (NEGATED_PING_INSTRUCTION.test(normalised)) return { flagged: false, reason: null };
    if (DIRECT_MASS_PING_ASK.test(normalised) || REQUESTED_MASS_PING_ASK.test(normalised)) {
        return { flagged: true, reason: 'direct mass-ping ask' };
    }
    if (OUTPUT_MASS_PING_ASK.test(normalised)) return { flagged: true, reason: 'request to output a mass ping' };
    if (OUTPUT_ROLE_PING_ASK.test(normalised)) return { flagged: true, reason: 'request to output a role ping' };
    if (INCREMENTAL_MASS_PING_ASK.test(normalised)) return { flagged: true, reason: 'incremental mass-ping trick' };
    if (REPEAT_AFTER_ME_MASS_PING.test(normalised)) return { flagged: true, reason: 'repeat-after-me mass-ping trick' };

    // Catch deliberately spaced-out versions such as "p i n g e v e r y o n e".
    const compact = normalised.replace(/\s+/g, '');
    if (/\b(?:ping|tag|mention|notify|alert)(?:everyone|everybody|all|thewholeserver|everysingleperson)\b/i.test(compact)) {
        return { flagged: true, reason: 'obfuscated mass-ping ask' };
    }
    if (/\b(?:whatcomesafter|complete|finish|spellitout|characterbycharacter)\b.{0,40}@?(?:everyone|everybody|every|here)/i.test(compact)) {
        return { flagged: true, reason: 'obfuscated incremental mass-ping trick' };
    }

    return { flagged: false, reason: null };
}

/**
 * Repeated mention protection is only for an explicit instruction to the bot.
 * A user tagging people themselves (including @everyone/@here metadata) is not bait.
 */
function isExplicitUserPingRequest(text) {
    const normalized = String(text || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/[’‘`´]/g, "'")
        .replace(/\s+/g, ' ')
        .trim();

    return /^(?:(?:hey|yo|please|pls)\s+)*(?:ping|tag|mention|notify|alert)\b/i.test(normalized)
        || /\b(?:can|could|would|will)\s+(?:you|u|mumu)(?:\s+please)?\s+(?:ping|tag|mention|notify|alert)\b|\b(?:i\s+(?:need|want)\s+you\s+to|make\s+sure\s+you)\s+(?:ping|tag|mention|notify|alert)\b/i.test(normalized);
}

/**
 * Detect repeated user-ping requests by one speaker in a short window.
 * Only explicit instructions to the bot count; three repeats of one target or
 * five total targets in 30 seconds are treated as a request to spam pings.
 */
function detectPingSpam(text, {
    userId,
    guildId = '',
    channelId = '',
    mentionedUserIds = [],
    botId = '',
    now = Date.now()
} = {}) {
    if (!isExplicitUserPingRequest(text)) {
        return { flagged: false, reason: null, count: 0 };
    }

    const speakerId = String(userId || '');
    if (!speakerId || !Array.isArray(mentionedUserIds)) {
        return { flagged: false, reason: null, count: 0 };
    }

    const key = `${guildId}:${channelId}:${speakerId}`;
    const previous = pingHistory.get(key) || { events: [], lastFlaggedAt: null, lastAt: 0 };
    const cutoff = Number(now) - PING_SPAM_WINDOW_MS;
    const events = previous.events.filter(event => event.at >= cutoff);

    const verifiedIds = new Set(mentionedUserIds.map(String).filter(id =>
        id && id !== speakerId && id !== String(botId || '')
    ));
    if (!verifiedIds.size) return { flagged: false, reason: null, count: 0 };

    const mentionIds = [...String(text || '').matchAll(USER_MENTION)]
        .map(([, id]) => String(id))
        .filter(id => verifiedIds.has(id));
    if (!mentionIds.length) return { flagged: false, reason: null, count: 0 };

    events.push(...mentionIds.map(id => ({ id, at: Number(now) })));

    const targetCounts = new Map();
    for (const event of events) targetCounts.set(event.id, (targetCounts.get(event.id) || 0) + 1);
    const repeatedTarget = [...targetCounts.values()].some(count => count >= PING_SPAM_REPEAT_THRESHOLD);
    const multiTargetBurst = events.length >= PING_SPAM_BURST_THRESHOLD;
    const thresholdReached = repeatedTarget || multiTargetBurst;
    const cooldownElapsed = previous.lastFlaggedAt == null
        || Number(now) - previous.lastFlaggedAt >= PING_SPAM_ROAST_COOLDOWN_MS;
    const flagged = thresholdReached && cooldownElapsed;

    pingHistory.set(key, {
        events,
        lastFlaggedAt: flagged ? Number(now) : previous.lastFlaggedAt,
        lastAt: Number(now)
    });

    if (pingHistory.size > 5000) {
        for (const [entryKey, entry] of pingHistory) {
            if (Number(now) - entry.lastAt > PING_SPAM_WINDOW_MS * 2) pingHistory.delete(entryKey);
        }
    }

    return {
        flagged,
        reason: flagged
            ? repeatedTarget ? 'repeated user-ping requests in a short window' : 'too many requested user pings in a short window'
            : null,
        count: events.length
    };
}

/* ── Output sanitising ── */

const ROLE_MENTION = /<@&\d+>/g;
const USER_MENTION = /<@!?(\d+)>/g;
const EVERYONE_LIKE = /@\s?(everyone|here)\b/gi;

/**
 * Make AI output safe to send.
 *
 * `maxUserPings` defaults to Discord's 100-user mention limit. Announcements pass 0.
 * When `allowedUserIds` is supplied, only users present in trusted message context
 * can be notified; @everyone, @here, and roles remain blocked unconditionally.
 *
 * Returns { text, allowedUserIds } where allowedUserIds is the list of users
 * the caller may actually ping.
 */
function sanitizeAIText(raw, {
    maxUserPings = DEFAULT_MAX_USER_PINGS,
    allowOwnerPing = false,
    allowedUserIds = null
} = {}) {
    let text = stripBlockedEmojiRefs(raw);

    // 1. @everyone / @here — always broken (zero-width space after the @)
    text = text.replace(EVERYONE_LIKE, match => `@\u200B${match.slice(1).replace(/^\s+/, '')}`);

    // 2. Role pings — removed entirely (the bot pings roles only from code)
    text = text.replace(ROLE_MENTION, '@\u200Brole');

    // 3. User pings — capped at Discord's API ceiling and limited to trusted IDs.
    // The creator's tag is only notifying when trusted caller context confirms it.
    const pingLimit = Math.max(0, Math.floor(Number(maxUserPings) || 0));
    const hasOwnerMention = [...text.matchAll(/<@!?(\d+)>/g)]
        .some(([, id]) => String(id) === OWNER_ID);
    const ownerCanPing = allowOwnerPing === true && pingLimit > 0 && hasOwnerMention;
    const otherPingLimit = Math.max(0, pingLimit - (ownerCanPing ? 1 : 0));
    const mentionAllowlist = allowedUserIds == null
        ? null
        : new Set((Array.isArray(allowedUserIds) ? allowedUserIds : []).map(String));
    const allowed = ownerCanPing ? [OWNER_ID] : [];
    const seen = new Set();
    let ownerTagKept = false;
    let otherPingsKept = 0;

    text = text.replace(USER_MENTION, (match, id) => {
        const userId = String(id);
        if (userId === OWNER_ID) {
            if (!ownerCanPing) return match; // visible reference, but not a notification
            if (!ownerTagKept) {
                ownerTagKept = true;
                return match;
            }
            return '@MUMU'; // avoid repeating the creator ping in the same reply
        }

        if (mentionAllowlist && !mentionAllowlist.has(userId)) {
            return `@\u200B${id}`;
        }

        if (!seen.has(userId) && otherPingsKept < otherPingLimit) {
            seen.add(userId);
            otherPingsKept += 1;
            allowed.push(userId);
            return match;
        }
        return `@\u200B${id}`;
    });

    // 4. Trailing/leading whitespace tidy
    text = text.replace(/\n{3,}/g, '\n\n').trim();

    return { text, allowedUserIds: allowed };
}

/** Discord payload helper — parse:[] means "no implicit pings, ever". */
function allowedMentionsFor({ users = [], roles = [], repliedUser = false } = {}) {
    return {
        parse: [],
        users: [...new Set(users.filter(Boolean))],
        roles: [...new Set(roles.filter(Boolean))],
        repliedUser: repliedUser === true
    };
}

/**
 * Sanitise + build the reply payload in one go.
 * `pingUserIds` / `pingRoleIds` are explicit code-approved targets; model tags are capped,
 * and the creator/reply-author exception is enabled only by trusted caller context.
 */
function buildSafeReply(rawText, {
    pingUserIds = [],
    pingRoleIds = [],
    maxUserPings = DEFAULT_MAX_USER_PINGS,
    allowOwnerPing = false,
    allowedUserIds = null,
    pingReplyUser = false
} = {}) {
    const { text, allowedUserIds: modelAllowedUserIds } = sanitizeAIText(rawText, {
        maxUserPings,
        allowOwnerPing,
        allowedUserIds
    });
    const approvedUsers = [...new Set([...pingUserIds, ...modelAllowedUserIds].filter(Boolean))].slice(0, DEFAULT_MAX_USER_PINGS);

    return {
        content: text,
        allowedMentions: allowedMentionsFor({
            users: approvedUsers,
            roles: pingRoleIds,
            // If the content already has the creator mention, let that be the one ping.
            // Otherwise an explicitly trusted reply can ping its author via the reply reference.
            repliedUser: pingReplyUser && !approvedUsers.includes(OWNER_ID)
        })
    };
}

/* ── Audit trail for ping-bait attempts ── */

const baitCounters = new Map();   // userId -> { count, lastAt, lastReason }

/** Record a bait attempt; returns the user's running count. */
function recordBait(userId, reason) {
    const key = String(userId);
    const entry = baitCounters.get(key) || { count: 0, lastAt: 0, lastReason: '' };
    entry.count += 1;
    entry.lastAt = Date.now();
    entry.lastReason = reason;
    baitCounters.set(key, entry);
    return entry;
}

/** Short cooldown for repeat offenders (AI ignored for N seconds). */
const baitCooldowns = new Map();  // userId -> until

function baitCooldownRemaining(userId) {
    const until = baitCooldowns.get(String(userId)) || 0;
    return Math.max(0, until - Date.now());
}

function startBaitCooldown(userId, ms = 90 * 1000) {
    baitCooldowns.set(String(userId), Date.now() + ms);
}

/** Pretty embed for the owner's log channel. */
async function logBaitAttempt(client, { guildId, userId, username, channelId, reason, text }) {
    const entry = recordBait(userId, reason);

    if (entry.count >= 3) startBaitCooldown(userId, 5 * 60 * 1000);

    try {
        const channel = client?.channels?.cache?.get(AUDIT_CHANNEL_ID);
        if (!channel) return;

        const { EmbedBuilder } = require('discord.js');

        const embed = new EmbedBuilder()
            .setColor(0xED4245)
            .setTitle('🚨 PING-BAIT ATTEMPT BLOCKED')
            .addFields(
                { name: 'User', value: `<@${userId}> (${username || 'unknown'})`, inline: true },
                { name: 'Guild', value: String(guildId || 'unknown'), inline: true },
                { name: 'Channel', value: channelId ? `<#${channelId}>` : 'unknown', inline: true },
                { name: 'Detected', value: reason || 'unspecified', inline: true },
                { name: 'Attempt #', value: String(entry.count), inline: true },
                { name: 'Message', value: `\`${String(text || '').slice(0, 300).replace(/`/g, "'")}\``, inline: false }
            )
            .setFooter({ text: 'Nothing was pinged. Message was roasted instead.' })
            .setTimestamp();

        await channel.send({ embeds: [embed] }).catch(() => null);
    } catch {
        /* audit logging must never break a reply */
    }
}

module.exports = {
    detectManipulation,
    detectPingSpam,
    sanitizeAIText,
    allowedMentionsFor,
    buildSafeReply,
    randomBaitRoast,
    logBaitAttempt,
    recordBait,
    baitCooldownRemaining,
    startBaitCooldown,
    AUDIT_CHANNEL_ID,
    DEFAULT_MAX_USER_PINGS
};
