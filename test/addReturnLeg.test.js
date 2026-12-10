const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function requireWithMocks(modulePath, mocks) {
    const resolvedPath = require.resolve(modulePath);
    const originalLoad = Module._load;
    delete require.cache[resolvedPath];

    Module._load = function (request, parent, isMain) {
        if (parent?.filename === resolvedPath && Object.prototype.hasOwnProperty.call(mocks, request)) {
            return mocks[request];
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

class FakeOption {
    setName() { return this; }
    setDescription() { return this; }
    setRequired() { return this; }
}

class FakeSlashCommandBuilder {
    setName() { return this; }
    setDescription() { return this; }
    addStringOption(configure) { configure(new FakeOption()); return this; }
}

class FakeEmbedBuilder {
    setColor(color) { this.color = color; return this; }
    setTitle(title) { this.title = title; return this; }
    setDescription(description) { this.description = description; return this; }
    setTimestamp() { return this; }
}

class FakeAttachmentBuilder {
    constructor(attachment, options) {
        this.attachment = attachment;
        this.name = options.name;
    }
}

function makeFixture({
    matchNumber,
    homeTeam,
    awayTeam,
    homeId,
    awayId,
    phase = 'league',
    groupKey = null,
    roundLabel = 'Matchday 1',
    status = 'Played',
    leg = 1,
    result = { home: 2, away: 1, winner: homeTeam }
}) {
    return {
        _id: `fixture-${matchNumber}`,
        guildId: 'guild-1',
        tournamentId: 'tournament-1',
        tournamentKey: 'league-s1',
        phase,
        groupKey,
        roundLabel,
        matchNumber,
        homeTeam,
        awayTeam,
        homeTeamId: `team-${homeId}`,
        awayTeamId: `team-${awayId}`,
        homeTournamentTeamId: `entry-${homeId}`,
        awayTournamentTeamId: `entry-${awayId}`,
        status,
        leg,
        result: structuredClone(result),
        venueType: 'home',
        venueName: 'Home Ground',
        notes: ''
    };
}

function buildFixtureDoc(options) {
    return {
        guildId: options.guildId,
        tournamentId: options.tournament._id,
        tournamentKey: options.tournament.tournamentKey,
        phase: options.phase,
        groupKey: options.groupKey,
        roundLabel: options.roundLabel,
        matchNumber: options.matchNumber,
        homeTeam: options.home.name,
        awayTeam: options.away.name,
        homeTeamId: options.home.teamId,
        awayTeamId: options.away.teamId,
        homeTournamentTeamId: options.home.tournamentTeamId,
        awayTournamentTeamId: options.away.tournamentTeamId,
        venueType: 'home',
        venueName: 'Home Ground',
        leg: options.leg,
        status: 'Pending',
        result: { home: null, away: null, extraTimeHome: null, extraTimeAway: null, penaltiesHome: null, penaltiesAway: null, winner: '' },
        aggregateTieKey: null,
        notes: options.leg > 1 ? `${options.roundLabel} (Leg ${options.leg})` : ''
    };
}

function makeHarness(fixtures) {
    const tournament = {
        _id: 'tournament-1',
        tournamentKey: 'league-s1',
        name: 'League Season 1',
        homeAway: false
    };
    const calls = { find: [], inserted: [], replies: [], resolvedKeys: [] };
    const command = requireWithMocks('../commands/tournament/addreturnleg', {
        'discord.js': {
            SlashCommandBuilder: FakeSlashCommandBuilder,
            EmbedBuilder: FakeEmbedBuilder,
            AttachmentBuilder: FakeAttachmentBuilder,
            PermissionFlagsBits: { SendMessages: 1 }
        },
        '../../models/Tournament': {
            Fixture: {
                find: query => {
                    calls.find.push(query);
                    return {
                        sort() { return this; },
                        lean: async () => fixtures
                    };
                },
                insertMany: async documents => {
                    const saved = documents.map((document, index) => ({
                        _id: `created-${calls.inserted.length + index + 1}`,
                        ...structuredClone(document)
                    }));
                    calls.inserted.push(...saved);
                    fixtures.push(...saved);
                    return saved;
                }
            }
        },
        '../../utils/getTournament': {
            resolveTournament: async (guildId, key) => {
                calls.resolvedKeys.push({ guildId, key });
                return { tournament, error: null };
            }
        },
        '../../utils/isOrganizer': { isOrganizer: async () => true },
        '../../utils/fixtureBuilder': { buildFixtureDoc }
    });

    return { command, tournament, fixtures, calls };
}

function teamsKey(fixture) {
    return `${fixture.homeTeamId}->${fixture.awayTeamId}`;
}

test('adds reversed pending home fixtures without changing any first-leg results', async () => {
    const fixtures = [
        makeFixture({ matchNumber: 10, homeTeam: 'Arsenal', awayTeam: 'Chelsea', homeId: 'arsenal', awayId: 'chelsea', roundLabel: 'Matchday 1' }),
        makeFixture({ matchNumber: 11, homeTeam: 'Arsenal', awayTeam: 'Spurs', homeId: 'arsenal', awayId: 'spurs', roundLabel: 'Matchday 2', result: { home: 3, away: 0, winner: 'Arsenal' } }),
        makeFixture({ matchNumber: 12, homeTeam: 'Chelsea', awayTeam: 'Spurs', homeId: 'chelsea', awayId: 'spurs', roundLabel: 'Matchday 3', result: { home: 0, away: 1, winner: 'Spurs' } }),
        makeFixture({ matchNumber: 13, homeTeam: 'Bayern', awayTeam: 'Dortmund', homeId: 'bayern', awayId: 'dortmund', phase: 'group', groupKey: 'A', roundLabel: 'Group A Matchday 1' }),
        makeFixture({ matchNumber: 14, homeTeam: 'Madrid', awayTeam: 'Milan', homeId: 'madrid', awayId: 'milan', phase: 'final', roundLabel: 'Final' })
    ];
    const before = structuredClone(fixtures);
    const harness = makeHarness(fixtures);
    const replies = [];

    await harness.command.runAddReturnLeg({
        guild: { id: 'guild-1' },
        tournamentKey: 'league-s1',
        reply: async payload => { replies.push(payload); return payload; }
    });

    assert.deepEqual(harness.calls.find, [{ guildId: 'guild-1', tournamentId: 'tournament-1' }]);
    assert.equal(harness.calls.inserted.length, 4);
    assert.deepEqual(fixtures.slice(0, before.length), before, 'original fixture objects, scores, and status remain untouched');
    assert.equal(harness.tournament.homeAway, false, 'tournament settings are not changed');

    const created = harness.calls.inserted;
    assert.deepEqual(created.map(fixture => fixture.matchNumber), [15, 16, 17, 18]);
    assert.deepEqual(created.map(teamsKey), [
        'team-chelsea->team-arsenal',
        'team-spurs->team-arsenal',
        'team-spurs->team-chelsea',
        'team-dortmund->team-bayern'
    ]);
    assert.deepEqual(created.map(fixture => fixture.roundLabel), [
        'Matchday 4', 'Matchday 5', 'Matchday 6', 'Group A Matchday 2'
    ]);
    assert.ok(created.every(fixture => fixture.leg === 2 && fixture.status === 'Pending'));
    assert.ok(created.every(fixture => fixture.result.home === null && fixture.result.away === null));
    assert.ok(created.every(fixture => fixture.venueType === 'home' && fixture.venueName === 'Home Ground'));
    assert.match(replies[0].content, /Existing fixtures, scores, team stats, and tournament settings were not modified/);
});

test('skips a return fixture that already exists and never overwrites it', async () => {
    const firstLeg = makeFixture({ matchNumber: 21, homeTeam: 'Lions', awayTeam: 'Tigers', homeId: 'lions', awayId: 'tigers' });
    const existingReturn = makeFixture({
        matchNumber: 22,
        homeTeam: 'Tigers',
        awayTeam: 'Lions',
        homeId: 'tigers',
        awayId: 'lions',
        roundLabel: 'Matchday 2',
        status: 'Played',
        leg: 2,
        result: { home: 4, away: 2, winner: 'Tigers' }
    });
    const fixtures = [firstLeg, existingReturn];
    const before = structuredClone(fixtures);
    const harness = makeHarness(fixtures);
    const replies = [];

    await harness.command.runAddReturnLeg({
        guild: { id: 'guild-1' },
        reply: async payload => { replies.push(payload); return payload; }
    });

    assert.equal(harness.calls.inserted.length, 0);
    assert.deepEqual(fixtures, before);
    assert.match(replies[0].content, /No new return fixtures were needed/);
    assert.match(replies[0].content, /return fixtures already present: \*\*1\*\*/);
});

test('preview shows the exact planned return fixtures and performs no writes', async () => {
    const fixtures = [
        makeFixture({ matchNumber: 61, homeTeam: 'Home FC', awayTeam: 'Away FC', homeId: 'home', awayId: 'away', roundLabel: 'Matchday 1' })
    ];
    const before = structuredClone(fixtures);
    const harness = makeHarness(fixtures);
    const replies = [];

    await harness.command.runAddReturnLeg({
        guild: { id: 'guild-1' },
        tournamentKey: 'league-s1',
        preview: true,
        reply: async payload => { replies.push(payload); return payload; }
    });

    assert.equal(harness.calls.inserted.length, 0);
    assert.deepEqual(fixtures, before);
    assert.equal(replies[0].embeds[0].title, '🔎 RETURN-LEG PREVIEW · League Season 1');
    assert.match(replies[0].embeds[0].description, /Would add 1 Pending return fixture/);
    assert.match(replies[0].embeds[0].description, /#62 · Matchday 2 · Away FC vs Home FC/);
    assert.match(replies[0].embeds[0].description, /Preview only — no fixtures or tournament data were changed/);
    assert.deepEqual(replies[0].allowedMentions, { parse: [], users: [], roles: [], repliedUser: false });
});

test('long previews attach the complete fixture plan without writing', async () => {
    const fixtures = Array.from({ length: 140 }, (_, index) => makeFixture({
        matchNumber: index + 1,
        homeTeam: `Home Club ${index + 1}`,
        awayTeam: `Away Club ${index + 1}`,
        homeId: `home-${index + 1}`,
        awayId: `away-${index + 1}`
    }));
    const before = structuredClone(fixtures);
    const harness = makeHarness(fixtures);
    const replies = [];

    await harness.command.runAddReturnLeg({
        guild: { id: 'guild-1' },
        tournamentKey: 'league-s1',
        preview: true,
        reply: async payload => { replies.push(payload); return payload; }
    });

    assert.equal(harness.calls.inserted.length, 0);
    assert.deepEqual(fixtures, before);
    assert.match(replies[0].embeds[0].description, /attached text file contains the complete list/);
    assert.equal(replies[0].files[0].name, 'return-leg-preview.txt');
    const completePreview = replies[0].files[0].attachment.toString('utf8');
    assert.equal(completePreview.split('\n').filter(line => line.startsWith('#')).length, 140);
    assert.match(completePreview, /#141 · Matchday 280 · Away Club 1 vs Home Club 1/);
    assert.match(completePreview, /#280 · Matchday 280 · Away Club 140 vs Home Club 140/);
});

test('skips unplayed first legs and is safe to run again after adding returns', async () => {
    const fixtures = [
        makeFixture({ matchNumber: 31, homeTeam: 'United', awayTeam: 'City', homeId: 'united', awayId: 'city' }),
        makeFixture({ matchNumber: 32, homeTeam: 'United', awayTeam: 'Rovers', homeId: 'united', awayId: 'rovers', roundLabel: 'Matchday 2', status: 'Pending', result: { home: null, away: null } })
    ];
    const harness = makeHarness(fixtures);
    const replies = [];
    const run = () => harness.command.runAddReturnLeg({
        guild: { id: 'guild-1' },
        reply: async payload => { replies.push(payload); return payload; }
    });

    await run();
    assert.equal(harness.calls.inserted.length, 1);
    assert.equal(harness.calls.inserted[0].homeTeam, 'City');
    assert.equal(harness.calls.inserted[0].awayTeam, 'United');
    assert.match(replies[0].content, /Unplayed\/live first legs were skipped: \*\*1\*\*/);

    await run();
    assert.equal(harness.calls.inserted.length, 1, 'a repeated run must not duplicate return fixtures');
    assert.match(replies[1].content, /No new return fixtures were needed/);
});

test('does not treat knockout fixtures as league return-leg sources', async () => {
    const fixtures = [
        makeFixture({ matchNumber: 41, homeTeam: 'Red', awayTeam: 'Blue', homeId: 'red', awayId: 'blue', phase: 'semifinal', roundLabel: 'Semifinal 1' })
    ];
    const harness = makeHarness(fixtures);
    const replies = [];

    await harness.command.runAddReturnLeg({
        guild: { id: 'guild-1' },
        reply: async payload => { replies.push(payload); return payload; }
    });

    assert.equal(harness.calls.inserted.length, 0);
    assert.match(replies[0].content, /This command does not generate knockout legs/);
});

test('slash command honors organizer authorization and tournament selection', async () => {
    const harness = makeHarness([
        makeFixture({ matchNumber: 50, homeTeam: 'Alpha', awayTeam: 'Beta', homeId: 'alpha', awayId: 'beta' })
    ]);
    const replies = [];
    const interaction = {
        guild: { id: 'guild-1' },
        user: { id: 'organizer-1' },
        options: { getString: name => name === 'key' ? 'league-s1' : null },
        deferReply: async options => { interaction.deferOptions = options; },
        editReply: async payload => { replies.push(payload); return payload; }
    };

    await harness.command.slashExecute(interaction);

    assert.deepEqual(interaction.deferOptions, { ephemeral: true });
    assert.deepEqual(harness.calls.resolvedKeys, [{ guildId: 'guild-1', key: 'league-s1' }]);
    assert.equal(harness.calls.inserted.length, 1);
    assert.equal(replies.length, 1);
});

test('testreturnleg command calls the shared planner in preview-only mode', async () => {
    const calls = [];
    const command = requireWithMocks('../commands/tournament/testreturnleg', {
        'discord.js': {
            SlashCommandBuilder: FakeSlashCommandBuilder,
            PermissionFlagsBits: { SendMessages: 1 }
        },
        '../../utils/isOrganizer': { isOrganizer: async () => true },
        './addreturnleg': {
            runAddReturnLeg: async options => {
                calls.push(options);
                return options.reply({ content: 'preview result' });
            }
        }
    });
    const replies = [];
    const interaction = {
        guild: { id: 'guild-1' },
        user: { id: 'organizer-1' },
        options: { getString: name => name === 'key' ? 'league-s1' : null },
        deferReply: async () => {},
        editReply: async payload => { replies.push(payload); return payload; }
    };

    await command.slashExecute(interaction);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].preview, true);
    assert.equal(calls[0].tournamentKey, 'league-s1');
    assert.equal(replies[0].content, 'preview result');
});
