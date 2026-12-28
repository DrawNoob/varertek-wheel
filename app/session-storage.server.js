import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";

const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const MISSING_SESSION_TTL_MS = 30 * 60 * 1000;
const RECONNECT_COOLDOWN_MS = 30 * 1000;
const MAX_CACHED_SESSIONS = 1000;

// Кожен запит з вітрини завантажує сесію. Без кешу це будило б базу щоразу.
// Кеш живе в пам'яті процесу, тобто розрахований на один інстанс.
export class CachedSessionStorage {
  constructor(prisma, createStorage = (db) => new PrismaSessionStorage(db)) {
    this.prisma = prisma;
    this.createStorage = createStorage;
    this.cache = new Map();
    this.pending = new Map();
    this.version = 0;
    this.connect();
  }

  // PrismaSessionStorage назавжди запам'ятовує невдале підключення під час
  // старту, тому після помилки створюємо його заново.
  connect() {
    const storage = this.createStorage(this.prisma);
    this.storage = storage;
    this.failedAt = null;
    Promise.resolve(storage.ready).catch(() => {
      if (this.storage === storage) this.failedAt = Date.now();
    });
  }

  getStorage() {
    if (
      this.failedAt !== null &&
      Date.now() - this.failedAt >= RECONNECT_COOLDOWN_MS
    ) {
      this.connect();
    }
    return this.storage;
  }

  remember(id, session) {
    this.cache.delete(id);
    if (this.cache.size >= MAX_CACHED_SESSIONS) {
      this.cache.delete(this.cache.keys().next().value);
    }
    const ttl = session ? SESSION_TTL_MS : MISSING_SESSION_TTL_MS;
    this.cache.set(id, { session, expiresAt: Date.now() + ttl });
  }

  forget(predicate) {
    this.version += 1;
    this.pending.clear();
    for (const [id, entry] of this.cache) {
      if (predicate(id, entry.session)) this.cache.delete(id);
    }
  }

  invalidateShop(shop) {
    this.forget((id, session) => session?.shop === shop || id.includes(shop));
  }

  async loadSession(id) {
    const cached = this.cache.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.session;
    if (this.pending.has(id)) return this.pending.get(id);

    const version = this.version;
    const request = this.getStorage()
      .loadSession(id)
      .then((session) => {
        // Не кешуємо відповідь, якщо сесію встигли змінити.
        if (version === this.version) this.remember(id, session);
        return session;
      })
      .finally(() => {
        if (this.pending.get(id) === request) this.pending.delete(id);
      });
    this.pending.set(id, request);
    return request;
  }

  async storeSession(session) {
    const stored = await this.getStorage().storeSession(session);
    this.forget((id) => id === session.id);
    this.remember(session.id, session);
    return stored;
  }

  async deleteSession(id) {
    const deleted = await this.getStorage().deleteSession(id);
    this.forget((key) => key === id);
    return deleted;
  }

  async deleteSessions(ids) {
    const deleted = await this.getStorage().deleteSessions(ids);
    this.forget((key) => ids.includes(key));
    return deleted;
  }

  async findSessionsByShop(shop) {
    return this.getStorage().findSessionsByShop(shop);
  }

  async isReady() {
    return this.getStorage().isReady();
  }
}
