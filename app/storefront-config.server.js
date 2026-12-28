import { flushEvents } from "./event-buffer.server";
import { getTenantPrisma } from "./tenant-db.server";

// Збереження в адмінці скидає кеш, тому довгий TTL не затримує зміни.
const CONFIG_TTL_MS = 6 * 60 * 60 * 1000;
const ERROR_RETRY_MS = 60 * 1000;

export function createStorefrontConfigCache(load) {
  const cache = new Map();

  function get(shop) {
    const cached = cache.get(shop);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;

    const entry = {
      expiresAt: Date.now() + CONFIG_TTL_MS,
      lastGood: cached?.lastGood,
    };
    entry.promise = load(shop).then(
      (config) => {
        entry.lastGood = config;
        return config;
      },
      (error) => {
        // База недоступна: віддаємо останні відомі налаштування.
        entry.expiresAt = Date.now() + ERROR_RETRY_MS;
        if (!entry.lastGood) throw error;
        console.error("Storefront config refresh failed, using cached copy", error);
        return entry.lastGood;
      },
    );
    cache.set(shop, entry);
    return entry.promise;
  }

  return { get, invalidate: (shop) => cache.delete(shop) };
}

async function loadFromDatabase(shop) {
  const prisma = await getTenantPrisma(shop);
  const [countdown, wheel] = await Promise.all([
    prisma.countdownSetting.findUnique({ where: { shop } }),
    prisma.wheelSetting.findUnique({ where: { shop } }),
  ]);
  // База вже прокинулась, тож заодно записуємо накопичені події.
  void flushEvents();

  return {
    endDate: countdown?.endDate ?? null,
    wheelSegments: wheel
      ? [
          wheel.segment1,
          wheel.segment2,
          wheel.segment3,
          wheel.segment4,
          wheel.segment5,
          wheel.segment6,
        ].filter((segment) => segment?.enabled !== false)
      : null,
  };
}

const configCache = (global.vtStorefrontConfig ??=
  createStorefrontConfigCache(loadFromDatabase));

export const getStorefrontConfig = configCache.get;
export const invalidateStorefrontConfig = configCache.invalidate;
