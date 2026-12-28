// app/routes/proxy.vadertek-timer.jsx

import { enqueueEvent, flushEvents } from "../event-buffer.server";
import { getStorefrontConfig } from "../storefront-config.server";
import { getTenantPrisma } from "../tenant-db.server";
import { authenticate } from "../shopify.server";

// ------------------------------------------------------------
// GET → повертає countdown + wheelSegments для фронта
// ------------------------------------------------------------
export async function loader({ request }) {
  let shop = null;

  try {
    const ctx = await authenticate.public.appProxy(request);
    shop = ctx.session?.shop || null;
  } catch (err) {
    console.error("authenticate.public.appProxy ERROR (loader):", err);
    return new Response(JSON.stringify({ ok: false }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let endDate = null;
  let wheelSegments = null;

  if (!shop) {
    console.error("APP PROXY LOADER: no shop in session");
  } else {
    try {
      ({ endDate, wheelSegments } = await getStorefrontConfig(shop));
    } catch (e) {
      console.error("APP PROXY LOADER DB error", e);
    }
  }

  return new Response(JSON.stringify({ endDate, wheelSegments }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// ------------------------------------------------------------
// POST → логіка відповіді + wheelSpin
// ------------------------------------------------------------
export async function action({ request }) {
  // ОФІЦІЙНА АВТЕНТИФІКАЦІЯ ДЛЯ APP PROXY
  let admin, session;

  try {
    const ctx = await authenticate.public.appProxy(request);
    admin = ctx.admin;
    session = ctx.session;
  } catch (err) {
    console.error("authenticate.public.appProxy ERROR:", err);
    return json(
      {
        ok: false,
        message:
          "Не вдалося автентифікувати запит проксі (appProxy). Перевір налаштування app proxy в адмінці.",
      },
      200,
    );
  }

  // shop беремо тільки з session
  const shop = session?.shop || null;

  if (!shop) {
    console.error("APP PROXY ACTION: no shop in session");
    return json(
      { ok: false, message: "Не вдалося визначити магазин (shop)." },
      200,
    );
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const intent = body.intent || null;
  // -------------------------------------------------------------------
  // 0) Track analytics events (page views, product clicks, add to cart)
  // -------------------------------------------------------------------
  if (intent === "trackEvent") {
    const eventType = String(body.eventType || "");
    const email = body.email?.trim() || "non-logged-in";
    const url = body.url ? String(body.url) : null;
    const productHandle = body.productHandle ? String(body.productHandle) : null;
    const deviceType = body.device_type || null;

    if (!eventType || !url) {
      return json({ ok: false }, 400);
    }

    // Пишемо в буфер, а не в базу, щоб перегляди сторінок не будили Neon.
    enqueueEvent({
      shop,
      email,
      eventType,
      url,
      productHandle,
      deviceType,
      eventData: body.eventData || null,
    });

    return json({ ok: true });
  }

  // -------------------------------------------------------------------
  // 1️⃣ НОВИЙ INTENT → КОЛЕСО ФОРТУНИ (створення знижки)
  // -------------------------------------------------------------------
  if (intent === "wheelSpin") {
    const trackWheel = (eventType, emailValue, eventData = null) =>
      enqueueEvent({
        shop,
        email: emailValue || "non-logged-in",
        eventType,
        url: "/apps/vadertek-timer",
        deviceType: body.device_type || null,
        eventData,
      });

    const hp = String(body.hp || "").trim();
    if (hp) {
      console.warn("wheelSpin honeypot filled", {
        shop,
        hpLength: hp.length,
      });
      trackWheel("wheel_spin_honeypot", body.email?.trim() || null, {
        reason: "honeypot_filled",
        hpLength: hp.length,
      });
    }
    const email = body.email?.trim() || null;
    const emailRegex =
      /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63}$/i;

    if (!email) {
      trackWheel("wheel_spin_reject", email, { reason: "email_required" });
      return json({ ok: false, message: "Email required." }, 400);
    }
    if (!emailRegex.test(email)) {
      trackWheel("wheel_spin_reject", email, { reason: "bad_email" });
      return json(
        { ok: false, message: "Введіть коректний email." },
        400,
      );
    }

    const prisma = await getTenantPrisma(shop);

    // Перевірка на дубль — уже отримував код
    const existing = await prisma.countdownAnswer.findFirst({
      where: { shop, email, discountCode: { not: null } },
    });

    if (existing) {
      trackWheel("wheel_spin_reject", email, {
        reason: "already_used_email",
        existingCode: existing.discountCode || null,
      });
      return json({
        ok: false,
        message: "Цей email вже використовував колесо.",
        existingCode: existing.discountCode || null,
        existingLabel: existing.answer || null,
      });
    }

    // РћС‚СЂРёРјСѓС”РјРѕ РЅР°Р»Р°С€С‚СѓРІР°РЅРЅСЏ wheel
    const wheel = await prisma.wheelSetting.findUnique({ where: { shop } });

    if (!wheel) {
      trackWheel("wheel_spin_reject", email, { reason: "wheel_not_configured" });
      return json({
        ok: false,
        message: "Колесо не налаштовано.",
      });
    }

    const segments = [
      wheel.segment1,
      wheel.segment2,
      wheel.segment3,
      wheel.segment4,
      wheel.segment5,
      wheel.segment6,
    ].filter((segment) => segment?.enabled !== false);

    if (!segments.length) {
      trackWheel("wheel_spin_reject", email, { reason: "no_active_segments" });
      return json({
        ok: false,
        message: "Нема активних секторів для колеса.",
      });
    }

    // Розрахунок рандому по шансам
    const invalidChance = segments.some(
      (segment) => !Number.isFinite(segment.chance) || segment.chance < 0,
    );
    if (invalidChance) {
      trackWheel("wheel_spin_reject", email, { reason: "invalid_segment_chances" });
      return json({
        ok: false,
        message: "Некоректні значення шансів. Має бути число >= 0.",
      });
    }

    const total = segments.reduce((sum, s) => sum + (s.chance || 0), 0);

    if (total === 0) {
      trackWheel("wheel_spin_reject", email, { reason: "zero_total_chance" });
      return json({
        ok: false,
        message: "Шанси секторів = 0.",
      });
    }
    if (Math.abs(total - 100) > 0.0001) {
      trackWheel("wheel_spin_reject", email, { reason: "chance_sum_not_100", total });
      return json({
        ok: false,
        message: "Сума шансів має дорівнювати 100%.",
      });
    }
    const rnd = Math.random() * total;
    let acc = 0;
    let winIndex = 0;

    for (let i = 0; i < segments.length; i++) {
      acc += segments[i].chance || 0;
      if (rnd < acc) {
        winIndex = i;
        break;
      }
    }

    const chosen = segments[winIndex];

    // Генеруємо унікальний промокод
    const code = (
      "CHERIE-" + Math.random().toString(36).substring(2, 10)
    ).toUpperCase();
    const nowIso = new Date().toISOString();

    // -------------------------------------------------------------------
    // 2️⃣ СТВОРЕННЯ ЗНИЖКИ В SHOPIFY ЧЕРЕЗ admin.graphql
    // -------------------------------------------------------------------
    if (!admin) {
      console.error(
        "No admin client from authenticate.public.appProxy. Is app installed on this shop?",
      );
      trackWheel("wheel_spin_reject", email, { reason: "no_admin_client" });
      return json(
        {
          ok: false,
          message:
            "Помилка: admin API недоступний для цього магазину. Перевір, що аппка встановлена.",
        },
        200,
      );
    }

    const getCollectionIdByHandle = async (handle) => {
      const resp = await admin.graphql(
        `#graphql
        query CollectionByHandle($handle: String!) {
          collectionByHandle(handle: $handle) {
            id
          }
        }
      `,
        { variables: { handle } },
      );
      const data = await resp.json();
      return data?.data?.collectionByHandle?.id || null;
    };

    const getOrCreateCustomerIdByEmail = async (emailValue) => {
      const emailEscaped = emailValue.replace(/["\\]/g, "\\$&");
      const searchResp = await admin.graphql(
        `#graphql
        query FindCustomerByEmail($query: String!) {
          customers(first: 1, query: $query) {
            edges {
              node { id }
            }
          }
        }
      `,
        {
          variables: { query: `email:${emailEscaped}` },
        },
      );
      const searchJson = await searchResp.json();
      const foundCustomerId =
        searchJson?.data?.customers?.edges?.[0]?.node?.id || null;

      if (foundCustomerId) {
        const addTagResp = await admin.graphql(
          `#graphql
          mutation tagsAdd($id: ID!, $tags: [String!]!) {
            tagsAdd(id: $id, tags: $tags) {
              node { id }
              userErrors { field message }
            }
          }
        `,
          {
            variables: {
              id: foundCustomerId,
              tags: ["wheel-customer"],
            },
          },
        );
        const addTagJson = await addTagResp.json();
        const addTagErrs = addTagJson?.data?.tagsAdd?.userErrors;
        if (addTagErrs?.length) {
          console.error("tagsAdd errors:", addTagErrs);
        }
        return foundCustomerId;
      }

      const createResp = await admin.graphql(
        `#graphql
        mutation customerCreate($input: CustomerInput!) {
          customerCreate(input: $input) {
            customer { id }
            userErrors { field message }
          }
        }
      `,
        {
          variables: {
            input: { email: emailValue, tags: ["wheel-customer"] },
          },
        },
      );
      const createJson = await createResp.json();
      const errs = createJson?.data?.customerCreate?.userErrors;
      if (errs?.length) {
        throw new Error(errs[0].message || "Customer create failed.");
      }
      return createJson?.data?.customerCreate?.customer?.id || null;
    };

    const setCustomerWheelMetafields = async (
      customerId,
      prizeLabel,
      discountCode,
    ) => {
      if (!customerId) return;

      const resp = await admin.graphql(
        `#graphql
        mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields { id key namespace }
            userErrors { field message }
          }
        }
      `,
        {
          variables: {
            metafields: [
              {
                ownerId: customerId,
                namespace: "custom",
                key: "wheel_prize_label",
                type: "single_line_text_field",
                value: String(prizeLabel || ""),
              },
              {
                ownerId: customerId,
                namespace: "custom",
                key: "wheel_discount_code",
                type: "single_line_text_field",
                value: String(discountCode || ""),
              },
            ],
          },
        },
      );

      const jsonResp = await resp.json();
      const errs = jsonResp?.data?.metafieldsSet?.userErrors;
      if (errs?.length) {
        console.error("MetafieldsSet errors:", errs);
      }
    };

    try {
      const customerId = await getOrCreateCustomerIdByEmail(email);
      if (!customerId) {
        trackWheel("wheel_spin_reject", email, { reason: "customer_create_failed" });
        return json(
          { ok: false, message: "Не вдалося створити customer для email." },
          200,
        );
      }

      // CHANGE POINT: HANDLE КОЛЕКЦІЇ ДЛЯ ЗНИЖКИ
      const collectionHandle = process.env.WHEEL_COLLECTION_HANDLE || "sets-cherie";
      const collectionId = await getCollectionIdByHandle(collectionHandle);
      if (!collectionId) {
        trackWheel("wheel_spin_reject", email, {
          reason: "collection_not_found",
          collectionHandle,
        });
        return json(
          {
            ok: false,
            message: `Колекція для знижки не знайдена (handle: ${collectionHandle}).`,
          },
          200,
        );
      }
      const normalizedType = chosen.discountType === "FIXED" ? "FIXED" : "PERCENT";
      const valueNumber = Number(chosen.discountValue || 0);
      const discountValueInput =
        normalizedType === "FIXED"
          ? {
              discountAmount: {
                amount: String(valueNumber),
                appliesOnEachItem: false,
              },
            }
          : {
              percentage: valueNumber / 100,
            };

      const createBasicDiscount = async (customerGetsInput) => {
        const response = await admin.graphql(
          `#graphql
          mutation discountCodeBasicCreate($discount: DiscountCodeBasicInput!) {
            discountCodeBasicCreate(basicCodeDiscount: $discount) {
              codeDiscountNode { id }
              userErrors { field code message }
            }
          }
        `,
          {
            variables: {
              discount: {
                title: chosen.label || "Wheel discount",
                code,
                startsAt: nowIso,
                customerSelection: { customers: { add: [customerId] } },
                customerGets: customerGetsInput,
                combinesWith: {
                  productDiscounts: true,
                  orderDiscounts: false,
                  shippingDiscounts: false,
                },
                appliesOncePerCustomer: true,
              },
            },
          },
        );

        return response.json();
      };

      const customerGetsForOneTime = {
        value: discountValueInput,
        items: { collections: { add: [collectionId] } },
        appliesOnOneTimePurchase: true,
      };
      const customerGetsDefault = {
        value: discountValueInput,
        items: { collections: { add: [collectionId] } },
      };

      let jsonResp = await createBasicDiscount(customerGetsForOneTime);
      let errs = jsonResp?.data?.discountCodeBasicCreate?.userErrors || [];

      const shouldRetryWithoutPurchaseType = errs.some((err) => {
        const msg = String(err?.message || "").toLowerCase();
        const fieldPath = Array.isArray(err?.field)
          ? err.field.join(".").toLowerCase()
          : "";
        return (
          msg.includes("applies_on_one_time_purchase") ||
          fieldPath.includes("applies_on_one_time_purchase") ||
          fieldPath.includes("appliesononetimepurchase")
        );
      });

      if (shouldRetryWithoutPurchaseType) {
        jsonResp = await createBasicDiscount(customerGetsDefault);
        errs = jsonResp?.data?.discountCodeBasicCreate?.userErrors || [];
      }

      console.log(
        "Basic discount GraphQL resp:",
        JSON.stringify(jsonResp, null, 2),
      );

      if (errs?.length) {
        console.error("Discount errors:", errs);
        trackWheel("wheel_spin_reject", email, {
          reason: "discount_create_failed",
          errorMessage: errs[0].message || "unknown error",
        });
        return json(
          {
            ok: false,
            message: `Помилка створення знижки: ${
              errs[0].message || "unknown error"
            }`,
          },
          200,
        );
      }

      await setCustomerWheelMetafields(customerId, chosen.label, code);
    } catch (err) {
      console.error("Shopify discount create ERROR:", err);
      trackWheel("wheel_spin_reject", email, {
        reason: "discount_create_exception",
        errorMessage: String(err?.message || err),
      });
      return json(
        {
          ok: false,
          message:
            "Помилка створення знижки (backend): " +
            String(err?.message || err),
        },
        200,
      );
    }

    // -------------------------------------------------------------------
    // 3️⃣ ЗАПИСАТИ В БД (щоб знати що email вже грав)
    // -------------------------------------------------------------------
    await prisma.countdownAnswer.create({
      data: {
        shop,
        email,
        answer: chosen.label,
        discountCode: code,
        deviceType: body.device_type || null,
      },
    });
    trackWheel("wheel_spin_success", email, {
      label: chosen.label,
      discountType: chosen.discountType || null,
      discountValue: chosen.discountValue || null,
    });
    // База вже не спить, тож заодно записуємо накопичені події.
    void flushEvents();

    // -------------------------------------------------------------------
    // 4️⃣ ВІДПОВІДЬ ДЛЯ ФРОНТА
    // -------------------------------------------------------------------
    return json({
      ok: true,
      result: {
        label: chosen.label,
        code,
        index: winIndex,
      },
    });
  }

  // -------------------------------------------------------------------
  // 2️⃣ СТАРИЙ INTENT → Відповідь Yes/No (Countdown popup)
  // -------------------------------------------------------------------
  const email = body.email || null;
  const answer = body.answer || null;
  const deviceType = body.device_type || null;

  if (!answer) {
    return json({ ok: false }, 400);
  }

  try {
    const prisma = await getTenantPrisma(shop);
    await prisma.countdownAnswer.create({
      data: {
        shop,
        email,
        answer,
        deviceType,
      },
    });
  } catch (e) {
    console.error("APP PROXY ACTION DB error", e);
  }

  return json({ ok: true });
}

// Helper
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}



