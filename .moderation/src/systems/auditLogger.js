import {
  AuditLogEvent,
  ChannelType,
  EmbedBuilder,
  Events,
} from 'discord.js';
import config from '../config/index.js';
import {
  cacheMessage,
  deleteCachedMessage,
  getCachedMessage,
  loadMessageCache,
} from './messageCache.js';

const COLORS = {
  INFO: 0x3b82f6,
  SUCCESS: 0x22c55e,
  WARN: 0xf59e0b,
  DANGER: 0xef4444,
  PURPLE: 0xa855f7,
};

function truncate(str, max = 1024) {
  if (!str) return '*Empty*';
  return str.length > max ? str.slice(0, max - 3) + '...' : str;
}

async function sendLog(guild, channelKey, embed) {
  try {
    if (!guild) return;
    const channelId = config.channels[channelKey];
    if (!channelId) return;
    const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;
    await channel.send({ embeds: [embed] });
  } catch (err) {
    console.error(`[AuditLogger] Failed to send ${channelKey} log:`, err.message);
  }
}

async function findRecentAuditEntry(guild, type, targetId = null, maxAgeMs = 10_000) {
  try {
    await new Promise(r => setTimeout(r, 600));
    const logs = await guild.fetchAuditLogs({ type, limit: 6 });
    const now = Date.now();
    return logs.entries.find(entry => {
      if (now - entry.createdTimestamp > maxAgeMs) return false;
      if (targetId && entry.targetId !== targetId) return false;
      return true;
    }) || null;
  } catch {
    return null;
  }
}

export function registerAuditLoggers(client) {
  loadMessageCache();

  // ── MESSAGE CACHE + MESSAGE LOGS (#message) ────────────────────────────────
  client.on(Events.MessageCreate, (message) => {
    if (!message.guild || message.author?.bot) return;
    cacheMessage(message);
  });

  client.on(Events.MessageDelete, async (message) => {
    if (!message.guild) return;
    const cached = getCachedMessage(message.id);
    if (message.author?.bot && !cached) return;

    const authorTag = message.author?.tag || cached?.authorTag || 'Unknown User';
    const authorId = message.author?.id || cached?.authorId;
    const content = message.content || cached?.content || '';
    const attachments = message.attachments?.size
      ? [...message.attachments.values()].map(a => ({ name: a.name, url: a.url }))
      : (cached?.attachments || []);

    const audit = await findRecentAuditEntry(message.guild, AuditLogEvent.MessageDelete, authorId);
    const deletedBy = audit?.executor ? `${audit.executor.tag} (<@${audit.executor.id}>)` : null;

    const embed = new EmbedBuilder()
      .setColor(COLORS.DANGER)
      .setTitle('🗑️ Message Deleted')
      .setDescription(`**Channel:** <#${message.channelId}>\n**Author:** ${authorId ? `<@${authorId}> (${authorTag})` : authorTag}`)
      .addFields({ name: 'Content', value: truncate(content || '*No text content*') })
      .setTimestamp();

    if (deletedBy) {
      embed.addFields({ name: 'Deleted By', value: deletedBy, inline: true });
    }
    if (attachments.length > 0) {
      embed.addFields({
        name: `Attachments (${attachments.length})`,
        value: truncate(attachments.map(a => `[${a.name}](${a.url})`).join('\n')),
      });
      const firstImage = attachments.find(a => /\.(png|jpe?g|gif|webp)$/i.test(a.name || a.url || ''));
      if (firstImage) embed.setImage(firstImage.url);
    }
    if (!message.content && !cached) {
      embed.setFooter({ text: 'Message was not in cache (sent before cache existed)' });
    } else {
      embed.setFooter({ text: `Message ID: ${message.id}` });
    }

    deleteCachedMessage(message.id);
    await sendLog(message.guild, 'MESSAGE', embed);
  });

  client.on(Events.MessageBulkDelete, async (messages, channel) => {
    const guild = channel?.guild;
    if (!guild) return;
    const audit = await findRecentAuditEntry(guild, AuditLogEvent.MessageBulkDelete, channel.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.DANGER)
      .setTitle('🧹 Bulk Message Delete')
      .setDescription(`**${messages.size}** messages deleted in <#${channel.id}>`)
      .setTimestamp();
    if (audit?.executor) {
      embed.addFields({ name: 'Deleted By', value: `${audit.executor.tag} (<@${audit.executor.id}>)` });
    }
    for (const msg of messages.values()) deleteCachedMessage(msg.id);
    await sendLog(guild, 'MESSAGE', embed);
  });

  client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
    if (!newMessage.guild || newMessage.author?.bot) return;
    const cached = getCachedMessage(newMessage.id);
    const oldContent = oldMessage.content ?? cached?.content ?? '';
    const newContent = newMessage.content ?? '';

    const oldAttachments = oldMessage.attachments?.size
      ? [...oldMessage.attachments.values()].map(a => a.url)
      : (cached?.attachments?.map(a => a.url) || []);
    const newAttachments = [...(newMessage.attachments?.values() || [])].map(a => a.url);

    const contentChanged = oldContent !== newContent;
    const attachmentsChanged = JSON.stringify(oldAttachments) !== JSON.stringify(newAttachments);
    if (!contentChanged && !attachmentsChanged) return;

    cacheMessage(newMessage);

    const embed = new EmbedBuilder()
      .setColor(COLORS.WARN)
      .setTitle('✏️ Message Edited')
      .setDescription(`**Channel:** <#${newMessage.channelId}>\n**Author:** <@${newMessage.author.id}> (${newMessage.author.tag})\n[Jump to Message](${newMessage.url})`)
      .addFields(
        { name: 'Before', value: truncate(oldContent || '*No text*') },
        { name: 'After', value: truncate(newContent || '*No text*') },
      )
      .setFooter({ text: `Message ID: ${newMessage.id}` })
      .setTimestamp();

    if (attachmentsChanged) {
      embed.addFields({
        name: 'Attachments Changed',
        value: `Before: ${oldAttachments.length} | After: ${newAttachments.length}`,
      });
    }

    await sendLog(newMessage.guild, 'MESSAGE', embed);
  });

  // ── MEMBER UPDATES (#members) & TIMEOUTS (#mods) ───────────────────────────
  client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
    const guild = newMember.guild;

    // 1. Timeout changes -> #mods
    const oldUntil = oldMember.partial ? null : oldMember.communicationDisabledUntilTimestamp;
    const newUntil = newMember.communicationDisabledUntilTimestamp;
    if (oldUntil !== newUntil && (newUntil || (oldUntil && oldUntil > Date.now()))) {
      const audit = await findRecentAuditEntry(guild, AuditLogEvent.MemberUpdate, newMember.id);
      const isApplied = Boolean(newUntil && newUntil > Date.now());
      const embed = new EmbedBuilder()
        .setColor(isApplied ? COLORS.WARN : COLORS.SUCCESS)
        .setTitle(isApplied ? '⏳ Member Timed Out' : '🔓 Timeout Removed')
        .setDescription(`**Member:** <@${newMember.id}> (${newMember.user.tag})`)
        .setTimestamp();
      if (isApplied) {
        embed.addFields({ name: 'Expires', value: `<t:${Math.floor(newUntil / 1000)}:R>`, inline: true });
      }
      if (audit?.executor) {
        embed.addFields({ name: 'Moderator', value: `${audit.executor.tag} (<@${audit.executor.id}>)`, inline: true });
      }
      if (audit?.reason) {
        embed.addFields({ name: 'Reason', value: audit.reason });
      }
      await sendLog(guild, 'MODS', embed);
    }

    // 2. Role changes -> #members
    if (!oldMember.partial) {
      const addedRoles = newMember.roles.cache.filter(r => !oldMember.roles.cache.has(r.id));
      const removedRoles = oldMember.roles.cache.filter(r => !newMember.roles.cache.has(r.id));

      if (addedRoles.size > 0 || removedRoles.size > 0) {
        const audit = await findRecentAuditEntry(guild, AuditLogEvent.MemberRoleUpdate, newMember.id);
        const embed = new EmbedBuilder()
          .setColor(COLORS.INFO)
          .setTitle('🏷️ Member Roles Updated')
          .setDescription(`**Member:** <@${newMember.id}> (${newMember.user.tag})`)
          .setTimestamp();
        if (addedRoles.size > 0) {
          embed.addFields({ name: 'Added', value: addedRoles.map(r => `<@&${r.id}>`).join(', ') });
        }
        if (removedRoles.size > 0) {
          embed.addFields({ name: 'Removed', value: removedRoles.map(r => `<@&${r.id}>`).join(', ') });
        }
        if (audit?.executor) {
          embed.addFields({ name: 'Updated By', value: `${audit.executor.tag} (<@${audit.executor.id}>)` });
        }
        await sendLog(guild, 'MEMBERS', embed);
      }

      // 3. Nickname changes -> #members
      if (oldMember.nickname !== newMember.nickname) {
        const audit = await findRecentAuditEntry(guild, AuditLogEvent.MemberUpdate, newMember.id);
        const embed = new EmbedBuilder()
          .setColor(COLORS.INFO)
          .setTitle('📝 Nickname Changed')
          .setDescription(`**Member:** <@${newMember.id}> (${newMember.user.tag})`)
          .addFields(
            { name: 'Before', value: oldMember.nickname || '*None*', inline: true },
            { name: 'After', value: newMember.nickname || '*None*', inline: true },
          )
          .setTimestamp();
        if (audit?.executor) {
          embed.addFields({ name: 'Changed By', value: `${audit.executor.tag} (<@${audit.executor.id}>)` });
        }
        await sendLog(guild, 'MEMBERS', embed);
      }
    }
  });

  // ── MODERATION LOGS (#mods): Kick, Ban, Unban ──────────────────────────────
  client.on(Events.GuildMemberRemove, async (member) => {
    const audit = await findRecentAuditEntry(member.guild, AuditLogEvent.MemberKick, member.id);
    if (!audit) return;
    const embed = new EmbedBuilder()
      .setColor(COLORS.DANGER)
      .setTitle('👢 Member Kicked')
      .setDescription(`**Member:** ${member.user.tag} (<@${member.id}>)`)
      .setTimestamp();
    if (audit.executor) {
      embed.addFields({ name: 'Moderator', value: `${audit.executor.tag} (<@${audit.executor.id}>)`, inline: true });
    }
    if (audit.reason) {
      embed.addFields({ name: 'Reason', value: audit.reason });
    }
    await sendLog(member.guild, 'MODS', embed);
  });

  client.on(Events.GuildBanAdd, async (ban) => {
    const audit = await findRecentAuditEntry(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.DANGER)
      .setTitle('🔨 Member Banned')
      .setDescription(`**User:** ${ban.user.tag} (<@${ban.user.id}>)`)
      .setTimestamp();
    if (audit?.executor) {
      embed.addFields({ name: 'Moderator', value: `${audit.executor.tag} (<@${audit.executor.id}>)`, inline: true });
    }
    if (audit?.reason || ban.reason) {
      embed.addFields({ name: 'Reason', value: audit?.reason || ban.reason });
    }
    await sendLog(ban.guild, 'MODS', embed);
  });

  client.on(Events.GuildBanRemove, async (ban) => {
    const audit = await findRecentAuditEntry(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.SUCCESS)
      .setTitle('🕊️ Member Unbanned')
      .setDescription(`**User:** ${ban.user.tag} (<@${ban.user.id}>)`)
      .setTimestamp();
    if (audit?.executor) {
      embed.addFields({ name: 'Moderator', value: `${audit.executor.tag} (<@${audit.executor.id}>)` });
    }
    await sendLog(ban.guild, 'MODS', embed);
  });

  // ── VOICE LOGS (#voice) ────────────────────────────────────────────────────
  client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
    const member = newState.member || oldState.member;
    const guild = newState.guild || oldState.guild;
    if (!member || !guild) return;

    const events = [];

    if (!oldState.channelId && newState.channelId) {
      events.push({ title: '🔊 Joined Voice Channel', desc: `<@${member.id}> joined <#${newState.channelId}>`, color: COLORS.SUCCESS });
    } else if (oldState.channelId && !newState.channelId) {
      events.push({ title: '🔇 Left Voice Channel', desc: `<@${member.id}> left <#${oldState.channelId}>`, color: COLORS.DANGER });
    } else if (oldState.channelId !== newState.channelId) {
      events.push({ title: '🔀 Switched Voice Channel', desc: `<@${member.id}> moved from <#${oldState.channelId}> to <#${newState.channelId}>`, color: COLORS.INFO });
    }

    if (oldState.streaming !== newState.streaming) {
      events.push({
        title: newState.streaming ? '📺 Started Streaming' : '📺 Stopped Streaming',
        desc: `<@${member.id}> in <#${newState.channelId || oldState.channelId}>`,
        color: COLORS.PURPLE,
      });
    }

    if (oldState.serverMute !== newState.serverMute) {
      const audit = await findRecentAuditEntry(guild, AuditLogEvent.MemberUpdate, member.id);
      events.push({
        title: newState.serverMute ? '🎙️ Server Muted' : '🎙️ Server Unmuted',
        desc: `<@${member.id}>${audit?.executor ? ` by ${audit.executor.tag}` : ''}`,
        color: newState.serverMute ? COLORS.WARN : COLORS.SUCCESS,
      });
    }

    if (oldState.serverDeaf !== newState.serverDeaf) {
      const audit = await findRecentAuditEntry(guild, AuditLogEvent.MemberUpdate, member.id);
      events.push({
        title: newState.serverDeaf ? '🔇 Server Deafened' : '🔊 Server Undeafened',
        desc: `<@${member.id}>${audit?.executor ? ` by ${audit.executor.tag}` : ''}`,
        color: newState.serverDeaf ? COLORS.WARN : COLORS.SUCCESS,
      });
    }

    for (const ev of events) {
      const embed = new EmbedBuilder()
        .setColor(ev.color)
        .setTitle(ev.title)
        .setDescription(ev.desc)
        .setTimestamp();
      await sendLog(guild, 'VOICE', embed);
    }
  });

  // ── SERVER LOGS (#server) ──────────────────────────────────────────────────
  client.on(Events.ChannelCreate, async (channel) => {
    if (!channel.guild) return;
    const audit = await findRecentAuditEntry(channel.guild, AuditLogEvent.ChannelCreate, channel.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.SUCCESS)
      .setTitle('📁 Channel Created')
      .setDescription(`**Name:** ${channel.name} (<#${channel.id}>)\n**Type:** ${ChannelType[channel.type] || channel.type}`)
      .setTimestamp();
    if (audit?.executor) embed.addFields({ name: 'Created By', value: `${audit.executor.tag}` });
    await sendLog(channel.guild, 'SERVER', embed);
  });

  client.on(Events.ChannelDelete, async (channel) => {
    if (!channel.guild) return;
    const audit = await findRecentAuditEntry(channel.guild, AuditLogEvent.ChannelDelete, channel.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.DANGER)
      .setTitle('🗑️ Channel Deleted')
      .setDescription(`**Name:** ${channel.name}\n**Type:** ${ChannelType[channel.type] || channel.type}`)
      .setTimestamp();
    if (audit?.executor) embed.addFields({ name: 'Deleted By', value: `${audit.executor.tag}` });
    await sendLog(channel.guild, 'SERVER', embed);
  });

  client.on(Events.ChannelUpdate, async (oldChannel, newChannel) => {
    if (!newChannel.guild) return;
    const changes = [];
    if (oldChannel.name !== newChannel.name) changes.push(`**Name:** \`${oldChannel.name}\` → \`${newChannel.name}\``);
    if (oldChannel.topic !== newChannel.topic) changes.push(`**Topic:** ${truncate(oldChannel.topic || '*None*', 200)} → ${truncate(newChannel.topic || '*None*', 200)}`);
    if (oldChannel.rateLimitPerUser !== newChannel.rateLimitPerUser) changes.push(`**Slowmode:** ${oldChannel.rateLimitPerUser || 0}s → ${newChannel.rateLimitPerUser || 0}s`);
    if (changes.length === 0) return;

    const audit = await findRecentAuditEntry(newChannel.guild, AuditLogEvent.ChannelUpdate, newChannel.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.INFO)
      .setTitle('🔧 Channel Updated')
      .setDescription(`**Channel:** <#${newChannel.id}>\n${changes.join('\n')}`)
      .setTimestamp();
    if (audit?.executor) embed.addFields({ name: 'Updated By', value: `${audit.executor.tag}` });
    await sendLog(newChannel.guild, 'SERVER', embed);
  });

  client.on(Events.GuildRoleCreate, async (role) => {
    const audit = await findRecentAuditEntry(role.guild, AuditLogEvent.RoleCreate, role.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.SUCCESS)
      .setTitle('🆕 Role Created')
      .setDescription(`**Role:** <@&${role.id}> (${role.name})`)
      .setTimestamp();
    if (audit?.executor) embed.addFields({ name: 'Created By', value: `${audit.executor.tag}` });
    await sendLog(role.guild, 'SERVER', embed);
  });

  client.on(Events.GuildRoleDelete, async (role) => {
    const audit = await findRecentAuditEntry(role.guild, AuditLogEvent.RoleDelete, role.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.DANGER)
      .setTitle('❌ Role Deleted')
      .setDescription(`**Role:** ${role.name} (\`${role.id}\`)`)
      .setTimestamp();
    if (audit?.executor) embed.addFields({ name: 'Deleted By', value: `${audit.executor.tag}` });
    await sendLog(role.guild, 'SERVER', embed);
  });

  client.on(Events.GuildRoleUpdate, async (oldRole, newRole) => {
    const changes = [];
    if (oldRole.name !== newRole.name) changes.push(`**Name:** \`${oldRole.name}\` → \`${newRole.name}\``);
    if (oldRole.hexColor !== newRole.hexColor) changes.push(`**Color:** \`${oldRole.hexColor}\` → \`${newRole.hexColor}\``);
    if (oldRole.hoist !== newRole.hoist) changes.push(`**Hoisted:** ${oldRole.hoist} → ${newRole.hoist}`);
    if (changes.length === 0) return;

    const audit = await findRecentAuditEntry(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
    const embed = new EmbedBuilder()
      .setColor(COLORS.INFO)
      .setTitle('🎨 Role Updated')
      .setDescription(`**Role:** <@&${newRole.id}>\n${changes.join('\n')}`)
      .setTimestamp();
    if (audit?.executor) embed.addFields({ name: 'Updated By', value: `${audit.executor.tag}` });
    await sendLog(newRole.guild, 'SERVER', embed);
  });

  console.log('[AuditLogger] ✅ Registered all server, member, message, voice, and mod loggers.');
}
