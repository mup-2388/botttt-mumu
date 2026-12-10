/**
 * testreturnleg.js
 *
 * Read-only preview of the fixtures that .addreturnleg or /addreturnleg would add.
 * It uses the same planner as the generator but never writes to the database.
 *
 * Usage: .testreturnleg [tournamentKey]
 * Slash: /testreturnleg [key]
 */

const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { isOrganizer } = require('../../utils/isOrganizer');
const { runAddReturnLeg } = require('./addreturnleg');

module.exports = {
    name: 'testreturnleg',
    description: 'Preview return-leg fixtures without creating or changing anything.',
    usage: '.testreturnleg [tournamentKey]',
    aliases: ['previewreturnleg'],
    hidden: false,
    cooldown: 5,
    userPermissions: [PermissionFlagsBits.SendMessages],

    data: new SlashCommandBuilder()
        .setName('testreturnleg')
        .setDescription('Preview return-leg fixtures without creating or changing anything')
        .addStringOption(option =>
            option.setName('key')
                .setDescription('Tournament key (default: the server default tournament)')
                .setRequired(false)
        ),

    async execute(message, args = []) {
        try {
            if (!message.guild) return;
            if (!(await isOrganizer(message.guild.id, message.author.id))) {
                return message.reply('🚫 You are not authorized to use this command.');
            }

            const tournamentKey = (args || []).find(arg => !String(arg).startsWith('--'));
            return await runAddReturnLeg({
                guild: message.guild,
                tournamentKey: tournamentKey ? String(tournamentKey).toLowerCase() : null,
                preview: true,
                reply: payload => message.reply(payload)
            });
        } catch (error) {
            console.error('[testreturnleg] prefix error:', error);
            return message.reply('❌ Failed to preview return-leg fixtures. No fixtures were created or changed.');
        }
    },

    async slashExecute(interaction) {
        try {
            if (!interaction.guild) {
                return interaction.reply({ content: '❌ This command can only be used in a server.', ephemeral: true });
            }
            if (!(await isOrganizer(interaction.guild.id, interaction.user.id))) {
                return interaction.reply({ content: '🚫 You are not authorized to use this command.', ephemeral: true });
            }

            await interaction.deferReply({ ephemeral: true });
            return await runAddReturnLeg({
                guild: interaction.guild,
                tournamentKey: interaction.options.getString('key')?.toLowerCase() || null,
                preview: true,
                reply: payload => interaction.editReply(payload)
            });
        } catch (error) {
            console.error('[testreturnleg] slash error:', error);
            if (interaction.deferred || interaction.replied) {
                return interaction.editReply('❌ Failed to preview return-leg fixtures. No fixtures were created or changed.');
            }
            return interaction.reply({
                content: '❌ Failed to preview return-leg fixtures. No fixtures were created or changed.',
                ephemeral: true
            });
        }
    }
};
