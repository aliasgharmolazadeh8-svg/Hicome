const socket = io();

let generatedRoomCode = "";
let currentUser = null;

function showToast(message) {
  const toast = document.getElementById("toast");
  if (!toast) return alert(message);
  toast.textContent = message;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2500);
}

async function loadCurrentUser() {
  try {
    const response = await fetch("/api/me", { credentials: "same-origin" });
    const data = await response.json();
    currentUser = data.user;
    if (!currentUser) {
      location.href = "/auth.html";
      return;
    }
    sessionStorage.setItem("hicome_username", currentUser.username);
    const nav = document.querySelector(".nav-actions");
    if (nav) {
      const account = document.createElement("span");
      account.className = "online-status";
      account.textContent = "@" + currentUser.username;
      nav.prepend(account);

      const logout = document.createElement("button");
      logout.className = "nav-button";
      logout.textContent = "خروج";
      logout.addEventListener("click", logoutUser);
      nav.appendChild(logout);
    }
  } catch {
    showToast("ارتباط با سرور برقرار نشد.");
  }
}

async function logoutUser() {
  try {
    await fetch("/api/logout", {
      method: "POST",
      credentials: "same-origin"
    });
    location.href = "/auth.html";
  } catch {
    showToast("خروج انجام نشد.");
  }
}

function openCreateModal() {
  closeModals();
  document.getElementById("createModal")?.classList.add("active");
  setTimeout(() => document.getElementById("roomName")?.focus(), 100);
}

function openJoinModal() {
  closeModals();
  document.getElementById("joinModal")?.classList.add("active");
}

function closeModals() {
  document.querySelectorAll(".modal-overlay").forEach(modal => {
    modal.classList.remove("active");
  });
}

function createRoom() {
  if (!currentUser) return location.href = "/auth.html";
  const roomNameInput = document.getElementById("roomName");
  const roomName = roomNameInput?.value.trim() || "";

  if (roomName.length < 2) {
    showToast("اسم روم باید حداقل دو حرف باشه.");
    roomNameInput?.focus();
    return;
  }

  const button = document.querySelector("#createModal .modal-submit");
  if (button) button.disabled = true;

  socket.emit("create-room", { roomName }, response => {
    if (button) button.disabled = false;
    if (!response?.success) {
      showToast(response?.message || "ساخت روم انجام نشد.");
      return;
    }

    generatedRoomCode = response.code;
    sessionStorage.setItem("hicome_room_name", roomName);

    document.getElementById("generatedCode").textContent = generatedRoomCode;
    document.getElementById("resultTitle").textContent = "روم ساخته شد!";
    document.getElementById("resultDescription").textContent = "کد دعوت روم " + roomName + ":";

    closeModals();
    document.getElementById("resultModal")?.classList.add("active");
  });
}

function enterCreatedRoom() {
  if (!generatedRoomCode) return showToast("کد روم پیدا نشد.");
  location.href = "/room.html?code=" + encodeURIComponent(generatedRoomCode);
}

async function copyCode() {
  if (!generatedRoomCode) return;
  try {
    await navigator.clipboard.writeText(generatedRoomCode);
    showToast("کد دعوت کپی شد!");
  } catch {
    showToast("کپی خودکار انجام نشد؛ کد را دستی کپی کن.");
  }
}

function joinRoom() {
  const code = document.getElementById("inviteCode")?.value.trim().toUpperCase() || "";
  if (!code) return showToast("کد دعوت رو وارد کن.");

  const button = document.querySelector("#joinModal .modal-submit");
  if (button) button.disabled = true;

  socket.emit("check-room", { code }, response => {
    if (button) button.disabled = false;
    if (!response?.success) return showToast(response?.message || "روم پیدا نشد.");
    location.href = "/room.html?code=" + encodeURIComponent(response.code);
  });
}

function joinDemoRoom(name) {
  showToast("برای ورود به " + name + " باید کد دعوت واقعی داشته باشی.");
}

document.getElementById("mobileMenu")?.addEventListener("click", () => {
  document.querySelector(".nav-links")?.classList.toggle("active");
});

socket.on("connect_error", () => showToast("اتصال به سرور برقرار نشد."));

loadCurrentUser();
