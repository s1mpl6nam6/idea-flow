(() => {
  const byId = id => document.getElementById(id);
  const remote = location.protocol === "https:";
  const pair = byId("pair");
  if (pair) {
    const field = pair.querySelector("input");
    const code = new URLSearchParams(location.hash.slice(1)).get("pair");
    history.replaceState(null, "", "/");
    pair.onsubmit = async event => {
      event.preventDefault();
      const message = pair.querySelector("[role=status]");
      try {
        const result = await fetch("/pair", { method: "POST", body: field.value.trim() });
        if (result.ok) location.replace("/");
        else message.textContent = "Create a fresh code on your Mac and try again.";
      } catch { message.textContent = "Check Tailscale and make sure Bluetree is open on your Mac."; }
    };
    if (code) { field.value = code; pair.requestSubmit(); }
    return;
  }

  const select = byId("touch-select");
  select.hidden = !matchMedia("(pointer: coarse)").matches;
  select.onclick = () => { select.ariaPressed = String(select.ariaPressed !== "true"); };

  const panel = byId("phone-panel"), status = byId("phone-state"), host = byId("phone-host");
  const alerts = byId("phone-alerts"), code = byId("phone-code");
  async function manage(action) {
    code.hidden = true;
    try {
      const result = await api("phone", {action, host: host.value});
      host.disabled = !!result.host;
      byId("phone-off").hidden = !result.host;
      if (result.host) host.value = "https://" + result.host;
      status.textContent = result.paired ? "One phone paired." : result.host ? "Waiting for a phone." : "Phone access is off.";
      if (result.qr) {
        code.querySelector("img").src = result.qr;
        code.querySelector("code").textContent = result.code;
        code.hidden = false;
      }
    } catch (error) { status.textContent = error.message; }
  }
  byId("phone-pair").onclick = () => manage("pair");
  byId("phone-off").onclick = () => manage("off");
  panel.onclose = () => {
    code.querySelector("img").removeAttribute("src");
    code.querySelector("code").textContent = "";
  };

  let enabled = false;
  function showAlerts(on) {
    enabled = on;
    alerts.hidden = false;
    alerts.textContent = on ? "Disable notifications" : "Enable notifications";
    status.textContent = on ? "Bluetree will tell you when a chat finishes or needs you." : "Phone notifications are off.";
  }
  let api;
  window.openPhonePanel = async request => {
    api = request;
    byId("phone-setup").hidden = remote;
    panel.showModal();
    if (!remote) return manage("status");
    if (!("Notification" in window && "PushManager" in window && "serviceWorker" in navigator)) {
      status.textContent = "Add Bluetree to your Home Screen and open it from there to enable notifications.";
      return;
    }
    try { showAlerts((await api("push", {})).on); }
    catch (error) { status.textContent = error.message; }
  };
  alerts.onclick = async () => {
    try {
      if (!enabled && await Notification.requestPermission() !== "granted") {
        status.textContent = "Allow notifications for Bluetree in your phone settings.";
        return;
      }
      await navigator.serviceWorker.register("/sw.js");
      const {pushManager} = await navigator.serviceWorker.ready;
      const current = await pushManager.getSubscription();
      if (current) await current.unsubscribe();
      const subscription = enabled ? null : await pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: (await api("push", {})).key
      });
      showAlerts((await api("push", {subscription})).on);
    } catch (error) { status.textContent = error.message; }
  };
})();
