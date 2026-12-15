const loginForm = document.getElementById("loginForm");
const registerForm = document.getElementById("registerForm");
const recoverForm = document.getElementById("recoverForm");
const statusBox = document.getElementById("status");
const recoveryNotice = document.getElementById("recoveryNotice");

function showStatus(message, success = false) {
  statusBox.textContent = message;
  statusBox.classList.toggle("success", success);
}

function showForm(which) {
  [loginForm, registerForm, recoverForm].forEach(form => form.classList.add("hidden"));
  document.querySelectorAll(".tab").forEach(tab => tab.classList.remove("active"));
  recoveryNotice.classList.add("hidden");
  statusBox.textContent = "";

  const map = {
    login: [loginForm, "loginTab"],
    register: [registerForm, "registerTab"],
    recover: [recoverForm, "recoverTab"]
  };
  map[which][0].classList.remove("hidden");
  document.getElementById(map[which][1]).classList.add("active");
}

document.getElementById("loginTab").addEventListener("click", () => showForm("login"));
document.getElementById("registerTab").addEventListener("click", () => showForm("register"));
document.getElementById("recoverTab").addEventListener("click", () => showForm("recover"));

async function postJSON(url, data) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok || !result.success) throw new Error(result.message || "درخواست انجام نشد.");
  return result;
}

function busy(form, state) {
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = state;
}

loginForm.addEventListener("submit", async event => {
  event.preventDefault();
  showStatus("");
  busy(loginForm, true);
  const data = Object.fromEntries(new FormData(loginForm));
  try {
    await postJSON("/api/login", data);
    location.href = "/";
  } catch (error) {
    showStatus(error.message);
  } finally {
    busy(loginForm, false);
  }
});

registerForm.addEventListener("submit", async event => {
  event.preventDefault();
  showStatus("");
  const data = Object.fromEntries(new FormData(registerForm));
  if (data.password !== data.confirmPassword) return showStatus("تکرار رمز عبور مطابقت ندارد.");
  busy(registerForm, true);
  try {
    const result = await postJSON("/api/register", {
      username: data.username,
      password: data.password
    });
    document.getElementById("recoveryCodeOutput").textContent = result.recoveryCode;
    recoveryNotice.classList.remove("hidden");
    registerForm.classList.add("hidden");
    showStatus("حساب با موفقیت ساخته شد.", true);
  } catch (error) {
    showStatus(error.message);
  } finally {
    busy(registerForm, false);
  }
});

recoverForm.addEventListener("submit", async event => {
  event.preventDefault();
  showStatus("");
  const data = Object.fromEntries(new FormData(recoverForm));
  if (data.newPassword !== data.confirmPassword) return showStatus("تکرار رمز جدید مطابقت ندارد.");
  busy(recoverForm, true);
  try {
    const result = await postJSON("/api/recover", {
      username: data.username,
      recoveryCode: data.recoveryCode,
      newPassword: data.newPassword
    });
    document.getElementById("recoveryCodeOutput").textContent = result.recoveryCode;
    recoveryNotice.classList.remove("hidden");
    recoverForm.classList.add("hidden");
    showStatus("رمز عبور تغییر کرد. کد بازیابی جدیدت را ذخیره کن.", true);
  } catch (error) {
    showStatus(error.message);
  } finally {
    busy(recoverForm, false);
  }
});

document.getElementById("copyRecovery").addEventListener("click", async () => {
  const code = document.getElementById("recoveryCodeOutput").textContent;
  try {
    await navigator.clipboard.writeText(code);
    showStatus("کد بازیابی کپی شد.", true);
  } catch {
    showStatus("کپی خودکار ممکن نیست؛ کد را دستی یادداشت کن.");
  }
});

document.getElementById("continueButton").addEventListener("click", () => {
  location.href = "/";
});

fetch("/api/me", { credentials: "same-origin" })
  .then(response => response.json())
  .then(result => {
    if (result.user) location.href = "/";
  })
  .catch(() => {});
