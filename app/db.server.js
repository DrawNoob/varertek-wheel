import { PrismaClient } from "@prisma/client";

const READ_OPERATIONS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
]);

function isConnectionError(error) {
  const code = error?.code || error?.errorCode || "";
  if (["P1001", "P1002", "P1017"].includes(code)) return true;
  return /57P01|kind: Closed|closed the connection|terminating connection/i.test(
    String(error?.message || ""),
  );
}

// Neon засинає після 5 хв без запитів і рве відкриті з'єднання, тому перше
// читання після сну може впасти. Повторюємо лише читання: запис міг виконатися.
export function createPrismaClient(options) {
  return new PrismaClient(options).$extends({
    query: {
      $allModels: {
        async $allOperations({ operation, args, query }) {
          try {
            return await query(args);
          } catch (error) {
            if (!READ_OPERATIONS.has(operation) || !isConnectionError(error)) {
              throw error;
            }
            return query(args);
          }
        },
      },
    },
  });
}

if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = createPrismaClient();
  }
}

const prisma = global.prismaGlobal ?? createPrismaClient();

// 👉 іменований експорт (для `import { prisma } ...`)
export { prisma };

// 👉 дефолтний експорт (на випадок, якщо десь так імпортували)
export default prisma;
