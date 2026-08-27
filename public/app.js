const chat = document.getElementById("chat");
const chatForm = document.getElementById("chatForm");
const chatInput = document.getElementById("chatInput");
const statusEl = document.getElementById("status");
const approvalEl = document.getElementById("approval");
const approvalText = document.getElementById("approvalText");
const approveBtn = document.getElementById("approveBtn");
const rejectBtn = document.getElementById("rejectBtn");

const sessionId = crypto.randomUUID();
let pendingAction = null;
let lastPrompt = "";

function addMsg(role, text) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.textContent = text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

async function askAI(message, approvedAction = null) {
  statusEl.textContent = "Думаю...";

  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, message, approvedAction })
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Ошибка запроса");

  addMsg("assistant", data.reply || "...");

  if (data.pendingAction) {
    pendingAction = data.pendingAction;
    approvalText.textContent = `${pendingAction.reason}\n${pendingAction.command}`;
    approvalEl.classList.remove("hidden");
  } else {
    pendingAction = null;
    approvalEl.classList.add("hidden");
  }

  statusEl.textContent = "Готово";
}

chatForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const message = chatInput.value.trim();
  if (!message) return;
  lastPrompt = message;

  addMsg("user", message);
  chatInput.value = "";

  try {
    await askAI(message);
  } catch (err) {
    addMsg("system", `Ошибка: ${err.message}`);
    statusEl.textContent = "Ошибка";
  }
});

approveBtn.addEventListener("click", async () => {
  if (!pendingAction) return;
  approvalEl.classList.add("hidden");
  addMsg("system", `Подтверждено: ${pendingAction.command}`);

  try {
    await askAI(lastPrompt || "Выполни подтвержденное действие", {
      command: pendingAction.command
    });
  } catch (err) {
    addMsg("system", `Ошибка: ${err.message}`);
  }
});

rejectBtn.addEventListener("click", () => {
  if (!pendingAction) return;
  addMsg("system", "Действие отменено пользователем.");
  pendingAction = null;
  approvalEl.classList.add("hidden");
});

addMsg("assistant", "Готов к работе. Например: 'создай файл notes.txt и запиши туда план на день'.");
