const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

class FakeOption {
    setName() { return this; }
    setDescription() { return this; }
    setRequired() { return this; }
}

class FakeSlashCommandBuilder extends FakeOption {
    setName() { return this; }
    setDescription() { return this; }
    addStringOption(callback) {
        callback(new FakeOption());
        return this;
    }
}

class FakeEmbedBuilder {
    setColor(value) { this.color = value; return this; }
    setTitle(value) { this.title = value; return this; }
    setDescription(value) { this.description = value; return this; }
    addFields(value) { this.fields = value; return this; }
    setTimestamp() { return this; }
    setFooter(value) { this.footer = value; return this; }
}

function loadCommand(mocks) {
    const resolvedPath = require.resolve('../commands/tournament/assignroles');
    const originalLoad = Module._load;
    delete require.cache[resolvedPath];
    Module._load = function (request, parent, isMain) {
        if (parent?.filename === resolvedPath && Object.hasOwn(mocks, request)) return mocks[request];
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require(resolvedPath);
    } finally {
        Module._load = originalLoad;
        delete require.cache[resolvedPath];
    }
}

function makeMember(id, position, { bot = false } = {}) {
    const changes = [];
    const heldRoles = new Set();
    const member = {
        id,
        user: { id, bot },
        roles: {
            highest: { position },
            cache: { has: roleId => heldRoles.has(String(roleId)) },
            add: async role => {
                changes.push(String(role.id || role));
                heldRoles.add(String(role.id || role));
                return member;
            }
        },
        changes
    };
    if (bot) member.permissions = { has: permission => permission === 'ManageRoles' };
    return member;
}

function makeHarness({ actorPosition, rolePosition }) {
    const tournament = {
        _id: 'tournament-1',
        name: 'Cup',
        tournamentPlayerRoleId: 'player-role'
    };
    const playerObjectId = { toString: () => 'db-player-1' };
    const tournamentPlayers = [{ playerId: playerObjectId, isCaptain: false }];
    const players = [{ _id: playerObjectId, discordID: 'target-1' }];
    const actor = makeMember('actor-1', actorPosition);
    const target = makeMember('target-1', 2);
    const bot = makeMember('bot-1', 100, { bot: true });
    const role = { id: 'player-role', name: 'Tournament Player', position: rolePosition, managed: false };
    const guild = {
        id: 'guild-1',
        ownerId: 'owner-1',
        client: { user: { id: bot.id } },
        roles: { cache: new Map([[role.id, role]]) },
        members: {
            fetch: async id => {
                if (String(id) === bot.id) return bot;
                if (String(id) === actor.id) return actor;
                if (String(id) === target.id) return target;
                return null;
            }
        }
    };
    const replies = [];
    const command = loadCommand({
        'discord.js': { SlashCommandBuilder: FakeSlashCommandBuilder, EmbedBuilder: FakeEmbedBuilder },
        '../../models/Tournament': {
            TournamentSettings: {},
            TournamentPlayer: { find: () => ({ lean: async () => tournamentPlayers }) },
            Player: { find: () => ({ lean: async () => players }) }
        },
        '../../utils/isOrganizer': { isOrganizer: async () => true },
        '../../utils/getTournament': {
            getTournamentByKey: async () => tournament,
            getDefaultTournament: async () => tournament
        }
    });
    const message = {
        guild,
        author: { id: actor.id },
        reply: async payload => { replies.push(payload); return payload; }
    };
    return { command, message, actor, target, replies };
}

test('bulk tournament assignment requires the organizer to outrank configured roles', async () => {
    const denied = makeHarness({ actorPosition: 5, rolePosition: 5 });
    await denied.command.execute(denied.message, []);
    assert.deepEqual(denied.target.changes, []);
    const deniedEmbed = denied.replies[0].embeds[0];
    assert.match(deniedEmbed.fields.find(field => field.name === 'Player Failures').value, /your highest role must be above/i);

    const allowed = makeHarness({ actorPosition: 6, rolePosition: 5 });
    await allowed.command.execute(allowed.message, []);
    assert.deepEqual(allowed.target.changes, ['player-role']);
});
