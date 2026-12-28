import { authenticate, sessionStorage } from "../shopify.server";
import { prisma } from "../db.server";

export const action = async ({ request }) => {
  const { payload, session, topic, shop } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);
  const current = payload.current;

  if (session) {
    await prisma.session.update({
      where: {
        id: session.id,
      },
      data: {
        scope: current.toString(),
      },
    });
    sessionStorage.invalidateShop(shop);
  }

  return new Response();
};
