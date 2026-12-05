import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ChannelType } from 'discord.js';
import config from '../config/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_DIR = path.join(__dirname, '../config');
const ROOT_ROLES_JSON = path.join(__dirname, '../../../roles.json');

/**
 * Normalizes Discord channel or role name into a clean, uppercase identifier.
 */
function toKeyName(str) {
  let normalized = str.normalize('NFKD');
  const charMap = {
    '🔑': 'ADMIN_KEY',
    '❄': 'SNOW',
    'ᴀ': 'A', 'ʙ': 'B', 'ᴄ': 'C', 'ᴅ': 'D', 'ᴇ': 'E', 'ғ': 'F', 'ɢ': 'G', 'ʜ': 'H',
    'ɪ': 'I', 'ᴊ': 'J', 'ᴋ': 'K', 'ʟ': 'L', 'ᴍ': 'M', 'ɴ': 'N', 'ᴏ': 'O', 'ᴘ': 'P',
    'ǫ': 'Q', 'ʀ': 'R', 'ꜱ': 'S', 'ᴛ': 'T', 'ᴜ': 'U', 'ᴠ': 'V', 'ᴡ': 'W', 'x': 'X',
    'ʏ': 'Y', 'ᴢ': 'Z', '𝟣': '1', '𝟤': '2', '𝟥': '3', '𝟦': '4', '𝟧': '5',
  };
  normalized = normalized.split('').map(ch => charMap[ch] || ch).join('');
  let cleaned = normalized
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[-\s]+/g, '_')
    .toUpperCase();
  if (/^[0-9]/.test(cleaned)) cleaned = '_' + cleaned;
  return cleaned || 'UNKNOWN';
}

function assignUnique(map, key, id) {
  let uniqueKey = key;
  let counter = 2;
  while (map[uniqueKey] && map[uniqueKey] !== id) {
    uniqueKey = `${key}_${counter++}`;
  }
  map[uniqueKey] = id;
}

/**
 * Fetches all roles and channels from the primary guild on startup,
 * writes live snapshots to channels.json & roles.json, and updates
 * in-memory config.channels / config.roles.
 * @param {import('discord.js').Client} client
 */
export async function syncServerConfig(client) {
  try {
    const guild = client.guilds.cache.get(config.guild.id) || client.guilds.cache.first();
    if (!guild) {
      console.warn('[Sync] No guilds found to sync configuration.');
      return;
    }

    console.log(`[Sync] Synchronizing roles and channels for "${guild.name}" (${guild.id})...`);

    const [rolesFetch, channelsFetch] = await Promise.all([
      guild.roles.fetch(),
      guild.channels.fetch(),
    ]);

    // 1. Process Roles
    const rolesList = Array.from(rolesFetch.values()).sort((a, b) => b.position - a.position);
    const rolesMap = {};
    const rolesJsonList = [];

    for (const r of rolesList) {
      assignUnique(rolesMap, toKeyName(r.name), r.id);
      rolesJsonList.push({
        name: r.name,
        id: r.id,
        position: r.position,
        color: r.hexColor,
        hoist: r.hoist,
        mentionable: r.mentionable,
        managed: r.managed,
        permissions: r.permissions.toArray(),
      });
    }

    // 2. Process Channels
    const channelsList = Array.from(channelsFetch.values()).filter(Boolean);
    const categoriesMap = {};
    const textChannelsMap = {};
    const voiceChannelsMap = {};

    for (const c of channelsList) {
      const key = toKeyName(c.name);
      if (c.type === ChannelType.GuildCategory) {
        assignUnique(categoriesMap, key, c.id);
      } else if (c.isVoiceBased()) {
        assignUnique(voiceChannelsMap, key, c.id);
      } else {
        assignUnique(textChannelsMap, key, c.id);
      }
    }

    const channelsSnapshot = {
      guildId: guild.id,
      guildName: guild.name,
      updatedAt: new Date().toISOString(),
      CATEGORIES: categoriesMap,
      TEXT: textChannelsMap,
      VOICE: voiceChannelsMap,
    };

    const rolesSnapshot = {
      guildId: guild.id,
      guildName: guild.name,
      updatedAt: new Date().toISOString(),
      ROLES: rolesMap,
    };

    fs.writeFileSync(path.join(CONFIG_DIR, 'channels.json'), JSON.stringify(channelsSnapshot, null, 2));
    fs.writeFileSync(path.join(CONFIG_DIR, 'roles.snapshot.json'), JSON.stringify(rolesSnapshot, null, 2));
    fs.writeFileSync(ROOT_ROLES_JSON, JSON.stringify(rolesJsonList, null, 2));

    // Update in-memory config with live maps & auto-resolve logging channels if not set
    config.channels.LIVE = channelsSnapshot;
    config.roles.LIVE = rolesMap;

    const logAliases = {
      JOIN_LEAVE: ['JOIN_LEAVE', 'JOIN_LEAVE_LOGS'],
      MEMBERS: ['MEMBERS', 'MEMBER_LOGS'],
      SERVER: ['SERVER', 'SERVER_LOGS'],
      MESSAGE: ['MESSAGE', 'MESSAGE_LOGS'],
      VOICE: ['VOICE', 'VOICE_LOGS'],
      MODS: ['MODS', 'MOD_LOGS'],
    };

    for (const [targetKey, candidates] of Object.entries(logAliases)) {
      if (!config.channels[targetKey]) {
        for (const candidate of candidates) {
          if (textChannelsMap[candidate]) {
            config.channels[targetKey] = textChannelsMap[candidate];
            break;
          }
        }
      }
    }

    console.log(`[Sync] ✅ Synced ${rolesList.length} roles and ${channelsList.length} channels.`);
  } catch (err) {
    console.error('[Sync] ❌ Failed to sync server configuration:', err);
  }
}
