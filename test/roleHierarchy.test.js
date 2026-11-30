const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const { canManageRole } = require('../utils/roleHierarchy');

const MANAGE_ROLES = 1n;
const discord = {
    PermissionFlagsBits: { ManageRoles: MANAGE_ROLES },
    EmbedBuilder: class {
        setColor(value) { this.color = value; return this; }
        setTitle(value) { this.title = value; return this; }
        setDescription(value) { this.description = value; return this; }
        setFooter(value) { this.footer = value; return this; }
        setTimestamp(value) { this.timestamp = value; return this; }
        addFields(value) { this.fields = value; return this; }
    }
};

function loadCommand(file) {
    const resolvedPath = require.resolve(file);
    const originalLoad = Module._load;
    delete require.cache[resolvedPath];
    Module._load = function (request, parent, isMain) {
        if (parent?.filename === resolvedPath && request === 'discord.js') return discord;
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require(resolvedPath);
    } finally {
        Module._load = originalLoad;
        delete require.cache[resolvedPath];
    }
}

function makeMember(id, highestPosition, roleId, hasRole = false) {
    const heldRoleIds = new Set(hasRole ? [roleId] : []);
    const changes = { added: [], removed: [] };
    const member = {
        id,
        user: { id, bot: false },
        permissions: { has: permission => permission === MANAGE_ROLES },
        roles: {
            highest: { position: highestPosition },
            cache: {
                has: roleIdToCheck => heldRoleIds.has(String(roleIdToCheck))
            },
            add: async role => {
                const idToAdd = String(role.id || role);
                changes.added.push(idToAdd);
                heldRoleIds.add(idToAdd);
                return member;
            },
            remove: async role => {
                const idToRemove = String(role.id || role);
                changes.removed.push(idToRemove);
                heldRoleIds.delete(idToRemove);
                return member;
            }
        },
        changes
    };
    return member;
}

function makeHarness({ command = 'role', actorPosition = 5, rolePosition = 5, botPosition = 100, actorIsTarget = true } = {}) {
    const role = { id: 'role-1', name: 'Staff', position: rolePosition };
    const actor = makeMember('actor-1', actorPosition, role.id);
    const target = actorIsTarget ? actor : makeMember('target-1', 2, role.id);
    const members = new Map([[actor.id, actor], [target.id, target]]);
    const replies = [];
    let fetchCalls = 0;
    const guild = {
        id: 'guild-1',
        ownerId: 'owner-1',
        roles: { cache: new Map([[role.id, role]]) },
        members: {
            me: { roles: { highest: { position: botPosition } } },
            cache: members,
            fetch: async id => {
                fetchCalls++;
                return id === undefined ? members : members.get(String(id)) || null;
            }
        }
    };
    const message = {
        guild,
        author: { id: actor.id, tag: 'Actor#0001' },
        member: actor,
        mentions: {
            roles: { first: () => role },
            members: { first: () => target }
        },
        channel: { send: async () => null },
        reply: async payload => {
            replies.push(payload);
            return { edit: async value => value };
        }
    };
    const loaded = loadCommand(command === 'role' ? '../commands/moderation/role' : '../commands/moderation/massrole');
    return { command: loaded, message, actor, target, role, replies, getFetchCalls: () => fetchCalls };
}

test('role hierarchy requires the invoker to strictly outrank the role; only the guild owner bypasses it', () => {
    const role = { id: 'role-1', position: 5 };
    const guild = { id: 'guild-1', ownerId: 'owner-1' };
    assert.equal(canManageRole({ id: 'manager', roles: { highest: { position: 6 } } }, role, guild), true);
    assert.equal(canManageRole({ id: 'manager', roles: { highest: { position: 5 } } }, role, guild), false);
    assert.equal(canManageRole({ id: 'manager', roles: { highest: { position: 4 } } }, role, guild), false);
    assert.equal(canManageRole({ id: 'owner-1', roles: { highest: { position: 1 } } }, role, guild), true);
    assert.equal(canManageRole({ id: 'owner-1', roles: { highest: { position: 1 } } }, { id: guild.id, position: 0 }, guild), false);
    assert.equal(canManageRole({ id: 'manager', roles: {} }, role, guild), false);
});

test('individual .role add, remove, and toggle reject roles at or above the caller, including self-targets', async () => {
    for (const [action, roleArg] of [['add', '+@Staff'], ['remove', '-@Staff'], ['toggle', '@Staff']]) {
        const { command, message, actor, replies } = makeHarness({ actorPosition: 5, rolePosition: 5, actorIsTarget: true });
        await command.execute(message, ['@actor', roleArg]);
        assert.equal(actor.changes.added.length, 0, `${action} must not add the role`);
        assert.equal(actor.changes.removed.length, 0, `${action} must not remove the role`);
        assert.match(String(replies[0]), /your highest role must be above/i);
    }
});

test('.role mass selectors and .massrole add/remove reject higher roles before bulk work starts', async () => {
    for (const [selector, roleArg] of [['all', '+@Staff'], ['humans', '-@Staff'], ['bots', '@Staff']]) {
        const harness = makeHarness({ actorPosition: 5, rolePosition: 6, actorIsTarget: false });
        await harness.command.execute(harness.message, [selector, roleArg]);
        assert.match(String(harness.replies[0]), /your highest role must be above/i);
        assert.equal(harness.getFetchCalls(), 0, 'the mass member list must not be fetched');
        assert.equal(harness.target.changes.added.length + harness.target.changes.removed.length, 0);
    }

    for (const action of ['add', 'remove']) {
        const harness = makeHarness({ command: 'massrole', actorPosition: 5, rolePosition: 5, actorIsTarget: false });
        await harness.command.execute(harness.message, [action, '@Staff', '<@target-1>']);
        assert.match(String(harness.replies[0]), /your highest role must be above/i);
        assert.equal(harness.getFetchCalls(), 0, 'no target member should be fetched');
        assert.equal(harness.target.changes.added.length + harness.target.changes.removed.length, 0);
    }
});

test('roles below the caller remain manageable, while the bot hierarchy remains an independent limit', async () => {
    const allowed = makeHarness({ actorPosition: 10, rolePosition: 5, botPosition: 100, actorIsTarget: true });
    await allowed.command.execute(allowed.message, ['@actor', '+@Staff']);
    assert.deepEqual(allowed.actor.changes.added, ['role-1']);

    const botTooLow = makeHarness({ actorPosition: 10, rolePosition: 6, botPosition: 6, actorIsTarget: true });
    await botTooLow.command.execute(botTooLow.message, ['@actor', '+@Staff']);
    assert.equal(botTooLow.actor.changes.added.length, 0);
    assert.match(String(botTooLow.replies[0]), /my role is too low/i);
});

test('the .role application-owner permission bypass does not bypass the caller hierarchy', async () => {
    const previousOwnerId = process.env.OWNER_ID;
    process.env.OWNER_ID = 'actor-1';
    try {
        const harness = makeHarness({ actorPosition: 1, rolePosition: 5, botPosition: 100, actorIsTarget: true });
        harness.message.member.permissions.has = () => false;
        await harness.command.execute(harness.message, ['@actor', '+@Staff']);
        assert.equal(harness.actor.changes.added.length, 0);
        assert.match(String(harness.replies[0]), /your highest role must be above/i);
    } finally {
        if (previousOwnerId === undefined) delete process.env.OWNER_ID;
        else process.env.OWNER_ID = previousOwnerId;
    }
});
