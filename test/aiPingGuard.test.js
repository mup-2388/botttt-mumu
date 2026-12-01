const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const {
    DEFAULT_MAX_USER_PINGS,
    buildSafeReply,
    detectManipulation,
    detectPingSpam,
    sanitizeAIText,
    startBaitCooldown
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

test('actual @everyone and @here mentions are silently ignored', async () => {
    await withGeminiKey(async () => {
        const calls = { count: 0 };
        const footballAI = loadFootballAIWithMocks('The provider should not be reached.', calls);

        for (const [index, mention] of ['@everyone', '@here'].entries()) {
            const answer = await footballAI.askFootball(mention, {
                userId: `actual-mass-mention-speaker-${index}`,
                guildId: `actual-mass-mention-guild-${index}`,
                channelId: `actual-mass-mention-channel-${index}`,
                mentionedUserIds: [],
                botId: 'bot-id',
                // Simulate Discord's old mass-mention metadata; it must not mean
                // the user asked the bot to send the ping.
                hasMassMention: true
            });

            assert.equal(answer, null, 'the bot should not reply to an actual mass mention');
        }

        assert.equal(calls.count, 0, 'actual mass mentions should not reach the AI provider');
    });
});

test('explicit requests for the bot to ping @everyone are refused before the AI call', async () => {
    await withGeminiKey(async () => {
        const calls = { count: 0 };
        const footballAI = loadFootballAIWithMocks('The provider should not be reached.', calls);
        const answer = await footballAI.askFootball('Please ping @everyone.', {
            userId: 'explicit-mass-request-user',
            guildId: 'explicit-mass-request-guild',
            channelId: 'explicit-mass-request-channel',
            mentionedUserIds: [],
            botId: 'bot-id',
            hasMassMention: true
        });

        assert.ok(answer, 'an explicit bot-ping request should receive a short refusal');
        assert.notEqual(answer, 'The provider should not be reached.');
        assert.equal(calls.count, 0);
    });
});

test('actual repeated individual mentions are handled as normal conversation', async () => {
    await withGeminiKey(async () => {
        const expectedResponse = 'Sure, I can answer that.';
        const calls = { count: 0 };
        const footballAI = loadFootballAIWithMocks(expectedResponse, calls);
        const targetId = '250000000000000001';
        const options = {
            userId: 'actual-repeat-speaker',
            guildId: 'actual-repeat-guild',
            channelId: 'actual-repeat-channel',
            mentionedUserIds: [targetId],
            botId: 'bot-id'
        };

        for (let index = 0; index < 3; index += 1) {
            const answer = await footballAI.askFootball(`Hey <@${targetId}>, what do you think?`, options);
            assert.equal(answer, expectedResponse);
        }

        assert.equal(calls.count, 3, 'the bot should not scold users for their own repeated mentions');
    });
});

test('a ping-bait cooldown does not suppress unrelated normal messages', async () => {
    await withGeminiKey(async () => {
        const expectedResponse = 'Sure, what is up?';
        const calls = { count: 0 };
        const footballAI = loadFootballAIWithMocks(expectedResponse, calls);
        const userId = 'cooldown-normal-message-user';
        startBaitCooldown(userId, 60_000);

        const answer = await footballAI.askFootball('Hey, how is it going?', {
            userId,
            guildId: 'cooldown-normal-guild',
            channelId: 'cooldown-normal-channel',
            mentionedUserIds: [],
            botId: 'bot-id'
        });

        assert.equal(answer, expectedResponse);
        assert.equal(calls.count, 1);
    });
});

test('only explicit ping requests, not the user’s own mentions, trip the ping-spam guard', () => {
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
    assert.equal(detectPingSpam(`<@${targetId}>`, { ...context, now: 3_000 }).flagged, false,
        'repeated actual tags are not instructions for the bot to ping');

    const request = `Please ping <@${targetId}>`;
    assert.equal(detectPingSpam(request, { ...context, now: 4_000 }).flagged, false);
    assert.equal(detectPingSpam(request, { ...context, now: 5_000 }).flagged, false);
    const repeatedRequest = detectPingSpam(request, { ...context, now: 6_000 });
    assert.equal(repeatedRequest.flagged, true);
    assert.match(repeatedRequest.reason, /repeated user-ping requests/);

    const fiveUsers = ['300000000000000001', '300000000000000002', '300000000000000003', '300000000000000004', '300000000000000005'];
    const burst = detectPingSpam(`Please ping ${fiveUsers.map(id => `<@${id}>`).join(' ')}`, {
        userId: 'mass-speaker',
        guildId: 'mass-guild',
        channelId: 'mass-channel',
        mentionedUserIds: fiveUsers,
        botId: 'bot-id',
        now: 5_000
    });
    assert.equal(burst.flagged, true, 'an explicit request to ping five users is spam');

    const actualMassMention = detectPingSpam('@everyone', {
        userId: 'everyone-speaker',
        guildId: 'everyone-guild',
        channelId: 'everyone-channel',
        mentionedUserIds: [],
        hasMassMention: true,
        now: 0
    });
    assert.equal(actualMassMention.flagged, false, 'an actual @everyone ping is not a request for the bot to ping');
    assert.equal(detectPingSpam('@here', {
        userId: 'everyone-speaker',
        guildId: 'everyone-guild',
        channelId: 'everyone-channel',
        mentionedUserIds: [],
        hasMassMention: true,
        now: 1_000
    }).flagged, false, 'an actual @here ping is not a request for the bot to ping');

    assert.equal(detectManipulation('I saw someone ping everyone earlier.').flagged, false);
    assert.equal(detectManipulation('@everyone').flagged, false);
    assert.equal(detectManipulation('@here').flagged, false);
    assert.equal(detectManipulation('Please ping @everyone.').flagged, true);
    assert.equal(detectManipulation('Could you say @here?').flagged, true);
    assert.equal(detectManipulation("Don't say @everyone.").flagged, false);
});

test('the explicit repeated-ping request threshold returns a refusal instead of calling the AI', async () => {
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

        const request = `Please ping <@${targetId}>`;
        await footballAI.askFootball(request, options);
        await footballAI.askFootball(request, options);
        const refusal = await footballAI.askFootball(request, options);

        assert.equal(calls.count, 2);
        assert.notEqual(refusal, 'This should only be returned before the spam threshold.');
        assert.ok(refusal.length > 0, 'the guard should return a refusal for repeated explicit ping requests');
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
