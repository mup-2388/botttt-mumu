const COMMAND_BLOCK_MESSAGE =
    '🚫 You cannot use commands in this channel. You can still chat with me by mentioning me or replying to one of my messages.';

const NO_MENTIONS = Object.freeze({
    parse: [],
    users: [],
    roles: [],
    repliedUser: false
});

function isAiOnlyChannel(config, channelId) {
    return Boolean(
        channelId &&
        Array.isArray(config?.aiOnlyChannels) &&
        config.aiOnlyChannels.includes(String(channelId))
    );
}

function createCommandBlockReply({ ephemeral = false } = {}) {
    return {
        content: COMMAND_BLOCK_MESSAGE,
        allowedMentions: { ...NO_MENTIONS },
        ...(ephemeral ? { ephemeral: true } : {})
    };
}

function getPrefixCommandBlock({ config, channelId, content, prefix, hasMassMention = false }) {
    const commandPrefix = String(prefix || '');
    if (!commandPrefix || !isAiOnlyChannel(config, channelId) || !String(content || '').startsWith(commandPrefix)) {
        return null;
    }

    // Keep the command blocked, but remain silent on actual @everyone/@here messages.
    if (hasMassMention) return { silent: true };

    return { reply: createCommandBlockReply() };
}

module.exports = {
    COMMAND_BLOCK_MESSAGE,
    createCommandBlockReply,
    getPrefixCommandBlock,
    isAiOnlyChannel
};
