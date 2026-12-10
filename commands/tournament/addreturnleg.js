/**
 * addreturnleg.js
 *
 * Add the missing home-and-away return fixtures for played league/group matches.
 * This is intentionally additive: it never edits or deletes existing fixtures,
 * results, standings, tournament settings, or team stats.
 *
 * Preview first with .testreturnleg [tournamentKey].
 * Usage: .addreturnleg [tournamentKey]
 * Slash: /addreturnleg [key]
 */

const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, AttachmentBuilder } = require('discord.js');
const { Fixture } = require('../../models/Tournament');
const { resolveTournament } = require('../../utils/getTournament');
const { isOrganizer } = require('../../utils/isOrganizer');
const { buildFixtureDoc } = require('../../utils/fixtureBuilder');

const RETURN_LEG_PHASES = new Set(['league', 'group', 'super8']);
const GENERATION_LOCKS = new Set();

module.exports = {
    name: 'addreturnleg',
    description: 'Add missing return fixtures for played league/group matches; preview first with testreturnleg.',
    usage: '.addreturnleg [tournamentKey]',
    aliases: ['returnleg', 'secondleg'],
    hidden: false,
    cooldown: 5,
    userPermissions: [PermissionFlagsBits.SendMessages],

    data: new SlashCommandBuilder()
        .setName('addreturnleg')
        .setDescription('Add missing return fixtures for played league/group matches (preview with testreturnleg first)')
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
                reply: payload => message.reply(payload)
            });
        } catch (error) {
            console.error('[addreturnleg] prefix error:', error);
            return message.reply('❌ Failed to add return-leg fixtures. No existing fixtures were changed.');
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
                reply: payload => interaction.editReply(payload)
            });
        } catch (error) {
            console.error('[addreturnleg] slash error:', error);
            if (interaction.deferred || interaction.replied) {
                return interaction.editReply('❌ Failed to add return-leg fixtures. No existing fixtures were changed.');
            }
            return interaction.reply({
                content: '❌ Failed to add return-leg fixtures. No existing fixtures were changed.',
                ephemeral: true
            });
        }
    }
};

/**
 * Add one reversed-home/away fixture for each eligible played first-leg match
 * that does not already have its reverse fixture. Re-running is safe.
 */
async function runAddReturnLeg({ guild, tournamentKey = null, reply, preview = false }) {
    const resolved = await resolveTournament(guild.id, tournamentKey);
    if (!resolved.tournament) return reply({ content: resolved.error || '❌ Tournament not found.' });

    const tournament = resolved.tournament;
    const lockKey = `${guild.id}:${tournament._id}`;
    if (GENERATION_LOCKS.has(lockKey)) {
        return reply({ content: '⏳ Return-leg generation is already running for this tournament. Please wait and check the fixtures before retrying.' });
    }

    GENERATION_LOCKS.add(lockKey);
    try {
        const fixtures = await Fixture.find({ guildId: guild.id, tournamentId: tournament._id })
            .sort({ matchNumber: 1 })
            .lean();
        const roundRobinFixtures = fixtures.filter(isEligiblePhase);

        if (!roundRobinFixtures.length) {
            return reply({
                content: `📭 No league, group, or Super 8 fixtures were found for **${tournament.name}**. This command does not generate knockout legs.`
            });
        }

        const firstLegFixtures = roundRobinFixtures.filter(isFirstLeg);
        const playedFixtures = firstLegFixtures.filter(fixture => fixture.status === 'Played');
        const unplayedCount = firstLegFixtures.filter(fixture => fixture.status === 'Pending' || fixture.status === 'Live').length;
        const cancelledCount = firstLegFixtures.filter(fixture => fixture.status === 'Cancelled').length;

        if (!playedFixtures.length) {
            return reply({
                content: `📭 No played first-leg league/group fixtures are available for **${tournament.name}**. Nothing was created or changed.`
            });
        }

        const existingDirections = new Set();
        for (const fixture of roundRobinFixtures) {
            for (const key of directedPairKeys(fixture)) existingDirections.add(key);
        }

        const roundOffsets = buildRoundOffsets(firstLegFixtures);
        const fixturesToCreate = [];
        const createdPairs = new Set();
        let alreadyHadReturn = 0;
        let duplicatePlayedPair = 0;
        let invalidFixtures = 0;
        let nextMatchNumber = fixtures.reduce((max, fixture) =>
            Math.max(max, Number(fixture.matchNumber) || 0), 0) + 1;

        for (const fixture of playedFixtures) {
            if (!hasValidTeams(fixture)) {
                invalidFixtures++;
                continue;
            }

            const returnKeys = directedPairKeys(fixture, 'away', 'home');
            if (returnKeys.some(key => existingDirections.has(key))) {
                alreadyHadReturn++;
                continue;
            }

            const primaryPair = unorderedPairKey(fixture);
            if (!primaryPair || createdPairs.has(primaryPair)) {
                duplicatePlayedPair++;
                continue;
            }
            createdPairs.add(primaryPair);

            const groupKey = fixture.groupKey || null;
            const roundOffset = roundOffsets.get(scopeKey(fixture)) || 1;
            const roundLabel = buildReturnRoundLabel(fixture.roundLabel, groupKey, roundOffset);
            const newFixture = buildFixtureDoc({
                guildId: guild.id,
                tournament,
                phase: normalizePhase(fixture.phase),
                groupKey,
                roundLabel,
                matchNumber: nextMatchNumber++,
                home: fixtureTeam(fixture, 'away'),
                away: fixtureTeam(fixture, 'home'),
                leg: 2
            });

            fixturesToCreate.push(newFixture);
            for (const key of directedPairKeys(newFixture)) existingDirections.add(key);
        }

        if (!fixturesToCreate.length) {
            return reply({
                content:
                    `ℹ️ No new return fixtures were needed for **${tournament.name}**.\n` +
                    `Played first legs checked: **${playedFixtures.length}**; return fixtures already present: **${alreadyHadReturn}**.` +
                    (unplayedCount ? `\nUnplayed/live first legs were left alone: **${unplayedCount}**.` : '') +
                    '\nNo existing fixtures or results were changed.'
            });
        }

        const documents = fixturesToCreate;
        if (preview) {
            return reply(buildReturnLegPreview({
                tournament,
                documents,
                alreadyHadReturn,
                unplayedCount,
                cancelledCount,
                duplicatePlayedPair,
                invalidFixtures
            }));
        }

        // insertMany only inserts new Pending documents. There are deliberately
        // no update/delete calls in this command.
        await Fixture.insertMany(documents);

        return reply({
            content:
                `✅ Added **${documents.length}** return-leg fixture(s) for **${tournament.name}**.\n` +
                'Each new match reverses the played first leg, so the original away team hosts.\n' +
                `Match numbers start at **${documents[0].matchNumber}**; new matches are Pending with blank results.` +
                (alreadyHadReturn ? `\nAlready had a reverse fixture: **${alreadyHadReturn}**.` : '') +
                (unplayedCount ? `\nUnplayed/live first legs were skipped: **${unplayedCount}**.` : '') +
                (cancelledCount ? `\nCancelled first legs were skipped: **${cancelledCount}**.` : '') +
                (duplicatePlayedPair ? `\nDuplicate played pairings were skipped: **${duplicatePlayedPair}**.` : '') +
                (invalidFixtures ? `\nFixtures with missing team data were skipped: **${invalidFixtures}**.` : '') +
                '\nExisting fixtures, scores, team stats, and tournament settings were not modified.'
        });
    } finally {
        GENERATION_LOCKS.delete(lockKey);
    }
}

function buildReturnLegPreview({
    tournament,
    documents,
    alreadyHadReturn,
    unplayedCount,
    cancelledCount,
    duplicatePlayedPair,
    invalidFixtures
}) {
    const start = documents[0].matchNumber;
    const end = documents[documents.length - 1].matchNumber;
    const summary = [
        `**Would add ${documents.length} Pending return fixture(s).**`,
        `Match numbers: **${start}–${end}**. Home and away are reversed from each played first leg.`,
        `Already present: **${alreadyHadReturn}** · Unplayed/live skipped: **${unplayedCount}** · Cancelled skipped: **${cancelledCount}** · Invalid/duplicate skipped: **${invalidFixtures + duplicatePlayedPair}**`,
        'If this list looks right, run `.addreturnleg` or `/addreturnleg` with the same tournament key to create the fixtures.',
        '',
        '**Proposed fixtures:**'
    ].join('\n');
    const lines = documents.map(fixture =>
        `#${fixture.matchNumber} · ${fixture.roundLabel || 'Return leg'} · ${fixture.homeTeam} vs ${fixture.awayTeam}`
    );
    const maxDescriptionLength = 3900;
    const visibleLines = [];
    let description = summary;

    for (const line of lines) {
        const next = `${description}\n${line}`;
        // Reserve room for the omitted-count note if the full plan is too long.
        if (next.length > maxDescriptionLength - 80) break;
        description = next;
        visibleLines.push(line);
    }

    const omitted = lines.length - visibleLines.length;
    if (omitted > 0) {
        description += `\n…and ${omitted} more fixture(s); the attached text file contains the complete list.`;
    }
    description += '\n\n**Preview only — no fixtures or tournament data were changed.**';

    const title = String(tournament.name || tournament.tournamentKey);
    const embed = new EmbedBuilder()
        .setColor(0xFEE75C)
        .setTitle(`🔎 RETURN-LEG PREVIEW · ${title.slice(0, 220)}`)
        .setDescription(description)
        .setTimestamp();
    const files = omitted > 0
        ? [new AttachmentBuilder(Buffer.from([
            `Return-leg preview for ${title}`,
            `Would add ${documents.length} Pending return fixture(s).`,
            `Match numbers: ${start}–${end}.`,
            '',
            ...lines
        ].join('\n'), 'utf8'), { name: 'return-leg-preview.txt' })]
        : [];

    return {
        embeds: [embed],
        ...(files.length ? { files } : {}),
        allowedMentions: { parse: [], users: [], roles: [], repliedUser: false }
    };
}

function isEligiblePhase(fixture) {
    return RETURN_LEG_PHASES.has(normalizePhase(fixture.phase));
}

function isFirstLeg(fixture) {
    const leg = Number(fixture.leg);
    return !Number.isFinite(leg) || leg <= 1;
}

function normalizePhase(phase) {
    return String(phase || '').trim().toLowerCase();
}

function normalizeGroup(groupKey) {
    return String(groupKey || '').trim().toLowerCase();
}

function scopeKey(fixture) {
    return JSON.stringify([normalizePhase(fixture.phase), normalizeGroup(fixture.groupKey)]);
}

function sideAliases(fixture, side) {
    const values = [
        fixture[`${side}TeamId`] ? `team:${String(fixture[`${side}TeamId`])}` : null,
        fixture[`${side}TournamentTeamId`] ? `tournament-team:${String(fixture[`${side}TournamentTeamId`])}` : null,
        normalizeTeamName(fixture[`${side}Team`]) ? `name:${normalizeTeamName(fixture[`${side}Team`])}` : null
    ].filter(Boolean);
    return [...new Set(values)];
}

function normalizeTeamName(name) {
    return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function directedPairKeys(fixture, homeSide = 'home', awaySide = 'away') {
    const scope = scopeKey(fixture);
    const homeAliases = sideAliases(fixture, homeSide);
    const awayAliases = sideAliases(fixture, awaySide);
    const keys = [];

    for (const home of homeAliases) {
        for (const away of awayAliases) {
            if (home !== away) keys.push(JSON.stringify([scope, home, away]));
        }
    }
    return keys;
}

function primaryTeamIdentity(fixture, side) {
    return sideAliases(fixture, side)[0] || '';
}

function unorderedPairKey(fixture) {
    const home = primaryTeamIdentity(fixture, 'home');
    const away = primaryTeamIdentity(fixture, 'away');
    if (!home || !away || home === away) return '';
    return JSON.stringify([scopeKey(fixture), ...[home, away].sort()]);
}

function hasValidTeams(fixture) {
    const homeAliases = sideAliases(fixture, 'home');
    const awayAliases = new Set(sideAliases(fixture, 'away'));
    const teamsOverlap = homeAliases.some(identity => awayAliases.has(identity));
    return !!fixtureTeam(fixture, 'home').name && !!fixtureTeam(fixture, 'away').name &&
        homeAliases.length > 0 && awayAliases.size > 0 && !teamsOverlap;
}

function fixtureTeam(fixture, side) {
    return {
        tournamentTeamId: fixture[`${side}TournamentTeamId`] || null,
        teamId: fixture[`${side}TeamId`] || null,
        name: String(fixture[`${side}Team`] || '').trim()
    };
}

function buildRoundOffsets(fixtures) {
    const buckets = new Map();
    for (const fixture of fixtures) {
        if (!['Pending', 'Live', 'Played', 'Cancelled'].includes(fixture.status)) continue;
        const key = scopeKey(fixture);
        const bucket = buckets.get(key) || { teams: new Set(), maxRound: 0 };
        for (const side of ['home', 'away']) {
            const identity = primaryTeamIdentity(fixture, side);
            if (identity) bucket.teams.add(identity);
        }
        const roundNumber = extractTrailingRoundNumber(fixture.roundLabel);
        bucket.maxRound = Math.max(bucket.maxRound, roundNumber);
        buckets.set(key, bucket);
    }

    const offsets = new Map();
    for (const [key, bucket] of buckets) {
        const teamCount = bucket.teams.size;
        const roundRobinRounds = teamCount < 2 ? 1 : teamCount % 2 === 0 ? teamCount - 1 : teamCount;
        offsets.set(key, Math.max(roundRobinRounds, bucket.maxRound, 1));
    }
    return offsets;
}

function extractTrailingRoundNumber(label) {
    const match = String(label || '').trim().match(/(\d+)\s*$/);
    return match ? Number(match[1]) : 0;
}

function buildReturnRoundLabel(originalLabel, groupKey, roundOffset) {
    const label = String(originalLabel || '').trim();
    const match = label.match(/^(.*?)(\d+)\s*$/);
    if (match) return `${match[1]}${Number(match[2]) + roundOffset}`;
    if (label) return `${label} (Return Leg)`;
    return `${groupKey ? `Group ${groupKey} ` : ''}Matchday ${roundOffset + 1}`;
}

module.exports.runAddReturnLeg = runAddReturnLeg;
module.exports.buildReturnRoundLabel = buildReturnRoundLabel;
module.exports.directedPairKeys = directedPairKeys;
