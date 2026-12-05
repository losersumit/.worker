import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CACHE_FILE = path.join(__dirname, '../../data/message_cache.json');
const MAX_ENTRIES = 10000;

const cache = new Map();
let dirty = false;
let saveTimer = null;

function ensureDir() {
  const dir = path.dirname(CACHE_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function loadMessageCache() {
  try {
    ensureDir();
    if (!fs.existsSync(CACHE_FILE)) return;
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    if (!raw.trim()) return;
    const entries = JSON.parse(raw);
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (entry?.id) cache.set(entry.id, entry);
      }
    }
    console.log(`[MessageCache] Loaded ${cache.size} cached messages from disk.`);
  } catch (err) {
    console.error('[MessageCache] Failed to load cache:', err);
  }
}

function scheduleSave() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!dirty) return;
    dirty = false;
    try {
      ensureDir();
      const entries = Array.from(cache.values()).slice(-MAX_ENTRIES);
      fs.writeFileSync(CACHE_FILE, JSON.stringify(entries));
    } catch (err) {
      console.error('[MessageCache] Failed to save cache:', err);
    }
  }, 5000);
}

export function cacheMessage(message) {
  if (!message || !message.id || message.author?.bot) return;
  const snapshot = {
    id: message.id,
    channelId: message.channelId,
    guildId: message.guildId || null,
    authorId: message.author?.id || null,
    authorTag: message.author?.tag || null,
    content: message.content || '',
    attachments: [...(message.attachments?.values() || [])].map(a => ({
      name: a.name,
      url: a.url,
      contentType: a.contentType,
      size: a.size,
    })),
    createdTimestamp: message.createdTimestamp || Date.now(),
  };

  if (cache.has(message.id)) {
    cache.delete(message.id);
  }
  cache.set(message.id, snapshot);

  while (cache.size > MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }

  scheduleSave();
}

export function getCachedMessage(messageId) {
  return cache.get(messageId) || null;
}

export function deleteCachedMessage(messageId) {
  if (cache.delete(messageId)) {
    scheduleSave();
  }
}
