
const crypto = require("crypto");

function adminToken() {
  return crypto
    .createHmac("sha256", process.env.ADMIN_PASSWORD)
    .update("luko-lab-admin-session")
    .digest("hex");
}

function isAdmin(req) {
  const match = (req.headers.cookie || "").match(
    /(?:^|;\s*)luko_admin=([^;]+)/
  );

  return Boolean(
    match &&
    process.env.ADMIN_PASSWORD &&
    match[1] === adminToken()
  );
}

module.exports = async function (req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Metodo non consentito" });
  }

  if (!isAdmin(req)) {
    return res.status(401).json({ error: "Non autorizzato" });
  }

  try {
    const { filename, contentType, data, folder } = req.body || {};

    if (!filename || !data || !contentType) {
      return res.status(400).json({ error: "Foto mancante" });
    }

    const allowed = ["image/jpeg", "image/png", "image/webp"];

    if (!allowed.includes(contentType)) {
      return res.status(400).json({ error: "Formato foto non supportato" });
    }

    if (!process.env.GITHUB_TOKEN) {
      throw new Error("Configurazione GITHUB_TOKEN mancante");
    }

    const directory = folder === "lookbook" ? "lookbook" : "products";
    const base64 = data.includes(",") ? data.split(",")[1] : data;
    const buffer = Buffer.from(base64, "base64");

    if (!buffer.length || buffer.length > 8 * 1024 * 1024) {
      return res.status(400).json({ error: "Foto troppo grande o non valida" });
    }

    const safeName = filename
      .replace(/[^a-zA-Z0-9._-]/g, "-")
      .toLowerCase();

    const uniqueName =
      Date.now() + "-" + crypto.randomBytes(4).toString("hex") + "-" + safeName;

    const path = `${directory}/${uniqueName}`;

    const response = await fetch(
      `https://api.github.com/repos/Lukolabcustom/Lukolabcustom/contents/${path}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          message: `Aggiunta immagine ${uniqueName}`,
          content: buffer.toString("base64"),
          branch: "main"
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      console.error("GITHUB UPLOAD ERROR:", result);
      throw new Error(result.message || "Errore caricamento su GitHub");
    }

    const url = `https://lukolabcustom.vercel.app/${path}`;

    return res.status(200).json({
      ok: true,
      url
    });

  } catch (error) {
    console.error("UPLOAD ERROR:", error);

    return res.status(500).json({
      error: error.message || "Errore durante il caricamento della foto"
    });
  }
};
