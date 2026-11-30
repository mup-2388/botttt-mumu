/**
 * Whether a member is allowed to manage a role under Discord's role hierarchy.
 * The guild owner is the only hierarchy bypass; missing hierarchy data fails closed.
 */
function canManageRole(member, role, guild) {
    if (!member || !role || !guild) return false;
    if (String(role.id) === String(guild.id) || role.name === '@everyone') return false;

    const ownerId = guild.ownerId ? String(guild.ownerId) : '';
    if (ownerId && String(member.id) === ownerId) return true;

    const memberPositionValue = member.roles?.highest?.position;
    const rolePositionValue = role.position;
    if (memberPositionValue === undefined || memberPositionValue === null || memberPositionValue === '') return false;
    if (rolePositionValue === undefined || rolePositionValue === null || rolePositionValue === '') return false;

    const memberPosition = Number(memberPositionValue);
    const rolePosition = Number(rolePositionValue);
    return Number.isFinite(memberPosition) && Number.isFinite(rolePosition) && rolePosition < memberPosition;
}

module.exports = { canManageRole };
