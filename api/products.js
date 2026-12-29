




"use strict";

const crypto = require("crypto");
const { neon } = require("@neondatabase/serverless");

function getSql() {
  const url =
    process.env.neon_POSTGRES_URL ||
    process.env.neon_POSTGRES_PRISMA_URL ||
    process.env.DATABASE_URL;

  if (!url) {
    throw new Error("Connessione Neon non configurata su Vercel");
  }

  return neon(url);
}

function createToken() {
  return crypto
    .createHmac("sha256", process.env.ADMIN_PASSWORD)
    .update("luko-lab-admin-session")
    .digest("hex");
}

function isAdmin(req) {
  const match = (req.headers.cookie || "").match(
    /(?:^|;\s*)luko_admin=([^;]+)/
  );

  return !!(
    match &&
    process.env.ADMIN_PASSWORD &&
    match[1] === createToken()
  );
}

function validQuantity(value) {
  return (
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 100000
  );
}

function validStock(category, stock) {
  if (
    !stock ||
    typeof stock !== "object" ||
    Array.isArray(stock)
  ) {
    return false;
  }

  if (category === "Cappelli") {
    return validQuantity(stock.ONE);
  }

  if (category === "Abbigliamento") {
    return (
      validQuantity(stock.S) &&
      validQuantity(stock.M)
    );
  }

  return false;
}

async function saveStock(sql, productId, category, stock) {
  if (category === "Cappelli") {
    await sql`
      INSERT INTO product_stock (product_id, size, quantity)
      VALUES (${productId}, 'ONE', ${stock.ONE})
      ON CONFLICT (product_id, size)
      DO UPDATE SET quantity = EXCLUDED.quantity
    `;
  } else {
    await sql`
      INSERT INTO product_stock (product_id, size, quantity)
      VALUES
        (${productId}, 'S', ${stock.S}),
        (${productId}, 'M', ${stock.M})
      ON CONFLICT (product_id, size)
      DO UPDATE SET quantity = EXCLUDED.quantity
    `;
  }
}

function cleanText(value, maxLength) {
  return typeof value === "string"
    ? value.trim().slice(0, maxLength)
    : "";
}

function detailsFrom(data) {
  return {
    material: cleanText(data.material, 500),
    description: cleanText(data.description, 3000),
    inspiration: cleanText(data.inspiration, 2000),
    workmanship: cleanText(data.workmanship, 2000),
    fit: cleanText(data.fit, 1000),
    care: cleanText(data.care, 1500)
  };
}

function normalizeProduct(row, stockMap) {
  const details =
    row.details && typeof row.details === "object"
      ? row.details
      : {};

  const images = Array.isArray(row.images)
    ? row.images.filter(
        value =>
          typeof value === "string" &&
          value.trim()
      )
    : [];

  const finalImages = images.length
    ? images
    : row.image
      ? [row.image]
      : [];

  const stock = stockMap[row.id] || {};

  return {
    id: row.id,
    name: row.name,
    price: Number(row.price),
    category: row.category,
    image: finalImages[0] || null,
    images: finalImages,
    description:
      row.description ||
      details.description ||
      "",
    material: details.material || "",
    inspiration: details.inspiration || "",
    workmanship: details.workmanship || "",
    fit: details.fit || "",
    care: details.care || "",
    createdAt: row.created_at || null,

    stock:
      row.category === "Abbigliamento"
        ? {
            S: Number(stock.S || 0),
            M: Number(stock.M || 0)
          }
        : {
            ONE: Number(stock.ONE || 0)
          }
  };
}

async function getProducts(sql) {
  const rows = await sql`
    SELECT
      id,
      name,
      price,
      category,
      image,
      images,
      description,
      details,
      created_at
    FROM products
    ORDER BY created_at DESC NULLS LAST
  `;

  const stockRows = await sql`
    SELECT product_id, size, quantity
    FROM product_stock
  `;

  const stockMap = {};

  for (const row of stockRows) {
    if (!stockMap[row.product_id]) {
      stockMap[row.product_id] = {};
    }

    stockMap[row.product_id][row.size] =
      Number(row.quantity);
  }

  return rows.map(row =>
    normalizeProduct(row, stockMap)
  );
}

module.exports = async function handler(req, res) {
  try {
    const sql = getSql();

    // GET: elenco prodotti pubblico
    if (req.method === "GET") {
      const products = await getProducts(sql);

      res.setHeader("Cache-Control", "no-store");

      return res.status(200).json({
        products
      });
    }

    // Da qui in avanti serve autenticazione admin
    if (!isAdmin(req)) {
      return res.status(401).json({
        error: "Non autorizzato"
      });
    }

    // POST: aggiunta prodotto
    if (req.method === "POST") {
      const body = req.body || {};

      const name =
        typeof body.name === "string"
          ? body.name.trim()
          : "";

      const price = Number(body.price);
      const category = body.category;

      const images = Array.isArray(body.images)
        ? [
            ...new Set(
              body.images.filter(
                value =>
                  typeof value === "string" &&
                  value.trim()
              )
            )
          ]
        : (
            typeof body.image === "string" &&
            body.image.trim()
              ? [body.image]
              : []
          );

      if (!name || !images.length) {
        return res.status(400).json({
          error:
            "Nome e almeno una foto sono obbligatori"
        });
      }

      if (images.length > 10) {
        return res.status(400).json({
          error:
            "Puoi inserire al massimo 10 fotografie"
        });
      }

      if (
        !images.every(value => {
          try {
            return new URL(value).protocol === "https:";
          } catch {
            return false;
          }
        })
      ) {
        return res.status(400).json({
          error:
            "Indirizzo di una fotografia non valido"
        });
      }

      if (
        !Number.isFinite(price) ||
        price <= 0
      ) {
        return res.status(400).json({
          error: "Prezzo non valido"
        });
      }

      if (
        !["Cappelli", "Abbigliamento"].includes(
          category
        )
      ) {
        return res.status(400).json({
          error: "Categoria non valida"
        });
      }

      if (!validStock(category, body.stock)) {
        return res.status(400).json({
          error:
            "Quantità di magazzino non valida"
        });
      }

      const id =
        "product-" +
        Date.now() +
        "-" +
        crypto.randomBytes(4).toString("hex");

      const details = detailsFrom(body);

      const product = {
        id,
        name,
        price: Math.round(price * 100) / 100,
        category,
        image: images[0],
        images,
        description: details.description,
        details
      };

      await sql`
        INSERT INTO products (
          id,
          name,
          price,
          category,
          image,
          images,
          description,
          details
        )
        VALUES (
          ${id},
          ${name},
          ${product.price},
          ${category},
          ${images[0]},
          ${JSON.stringify(images)}::jsonb,
          ${details.description},
          ${JSON.stringify(details)}::jsonb
        )
      `;

      try {
        await saveStock(
          sql,
          id,
          category,
          body.stock
        );
      } catch (error) {
        await sql`
          DELETE FROM products
          WHERE id = ${id}
        `;

        throw error;
      }

      return res.status(200).json({
        ok: true,
        product: {
          ...product,
          stock: body.stock
        }
      });
    }

    // PATCH: modifica scorte
    if (req.method === "PATCH") {
      const { id, stock } = req.body || {};

      if (!id) {
        return res.status(400).json({
          error: "ID prodotto mancante"
        });
      }

      const rows = await sql`
        SELECT id, category
        FROM products
        WHERE id = ${id}
        LIMIT 1
      `;

      if (!rows.length) {
        return res.status(404).json({
          error: "Prodotto non trovato"
        });
      }

      if (!validStock(rows[0].category, stock)) {
        return res.status(400).json({
          error:
            "Quantità di magazzino non valida"
        });
      }

      await saveStock(
        sql,
        id,
        rows[0].category,
        stock
      );

      return res.status(200).json({
        ok: true,
        message: "Scorte aggiornate",
        stock
      });
    }

    // DELETE: eliminazione prodotto
    if (req.method === "DELETE") {
      const { id } = req.body || {};

      if (!id) {
        return res.status(400).json({
          error: "ID prodotto mancante"
        });
      }

      const rows = await sql`
        SELECT id
        FROM products
        WHERE id = ${id}
        LIMIT 1
      `;

      if (!rows.length) {
        return res.status(404).json({
          error: "Prodotto non trovato"
        });
      }

      await sql`
        DELETE FROM product_stock
        WHERE product_id::text = ${id}
      `;

      await sql`
        DELETE FROM products
        WHERE id = ${id}
      `;

      return res.status(200).json({
        ok: true,
        message: "Prodotto eliminato"
      });
    }

    res.setHeader(
      "Allow",
      "GET, POST, PATCH, DELETE"
    );

    return res.status(405).json({
      error: "Metodo non consentito"
    });

  } catch (error) {
    console.error("CATALOG ERROR:", error);

    return res.status(500).json({
      error:
        error.message ||
        "Errore durante la gestione del catalogo"
    });
  }
};
