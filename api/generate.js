import { createClient } from "@supabase/supabase-js";

const TOOL_COSTS = {
  "photo-enhance": 1,
  "bg-remove": 1,
  "style-transfer": 2,
  "text-to-image": 2,
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
    if (!token) {
      return res.status(401).json({ error: "Missing auth token" });
    }

    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const geminiKey = process.env.GEMINI_API_KEY || process.env.AI_API_KEY;

    if (!supabaseUrl || !serviceKey || !geminiKey) {
      return res.status(500).json({ error: "Server environment variables missing" });
    }

    const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false },
    });

    const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
    if (userError || !userData?.user) {
      return res.status(401).json({ error: "Invalid or expired session" });
    }

    const userId = userData.user.id;
    const { tool = "text-to-image", prompt = "", imageBase64 = "", mimeType = "image/png" } = req.body || {};

    if (!prompt.trim() && !imageBase64) {
      return res.status(400).json({ error: "Prompt or image is required" });
    }

    const cost = TOOL_COSTS[tool] ?? 1;

    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc("consume_credits", {
      p_user_id: userId,
      p_cost: cost,
    });

    if (rpcError) {
      if (String(rpcError.message || "").includes("INSUFFICIENT_CREDITS")) {
        return res.status(402).json({ error: "Insufficient credits" });
      }
      return res.status(500).json({ error: "Credit check failed", details: rpcError.message });
    }

    const remainingCredits = rpcData?.[0]?.remaining_credits ?? null;

    const parts = [];
    const finalPrompt =
      tool === "bg-remove"
        ? `Remove the background cleanly and keep the main subject sharp. ${prompt}`
        : tool === "photo-enhance"
        ? `Enhance lighting, sharpness, colors, and details while keeping identity accurate. ${prompt}`
        : prompt;

    if (imageBase64) {
      parts.push({
        inlineData: {
          mimeType,
          data: imageBase64.replace(/^data:image\/\w+;base64,/, ""),
        },
      });
    }
    parts.push({ text: finalPrompt });

    const geminiRes = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": geminiKey,
        },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            responseModalities: ["IMAGE", "TEXT"],
          },
        }),
      }
    );

    const geminiJson = await geminiRes.json();

    if (!geminiRes.ok) {
      const { data: profileRow } = await supabaseAdmin
        .from("profiles")
        .select("credits")
        .eq("id", userId)
        .single();

      if (profileRow) {
        await supabaseAdmin
          .from("profiles")
          .update({ credits: profileRow.credits + cost, updated_at: new Date().toISOString() })
          .eq("id", userId);
      }

      return res.status(502).json({
        error: "Gemini generation failed",
        details: geminiJson?.error?.message || "Upstream error",
      });
    }

    const candidates = geminiJson?.candidates || [];
    let outputImageUrl = null;
    let outputText = "";

    for (const cand of candidates) {
      for (const p of cand?.content?.parts || []) {
        if (p?.inlineData?.data) {
          const outMime = p.inlineData.mimeType || "image/png";
          outputImageUrl = `data:${outMime};base64,${p.inlineData.data}`;
        }
        if (p?.text) {
          outputText += p.text;
        }
      }
    }

    if (!outputImageUrl) {
      return res.status(502).json({ error: "No image returned by Gemini", text: outputText });
    }

    return res.status(200).json({
      ok: true,
      resultUrl: outputImageUrl,
      text: outputText,
      credits: remainingCredits,
    });
  } catch (err) {
    return res.status(500).json({ error: "Server error", details: err.message });
  }
}
