import { useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { flushEvents } from "../event-buffer.server";
import { getTenantPrisma } from "../tenant-db.server";

const DAY_MS = 24 * 60 * 60 * 1000;

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  await flushEvents();
  const prisma = await getTenantPrisma(shop);

  const now = new Date();
  const from = new Date(now.getTime() - 7 * DAY_MS);

  const [successCount, rejectCount, recentRejects] = await Promise.all([
    prisma.userEvent.count({
      where: {
        shop,
        eventType: "wheel_spin_success",
        createdAt: { gte: from, lte: now },
      },
    }),
    prisma.userEvent.count({
      where: {
        shop,
        eventType: "wheel_spin_reject",
        createdAt: { gte: from, lte: now },
      },
    }),
    prisma.userEvent.findMany({
      where: {
        shop,
        eventType: "wheel_spin_reject",
      },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: {
        createdAt: true,
        email: true,
        eventData: true,
      },
    }),
  ]);

  const reasonCounts = new Map();
  for (const row of recentRejects) {
    const reason = row?.eventData?.reason || "unknown";
    reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
  }

  const topRejectReasons = Array.from(reasonCounts.entries())
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const total = successCount + rejectCount;
  const successRate = total > 0 ? Math.round((successCount / total) * 1000) / 10 : 0;

  return {
    windowDays: 7,
    successCount,
    rejectCount,
    successRate,
    topRejectReasons,
    recentRejects: recentRejects.map((row) => ({
      at: row.createdAt,
      email: row.email || "non-logged-in",
      reason: row?.eventData?.reason || "unknown",
      message: row?.eventData?.errorMessage || "",
    })),
  };
};

export default function HealthPage() {
  const data = useLoaderData();

  return (
    <s-page heading="Health">
      <s-section heading="Wheel Spin (Last 7 Days)">
        <s-stack direction="inline" gap="base">
          <s-box padding="base" borderWidth="base" borderRadius="base" background="subdued">
            <s-paragraph><b>Success Rate:</b> {data.successRate}%</s-paragraph>
            <s-paragraph><b>Success:</b> {data.successCount}</s-paragraph>
            <s-paragraph><b>Rejected:</b> {data.rejectCount}</s-paragraph>
          </s-box>
        </s-stack>
      </s-section>

      <s-section heading="Top Reject Reasons">
        {data.topRejectReasons.length === 0 ? (
          <s-paragraph>No reject events yet.</s-paragraph>
        ) : (
          <s-unordered-list>
            {data.topRejectReasons.map((item) => (
              <s-list-item key={item.reason}>
                <b>{item.reason}</b>: {item.count}
              </s-list-item>
            ))}
          </s-unordered-list>
        )}
      </s-section>

      <s-section heading="Recent Rejects">
        {data.recentRejects.length === 0 ? (
          <s-paragraph>No recent rejects.</s-paragraph>
        ) : (
          <s-box padding="base" borderWidth="base" borderRadius="base" background="subdued">
            <s-stack direction="block" gap="tight">
              {data.recentRejects.map((row, idx) => (
                <s-paragraph key={`${row.at}-${idx}`}>
                  <b>{new Date(row.at).toLocaleString()}</b> | {row.email} | {row.reason}
                  {row.message ? ` | ${row.message}` : ""}
                </s-paragraph>
              ))}
            </s-stack>
          </s-box>
        )}
      </s-section>
    </s-page>
  );
}

