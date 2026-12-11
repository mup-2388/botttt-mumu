const test = require('node:test');
const assert = require('node:assert/strict');
const {
    COMMAND_BLOCK_MESSAGE,
    createCommandBlockReply,
    getPrefixCommandBlock,
    isAiOnlyChannel
} = require('../utils/aiOnlyChannelGuard');

const config = { aiOnlyChannels: ['text-channel-1'] };

test('a configured AI-only channel blocks valid and invalid prefix commands alike', () => {
    for (const content of ['.help', '.notarealcommand arg', '.']) {
        const result = getPrefixCommandBlock({
            config,
            channelId: 'text-channel-1',
            content,
            prefix: '.'
        });

        assert.equal(result.reply.content, COMMAND_BLOCK_MESSAGE);
        assert.deepEqual(result.reply.allowedMentions, {
            parse: [],
            users: [],
            roles: [],
            repliedUser: false
        });
    }
});

test('ordinary messages and other channels are not treated as commands to block', () => {
    assert.equal(isAiOnlyChannel(config, 'text-channel-2'), false);
    assert.equal(getPrefixCommandBlock({
        config,
        channelId: 'text-channel-1',
        content: 'Can you help me with football?',
        prefix: '.'
    }), null);
    assert.equal(getPrefixCommandBlock({
        config,
        channelId: 'text-channel-2',
        content: '.help',
        prefix: '.'
    }), null);
});

test('actual mass-mention prefix messages are silently blocked', () => {
    const result = getPrefixCommandBlock({
        config,
        channelId: 'text-channel-1',
        content: '.help @everyone',
        prefix: '.',
        hasMassMention: true
    });

    assert.deepEqual(result, { silent: true });
});

test('slash-command refusal can be ephemeral and never creates mentions', () => {
    assert.deepEqual(createCommandBlockReply({ ephemeral: true }), {
        content: COMMAND_BLOCK_MESSAGE,
        allowedMentions: {
            parse: [],
            users: [],
            roles: [],
            repliedUser: false
        },
        ephemeral: true
    });
});
