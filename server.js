import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { exec } from "node:child_process";
import OpenAI from "openai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT_DIR = process.env.AI_ROOT_DIR || process.cwd();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(process.cwd(), "public")));

const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL || undefined
    })
  : null;

const sessions = new Map();

const toolSchema = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and folders in a directory",
      parameters: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Directory path, relative to root" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read text file contents",
      parameters: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "File path, relative to root" }
        },
        required: ["filePath"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a text file",
      parameters: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          content: { type: "string" }
        },
        required: ["filePath", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run safe terminal command (requires confirmation if risky)",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" }
        },
        required: ["command"]
      }
    }
  }
];

function ensureSession(id) {
  if (!sessions.has(id)) {
    sessions.set(id, {
      history: [
        {
          role: "system",
          content:
            "Ты ИИ-ассистент для приложения, которое выполняет задачи пользователя с инструментами. " +
            "Перед любыми опасными действиями запрашивай подтверждение. " +
            "Если задача неясна — уточняй кратко."
        }
      ]
    });
  }
  return sessions.get(id);
}

function safeResolve(relativePath = ".") {
  const cleaned = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const resolved = path.resolve(ROOT_DIR, cleaned);
  const root = path.resolve(ROOT_DIR);
  if (!resolved.startsWith(root)) {
    throw new Error("Path escapes root directory");
  }
  return resolved;
}

function looksRiskyCommand(cmd) {
  const risky = ["format", "del /f", "rm -rf", "shutdown", "diskpart", "reg delete"];
  const lower = cmd.toLowerCase();
  return risky.some((item) => lower.includes(item));
}

function runCommand(command) {
  return new Promise((resolve) => {
    exec(command, { cwd: ROOT_DIR, timeout: 15000 }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: stdout?.slice(0, 8000) || "",
        stderr: stderr?.slice(0, 8000) || "",
        code: error?.code ?? 0
      });
    });
  });
}

async function executeTool(name, args, requireApproval, approved) {
  if (name === "list_files") {
    const abs = safeResolve(args?.dir || ".");
    const items = await fs.readdir(abs, { withFileTypes: true });
    return items.slice(0, 200).map((d) => `${d.isDirectory() ? "[D]" : "[F]"} ${d.name}`).join("\n");
  }

  if (name === "read_file") {
    const abs = safeResolve(args.filePath);
    const txt = await fs.readFile(abs, "utf8");
    return txt.slice(0, 12000);
  }

  if (name === "write_file") {
    const abs = safeResolve(args.filePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, args.content, "utf8");
    return `Saved: ${args.filePath}`;
  }

  if (name === "run_command") {
    if (requireApproval && looksRiskyCommand(args.command) && !approved) {
      return JSON.stringify({
        approvalNeeded: true,
        type: "command",
        command: args.command,
        reason: "Команда выглядит потенциально опасной"
      });
    }
    const result = await runCommand(args.command);
    return JSON.stringify(result);
  }

  return "Unknown tool";
}

app.post("/api/chat", async (req, res) => {
  try {
    if (!openai) {
      return res.status(400).json({
        error: "Не найден OPENAI_API_KEY. Создай .env с OPENAI_API_KEY=... и перезапусти сервер"
      });
    }

    const { sessionId, message, approvedAction = null } = req.body;
    const session = ensureSession(sessionId || "default");
    session.history.push({ role: "user", content: message });

    for (let i = 0; i < 5; i += 1) {
      const completion = await openai.chat.completions.create({
        model: process.env.OPENAI_MODEL || "gpt-4o-mini",
        messages: session.history,
        tools: toolSchema,
        tool_choice: "auto",
        temperature: 0.3
      });

      const msg = completion.choices[0].message;

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        const text = msg.content || "Готово.";
        session.history.push({ role: "assistant", content: text });
        return res.json({ reply: text });
      }

      session.history.push(msg);

      for (const call of msg.tool_calls) {
        const args = JSON.parse(call.function.arguments || "{}");
        const toolResult = await executeTool(
          call.function.name,
          args,
          true,
          approvedAction && approvedAction.command === args.command
        );

        try {
          const parsed = JSON.parse(toolResult);
          if (parsed.approvalNeeded) {
            return res.json({
              reply: `Нужно подтверждение: ${parsed.reason}\n\nКоманда: ${parsed.command}`,
              pendingAction: parsed
            });
          }
        } catch {
          // not json, ignore
        }

        session.history.push({
          role: "tool",
          tool_call_id: call.id,
          content: toolResult
        });
      }
    }

    return res.json({ reply: "Слишком длинный цикл выполнения, уточни задачу." });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Server error" });
  }
});

app.get("/api/health", (_, res) => {
  res.json({ ok: true, rootDir: ROOT_DIR, hasKey: Boolean(process.env.OPENAI_API_KEY) });
});

app.listen(PORT, () => {
  console.log(`AI Doer running on http://localhost:${PORT}`);
  console.log(`Root dir: ${ROOT_DIR}`);
});


