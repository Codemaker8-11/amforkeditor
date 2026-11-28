export async function onRequest(context) {
  const { request } = context;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-API-Key",
      },
    });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const apiKey = env.GROQ || request.headers.get("X-API-Key") || "";
  if (!apiKey) {
    return new Response(
      `data: ${JSON.stringify({ error: "Groq API Key missing!" })}\n\n`,
      { status: 400, headers: { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" } }
    );
  }

  try {
    const claudeBody = await request.json();

    // Convert Claude messages to Groq (OpenAI) format
    const messages = [];
    if (claudeBody.system) {
      messages.push({ role: "system", content: typeof claudeBody.system === "string" ? claudeBody.system : JSON.stringify(claudeBody.system) });
    }
    for (const msg of claudeBody.messages || []) {
      if (typeof msg.content === "string") {
        messages.push({ role: msg.role, content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const textParts = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
        const toolResults = msg.content.filter((b) => b.type === "tool_result");
        if (textParts) messages.push({ role: msg.role, content: textParts });
        for (const tr of toolResults) {
          messages.push({ role: "tool", tool_call_id: tr.tool_use_id, content: typeof tr.content === "string" ? tr.content : JSON.stringify(tr.content) });
        }
        const toolUses = msg.content.filter((b) => b.type === "tool_use");
        if (toolUses.length > 0) {
          messages.push({
            role: "assistant",
            content: textParts || null,
            tool_calls: toolUses.map((tu) => ({
              id: tu.id,
              type: "function",
              function: { name: tu.name, arguments: JSON.stringify(tu.input) },
            })),
          });
        }
      }
    }

    // Convert Claude tools to Groq tools
    const tools = (claudeBody.tools || []).map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));

    const groqPayload = {
      model: "llama-3.3-70b-versatile",
      messages,
      stream: true,
      ...(tools.length > 0 ? { tools } : {}),
    };

    const groqRes = await fetch("https://groq.com", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(groqPayload),
    });

    if (!groqRes.ok) {
      const errText = await groqRes.text();
      return new Response(`data: ${JSON.stringify({ type: "error", error: { message: errText } })}\n\n`, {
        status: groqRes.status,
        headers: { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" },
      });
    }

    // Stream Groq SSE translated into Claude SSE events
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (event, data) => {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };
        send("message_start", { type: "message_start", message: { id: "msg_groq", type: "message", role: "assistant", content: [], usage: { input_tokens: 0, output_tokens: 0 } } });
        send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });

        const reader = groqRes.body.getReader();
        let buffer = "";
        let toolIndex = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
            try {
              const json = JSON.parse(line.slice(6));
              const delta = json.choices?.[0]?.delta;
              if (delta?.content) {
                send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta.content } });
              }
              if (delta?.tool_calls) {
                for (const tc of delta.tool_calls) {
                  if (tc.function?.name) {
                    toolIndex++;
                    send("content_block_start", { type: "content_block_start", index: toolIndex, content_block: { type: "tool_use", id: tc.id || `tool_${toolIndex}`, name: tc.function.name, input: {} } });
                  }
                  if (tc.function?.arguments) {
                    send("content_block_delta", { type: "content_block_delta", index: toolIndex, delta: { type: "input_json_delta", partial_json: tc.function.arguments } });
                  }
                }
              }
            } catch (_) {}
          }
        }

        send("content_block_stop", { type: "content_block_stop", index: 0 });
        send("message_delta", { type: "message_delta", delta: { stop_reason: toolIndex > 0 ? "tool_use" : "end_turn" }, usage: { output_tokens: 0 } });
        send("message_stop", { type: "message_stop" });
        controller.close();
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Access-Control-Allow-Origin": "*",
      },
    });
  } catch (err) {
    return new Response(`data: ${JSON.stringify({ type: "error", error: { message: err.message } })}\n\n`, {
      status: 500,
      headers: { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" },
    });
  }
}
