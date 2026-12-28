import { getTenantPrisma } from "./tenant-db.server";

const MINUTE_MS = 60 * 1000;
// Neon засинає після 5 хв тиші, тому інтервал запису має бути значно довшим.
const FLUSH_INTERVAL_MS = 30 * MINUTE_MS;
// Безкоштовний Render засинає після 15 хв тиші: пишемо раніше, щоб не втратити події.
const IDLE_FLUSH_MS = 12 * MINUTE_MS;
const FLUSH_SIZE = 1000;
const MAX_BUFFERED = 5000;
const MAX_EVENT_DATA_LENGTH = 4000;

function cleanText(value, maxLength) {
  if (value === null || value === undefined) return null;
  // Postgres не приймає нульовий символ у тексті.
  return String(value).split("\u0000").join("").slice(0, maxLength).toWellFormed();
}

function cleanEventData(value) {
  if (!value) return undefined;
  const text = JSON.stringify(value, (_key, item) =>
    typeof item === "string" ? cleanText(item, MAX_EVENT_DATA_LENGTH) : item,
  );
  return text.length > MAX_EVENT_DATA_LENGTH ? undefined : JSON.parse(text);
}

export function createEventBuffer({ getPrisma }) {
  let events = [];
  let flushing = null;
  let intervalTimer = null;
  let idleTimer = null;
  let closing = false;

  function schedule() {
    if (!intervalTimer) {
      intervalTimer = setTimeout(flush, FLUSH_INTERVAL_MS);
      intervalTimer.unref();
    }
    clearTimeout(idleTimer);
    idleTimer = setTimeout(flush, IDLE_FLUSH_MS);
    idleTimer.unref();
  }

  function clearTimers() {
    clearTimeout(intervalTimer);
    clearTimeout(idleTimer);
    intervalTimer = null;
    idleTimer = null;
  }

  function keepNewest() {
    const extra = events.length - MAX_BUFFERED;
    if (extra > 0) {
      events.splice(0, extra);
      console.warn(`Event buffer is full, dropped ${extra} oldest events`);
    }
  }

  async function writeShop(shop, batch) {
    const prisma = await getPrisma(shop);
    try {
      await prisma.userEvent.createMany({ data: batch });
      return;
    } catch (error) {
      console.error("Event batch write failed, checking the database", error);
    }

    // База недоступна → помилка піде вище, і події повернуться в буфер.
    await prisma.$queryRaw`SELECT 1`;
    try {
      await prisma.userEvent.createMany({ data: batch });
    } catch {
      // База працює, отже заважає якась подія: пишемо по одній.
      let dropped = 0;
      for (const data of batch) {
        try {
          await prisma.userEvent.create({ data });
        } catch {
          dropped += 1;
        }
      }
      console.error(`Dropped ${dropped} events that could not be saved`);
    }
  }

  async function writeAll() {
    clearTimers();
    const batch = events;
    events = [];

    const byShop = new Map();
    for (const event of batch) {
      if (!byShop.has(event.shop)) byShop.set(event.shop, []);
      byShop.get(event.shop).push(event);
    }

    for (const [shop, shopEvents] of byShop) {
      try {
        await writeShop(shop, shopEvents);
      } catch (error) {
        console.error(`Events for ${shop} stay in the buffer`, error);
        events = [...shopEvents, ...events];
      }
    }

    keepNewest();
    if (events.length && !closing) schedule();
  }

  // Ніколи не кидає помилку: аналітика не має ламати сторінки.
  function flush() {
    if (flushing) return flushing;
    if (!events.length) return Promise.resolve();
    flushing = writeAll().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  function enqueue(event) {
    events.push({
      shop: event.shop,
      email: cleanText(event.email, 320),
      eventType: cleanText(event.eventType, 64),
      url: cleanText(event.url, 2048),
      productHandle: cleanText(event.productHandle, 255),
      deviceType: cleanText(event.deviceType, 32),
      eventData: cleanEventData(event.eventData),
      createdAt: new Date(),
    });
    keepNewest();
    // Рівність, а не >=: якщо база лежить, не смикаємо її на кожну подію.
    if (closing || events.length === FLUSH_SIZE) void flush();
    if (!closing) schedule();
  }

  async function close() {
    closing = true;
    await flush();
    // Події, що надійшли під час попереднього запису.
    await flush();
  }

  return { enqueue, flush, close };
}

if (!global.vtEventBuffer) {
  global.vtEventBuffer = createEventBuffer({ getPrisma: getTenantPrisma });
  // Сервер react-router-serve сам закривається за цими сигналами, а незавершений
  // запис утримує процес, доки події не збережуться.
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => void global.vtEventBuffer.close());
  }
}

export const enqueueEvent = global.vtEventBuffer.enqueue;
export const flushEvents = global.vtEventBuffer.flush;
