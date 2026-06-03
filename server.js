const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { GoogleGenerativeAI } = require("@google/generative-ai");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Garantir que a pasta uploads existe ───────────────────────────────────────
const uploadsDir = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// ─── Configuração do Multer (guardar imagens em /uploads) ──────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const timestamp = Date.now();
    const ext = path.extname(file.originalname) || ".jpg";
    cb(null, `capture_${timestamp}${ext}`);
  },
});



const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB máx
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp"];
    allowed.includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error("Apenas imagens JPEG, PNG e WEBP são aceites."));
  },
});

// ─── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(uploadsDir));

// ─── Inicializar cliente Gemini ────────────────────────────────────────────────
//
//  MODELO ATUAL (junho 2026): gemini-2.5-flash
//  - Tier gratuito: 10 pedidos/min, 1500 pedidos/dia, sem cartão
//  - Substituiu o gemini-2.0-flash (encerrado a 01/06/2026)
//  - Suporta visão (imagens), texto, código e documentos
//  - Contexto de 1 milhão de tokens
//
const MODEL_NAME = "gemini-2.5-flash";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");

// ─── Prompt de análise ─────────────────────────────────────────────────────────
const ANALYSIS_PROMPT = `Analisa esta imagem e identifica o objeto principal visível.
Responde APENAS com um objeto JSON válido, sem markdown, sem blocos de código, sem texto adicional.
Usa este formato exato:

{
  "nome": "Nome do objeto em português",
  "emoji": "emoji que representa o objeto",
  "descricao": "Descrição breve em 1 frase",
  "uso": "Para que serve este objeto, em 1-2 frases",
  "material": "De que material é feito (ex: plástico, vidro, metal, papel, etc.)",
  "reciclavel": true ou false,
  "ecoponto": "papel" ou "plastico" ou "vidro" ou "cinzento" ou "pilhas" ou "nenhum",
  "ecoDesc": "Instrução clara sobre como reciclar ou descartar corretamente",
  "curiosidade": "Uma curiosidade interessante sobre o objeto"
}

Regras:
- Responde sempre em Português de Portugal
- ecoponto deve ser: "papel" (amarelo), "plastico" (azul), "vidro" (verde), "cinzento" (indiferenciado), "pilhas" (pilhão), ou "nenhum" se não for reciclável
- Se reciclavel for false, ecoponto deve ser "nenhum"
- Se não conseguires identificar nenhum objeto claro, usa nome "Objeto não identificado"`;

// ─── ROTA: Upload + Análise ────────────────────────────────────────────────────
app.post("/api/identify", upload.single("image"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Nenhuma imagem recebida." });
  }

  const imagePath = req.file.path;
  const imageUrl = `/uploads/${req.file.filename}`;

  try {
    // Ler ficheiro como base64
    const imageData = fs.readFileSync(imagePath);
    const base64Image = imageData.toString("base64");
    const mimeType = req.file.mimetype;

    // Chamar Gemini 2.5 Flash Vision
    const model = genAI.getGenerativeModel({ model: MODEL_NAME });

    const result = await model.generateContent([
      ANALYSIS_PROMPT,
      {
        inlineData: {
          mimeType,
          data: base64Image,
        },
      },
    ]);

    const responseText = result.response.text().trim();

    // Limpar possíveis restos de markdown que o modelo possa incluir
    const cleaned = responseText
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();

    let analysis;
    try {
      analysis = JSON.parse(cleaned);
    } catch (parseErr) {
      console.error("Erro ao fazer parse do JSON:", cleaned);
      return res.status(500).json({
        error: "Resposta inválida da IA. Tente novamente.",
        imageUrl,
      });
    }

    return res.json({
      success: true,
      imageUrl,
      filename: req.file.filename,
      analysis,
    });
  } catch (err) {
    console.error("Erro Gemini:", err.message);

    // Classificar o tipo de erro para mensagem mais clara
    let userMessage = err.message || "Erro ao analisar a imagem.";

    if (err.message?.includes("API_KEY_INVALID") || err.message?.includes("API key")) {
      userMessage = "API Key inválida. Verifique o ficheiro .env e reinicie o servidor.";
    } else if (err.message?.includes("RATE_LIMIT") || err.message?.includes("quota")) {
      userMessage = "Limite de pedidos atingido (10/min no tier gratuito). Aguarde um momento.";
    } else if (err.message?.includes("404") || err.message?.includes("not found")) {
      userMessage = "Modelo não encontrado. Verifique se o MODEL_NAME está correto no server.js.";
    }

    return res.status(500).json({
      error: userMessage,
      imageUrl,
    });
  }
});

// ─── ROTA: Listar capturas guardadas ──────────────────────────────────────────
app.get("/api/uploads", (req, res) => {
  try {
    const files = fs
      .readdirSync(uploadsDir)
      .filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f))
      .map((f) => ({
        filename: f,
        url: `/uploads/${f}`,
        timestamp: fs.statSync(path.join(uploadsDir, f)).mtime,
      }))
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: "Erro ao listar ficheiros." });
  }
});

// ─── ROTA: Apagar captura ──────────────────────────────────────────────────────
app.delete("/api/uploads/:filename", (req, res) => {
  const filePath = path.join(uploadsDir, req.params.filename);

  // Segurança: garantir que o ficheiro está dentro de /uploads
  if (!filePath.startsWith(uploadsDir)) {
    return res.status(403).json({ error: "Acesso negado." });
  }

  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      res.json({ success: true });
    } else {
      res.status(404).json({ error: "Ficheiro não encontrado." });
    }
  } catch (err) {
    res.status(500).json({ error: "Erro ao apagar ficheiro." });
  }
});

// ─── Iniciar servidor ──────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log("\n╔══════════════════════════════════════╗");
  console.log("║       ObjectLens — Servidor          ║");
  console.log("╚══════════════════════════════════════╝");
  console.log(`\n✅ A correr em:     http://localhost:${PORT}`);
  console.log(`📁 Uploads em:      ${uploadsDir}`);
  console.log(`🤖 Modelo Gemini:   ${MODEL_NAME}`);
  console.log(
    `🔑 API Key:         ${process.env.GEMINI_API_KEY ? "configurada ✓" : "⚠️  NÃO definida — crie o ficheiro .env"}`
  );
  console.log("\n  Limite gratuito: 10 pedidos/min · 1500/dia · sem cartão\n");
});