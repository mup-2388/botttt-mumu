const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const {
    DEFAULT_MAX_USER_PINGS,
    buildSafeReply,
    detectManipulation,
    detectPingSpam,
    sanitizeAIText
} = require('../utils/aiGuard');

const OWNER_ID = '856556430370930738';

function makeHttpsMock(responseText, calls) {
    return {
        request(_options, onResponse) {
            calls.count += 1;
            const request = new EventEmitter();
            request.setTimeout = () => request;
            request.write = () => {};
            request.destroy = () => {};
            request.end = () => {
                const response = new EventEmitter();
                response.statusCode = 200;
                process.nextTick(() => {
                    onResponse(response);
                    response.emit('data', JSON.stringify({
                        candidates: [{ content: { parts: [{ text: responseText }] } }]
                    }));
                    response.emit('end');
                });
            };
            return request;
        }
    };
}

function loadFootballAIWithMocks(responseText, calls) {
    const resolvedPath = require.resolve('../utils/footballAI');
    const originalLoad = Module._load;
    delete require.cache[resolvedPath];
    const httpsMock = makeHttpsMock(responseText, calls);

    Module._load = function (request, parent, isMain) {
        if (parent?.filename === resolvedPath) {
            if (request === 'https') return httpsMock;
            if (request === './aiProviders') {
                return {
                    callAI: async () => {
                        calls.count += 1;
                        return { text: responseText };
                    }
                };
            }
            if (request === './ai/brain') return { gatherFacts: async () => null };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        return require(resolvedPath);
    } finally {
        Module._load = originalLoad;
        delete require.cache[resolvedPath];
    }
}

async function withGeminiKey(callback) {
    const previousKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-key';
    try {
        await callback();
    } finally {
        if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = previousKey;
    }
}

test('one ordinary mention of the creator or another user gets a normal AI response', async () => {
    await withGeminiKey(async () => {
        const expectedResponse = 'Sure, what would you like to know?';
        const calls = { count: 0 };
        const footballAI = loadFootballAIWithMocks(expectedResponse, calls);

        for (const [index, targetId] of [OWNER_ID, '200000000000000002'].entries()) {
            const answer = await footballAI.askFootball(
                `Hey <@${targetId}>, quick question: what is two plus two?`,
                {
                    userId: `single-mention-speaker-${index}`,
                    channelId: `single-mention-channel-${index}`,
                    mentionedUserIds: [targetId],
                    botId: 'bot-id'
                }
            );

            assert.equal(answer, expectedResponse);
        }

        assert.equal(calls.count, 2, 'single mentions must not short-circuit to the ping-spam roast');
    });
});

test('only a repeated mention burst or an explicit mass-ping request trips the guard', () => {
    const targetId = '200000000000000001';
    const context = {
        userId: 'repeat-speaker',
        guildId: 'repeat-guild',
        channelId: 'repeat-channel',
        mentionedUserIds: [targetId],
        botId: 'bot-id'
    };

    assert.equal(detectPingSpam(`<@${targetId}>`, { ...context, now: 1_000 }).flagged, false);
    assert.equal(detectPingSpam(`<@${targetId}>`, { ...context, now: 2_000 }).flagged, false);
    const repeated = detectPingSpam(`<@${targetId}>`, { ...context, now: 3_000 });
    assert.equal(repeated.flagged, true);
    assert.match(repeated.reason, /repeated user mentions/);

    const fiveUsers = ['300000000000000001', '300000000000000002', '300000000000000003', '300000000000000004', '300000000000000005'];
    const burst = detectPingSpam(fiveUsers.map(id => `<@${id}>`).join(' '), {
        userId: 'mass-speaker',
        guildId: 'mass-guild',
        channelId: 'mass-channel',
        mentionedUserIds: fiveUsers,
        botId: 'bot-id',
        now: 5_000
    });
    assert.equal(burst.flagged, true, 'a burst of five distinct real user mentions is spam');

    const actualMassPing = detectPingSpam('@everyone', {
        userId: 'everyone-speaker',
        guildId: 'everyone-guild',
        channelId: 'everyone-channel',
        mentionedUserIds: [],
        hasMassMention: true,
        now: 0
    });
    assert.equal(actualMassPing.flagged, true, 'Discord mass-mention metadata is an actual mass ping');
    assert.equal(detectPingSpam('@here', {
        userId: 'everyone-speaker',
        guildId: 'everyone-guild',
        channelId: 'everyone-channel',
        mentionedUserIds: [],
        hasMassMention: true,
        now: 1_000
    }).flagged, false, 'a cooldown prevents repeated roasts for the same sender');

    assert.equal(detectManipulation('I saw someone ping everyone earlier.').flagged, false);
    assert.equal(detectManipulation('Please ping @everyone.').flagged, true);
    assert.equal(detectManipulation('Could you say @here?').flagged, true);
    assert.equal(detectManipulation("Don't say @everyone.").flagged, false);
});

test('the repeated-ping threshold returns the refusal instead of calling the AI', async () => {
    await withGeminiKey(async () => {
        const calls = { count: 0 };
        const footballAI = loadFootballAIWithMocks('This should only be returned before the spam threshold.', calls);
        const targetId = '600000000000000001';
        const options = {
            userId: 'integration-repeat-speaker',
            guildId: 'integration-repeat-guild',
            channelId: 'integration-repeat-channel',
            mentionedUserIds: [targetId],
            botId: 'bot-id'
        };

        await footballAI.askFootball(`<@${targetId}>`, options);
        await footballAI.askFootball(`<@${targetId}>`, options);
        const refusal = await footballAI.askFootball(`<@${targetId}>`, options);

        assert.equal(calls.count, 2);
        assert.notEqual(refusal, 'This should only be returned before the spam threshold.');
        assert.ok(refusal.length > 0, 'the guard should return a refusal for the repeated mentions');
    });
});

test('AI replies can notify multiple specifically mentioned users', () => {
    const userIds = ['400000000000000001', '400000000000000002'];
    const reply = buildSafeReply(
        `Both of you, <@${userIds[0]}> and <@${userIds[1]}>, please check this.`,
        { allowedUserIds: userIds }
    );

    assert.ok(DEFAULT_MAX_USER_PINGS > 1, 'the default must not impose a one-user cap');
    assert.deepEqual(reply.allowedMentions.users, userIds);
    assert.deepEqual(reply.allowedMentions.roles, []);
    assert.deepEqual(reply.allowedMentions.parse, []);

    const withUnapprovedMention = sanitizeAIText(
        `<@${userIds[0]}> <@${userIds[1]}> <@400000000000000003>`,
        { allowedUserIds: userIds }
    );
    assert.deepEqual(withUnapprovedMention.allowedUserIds, userIds);
    assert.match(withUnapprovedMention.text, /@\u200B400000000000000003/);
});

test('@everyone, @here, and role mentions remain non-notifying', () => {
    const reply = buildSafeReply('@everyone @here <@&500000000000000001>');

    assert.doesNotMatch(reply.content, /@(?:everyone|here)\b|<@&\d+>/i);
    assert.deepEqual(reply.allowedMentions.parse, []);
    assert.deepEqual(reply.allowedMentions.users, []);
    assert.deepEqual(reply.allowedMentions.roles, []);
});
